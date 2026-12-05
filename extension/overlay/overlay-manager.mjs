export const OVERLAY_WORLD_NAME = '__agy_in_chrome_overlay_world__';
export const OVERLAY_STOP_BINDING_NAME = '__agyOverlayStopBinding';
export const DEFAULT_MOVE_DURATION_MS = 300;
export const HEARTBEAT_INTERVAL_MS = 350;
export const HEARTBEAT_WATCHDOG_MS = 900;
export const FRAME_FADE_MS = 150;

function isContextMissingError(err) {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (
    msg.includes('Cannot find context') ||
    msg.includes('Execution context was destroyed') ||
    msg.includes('No execution context') ||
    msg.includes('uniqueContextId')
  );
}

let cachedAssetsPromise = null;

async function loadOverlayAssets(getChrome) {
  if (cachedAssetsPromise) {
    return cachedAssetsPromise;
  }
  cachedAssetsPromise = (async () => {
    const chromeApi = getChrome?.();
    if (typeof chromeApi?.runtime?.getURL === 'function' && typeof globalThis.fetch === 'function') {
      const [cssResp, jsResp] = await Promise.all([
        fetch(chromeApi.runtime.getURL('overlay/agy-overlay.css')),
        fetch(chromeApi.runtime.getURL('overlay/agy-overlay.js')),
      ]);
      if (!cssResp.ok || !jsResp.ok) {
        throw new Error(`Failed to fetch overlay assets (css=${cssResp.status}, js=${jsResp.status}).`);
      }
      return {
        cssText: await cssResp.text(),
        jsText: await jsResp.text(),
      };
    }

    // Node.js offline test fallback.
    const fs = await import('node:fs/promises');
    const url = await import('node:url');
    const path = await import('node:path');
    const dir = path.dirname(url.fileURLToPath(import.meta.url));
    const [cssText, jsText] = await Promise.all([
      fs.readFile(path.join(dir, 'agy-overlay.css'), 'utf8'),
      fs.readFile(path.join(dir, 'agy-overlay.js'), 'utf8'),
    ]);
    return { cssText, jsText };
  })();

  try {
    return await cachedAssetsPromise;
  } catch (err) {
    cachedAssetsPromise = null;
    throw err;
  }
}

