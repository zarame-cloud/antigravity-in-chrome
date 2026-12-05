import { OVERLAY_STOP_BINDING_NAME } from './overlay/overlay-manager.mjs';

export const CDP_PROTOCOL_VERSION = '1.3';
export const DETACH_TIMEOUT_MS = 3_000;
export const INIT_PAGE_ENABLE_TIMEOUT_MS = 3_000;
export const SUSPECTED_DIALOG_INIT_TIMEOUT_MS = 1_500;

export class BoundaryError extends Error {
  constructor(message, code = 'BOUNDARY_REJECTED') {
    super(message);
    this.name = 'BoundaryError';
    this.code = code;
  }
}

export class CdpTimeoutError extends Error {
  constructor(message, method, timeoutMs) {
    super(message);
    this.name = 'CdpTimeoutError';
    this.code = 'CDP_TIMEOUT';
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

export class DialogOpenError extends Error {
  constructor(message, dialog) {
    super(message);
    this.name = 'DialogOpenError';
    this.code = 'DIALOG_OPEN';
    this.dialog = dialog;
  }
}

export class DialogOpenedDuringActionError extends Error {
  constructor(tabId, toolName, dialog) {
    const dlgType = dialog?.type || 'dialog';
    const dlgMsg = dialog?.message || '';
    super(
      `Action "${toolName}" was dispatched on pageId=${tabId}, and a JavaScript ${dlgType} dialog opened ("${dlgMsg}"). ` +
        'Call handle_dialog to accept or dismiss it before running other tools.',
    );
    this.name = 'DialogOpenedDuringActionError';
    this.code = 'DIALOG_OPENED_DURING_ACTION';
    this.tabId = tabId;
    this.toolName = toolName;
    this.dialog = dialog;
  }
}

function raceWithTimeout(promise, timeoutMs, makeTimeoutError) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(makeTimeoutError());
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
    }
  });
}

/**
 * Manages chrome.debugger sessions with a single mandatory group-boundary gate,
 * per-tab command queues, dialog-aware execution, timeouts with automatic detach recovery,
 * optional overlay lifecycle hooks, and idle detach.
 */
export class CdpSessionManager {
  #getChrome;
  #boundaryCheck;
  #diagnostics;
  #onTabNavigated;
  #onStopRequested;
  #overlayHooks;

  #attachedTabs = new Map();
  #childSessions = new Map();
  #canceledTabs = new Set();
  #tabQueues = new Map();
  #openDialogs = new Map();
  #suspectedDialogTabs = new Set();
  #eventWaiters = new Map();
  #inFlightTools = 0;
  #idleTimer = null;

  constructor({
    getChrome = () => globalThis.chrome,
    boundaryCheck,
    diagnostics,
    onTabNavigated,
    onStopRequested,
    overlayHooks = null,
  }) {
    this.#getChrome = getChrome;
    this.#boundaryCheck = boundaryCheck;
    this.#diagnostics = diagnostics;
    this.#onTabNavigated = onTabNavigated ?? (() => {});
    this.#onStopRequested = onStopRequested ?? (() => {});
    this.#overlayHooks = overlayHooks;
  }

  setOverlayHooks(hooks) {
    this.#overlayHooks = hooks;
  }

  getAttachedTabIds() {
    return [...this.#attachedTabs.keys()];
  }

  getChildSessions(tabId) {
    const map = this.#childSessions.get(tabId);
    if (!map) {
      return [];
    }
    return [...map.values()].map((rec) => ({ ...rec }));
  }

  hasChildSession(tabId, sessionId) {
    return Boolean(this.#childSessions.get(tabId)?.has(sessionId));
  }

  #buildTarget(tabId, sessionId = null) {
    return sessionId ? { tabId, sessionId } : { tabId };
  }

  #getOrCreateChildMap(tabId) {
    let map = this.#childSessions.get(tabId);
    if (!map) {
      map = new Map();
      this.#childSessions.set(tabId, map);
    }
    return map;
  }

