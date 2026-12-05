import { DialogOpenedDuringActionError } from './cdp-session.mjs';
import { formatOpenedPages, formatPagesList } from './tools-core.mjs';
import { describeKey, modifierBit, parseKeyCombination } from './us-keyboard-layout.mjs';

const WAIT_FOR_POLL_MS = 250;
const DRAG_STEPS = 8;
const BFCACHE_GRACE_MS = 400;

function isHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function createExtraTools({
  cdp,
  groupManager,
  coreHelpers,
  overlay = null,
  dragStepDelayMs = 25,
  getChrome = () => globalThis.chrome,
}) {
  const { resolveUid, resolveElementCenter, takeSnapshotInternal, isStaleNodeError } = coreHelpers;

  async function dispatchSingleKey(pageId, combo, toolName, sessionId = null) {
    const { modifiers, mainKey } = parseKeyCombination(combo);
    let activeModBits = 0;
    const heldModifiers = [];

    try {
      for (const modName of modifiers) {
        activeModBits |= modifierBit(modName);
        const modDesc = describeKey(modName, activeModBits);
        heldModifiers.push({ modName, modDesc });
        await cdp.sendCommand(
          pageId,
          'Input.dispatchKeyEvent',
          {
            type: 'rawKeyDown',
            modifiers: activeModBits,
            windowsVirtualKeyCode: modDesc.keyCode,
            code: modDesc.code,
            key: modDesc.key,
            location: modDesc.location,
          },
          { toolName, sessionId, raceWithDialog: true },
        );
      }

      const mainDesc = describeKey(mainKey, activeModBits);
      const downParams = {
        type: mainDesc.text ? 'keyDown' : 'rawKeyDown',
        modifiers: activeModBits,
        windowsVirtualKeyCode: mainDesc.keyCode,
        code: mainDesc.code,
        key: mainDesc.key,
        location: mainDesc.location,
        isKeypad: mainDesc.location === 3,
      };
      if (mainDesc.text) {
        downParams.text = mainDesc.text;
        downParams.unmodifiedText = mainDesc.text;
      }

      await cdp.sendCommand(pageId, 'Input.dispatchKeyEvent', downParams, {
        toolName,
        sessionId,
        raceWithDialog: true,
      });
      await cdp.sendCommand(
        pageId,
        'Input.dispatchKeyEvent',
        {
          type: 'keyUp',
          modifiers: activeModBits,
          windowsVirtualKeyCode: mainDesc.keyCode,
          code: mainDesc.code,
          key: mainDesc.key,
          location: mainDesc.location,
          isKeypad: mainDesc.location === 3,
        },
        { toolName, sessionId, raceWithDialog: true },
      );
    } finally {
      if (!cdp.isDialogSuspected(pageId)) {
        for (let i = heldModifiers.length - 1; i >= 0; i--) {
          const { modName, modDesc } = heldModifiers[i];
          activeModBits &= ~modifierBit(modName);
          await cdp
            .sendCommand(
              pageId,
              'Input.dispatchKeyEvent',
              {
                type: 'keyUp',
                modifiers: activeModBits,
                windowsVirtualKeyCode: modDesc.keyCode,
                code: modDesc.code,
                key: modDesc.key,
                location: modDesc.location,
              },
              { toolName, sessionId, timeoutMs: 1_500 },
            )
            .catch(() => {});
        }
      }
    }
  }

  async function clickBackendNode(pageId, targetOrBackendId, toolName, preResolvedPt = null) {
    const pt = preResolvedPt ?? (await resolveElementCenter(pageId, targetOrBackendId, toolName));
    const sendClick = async () => {
      await cdp.sendCommand(
        pageId,
        'Input.dispatchMouseEvent',
        { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none', buttons: 0 },
        { toolName, raceWithDialog: true },
      );
      await cdp.sendCommand(
        pageId,
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1 },
        { toolName, raceWithDialog: true },
      );
      await cdp.sendCommand(
        pageId,
        'Input.dispatchMouseEvent',
        { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1 },
        { toolName, raceWithDialog: true },
      );
    };
    if (overlay?.withStopButtonLocked) {
      await overlay.withStopButtonLocked(pageId, sendClick);
    } else {
      await sendClick();
    }
  }

  async function fillSingleElement(pageId, uid, value, toolName) {
    const entry = resolveUid(pageId, uid);
    const backendNodeId = entry.backendDOMNodeId;
    const sessionId = entry.sessionId ?? null;
    const axRole = String(entry.role || '').toLowerCase();
    const likelyMouseClick =
      axRole === 'checkbox' || axRole === 'radio' || axRole === 'switch' || Boolean(sessionId);

    const runFill = async () => {
      let pt = null;
      try {
        pt = await resolveElementCenter(pageId, entry, toolName);
        if (overlay && pt) {
          // Move cursor to target input without status pill (per design spec).
          await overlay.moveBeforeAction(pageId, pt.x, pt.y);
        }
      } catch (err) {
        if (isStaleNodeError(err)) {
          throw new Error(`Target element uid="${uid}" is stale on pageId=${pageId}. Call take_snapshot again.`);
        }
      }

      let resolved;
      try {
        resolved = await cdp.sendCommand(
          pageId,
          'DOM.resolveNode',
          { backendNodeId },
          { toolName, sessionId },
        );
      } catch (err) {
        if (isStaleNodeError(err)) {
          throw new Error(`Target element uid="${uid}" is stale on pageId=${pageId}. Call take_snapshot again.`);
        }
        throw err;
      }

      const objectId = resolved?.object?.objectId;
      if (!objectId) {
        throw new Error(`Could not resolve uid="${uid}" to a DOM element on pageId=${pageId}.`);
      }

      try {
        const inspectRes = await cdp.sendCommand(
          pageId,
          'Runtime.callFunctionOn',
          {
            objectId,
            functionDeclaration: `function() {
            const tag = (this.tagName || '').toLowerCase();
            const type = tag === 'input' ? (this.type || 'text').toLowerCase() : '';
            const role = (this.getAttribute && this.getAttribute('role') || '').toLowerCase();
            const ariaChecked = this.getAttribute ? this.getAttribute('aria-checked') : null;
            return {
              tag,
              type,
              role,
              disabled: Boolean(this.disabled) || (this.getAttribute && this.getAttribute('aria-disabled') === 'true'),
              checked: tag === 'input' && (type === 'checkbox' || type === 'radio')
                ? Boolean(this.checked)
                : ariaChecked === 'true',
              isContentEditable: Boolean(this.isContentEditable),
            };
          }`,
            returnByValue: true,
          },
          { toolName, sessionId },
        );

        const info = inspectRes?.result?.value;
        if (!info) {
          throw new Error(`Could not inspect element uid="${uid}" on pageId=${pageId}.`);
        }
        if (info.disabled) {
          throw new Error(`Element uid="${uid}" on pageId=${pageId} is disabled and cannot be filled.`);
        }

        const isCheckbox =
          (info.tag === 'input' && info.type === 'checkbox') ||
          info.role === 'checkbox' ||
          info.role === 'switch';
        const isRadio = (info.tag === 'input' && info.type === 'radio') || info.role === 'radio';

        if (isCheckbox || isRadio) {
          const normalizedVal = String(value).toLowerCase();
          if (normalizedVal !== 'true' && normalizedVal !== 'false') {
            throw new Error(
              `Element uid="${uid}" is a ${isRadio ? 'radio' : 'checkbox'}; value must be "true" or "false".`,
            );
          }
          const desired = normalizedVal === 'true';
          if (isRadio) {
            if (desired && !info.checked) {
              await clickBackendNode(pageId, entry, toolName, pt);
            }
          } else if (info.checked !== desired) {
            await clickBackendNode(pageId, entry, toolName, pt);
          }
          return `${isRadio ? 'radio' : 'checkbox'}=${desired}`;
        }

        if (info.tag === 'select') {
          const selRes = await cdp.sendCommand(
            pageId,
            'Runtime.callFunctionOn',
            {
              objectId,
              functionDeclaration: `function(targetVal) {
              const opts = Array.from(this.options || []);
              let match = opts.find((o) => o.value === targetVal);
              if (!match) {
                match = opts.find((o) => (o.textContent || '').trim() === targetVal);
              }
              if (!match) {
                return { ok: false, available: opts.slice(0, 20).map((o) => o.value) };
              }
              this.value = match.value;
              match.selected = true;
              this.dispatchEvent(new Event('input', { bubbles: true }));
              this.dispatchEvent(new Event('change', { bubbles: true }));
              return { ok: true, value: match.value };
            }`,
              arguments: [{ value: String(value) }],
              returnByValue: true,
            },
            { toolName, sessionId, raceWithDialog: true },
          );
          const out = selRes?.result?.value;
          if (!out?.ok) {
            throw new Error(
              `Option "${value}" not found in <select> uid="${uid}" on pageId=${pageId}.`,
            );
          }
          return `select="${out.value}"`;
        }

        const directValueTypes = new Set(['date', 'datetime-local', 'month', 'time', 'week', 'color', 'range']);
        if (info.tag === 'input' && directValueTypes.has(info.type)) {
          await cdp.sendCommand(
            pageId,
            'Runtime.callFunctionOn',
            {
              objectId,
              functionDeclaration: `function(val) {
              this.focus();
              const proto = Object.getPrototypeOf(this);
              const desc = Object.getOwnPropertyDescriptor(proto, 'value');
              if (desc && typeof desc.set === 'function') {
                desc.set.call(this, val);
              } else {
                this.value = val;
              }
              this.dispatchEvent(new Event('input', { bubbles: true }));
              this.dispatchEvent(new Event('change', { bubbles: true }));
            }`,
              arguments: [{ value: String(value) }],
              returnByValue: true,
            },
            { toolName, sessionId, raceWithDialog: true },
          );
          return `input(${info.type})`;
        }

        // For cross-origin iframes (OOPIF), click the element via the top session first
        // so Chromium routes browser keyboard focus into the OOPIF frame before selecting & typing.
        if (sessionId && pt) {
          await clickBackendNode(pageId, entry, toolName, pt);
        }

        await cdp.sendCommand(pageId, 'DOM.focus', { backendNodeId }, { toolName, sessionId });
        await cdp.sendCommand(
          pageId,
          'Runtime.callFunctionOn',
          {
            objectId,
            functionDeclaration: `function() {
            if (typeof this.focus === 'function') {
              this.focus();
            }
            if (typeof this.select === 'function') {
              this.select();
              return true;
            }
            if (this.isContentEditable) {
              const range = document.createRange();
              range.selectNodeContents(this);
              const sel = window.getSelection();
              if (sel) {
                sel.removeAllRanges();
                sel.addRange(range);
              }
              return true;
            }
            return false;
          }`,
            returnByValue: true,
          },
          { toolName, sessionId },
        );

        const inputSessionId = sessionId && !pt ? sessionId : null;
        await dispatchSingleKey(pageId, 'Backspace', toolName, inputSessionId);
        const strVal = String(value);
        if (strVal.length > 0) {
          await cdp.sendCommand(
            pageId,
            'Input.insertText',
            { text: strVal },
            { toolName, sessionId: inputSessionId, raceWithDialog: true },
          );
        }
        return `text(len=${strVal.length})`;
      } finally {
        await cdp.releaseObjectsBestEffort(pageId, [objectId], sessionId);
      }
    };

    if (likelyMouseClick && overlay?.withStopButtonLocked) {
      return await overlay.withStopButtonLocked(pageId, runFill);
    }
    return await runFill();
  }

  async function selectPage(args = {}) {
    const pageId = args.pageId;
    await cdp.assertBoundary(pageId, 'select_page');
    await groupManager.setSelectedPageId(pageId);
    const state = await groupManager.getGroupState();
    return {
      content: [
        {
          type: 'text',
          text:
            `Selected pageId=${pageId} (bringToFront forced to false).\n\n` +
            formatPagesList(state.tabs, pageId),
        },
      ],
    };
  }

  async function closePage(args = {}) {
    const pageId = args.pageId;
    return await cdp.enqueueTab(pageId, async () => {
      await cdp.assertBoundary(pageId, 'close_page', { requireAiOwned: true, allowNonHttp: true });
      await cdp.forceDetach(pageId, 'close_page');
      await groupManager.closeAiTab(pageId);
      const state = await groupManager.getGroupState();
      return {
        content: [
          {
            type: 'text',
            text:
              `Closed AI-created pageId=${pageId}.\n\n` +
              formatPagesList(state.tabs, groupManager.getSelectedPageId?.() ?? null),
          },
        ],
      };
    });
  }

  async function waitForNavigationSettle(pageId, { loadWaiter, frameNavWaiter, sameDocWaiter, dialogWaiter, waitMs }) {
    const first = await Promise.race([
      loadWaiter.then((r) => ({ kind: 'load', r })),
      sameDocWaiter.then((r) => ({ kind: 'sameDoc', r })),
      frameNavWaiter.then((r) => ({ kind: 'frameNav', r })),
      dialogWaiter.then((r) => ({ kind: 'dialog', r })),
    ]);

    if (first.kind === 'dialog' && first.r?.fired) {
      throw new DialogOpenedDuringActionError(pageId, 'navigate_page', first.r.params);
    }
    if (first.kind === 'load' && first.r?.fired) {
      return 'loadEventFired';
    }
    if (first.kind === 'sameDoc' && first.r?.fired) {
      return 'navigatedWithinDocument';
    }
    if (first.kind === 'frameNav' && first.r?.fired) {
      // Give Page.loadEventFired a short window; if BFCache restored the page, document.readyState is already 'complete'.
      const grace = await Promise.race([
        loadWaiter.then((r) => ({ kind: 'load', r })),
        dialogWaiter.then((r) => ({ kind: 'dialog', r })),
        new Promise((resolve) => setTimeout(() => resolve({ kind: 'grace' }), BFCACHE_GRACE_MS)),
      ]);
      if (grace.kind === 'dialog' && grace.r?.fired) {
        throw new DialogOpenedDuringActionError(pageId, 'navigate_page', grace.r.params);
      }
      if (grace.kind === 'load' && grace.r?.fired) {
        return 'loadEventFired';
      }
      try {
        const ready = await cdp.sendCommand(
          pageId,
          'Runtime.evaluate',
          { expression: 'document.readyState', returnByValue: true },
          { toolName: 'navigate_page', timeoutMs: 1_500 },
        );
        if (ready?.result?.value === 'complete') {
          return 'frameNavigated (complete/BFCache)';
        }
      } catch {
        // Fall through to full loadWaiter.
      }
      const rest = await Promise.race([
        loadWaiter.then((r) => ({ kind: 'load', r })),
        dialogWaiter.then((r) => ({ kind: 'dialog', r })),
      ]);
      if (rest.kind === 'dialog' && rest.r?.fired) {
        throw new DialogOpenedDuringActionError(pageId, 'navigate_page', rest.r.params);
      }
      return rest.r?.fired ? 'loadEventFired' : `load wait elapsed (${waitMs}ms)`;
    }

    return `load wait elapsed (${waitMs}ms)`;
  }

  async function navigatePage(args = {}) {
    const pageId = args.pageId;
    const navType = args.type ?? 'url';
    const url = args.url;
    const ignoreCache = Boolean(args.ignoreCache);
    const waitMs =
      args.timeout === undefined || args.timeout === 0
        ? 15_000
        : Math.min(Math.max(args.timeout, 1_000), 60_000);

    return await cdp.enqueueTab(pageId, async () => {
      await cdp.assertBoundary(pageId, 'navigate_page', { requireAiOwned: true });
      cdp.assertNoOpenDialog(pageId, 'navigate_page');
      await cdp.ensureAttached(pageId, 'navigate_page');

      let actionDesc = '';
      const loadWaiter = cdp.waitForEvent(pageId, 'Page.loadEventFired', waitMs);
      const frameNavWaiter = cdp.waitForEvent(
        pageId,
        'Page.frameNavigated',
        waitMs,
        (p) => !p?.frame?.parentId,
      );
      const sameDocWaiter = cdp.waitForEvent(pageId, 'Page.navigatedWithinDocument', waitMs);
      const dialogWaiter = cdp.waitForEvent(pageId, 'Page.javascriptDialogOpening', waitMs);

      try {
        if (navType === 'url') {
          if (!isHttpUrl(url)) {
            throw new Error(`navigate_page rejected: URL must use http or https (got "${String(url)}").`);
          }
          const navRes = await cdp.sendCommand(
            pageId,
            'Page.navigate',
            { url },
            { toolName: 'navigate_page', requireAiOwned: true, timeoutMs: waitMs, raceWithDialog: true },
          );
          if (navRes?.errorText) {
            throw new Error(`Navigation to "${url}" failed: ${navRes.errorText}`);
          }
          actionDesc = `Navigated pageId=${pageId} to ${url}`;
        } else if (navType === 'back' || navType === 'forward') {
          const hist = await cdp.sendCommand(
            pageId,
            'Page.getNavigationHistory',
            {},
            { toolName: 'navigate_page', requireAiOwned: true },
          );
          const entries = Array.isArray(hist?.entries) ? hist.entries : [];
          const currentIndex = typeof hist?.currentIndex === 'number' ? hist.currentIndex : -1;
          const targetIndex = navType === 'back' ? currentIndex - 1 : currentIndex + 1;
          if (targetIndex < 0 || targetIndex >= entries.length) {
            throw new Error(`Cannot navigate ${navType} on pageId=${pageId}: no ${navType} history entry.`);
          }
          const targetEntry = entries[targetIndex];
          if (!isHttpUrl(targetEntry?.url)) {
            throw new Error(
              `Cannot navigate ${navType} on pageId=${pageId}: history entry URL "${targetEntry?.url}" is not http/https.`,
            );
          }
          await cdp.sendCommand(
            pageId,
            'Page.navigateToHistoryEntry',
            { entryId: targetEntry.id },
            { toolName: 'navigate_page', requireAiOwned: true, timeoutMs: waitMs, raceWithDialog: true },
          );
          actionDesc = `Navigated ${navType} on pageId=${pageId} to ${targetEntry.url}`;
        } else if (navType === 'reload') {
          await cdp.sendCommand(
            pageId,
            'Page.reload',
            { ignoreCache },
            { toolName: 'navigate_page', requireAiOwned: true, timeoutMs: waitMs, raceWithDialog: true },
          );
          actionDesc = `Reloaded pageId=${pageId}${ignoreCache ? ' (ignoreCache)' : ''}`;
        } else {
          throw new Error(`Invalid navigate_page type "${String(navType)}".`);
        }

        const loadNote = await waitForNavigationSettle(pageId, {
          loadWaiter,
          frameNavWaiter,
          sameDocWaiter,
          dialogWaiter,
          waitMs,
        });

        let currentUrl = url || '';
        let currentTitle = '';
        try {
          const chromeApi = getChrome();
          const tab = await chromeApi.tabs.get(pageId);
          currentUrl = tab?.url || tab?.pendingUrl || currentUrl;
          currentTitle = tab?.title || '';
        } catch {
          // Tab metadata best-effort.
        }

        return {
          content: [
            {
              type: 'text',
              text: `${actionDesc} (${loadNote}). Current: ${currentUrl}${currentTitle ? ` "${currentTitle}"` : ''}`,
            },
          ],
        };
      } catch (err) {
        if (err instanceof DialogOpenedDuringActionError) {
          return { content: [{ type: 'text', text: err.message }] };
        }
        throw err;
      } finally {
        loadWaiter.cancel?.();
        frameNavWaiter.cancel?.();
        sameDocWaiter.cancel?.();
        dialogWaiter.cancel?.();
      }
    });
  }

  async function hover(args = {}) {
    const pageId = args.pageId;
    const uid = args.uid;
    const includeSnapshot = Boolean(args.includeSnapshot);

    return await cdp.enqueueTab(pageId, async () => {
      await cdp.assertBoundary(pageId, 'hover');
      cdp.assertNoOpenDialog(pageId, 'hover');
      await cdp.ensureAttached(pageId, 'hover');

      const entry = resolveUid(pageId, uid);
      const pt = await resolveElementCenter(pageId, entry, 'hover');

      if (overlay) {
        await overlay.moveBeforeAction(pageId, pt.x, pt.y);
        await overlay.showHover(pageId, pt.x, pt.y);
      }

      try {
        await cdp.sendCommand(
          pageId,
          'Input.dispatchMouseEvent',
          { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none', buttons: 0 },
          { toolName: 'hover', raceWithDialog: true },
        );
      } catch (err) {
        if (err instanceof DialogOpenedDuringActionError) {
          return { content: [{ type: 'text', text: err.message }] };
        }
        throw err;
      }

      let text = `Hovered uid=${uid} at (${Math.round(pt.x)}, ${Math.round(pt.y)}) on pageId=${pageId}.`;
      if (includeSnapshot) {
        const snap = await takeSnapshotInternal(pageId, false);
        text += `\n\n## Snapshot\n${snap.text}`;
      }
      return { content: [{ type: 'text', text }] };
    });
  }

  async function drag(args = {}) {
    const pageId = args.pageId;
    const fromUid = args.from_uid;
    const toUid = args.to_uid;
    const includeSnapshot = Boolean(args.includeSnapshot);

    return await cdp.enqueueTab(pageId, async () => {
      await cdp.assertBoundary(pageId, 'drag');
      cdp.assertNoOpenDialog(pageId, 'drag');
      await cdp.ensureAttached(pageId, 'drag');

      const fromEntry = resolveUid(pageId, fromUid);
      const toEntry = resolveUid(pageId, toUid);
      const fromPt = await resolveElementCenter(pageId, fromEntry, 'drag');
      const toPt = await resolveElementCenter(pageId, toEntry, 'drag');

      const actionHandle = await groupManager.beginAiAction(pageId);
      let dialogOpenedErr = null;
      const runDrag = async () => {
        if (overlay) {
          await overlay.moveBeforeAction(pageId, fromPt.x, fromPt.y);
          await overlay.dragStart(pageId, fromPt.x, fromPt.y);
        }
        await cdp.sendCommand(
          pageId,
          'Input.dispatchMouseEvent',
          { type: 'mouseMoved', x: fromPt.x, y: fromPt.y, button: 'none', buttons: 0 },
          { toolName: 'drag', raceWithDialog: true },
        );
        await cdp.sendCommand(
          pageId,
          'Input.dispatchMouseEvent',
          { type: 'mousePressed', x: fromPt.x, y: fromPt.y, button: 'left', buttons: 1, clickCount: 1 },
          { toolName: 'drag', raceWithDialog: true },
        );
        for (let step = 1; step <= DRAG_STEPS; step++) {
          const ratio = step / DRAG_STEPS;
          const x = fromPt.x + (toPt.x - fromPt.x) * ratio;
          const y = fromPt.y + (toPt.y - fromPt.y) * ratio;
          if (overlay) {
            await overlay.dragMove(pageId, x, y);
          }
          await cdp.sendCommand(
            pageId,
            'Input.dispatchMouseEvent',
            { type: 'mouseMoved', x, y, button: 'left', buttons: 1 },
            { toolName: 'drag', raceWithDialog: true },
          );
          if (dragStepDelayMs > 0 && step < DRAG_STEPS) {
            await new Promise((r) => setTimeout(r, dragStepDelayMs));
          }
        }
        if (overlay) {
          await overlay.dragEnd(pageId, toPt.x, toPt.y);
        }
        await cdp.sendCommand(
          pageId,
          'Input.dispatchMouseEvent',
          { type: 'mouseReleased', x: toPt.x, y: toPt.y, button: 'left', buttons: 0, clickCount: 1 },
          { toolName: 'drag', raceWithDialog: true },
        );
      };

      try {
        if (overlay?.withStopButtonLocked) {
          await overlay.withStopButtonLocked(pageId, runDrag);
        } else {
          await runDrag();
        }
      } catch (err) {
        if (err instanceof DialogOpenedDuringActionError) {
          dialogOpenedErr = err;
        } else {
          if (overlay) {
            await overlay.dragEnd(pageId, toPt.x, toPt.y).catch(() => {});
          }
          throw err;
        }
      } finally {
        if (!dialogOpenedErr) {
          await new Promise((r) => setTimeout(r, 100));
        }
        await groupManager.endAiAction(actionHandle);
      }

      if (dialogOpenedErr) {
        return { content: [{ type: 'text', text: dialogOpenedErr.message }] };
      }

      const opened = await groupManager.collectAdoptedTabs(actionHandle);
      let text = `Dragged uid=${fromUid} to uid=${toUid} on pageId=${pageId}.`;
      text += formatOpenedPages(opened);
      if (includeSnapshot) {
        const snap = await takeSnapshotInternal(pageId, false);
        text += `\n\n## Snapshot\n${snap.text}`;
      }
      return { content: [{ type: 'text', text }] };
    });
  }

  async function fill(args = {}) {
    const pageId = args.pageId;
    const uid = args.uid;
    const value = args.value;
    const includeSnapshot = Boolean(args.includeSnapshot);

    return await cdp.enqueueTab(pageId, async () => {
      await cdp.assertBoundary(pageId, 'fill');
      cdp.assertNoOpenDialog(pageId, 'fill');
      await cdp.ensureAttached(pageId, 'fill');

      let summary;
      try {
        summary = await fillSingleElement(pageId, uid, value, 'fill');
      } catch (err) {
        if (err instanceof DialogOpenedDuringActionError) {
          return { content: [{ type: 'text', text: err.message }] };
        }
        throw err;
      }

      let text = `Filled uid=${uid} (${summary}) on pageId=${pageId}.`;
      if (includeSnapshot) {
        const snap = await takeSnapshotInternal(pageId, false);
        text += `\n\n## Snapshot\n${snap.text}`;
      }
      return { content: [{ type: 'text', text }] };
    });
  }

  async function fillForm(args = {}) {
    const pageId = args.pageId;
    const elements = Array.isArray(args.elements) ? args.elements : [];
    const includeSnapshot = Boolean(args.includeSnapshot);

    return await cdp.enqueueTab(pageId, async () => {
      await cdp.assertBoundary(pageId, 'fill_form');
      cdp.assertNoOpenDialog(pageId, 'fill_form');
      await cdp.ensureAttached(pageId, 'fill_form');

      const results = [];
      try {
        for (const item of elements) {
          const summary = await fillSingleElement(pageId, item.uid, item.value, 'fill_form');
          results.push(`${item.uid}: ${summary}`);
        }
      } catch (err) {
        if (err instanceof DialogOpenedDuringActionError) {
          return { content: [{ type: 'text', text: err.message }] };
        }
        throw err;
      }

      let text = `Filled ${results.length} form element(s) on pageId=${pageId}: ${results.join(', ')}.`;
      if (includeSnapshot) {
        const snap = await takeSnapshotInternal(pageId, false);
        text += `\n\n## Snapshot\n${snap.text}`;
      }
      return { content: [{ type: 'text', text }] };
    });
  }

  async function typeText(args = {}) {
    const pageId = args.pageId;
    const textVal = args.text;
    const submitKey = args.submitKey;

    return await cdp.enqueueTab(pageId, async () => {
      await cdp.assertBoundary(pageId, 'type_text');
      cdp.assertNoOpenDialog(pageId, 'type_text');
      await cdp.ensureAttached(pageId, 'type_text');

      if (overlay) {
        await overlay.moveToActiveElement(pageId);
      }

      const actionHandle = await groupManager.beginAiAction(pageId);
      let dialogOpenedErr = null;
      try {
        await cdp.sendCommand(
          pageId,
          'Input.insertText',
          { text: textVal },
          { toolName: 'type_text', raceWithDialog: true },
        );
        if (typeof submitKey === 'string' && submitKey.length > 0) {
          await dispatchSingleKey(pageId, submitKey, 'type_text');
          await new Promise((r) => setTimeout(r, 150));
        }
      } catch (err) {
        if (err instanceof DialogOpenedDuringActionError) {
          dialogOpenedErr = err;
        } else {
          throw err;
        }
      } finally {
        await groupManager.endAiAction(actionHandle);
      }

      if (dialogOpenedErr) {
        return { content: [{ type: 'text', text: dialogOpenedErr.message }] };
      }

      const opened = await groupManager.collectAdoptedTabs(actionHandle);
      let out = `Typed ${textVal.length} character(s) on pageId=${pageId}${
        submitKey ? ` and pressed "${submitKey}"` : ''
      }.`;
      out += formatOpenedPages(opened);
      return { content: [{ type: 'text', text: out }] };
    });
  }

  async function pressKey(args = {}) {
    const pageId = args.pageId;
    const key = args.key;
    const includeSnapshot = Boolean(args.includeSnapshot);

    return await cdp.enqueueTab(pageId, async () => {
      await cdp.assertBoundary(pageId, 'press_key');
      cdp.assertNoOpenDialog(pageId, 'press_key');
      await cdp.ensureAttached(pageId, 'press_key');

      if (overlay) {
        await overlay.moveToActiveElement(pageId);
      }

      const actionHandle = await groupManager.beginAiAction(pageId);
      let dialogOpenedErr = null;
      try {
        await dispatchSingleKey(pageId, key, 'press_key');
        await new Promise((r) => setTimeout(r, 150));
      } catch (err) {
        if (err instanceof DialogOpenedDuringActionError) {
          dialogOpenedErr = err;
        } else {
          throw err;
        }
      } finally {
        await groupManager.endAiAction(actionHandle);
      }

      if (dialogOpenedErr) {
        return { content: [{ type: 'text', text: dialogOpenedErr.message }] };
      }

      const opened = await groupManager.collectAdoptedTabs(actionHandle);
      let text = `Pressed key "${key}" on pageId=${pageId}.`;
      text += formatOpenedPages(opened);
      if (includeSnapshot) {
        const snap = await takeSnapshotInternal(pageId, false);
        text += `\n\n## Snapshot\n${snap.text}`;
      }
      return { content: [{ type: 'text', text }] };
    });
  }

  async function waitFor(args = {}) {
    const pageId = args.pageId;
    const targets = Array.isArray(args.text) ? args.text : [String(args.text)];
    const visibleOnly = Boolean(args.visible);
    const limitMs =
      args.timeout === undefined || args.timeout === 0
        ? 15_000
        : Math.min(Math.max(args.timeout, 100), 60_000);

    return await cdp.enqueueTab(pageId, async () => {
      await cdp.assertBoundary(pageId, 'wait_for');
      cdp.assertNoOpenDialog(pageId, 'wait_for');

      const deadline = Date.now() + limitMs;
      const checkExpr = `(() => {
        const targets = ${JSON.stringify(targets)};
        const visibleOnly = ${visibleOnly ? 'true' : 'false'};
        if (!visibleOnly) {
          const allText = (document.body ? document.body.textContent : document.documentElement?.textContent) || '';
          for (const t of targets) {
            if (allText.includes(t)) return t;
          }
          const els = document.querySelectorAll('[aria-label],[alt],[placeholder],[title]');
          for (const el of els) {
            for (const attr of ['aria-label', 'alt', 'placeholder', 'title']) {
              const v = el.getAttribute(attr);
              if (v) {
                for (const t of targets) {
                  if (v === t || v.includes(t)) return t;
                }
              }
            }
          }
          return null;
        }
        const inner = (document.body ? document.body.innerText : '') || '';
        for (const t of targets) {
          if (inner.includes(t)) return t;
        }
        return null;
      })()`;

      while (true) {
        cdp.assertNoOpenDialog(pageId, 'wait_for');
        const evalRes = await cdp.sendCommand(
          pageId,
          'Runtime.evaluate',
          { expression: checkExpr, returnByValue: true },
          { toolName: 'wait_for' },
        );
        const matched = evalRes?.result?.value;
        if (typeof matched === 'string' && matched.length > 0) {
          return {
            content: [
              {
                type: 'text',
                text: `Matched text "${matched}" on pageId=${pageId}${visibleOnly ? ' (visible)' : ''}.`,
              },
            ],
          };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Timed out after waiting ${limitMs}ms for text [${targets.map((t) => JSON.stringify(t)).join(', ')}] on pageId=${pageId}.`,
              },
            ],
          };
        }
        await new Promise((r) => setTimeout(r, Math.min(WAIT_FOR_POLL_MS, remaining)));
      }
    });
  }

  async function handleDialog(args = {}) {
    const pageId = args.pageId;
    const action = args.action;
    const promptText = args.promptText;

    return await cdp.enqueueTab(pageId, async () => {
      await cdp.handleJavaScriptDialog(pageId, {
        accept: action === 'accept',
        promptText,
      });
      if (overlay) {
        await overlay.sendHeartbeat(pageId).catch(() => {});
      }
      return {
        content: [
          {
            type: 'text',
            text: `Handled JavaScript dialog on pageId=${pageId} (action=${action}).`,
          },
        ],
      };
    });
  }

  return {
    handlers: {
      select_page: selectPage,
      close_page: closePage,
      navigate_page: navigatePage,
      hover,
      drag,
      fill,
      fill_form: fillForm,
      type_text: typeText,
      press_key: pressKey,
      wait_for: waitFor,
      handle_dialog: handleDialog,
    },
  };
}