export function buildOverlayBootstrapSource(cssText, controllerJsText, { watchdogMs = HEARTBEAT_WATCHDOG_MS } = {}) {
  return `(() => {
  'use strict';
  if (globalThis.__agyOverlayApi) {
    globalThis.__agyOverlayApi.heartbeat();
    return true;
  }
  const CSS_TEXT = ${JSON.stringify(cssText)};
  const WATCHDOG_MS = ${Number(watchdogMs) || HEARTBEAT_WATCHDOG_MS};
  const localScope = {};
  (function(globalThis) {
${controllerJsText}
  })(localScope);
  const Controller = localScope.__AgyOverlayControllerInternal;
  if (!Controller) {
    return false;
  }
  let stopFired = false;
  const ctrl = new Controller({
    useShadowDom: true,
    contained: false,
    cssText: CSS_TEXT,
    dragExitMode: 'fade',
    statusHoldMs: 400,
    moveDurationMs: 300,
    cursorIdleHideMs: 3000,
    onStopClick: () => {
      if (stopFired || destroyed) return;
      stopFired = true;
      try {
        if (typeof globalThis.${OVERLAY_STOP_BINDING_NAME} === 'function') {
          globalThis.${OVERLAY_STOP_BINDING_NAME}(JSON.stringify({ ts: Date.now() }));
        }
      } catch {}
      destroyNow();
    },
  });

  let lastBeat = Date.now();
  let lastThemeCheck = 0;
  let screenshotHidden = false;
  let destroyed = false;
  let watchdogTimer = null;
  let mountObserver = null;

  function ensureMounted() {
    if (destroyed) return false;
    if (ctrl.mounted && ctrl.hostEl && ctrl.hostEl.isConnected) {
      return true;
    }
    const target = document.documentElement || document.body;
    if (!target) {
      return false;
    }
    if (ctrl.mounted && (!ctrl.hostEl || !ctrl.hostEl.isConnected)) {
      ctrl.destroy();
    }
    ctrl.mount(target);
    ctrl.setFrameVisible(true);
    return true;
  }

  function destroyNow() {
    if (destroyed) return;
    destroyed = true;
    if (watchdogTimer !== null) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    if (mountObserver) {
      try { mountObserver.disconnect(); } catch {}
      mountObserver = null;
    }
    ctrl.destroy();
    try { delete globalThis.__agyOverlayApi; } catch { globalThis.__agyOverlayApi = undefined; }
  }

  if (!ensureMounted()) {
    const tryMount = () => {
      if (ensureMounted() && mountObserver) {
        mountObserver.disconnect();
        mountObserver = null;
      }
    };
    if (typeof MutationObserver !== 'undefined') {
      mountObserver = new MutationObserver(tryMount);
      mountObserver.observe(document, { childList: true });
    }
    document.addEventListener('DOMContentLoaded', () => {
      tryMount();
      if (!destroyed && ctrl.mounted) {
        ctrl.refreshTheme();
      }
    }, { once: true });
  } else {
    document.addEventListener('DOMContentLoaded', () => {
      if (!destroyed && ctrl.mounted) {
        ctrl.refreshTheme();
      }
    }, { once: true });
  }

  window.addEventListener('pageshow', (ev) => {
    if (!destroyed && ev && ev.persisted) {
      lastBeat = Date.now();
    }
  });

  watchdogTimer = setInterval(() => {
    if (destroyed || screenshotHidden) return;
    if (Date.now() - lastBeat > WATCHDOG_MS) {
      destroyNow();
    }
  }, 250);

  globalThis.__agyOverlayApi = {
    heartbeat() {
      if (destroyed) return false;
      const now = Date.now();
      lastBeat = now;
      ensureMounted();
      if (ctrl.mounted && now - lastThemeCheck >= 1500) {
        lastThemeCheck = now;
        ctrl.refreshTheme();
      }
      return true;
    },
    moveTo(x, y, durationMs) {
      if (!ensureMounted()) return false;
      lastBeat = Date.now();
      ctrl.moveTo(x, y, { smooth: true, durationMs: durationMs || 300 });
      return true;
    },
    hover(x, y) {
      if (!ensureMounted()) return false;
      lastBeat = Date.now();
      ctrl.hover(x, y);
      return true;
    },
    click(x, y) {
      if (!ensureMounted()) return false;
      lastBeat = Date.now();
      ctrl.click(x, y);
      return true;
    },
    doubleClick(x, y) {
      if (!ensureMounted()) return false;
      lastBeat = Date.now();
      ctrl.doubleClick(x, y);
      return true;
    },
    dragStart(x, y) {
      if (!ensureMounted()) return false;
      lastBeat = Date.now();
      ctrl.dragStart(x, y);
      return true;
    },
    dragMove(x, y) {
      if (!ensureMounted()) return false;
      lastBeat = Date.now();
      ctrl.dragMove(x, y);
      return true;
    },
    dragEnd(x, y) {
      if (!ensureMounted()) return false;
      lastBeat = Date.now();
      ctrl.dragEnd(x, y);
      return true;
    },
    setScreenshotHidden(hidden) {
      if (!ensureMounted()) return false;
      screenshotHidden = Boolean(hidden);
      lastBeat = Date.now();
      ctrl.setScreenshotHidden(screenshotHidden);
      return true;
    },
    setStopButtonLocked(locked) {
      if (!ensureMounted()) return false;
      lastBeat = Date.now();
      ctrl.setStopButtonLocked(Boolean(locked));
      return true;
    },
    hideFrame() {
      if (destroyed || !ctrl.mounted) return false;
      ctrl.setCursorVisible(false);
      ctrl.setFrameVisible(false);
      return true;
    },
    destroyNow() {
      destroyNow();
      return true;
    },
    getActiveElementCenter() {
      const el = document.activeElement;
      if (!el || el === document.body || el === document.documentElement) {
        return null;
      }
      const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!rect || rect.width <= 0 || rect.height <= 0) {
        return null;
      }
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    },
  };
  return true;
})();`;
}

export class OverlayManager {
  #cdp;
  #getChrome;
  #diagnostics;
  #moveDurationMs;
  #heartbeatIntervalMs;
  #frameFadeMs;
  #tabs = new Map();
  #bootstrapSourcePromise = null;

  constructor({
    cdp,
    getChrome = () => globalThis.chrome,
    diagnostics,
    moveDurationMs = DEFAULT_MOVE_DURATION_MS,
    heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
    frameFadeMs = FRAME_FADE_MS,
  }) {
    this.#cdp = cdp;
    this.#getChrome = getChrome;
    this.#diagnostics = diagnostics;
    this.#moveDurationMs = moveDurationMs;
    this.#heartbeatIntervalMs = heartbeatIntervalMs;
    this.#frameFadeMs = frameFadeMs;
  }