  async detachChildSession(tabId, sessionId, reason = 'manual') {
    const map = this.#childSessions.get(tabId);
    const rec = map?.get(sessionId) ?? null;
    if (map) {
      map.delete(sessionId);
      if (map.size === 0) {
        this.#childSessions.delete(tabId);
      }
    }
    if (!rec) {
      return false;
    }
    this.#diagnostics.record('child_session_detach', { tabId, sessionId, reason });
    if (this.#attachedTabs.has(tabId)) {
      const chromeApi = this.#getChrome();
      const parentTarget = this.#buildTarget(tabId, rec.parentSessionId);
      try {
        await raceWithTimeout(
          chromeApi.debugger.sendCommand(parentTarget, 'Target.detachFromTarget', { sessionId }),
          1_500,
          () => new Error('Target.detachFromTarget timed out'),
        );
      } catch {
        // Best-effort detach; target may already be gone.
      }
    }
    return true;
  }

  #clearChildSessionsForTab(tabId, reason, sendDetachCommands = false) {
    const map = this.#childSessions.get(tabId);
    if (!map || map.size === 0) {
      this.#childSessions.delete(tabId);
      return;
    }
    const entries = [...map.values()];
    this.#childSessions.delete(tabId);
    this.#diagnostics.record('child_sessions_cleared', {
      tabId,
      reason,
      count: entries.length,
    });
    if (sendDetachCommands && this.#attachedTabs.has(tabId)) {
      const chromeApi = this.#getChrome();
      for (const rec of entries) {
        const parentTarget = this.#buildTarget(tabId, rec.parentSessionId);
        void raceWithTimeout(
          chromeApi.debugger.sendCommand(parentTarget, 'Target.detachFromTarget', {
            sessionId: rec.sessionId,
          }),
          1_500,
          () => new Error('Target.detachFromTarget timed out'),
        ).catch(() => {});
      }
    }
  }

  async pruneChildSessions(tabId, liveFrameIds) {
    const map = this.#childSessions.get(tabId);
    if (!map || map.size === 0) {
      return;
    }
    const stale = [];
    for (const rec of map.values()) {
      if (rec.targetId && !liveFrameIds.has(rec.targetId)) {
        stale.push(rec.sessionId);
      }
    }
    for (const sid of stale) {
      await this.detachChildSession(tabId, sid, 'stale_frame_pruned');
    }
  }

  async ensureChildSessionInitialized(tabId, sessionId, toolName) {
    const map = this.#childSessions.get(tabId);
    const rec = map?.get(sessionId);
    if (!rec) {
      throw new Error(
        `Cross-origin iframe session "${sessionId}" on pageId=${tabId} is no longer attached. Call take_snapshot again.`,
      );
    }
    if (rec.initialized) {
      return rec;
    }
    const cfg = await this.#diagnostics.getTestConfig();
    const timeoutMs = cfg.sendCommandTimeoutMs;
    await this.#rawSendCommand(tabId, 'DOM.enable', {}, timeoutMs, toolName, {
      sessionId,
    });
    // Enable nested OOPIF discovery inside this iframe as best-effort.
    try {
      await this.#rawSendCommand(
        tabId,
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        Math.min(timeoutMs, 3_000),
        toolName,
        { sessionId, noDetachOnTimeout: true },
      );
    } catch {
      // Nested auto-attach is best-effort.
    }
    rec.initialized = true;
    return rec;
  }

  isAttached(tabId) {
    return this.#attachedTabs.has(tabId);
  }

  isTabInitialized(tabId) {
    return Boolean(this.#attachedTabs.get(tabId)?.initialized);
  }

  getOpenDialog(tabId) {
    return this.#openDialogs.get(tabId) ?? null;
  }

  isDialogSuspected(tabId) {
    return this.#openDialogs.has(tabId) || this.#suspectedDialogTabs.has(tabId);
  }

  clearOpenDialog(tabId) {
    this.#openDialogs.delete(tabId);
    this.#suspectedDialogTabs.delete(tabId);
  }

  #clearIdleTimer() {
    if (this.#idleTimer !== null) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
  }

  async #scheduleIdleTimerIfIdle() {
    this.#clearIdleTimer();
    if (this.#inFlightTools > 0 || this.#attachedTabs.size === 0) {
      return;
    }
    const cfg = await this.#diagnostics.getTestConfig();
    if (this.#inFlightTools > 0 || this.#attachedTabs.size === 0) {
      return;
    }
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (this.#inFlightTools === 0 && this.#attachedTabs.size > 0) {
        void this.detachAll('idle_timeout');
      }
    }, cfg.idleDetachMs);
  }

  rescheduleIdleTimer() {
    void this.#scheduleIdleTimerIfIdle();
  }

  /**
   * Wait for a specific CDP event on a tab (e.g., Page.loadEventFired, Page.javascriptDialogOpening).
   */
  waitForEvent(tabId, method, timeoutMs = 15_000, predicate = null) {
    let settled = false;
    let timer = null;
    let waiter = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (waiter) {
        this.#removeEventWaiter(tabId, method, waiter);
        waiter = null;
      }
    };

    const promise = new Promise((resolve) => {
      waiter = (params) => {
        if (settled) {
          return;
        }
        if (predicate && !predicate(params)) {
          return;
        }
        settled = true;
        cleanup();
        resolve({ fired: true, params });
      };
      if (typeof timeoutMs === 'number' && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          resolve({ fired: false, timedOut: true });
        }, timeoutMs);
      }

      const key = `${tabId}:${method}`;
      let set = this.#eventWaiters.get(key);
      if (!set) {
        set = new Set();
        this.#eventWaiters.set(key, set);
      }
      set.add(waiter);
    });

    promise.cancel = () => {
      if (!settled) {
        settled = true;
        cleanup();
      }
    };
    return promise;
  }

  #removeEventWaiter(tabId, method, waiter) {
    const key = `${tabId}:${method}`;
    const set = this.#eventWaiters.get(key);
    if (set) {
      set.delete(waiter);
      if (set.size === 0) {
        this.#eventWaiters.delete(key);
      }
    }
  }

  #notifyEventWaiters(tabId, method, params) {
    const key = `${tabId}:${method}`;
    const set = this.#eventWaiters.get(key);
    if (!set) {
      return;
    }
    for (const waiter of [...set]) {
      waiter(params);
    }
  }

  #clearWaitersForTab(tabId) {
    const prefix = `${tabId}:`;
    for (const key of [...this.#eventWaiters.keys()]) {
      if (key.startsWith(prefix)) {
        this.#eventWaiters.delete(key);
      }
    }
  }

  async runToolActivity(fn) {
    this.#inFlightTools += 1;
    this.#clearIdleTimer();
    try {
      return await fn();
    } finally {
      this.#inFlightTools = Math.max(0, this.#inFlightTools - 1);
      void this.#scheduleIdleTimerIfIdle();
    }
  }

  enqueueTab(tabId, fn) {
    const prev = this.#tabQueues.get(tabId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    this.#tabQueues.set(tabId, tail);
    void tail.finally(() => {
      if (this.#tabQueues.get(tabId) === tail) {
        this.#tabQueues.delete(tabId);
      }
    });
    return run;
  }

  /**
   * Single mandatory boundary gate checked before every attach and sendCommand.
   */
  async assertBoundary(tabId, toolName, options = {}) {
    const verdict = await this.#boundaryCheck(tabId, {
      toolName,
      requireAiOwned: Boolean(options.requireAiOwned),
      allowNonHttp: Boolean(options.allowNonHttp),
    });
    if (!verdict?.ok) {
      const reason = verdict?.reason || `Access denied for pageId=${tabId}.`;
      this.#diagnostics.record('boundary_reject', {
        tool: toolName,
        tabId,
        reason,
      });
      throw new BoundaryError(reason, verdict?.code || 'BOUNDARY_REJECTED');
    }
    return verdict;
  }

  assertNoOpenDialog(tabId, toolName) {
    const dialog = this.#openDialogs.get(tabId);
    if (dialog) {
      throw new DialogOpenError(
        `A JavaScript dialog (${dialog.type || 'dialog'}: "${dialog.message || ''}") is currently open on pageId=${tabId}. ` +
          `Handle it with handle_dialog before calling ${toolName}.`,
        dialog,
      );
    }
  }

  async #rawSendCommand(
    tabId,
    method,
    params,
    timeoutMs,
    toolName,
    { raceWithDialog = false, noDetachOnTimeout = false, sessionId = null } = {},
  ) {
    const chromeApi = this.#getChrome();
    const target = this.#buildTarget(tabId, sessionId);
    const sendPromise = chromeApi.debugger.sendCommand(target, method, params ?? {});
    const racers = [sendPromise];
    let dialogWaiter = null;

    if (raceWithDialog) {
      dialogWaiter = this.waitForEvent(tabId, 'Page.javascriptDialogOpening', 0);
      racers.push(
        dialogWaiter.then((ev) => {
          if (ev?.fired) {
            throw new DialogOpenedDuringActionError(tabId, toolName, ev.params);
          }
          return new Promise(() => {});
        }),
      );
    }

    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (this.#openDialogs.has(tabId)) {
          const dlg = this.#openDialogs.get(tabId);
          reject(
            new DialogOpenError(
              `A JavaScript dialog (${dlg?.type || 'dialog'}: "${dlg?.message || ''}") is open on pageId=${tabId}. ` +
                'Call handle_dialog to accept or dismiss it.',
              dlg,
            ),
          );
          return;
        }
        reject(
          new CdpTimeoutError(
            `CDP command "${method}" on pageId=${tabId}${sessionId ? ` (session=${sessionId})` : ''} timed out after ${timeoutMs}ms.`,
            method,
            timeoutMs,
          ),
        );
      }, timeoutMs);
    });
    racers.push(timeoutPromise);

    try {
      return await Promise.race(racers);
    } catch (err) {
      if (err instanceof DialogOpenedDuringActionError || err instanceof DialogOpenError) {
        // Never detach while a JS dialog is open; swallow late resolution/rejection of sendPromise.
        void sendPromise.catch(() => {});
        throw err;
      }
      if (err instanceof CdpTimeoutError) {
        this.#diagnostics.record('send_command_timeout', {
          tabId,
          sessionId: sessionId || undefined,
          tool: toolName,
          method,
          timeoutMs,
        });
        void sendPromise.catch(() => {});
        if (!noDetachOnTimeout && !this.#openDialogs.has(tabId)) {
          if (sessionId) {
            await this.detachChildSession(tabId, sessionId, 'child_command_timeout');
          } else {
            await this.forceDetach(tabId, 'command_timeout');
          }
        }
      }
      throw err;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
      dialogWaiter?.cancel?.();
    }
  }

  /**
   * Low-level raw debugger attach without sending Page.enable (used by handle_dialog when a dialog may already block Page.enable).
   */
  async #attachTransportOnly(tabId, toolName) {
    await this.assertBoundary(tabId, toolName);
    if (this.#attachedTabs.has(tabId)) {
      return;
    }
    const chromeApi = this.#getChrome();
    const wasCanceled = this.#canceledTabs.delete(tabId);
    const cfg = await this.#diagnostics.getTestConfig();

    await raceWithTimeout(
      chromeApi.debugger.attach({ tabId }, CDP_PROTOCOL_VERSION),
      cfg.sendCommandTimeoutMs,
      () =>
        new CdpTimeoutError(
          `chrome.debugger.attach on pageId=${tabId} timed out after ${cfg.sendCommandTimeoutMs}ms.`,
          'debugger.attach',
          cfg.sendCommandTimeoutMs,
        ),
    );

    this.#attachedTabs.set(tabId, { attachedAt: Date.now(), initialized: false });
    this.#diagnostics.record('debugger_attach', {
      tabId,
      tool: toolName,
      reattachAfterCancel: wasCanceled,
    });
  }

  async #initializeAttachedTab(tabId, toolName) {
    const rec = this.#attachedTabs.get(tabId);
    if (!rec || rec.initialized) {
      return;
    }

    const cfg = await this.#diagnostics.getTestConfig();
    const pageEnableTimeout = Math.min(
      cfg.sendCommandTimeoutMs,
      this.#suspectedDialogTabs.has(tabId) ? SUSPECTED_DIALOG_INIT_TIMEOUT_MS : INIT_PAGE_ENABLE_TIMEOUT_MS,
    );

    try {
      await this.#rawSendCommand(tabId, 'Page.enable', {}, pageEnableTimeout, toolName, {
        noDetachOnTimeout: true,
      });
    } catch (err) {
      if (err instanceof CdpTimeoutError || err instanceof DialogOpenError) {
        // Page.enable blocking on a freshly attached tab strongly indicates a pre-existing JS modal dialog.
        // Keep the tab attached (do NOT detach-loop) so handle_dialog can resolve it immediately.
        this.#suspectedDialogTabs.add(tabId);
        this.#diagnostics.record('dialog_suspected_on_init', { tabId, tool: toolName });
        throw new DialogOpenError(
          `Initialization on pageId=${tabId} timed out, which usually means a JavaScript dialog (alert/confirm/prompt) is already open. ` +
            'Call handle_dialog to accept or dismiss it.',
          { type: 'unknown', message: '' },
        );
      }
      await this.forceDetach(tabId, 'init_failed');
      throw err;
    }

    this.#suspectedDialogTabs.delete(tabId);

    try {
      const initTimeout = cfg.sendCommandTimeoutMs;
      await this.#rawSendCommand(tabId, 'Runtime.enable', {}, initTimeout, toolName);
      await this.#rawSendCommand(tabId, 'DOM.enable', {}, initTimeout, toolName);
      await this.#rawSendCommand(
        tabId,
        'Emulation.setFocusEmulationEnabled',
        { enabled: true },
        initTimeout,
        toolName,
      );
      try {
        await this.#rawSendCommand(
          tabId,
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
          Math.min(initTimeout, 5_000),
          toolName,
          { noDetachOnTimeout: true },
        );
      } catch (err) {
        this.#diagnostics.record('target_auto_attach_error', {
          tabId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      rec.initialized = true;
    } catch (err) {
      await this.forceDetach(tabId, 'init_failed');
      throw err;
    }

    if (this.#overlayHooks?.onTabInitialized) {
      try {
        await this.#overlayHooks.onTabInitialized(tabId);
      } catch (err) {
        this.#diagnostics.record('overlay_init_error', {
          tabId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * Attach chrome.debugger to a permitted tab if not already attached,
   * and enable Page / Runtime / DOM / Focus emulation + overlay.
   */
  async ensureAttached(tabId, toolName) {
    await this.#attachTransportOnly(tabId, toolName);
    await this.#initializeAttachedTab(tabId, toolName);
  }

  /**
   * Special path for handle_dialog: attaches without waiting on Page.enable so pre-existing
   * or post-detach dialogs can always be dismissed/accepted without hanging.
   */
  async handleJavaScriptDialog(tabId, { accept, promptText }) {
    await this.assertBoundary(tabId, 'handle_dialog');
    await this.#attachTransportOnly(tabId, 'handle_dialog');

    // If the tab was freshly attached (uninitialized), send Page.enable without awaiting its
    // renderer-blocked response so browser-side PageHandler enables dialog handling first.
    const rec = this.#attachedTabs.get(tabId);
    if (rec && !rec.initialized) {
      const chromeApi = this.#getChrome();
      const dlgWaiter = this.waitForEvent(tabId, 'Page.javascriptDialogOpening', 150);
      const enablePromise = chromeApi.debugger.sendCommand({ tabId }, 'Page.enable', {});
      void enablePromise.catch(() => {});
      await Promise.race([
        dlgWaiter,
        enablePromise.catch(() => {}),
        new Promise((r) => setTimeout(r, 150)),
      ]);
      dlgWaiter.cancel?.();
    }

    const params = { accept: Boolean(accept) };
    if (promptText !== undefined) {
      params.promptText = String(promptText);
    }

    const cfg = await this.#diagnostics.getTestConfig();
    await this.#rawSendCommand(
      tabId,
      'Page.handleJavaScriptDialog',
      params,
      cfg.sendCommandTimeoutMs,
      'handle_dialog',
      { noDetachOnTimeout: false },
    );

    this.clearOpenDialog(tabId);

    // Finish normal initialization now that the dialog is closed.
    if (this.#attachedTabs.has(tabId) && !this.#attachedTabs.get(tabId)?.initialized) {
      await this.#initializeAttachedTab(tabId, 'handle_dialog').catch(() => {});
    }
  }

  /**
   * Guarded single entry point for all CDP commands.
   */
  async sendCommand(tabId, method, params = {}, options = {}) {
    const toolName = options.toolName || method;
    await this.assertBoundary(tabId, toolName, {
      requireAiOwned: Boolean(options.requireAiOwned),
    });
    if (!options.allowDuringDialog) {
      this.assertNoOpenDialog(tabId, toolName);
    }

    if (options.skipInit) {
      await this.#attachTransportOnly(tabId, toolName);
    } else {
      await this.ensureAttached(tabId, toolName);
    }

    const sessionId = options.sessionId || null;
    if (sessionId && !this.hasChildSession(tabId, sessionId)) {
      throw new Error(
        `Cross-origin iframe session "${sessionId}" on pageId=${tabId} is no longer attached. Call take_snapshot again.`,
      );
    }

    const cfg = await this.#diagnostics.getTestConfig();
    const timeoutMs =
      Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : cfg.sendCommandTimeoutMs;

    return await this.#rawSendCommand(tabId, method, params, timeoutMs, toolName, {
      raceWithDialog: Boolean(options.raceWithDialog),
      noDetachOnTimeout: Boolean(options.noDetachOnTimeout),
      sessionId,
    });
  }

  /**
   * Direct CDP send for internal overlay management without re-entering boundary/init loops.
   * Caller must only invoke on already-attached, permitted tabs.
   */
  async sendOverlayCommand(tabId, method, params = {}, timeoutMs = 2_000) {
    if (!this.#attachedTabs.has(tabId)) {
      throw new Error(`Tab ${tabId} is not attached.`);
    }
    if (this.#openDialogs.has(tabId) || this.#suspectedDialogTabs.has(tabId)) {
      throw new DialogOpenError(`Dialog open on pageId=${tabId}.`, this.#openDialogs.get(tabId));
    }
    const chromeApi = this.#getChrome();
    return await raceWithTimeout(
      chromeApi.debugger.sendCommand({ tabId }, method, params ?? {}),
      timeoutMs,
      () => new CdpTimeoutError(`Overlay command "${method}" timed out after ${timeoutMs}ms.`, method, timeoutMs),
    );
  }

  async releaseObjectsBestEffort(tabId, objectIds, sessionId = null) {
    if (!this.#attachedTabs.has(tabId) || !Array.isArray(objectIds) || objectIds.length === 0) {
      return;
    }
    if (sessionId && !this.hasChildSession(tabId, sessionId)) {
      return;
    }
    if (this.#openDialogs.has(tabId) || this.#suspectedDialogTabs.has(tabId)) {
      return;
    }
    const chromeApi = this.#getChrome();
    const target = this.#buildTarget(tabId, sessionId);
    await Promise.allSettled(
      objectIds.map((objectId) =>
        raceWithTimeout(
          chromeApi.debugger.sendCommand(target, 'Runtime.releaseObject', { objectId }),
          1_500,
          () => new Error('releaseObject timed out'),
        ).catch(() => {}),
      ),
    );
  }

  async forceDetach(tabId, reason = 'manual') {
    const rec = this.#attachedTabs.get(tabId);
    const hadOpenDialog = this.#openDialogs.has(tabId);
    const gracefulFade = reason === 'end_session' || reason === 'idle_timeout' || reason === 'popup_end_session';

    if (rec && !hadOpenDialog && !this.#suspectedDialogTabs.has(tabId) && this.#overlayHooks?.onBeforeDetach) {
      if (reason !== 'tab_removed' && reason !== 'tab_detached_window') {
        try {
          await this.#overlayHooks.onBeforeDetach(tabId, { reason, gracefulFade });
        } catch {
          // Best-effort overlay teardown before detach.
        }
      }
    }

    const wasAttached = this.#attachedTabs.delete(tabId);
    this.#clearChildSessionsForTab(tabId, `force_detach:${reason}`, false);
    if (hadOpenDialog) {
      this.#openDialogs.delete(tabId);
      if (reason !== 'tab_removed' && reason !== 'close_page') {
        this.#suspectedDialogTabs.add(tabId);
      }
    }
    if (reason === 'tab_removed' || reason === 'close_page') {
      this.#suspectedDialogTabs.delete(tabId);
    }

    this.#clearWaitersForTab(tabId);
    this.#onTabNavigated(tabId, reason);
    this.#overlayHooks?.onDetached?.(tabId, reason);

    if (!wasAttached) {
      return false;
    }

    this.#diagnostics.record('debugger_detach', { tabId, reason });
    const chromeApi = this.#getChrome();
    try {
      await raceWithTimeout(
        chromeApi.debugger.detach({ tabId }),
        DETACH_TIMEOUT_MS,
        () => new Error('detach timed out'),
      );
    } catch {
      // Tab may already be closed or detached by Chrome.
    }

    if (this.#attachedTabs.size === 0) {
      this.#clearIdleTimer();
    }
    return true;
  }

  async detachAll(reason = 'end_session') {
    this.#clearIdleTimer();
    const preserveDialogTabs =
      reason === 'end_session' || reason === 'idle_timeout' || reason === 'popup_end_session';
    const tabIds = [...this.#attachedTabs.keys()];
    const toDetach = [];
    const keptForDialog = [];

    for (const id of tabIds) {
      if (preserveDialogTabs && (this.#openDialogs.has(id) || this.#suspectedDialogTabs.has(id))) {
        keptForDialog.push(id);
        this.#diagnostics.record('detach_skipped_open_dialog', { tabId: id, reason });
      } else {
        toDetach.push(id);
      }
    }

    await Promise.allSettled(toDetach.map((id) => this.forceDetach(id, reason)));
    return { detachedCount: toDetach.length, keptForDialogTabIds: keptForDialog };
  }

  handleDebuggerDetachEvent(source, reason) {
    const tabId = source?.tabId;
    if (typeof tabId !== 'number') {
      return;
    }
    const hadOpenDialog = this.#openDialogs.has(tabId);
    this.#attachedTabs.delete(tabId);
    this.#clearChildSessionsForTab(tabId, `onDetach:${reason || 'unknown'}`, false);
    this.#openDialogs.delete(tabId);
    if (hadOpenDialog) {
      this.#suspectedDialogTabs.add(tabId);
    }
    this.#clearWaitersForTab(tabId);
    this.#onTabNavigated(tabId, `onDetach:${reason || 'unknown'}`);
    this.#overlayHooks?.onDetached?.(tabId, reason || 'unknown');

    if (reason === 'canceled_by_user') {
      this.#canceledTabs.add(tabId);
    }
    this.#diagnostics.record('debugger_detach_event', {
      tabId,
      reason: reason || 'unknown',
    });

    if (this.#attachedTabs.size === 0) {
      this.#clearIdleTimer();
    }
  }

  handleDebuggerEvent(source, method, params) {
    const tabId = source?.tabId;
    if (typeof tabId !== 'number') {
      return;
    }
    const sessionId =
      typeof source?.sessionId === 'string' && source.sessionId.length > 0 ? source.sessionId : null;

    if (method === 'Target.attachedToTarget') {
      const childSessionId = typeof params?.sessionId === 'string' ? params.sessionId : '';
      const info = params?.targetInfo;
      if (childSessionId && info) {
        if (info.type === 'iframe') {
          const map = this.#getOrCreateChildMap(tabId);
          map.set(childSessionId, {
            sessionId: childSessionId,
            targetId: typeof info.targetId === 'string' ? info.targetId : '',
            type: info.type,
            url: typeof info.url === 'string' ? info.url : '',
            title: typeof info.title === 'string' ? info.title : '',
            parentSessionId: sessionId,
            initialized: false,
            attachedAt: Date.now(),
          });
          this.#diagnostics.record('child_session_attached', {
            tabId,
            sessionId: childSessionId,
            targetId: info.targetId || '',
          });
          if (params?.waitingForDebugger && this.#attachedTabs.has(tabId)) {
            const chromeApi = this.#getChrome();
            void raceWithTimeout(
              chromeApi.debugger.sendCommand(
                this.#buildTarget(tabId, childSessionId),
                'Runtime.runIfWaitingForDebugger',
                {},
              ),
              1_500,
              () => new Error('runIfWaitingForDebugger timed out'),
            ).catch(() => {});
          }
        } else if (this.#attachedTabs.has(tabId)) {
          // Detach non-iframe auto-attached targets (e.g. workers) so unused sessions do not accumulate.
          const chromeApi = this.#getChrome();
          const parentTarget = this.#buildTarget(tabId, sessionId);
          void raceWithTimeout(
            chromeApi.debugger.sendCommand(parentTarget, 'Target.detachFromTarget', {
              sessionId: childSessionId,
            }),
            1_500,
            () => new Error('Target.detachFromTarget timed out'),
          ).catch(() => {});
        }
      }
      return;
    }

    if (method === 'Target.detachedFromTarget') {
      const detachedId = typeof params?.sessionId === 'string' ? params.sessionId : '';
      if (detachedId) {
        const map = this.#childSessions.get(tabId);
        if (map?.delete(detachedId)) {
          if (map.size === 0) {
            this.#childSessions.delete(tabId);
          }
          this.#diagnostics.record('child_session_detached', {
            tabId,
            sessionId: detachedId,
          });
        }
      }
      return;
    }

    if (method === 'Target.targetInfoChanged') {
      const info = params?.targetInfo;
      const map = this.#childSessions.get(tabId);
      if (info?.targetId && map) {
        for (const rec of map.values()) {
          if (rec.targetId === info.targetId) {
            if (typeof info.url === 'string') {
              rec.url = info.url;
            }
            if (typeof info.title === 'string') {
              rec.title = info.title;
            }
          }
        }
      }
      return;
    }

    if (method === 'Runtime.bindingCalled') {
      if (!sessionId && params?.name === OVERLAY_STOP_BINDING_NAME) {
        this.#diagnostics.record('user_stop_binding_called', { tabId });
        this.#onStopRequested(tabId);
      }
      return;
    }

    if (method === 'Page.javascriptDialogOpening') {
      this.#openDialogs.set(tabId, {
        type: params?.type || 'alert',
        message: params?.message || '',
        url: params?.url || '',
        openedAt: Date.now(),
      });
      this.#suspectedDialogTabs.delete(tabId);
      this.#diagnostics.record('dialog_opened', {
        tabId,
        type: params?.type || 'alert',
      });
    } else if (method === 'Page.javascriptDialogClosed') {
      this.#openDialogs.delete(tabId);
      this.#suspectedDialogTabs.delete(tabId);
      this.#diagnostics.record('dialog_closed', {
        tabId,
        result: Boolean(params?.result),
      });
    } else if (method === 'Page.frameNavigated') {
      if (!sessionId && !params?.frame?.parentId) {
        this.#openDialogs.delete(tabId);
        this.#suspectedDialogTabs.delete(tabId);
        this.#clearChildSessionsForTab(tabId, 'top_frame_navigated', true);
        this.#onTabNavigated(tabId, 'frameNavigated');
      }
    }

    // Overlay only lives in the top document; never forward child iframe events to it.
    if (!sessionId) {
      this.#overlayHooks?.onDebuggerEvent?.(tabId, method, params);
      this.#notifyEventWaiters(tabId, method, params);
    } else if (method === 'Page.javascriptDialogOpening' || method === 'Page.javascriptDialogClosed') {
      this.#notifyEventWaiters(tabId, method, params);
    }
  }
}