  async #getBootstrapSource() {
    if (!this.#bootstrapSourcePromise) {
      this.#bootstrapSourcePromise = loadOverlayAssets(this.#getChrome).then(({ cssText, jsText }) =>
        buildOverlayBootstrapSource(cssText, jsText),
      );
    }
    try {
      return await this.#bootstrapSourcePromise;
    } catch (err) {
      this.#bootstrapSourcePromise = null;
      throw err;
    }
  }

  #getTabState(tabId) {
    let st = this.#tabs.get(tabId);
    if (!st) {
      st = {
        mainFrameId: null,
        contextId: null,
        newDocScriptId: null,
        heartbeatTimer: null,
        screenshotHidden: false,
        stopLockDepth: 0,
        injecting: false,
      };
      this.#tabs.set(tabId, st);
    }
    return st;
  }

  #stopHeartbeat(tabId) {
    const st = this.#tabs.get(tabId);
    if (st && st.heartbeatTimer !== null) {
      clearInterval(st.heartbeatTimer);
      st.heartbeatTimer = null;
    }
  }

  #startHeartbeat(tabId) {
    const st = this.#getTabState(tabId);
    this.#stopHeartbeat(tabId);
    if (!(this.#heartbeatIntervalMs > 0)) {
      return;
    }
    st.heartbeatTimer = setInterval(() => {
      if (!this.#cdp.isAttached(tabId) || this.#cdp.isDialogSuspected(tabId)) {
        return;
      }
      const cur = this.#tabs.get(tabId);
      if (!cur || cur.injecting || cur.screenshotHidden) {
        return;
      }
      if (!cur.contextId) {
        cur.injecting = true;
        void this.#injectIntoCurrentDocument(tabId)
          .catch(() => {})
          .finally(() => {
            cur.injecting = false;
          });
        return;
      }
      void this.#cdp
        .sendOverlayCommand(
          tabId,
          'Runtime.evaluate',
          {
            contextId: cur.contextId,
            expression: 'globalThis.__agyOverlayApi?.heartbeat?.()',
            returnByValue: true,
          },
          1_000,
        )
        .catch((err) => {
          // Only clear contextId when the execution context genuinely disappeared;
          // never trigger re-injection storms on transient timeouts.
          if (cur.contextId && isContextMissingError(err)) {
            cur.contextId = null;
          }
        });
    }, this.#heartbeatIntervalMs);
  }

  async #injectIntoCurrentDocument(tabId) {
    const st = this.#getTabState(tabId);
    const bootstrapSource = await this.#getBootstrapSource();

    if (!st.mainFrameId) {
      const tree = await this.#cdp.sendOverlayCommand(tabId, 'Page.getFrameTree', {}, 2_000);
      st.mainFrameId = tree?.frameTree?.frame?.id ?? null;
    }
    if (!st.mainFrameId) {
      return null;
    }

    const worldRes = await this.#cdp.sendOverlayCommand(
      tabId,
      'Page.createIsolatedWorld',
      {
        frameId: st.mainFrameId,
        worldName: OVERLAY_WORLD_NAME,
      },
      2_000,
    );
    const contextId = worldRes?.executionContextId ?? null;
    if (!contextId) {
      return null;
    }
    st.contextId = contextId;

    await this.#cdp.sendOverlayCommand(
      tabId,
      'Runtime.evaluate',
      {
        contextId,
        expression: bootstrapSource,
        returnByValue: true,
      },
      2_000,
    );
    return contextId;
  }

  async onTabInitialized(tabId) {
    const st = this.#getTabState(tabId);
    const bootstrapSource = await this.#getBootstrapSource();

    // Register isolated-world-only stop binding so page JS cannot see or call it.
    try {
      await this.#cdp.sendOverlayCommand(
        tabId,
        'Runtime.addBinding',
        {
          name: OVERLAY_STOP_BINDING_NAME,
          executionContextName: OVERLAY_WORLD_NAME,
        },
        2_000,
      );
    } catch (err) {
      this.#diagnostics?.record('overlay_binding_error', {
        tabId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    try {
      const addRes = await this.#cdp.sendOverlayCommand(
        tabId,
        'Page.addScriptToEvaluateOnNewDocument',
        {
          source: bootstrapSource,
          worldName: OVERLAY_WORLD_NAME,
        },
        2_000,
      );
      st.newDocScriptId = addRes?.identifier ?? null;
    } catch {
      st.newDocScriptId = null;
    }

    await this.#injectIntoCurrentDocument(tabId);
    this.#startHeartbeat(tabId);
    this.#diagnostics?.record('overlay_mounted', { tabId });
  }

  onDebuggerEvent(tabId, method, params) {
    const st = this.#tabs.get(tabId);
    if (!st) {
      return;
    }
    if (method === 'Page.frameNavigated' && !params?.frame?.parentId) {
      st.mainFrameId = params?.frame?.id ?? st.mainFrameId;
      return;
    }
    if (method === 'Runtime.executionContextsCleared') {
      st.contextId = null;
      return;
    }
    if (method === 'Runtime.executionContextDestroyed') {
      if (params?.executionContextId && params.executionContextId === st.contextId) {
        st.contextId = null;
      }
      return;
    }
    if (method === 'Runtime.executionContextCreated') {
      const ctx = params?.context;
      if (
        ctx &&
        ctx.name === OVERLAY_WORLD_NAME &&
        ctx.auxData?.isDefault === false &&
        (!st.mainFrameId || !ctx.auxData?.frameId || ctx.auxData.frameId === st.mainFrameId)
      ) {
        st.contextId = ctx.id;
      }
    }
  }

  async #evalApi(tabId, expression, { awaitPromise = false, timeoutMs = 2_000, retryOnContextLoss = true } = {}) {
    if (!this.#cdp.isAttached(tabId) || this.#cdp.isDialogSuspected(tabId)) {
      return null;
    }
    const st = this.#getTabState(tabId);
    let contextId = st.contextId;
    if (!contextId) {
      contextId = await this.#injectIntoCurrentDocument(tabId).catch(() => null);
    }
    if (!contextId) {
      return null;
    }

    try {
      const res = await this.#cdp.sendOverlayCommand(
        tabId,
        'Runtime.evaluate',
        {
          contextId,
          expression,
          awaitPromise,
          returnByValue: true,
        },
        timeoutMs,
      );
      if (res?.exceptionDetails) {
        return null;
      }
      return res?.result?.value ?? null;
    } catch (err) {
      if (!retryOnContextLoss || !isContextMissingError(err)) {
        return null;
      }
      // Context vanished during navigation; re-inject once and retry.
      st.contextId = null;
      const freshCtx = await this.#injectIntoCurrentDocument(tabId).catch(() => null);
      if (!freshCtx) {
        return null;
      }
      try {
        const retry = await this.#cdp.sendOverlayCommand(
          tabId,
          'Runtime.evaluate',
          {
            contextId: freshCtx,
            expression,
            awaitPromise,
            returnByValue: true,
          },
          timeoutMs,
        );
        return retry?.result?.value ?? null;
      } catch {
        return null;
      }
    }
  }

  async sendHeartbeat(tabId) {
    await this.#evalApi(tabId, 'globalThis.__agyOverlayApi?.heartbeat?.()', { timeoutMs: 1_000 });
  }

  async moveBeforeAction(tabId, x, y, durationMs = this.#moveDurationMs) {
    await this.#evalApi(
      tabId,
      `globalThis.__agyOverlayApi?.moveTo?.(${JSON.stringify(x)}, ${JSON.stringify(y)}, ${JSON.stringify(durationMs)})`,
    );
    if (durationMs > 0) {
      await new Promise((r) => setTimeout(r, durationMs));
    }
  }

  async moveToActiveElement(tabId, durationMs = this.#moveDurationMs) {
    const pt = await this.#evalApi(
      tabId,
      'globalThis.__agyOverlayApi?.getActiveElementCenter?.() ?? null',
      { timeoutMs: 1_000 },
    );
    if (pt && typeof pt.x === 'number' && typeof pt.y === 'number') {
      await this.moveBeforeAction(tabId, pt.x, pt.y, durationMs);
    }
  }

  async showHover(tabId, x, y) {
    await this.#evalApi(
      tabId,
      `globalThis.__agyOverlayApi?.hover?.(${JSON.stringify(x)}, ${JSON.stringify(y)})`,
    );
  }

  async showClick(tabId, x, y, dblClick = false) {
    const fn = dblClick ? 'doubleClick' : 'click';
    await this.#evalApi(
      tabId,
      `globalThis.__agyOverlayApi?.${fn}?.(${JSON.stringify(x)}, ${JSON.stringify(y)})`,
    );
  }

  async dragStart(tabId, x, y) {
    await this.#evalApi(
      tabId,
      `globalThis.__agyOverlayApi?.dragStart?.(${JSON.stringify(x)}, ${JSON.stringify(y)})`,
    );
  }

  async dragMove(tabId, x, y) {
    await this.#evalApi(
      tabId,
      `globalThis.__agyOverlayApi?.dragMove?.(${JSON.stringify(x)}, ${JSON.stringify(y)})`,
    );
  }

  async dragEnd(tabId, x, y) {
    await this.#evalApi(
      tabId,
      `globalThis.__agyOverlayApi?.dragEnd?.(${JSON.stringify(x)}, ${JSON.stringify(y)})`,
    );
  }

  async setStopButtonLocked(tabId, locked) {
    await this.#evalApi(
      tabId,
      `globalThis.__agyOverlayApi?.setStopButtonLocked?.(${Boolean(locked)})`,
      { timeoutMs: 1_000, retryOnContextLoss: false },
    );
  }

  async withStopButtonLocked(tabId, fn) {
    const st = this.#getTabState(tabId);
    st.stopLockDepth += 1;
    if (st.stopLockDepth === 1) {
      await this.setStopButtonLocked(tabId, true).catch(() => {});
    }
    try {
      return await fn();
    } finally {
      st.stopLockDepth = Math.max(0, st.stopLockDepth - 1);
      if (st.stopLockDepth === 0 && this.#cdp.isAttached(tabId) && !this.#cdp.isDialogSuspected(tabId)) {
        await this.setStopButtonLocked(tabId, false).catch(() => {});
      }
    }
  }

  async withHiddenForScreenshot(tabId, fn) {
    const st = this.#getTabState(tabId);
    st.screenshotHidden = true;
    try {
      await this.#evalApi(tabId, 'globalThis.__agyOverlayApi?.setScreenshotHidden?.(true)', {
        timeoutMs: 800,
      });
      // For visible tabs, let one frame commit with a tight 50ms ceiling (never re-inject on timeout).
      // For background/occluded tabs, avoid page-side rAF/setTimeout throttling entirely.
      await this.#evalApi(
        tabId,
        'document.visibilityState === "visible" ? new Promise((resolve) => { let done = false; const fin = () => { if (!done) { done = true; resolve(true); } }; setTimeout(fin, 40); if (typeof requestAnimationFrame === "function") { requestAnimationFrame(() => requestAnimationFrame(fin)); } else { fin(); } }) : true',
        { awaitPromise: true, timeoutMs: 80, retryOnContextLoss: false },
      );
      return await fn();
    } finally {
      st.screenshotHidden = false;
      if (this.#cdp.isAttached(tabId) && !this.#cdp.isDialogSuspected(tabId)) {
        await this.#evalApi(tabId, 'globalThis.__agyOverlayApi?.setScreenshotHidden?.(false)', {
          timeoutMs: 1_000,
          retryOnContextLoss: false,
        }).catch(() => {});
      }
    }
  }

  async onBeforeDetach(tabId, { reason = '', gracefulFade = false } = {}) {
    this.#stopHeartbeat(tabId);
    const st = this.#tabs.get(tabId);
    if (!st) {
      return;
    }
    if (st.newDocScriptId) {
      const id = st.newDocScriptId;
      st.newDocScriptId = null;
      await this.#cdp
        .sendOverlayCommand(tabId, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: id }, 1_000)
        .catch(() => {});
    }
    if (gracefulFade && this.#frameFadeMs > 0) {
      await this.#evalApi(tabId, 'globalThis.__agyOverlayApi?.hideFrame?.()', { timeoutMs: 1_000 }).catch(
        () => {},
      );
      await new Promise((r) => setTimeout(r, this.#frameFadeMs));
    }
    await this.#evalApi(tabId, 'globalThis.__agyOverlayApi?.destroyNow?.()', { timeoutMs: 1_000 }).catch(
      () => {},
    );
    this.#diagnostics?.record('overlay_destroyed', { tabId, reason, gracefulFade });
  }

  onDetached(tabId) {
    this.#stopHeartbeat(tabId);
    this.#tabs.delete(tabId);
  }
}
