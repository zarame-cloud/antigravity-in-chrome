import { CdpSessionManager } from './cdp-session.mjs';
import { createDiagnosticsStore } from './diagnostics.mjs';
import { OverlayManager } from './overlay/overlay-manager.mjs';
import { createCoreTools } from './tools-core.mjs';
import { createExtraTools } from './tools-extra.mjs';

export const GROUP_TITLE = 'Antigravity in Chrome';
export const GROUP_COLOR = 'cyan';
export const NATIVE_HOST_NAME = 'com.antigravity.agy_in_chrome';
export const KEEP_ALIVE_INTERVAL_MS = 20_000;
export const OPENER_AUTO_UNGROUP_WINDOW_MS = 3_500;
export const WINDOW_DETACH_OWNERSHIP_GRACE_MS = 2_000;
export const PRE_DETACH_UNGROUP_WINDOW_MS = 500;
export const RECENT_TAB_RETENTION_MS = 10_000;
export const EXTERNALLY_CLOSED_RETENTION_MS = 30 * 60_000;
export const CREATE_REQUEST_RETENTION_MS = 5 * 60_000;
export const MAX_CREATE_REQUESTS = 50;
export const TOOL_HARD_CEILING_MS = 90_000;
export const MAX_EXT_RESPONSE_BYTES = 60 * 1024 * 1024;
export const STORAGE_KEY = 'agy_v2_sw_state';
export const OWNERSHIP_STORAGE_KEY = 'agy_v2_ownership_v1';
export const STOP_STATE_STORAGE_KEY = 'agy_v2_stop_state_v1';
export const EXTENSION_VERSION = '1.0.0';
export const USER_STOP_MESSAGE =
  'The user pressed Stop in the browser. Do not retry, and do not continue this task by other means ' +
  '(for example the built-in browser). Ask the user whether and how to continue. ' +
  "Only the user can resume, from the extension's popup.";
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 4_000, 4_000];
export const CONFLICT_RECONNECT_MS = 30_000;

function detectBrowserFallbackFromNavigator() {
  try {
    const nav = globalThis.navigator;
    if (!nav) {
      return { name: 'Unknown', exe: '' };
    }
    const brands = Array.isArray(nav.userAgentData?.brands) ? nav.userAgentData.brands : [];
    if (brands.some((b) => typeof b?.brand === 'string' && /Microsoft Edge/i.test(b.brand))) {
      return { name: 'Edge', exe: 'msedge.exe' };
    }
    const ua = typeof nav.userAgent === 'string' ? nav.userAgent : '';
    if (/\bEdg\//.test(ua)) {
      return { name: 'Edge', exe: 'msedge.exe' };
    }
  } catch {
    // Ignore navigator inspection errors.
  }
  return { name: 'Unknown', exe: '' };
}

export function formatExternallyClosedMessage(tabId) {
  return (
    `Tab pageId=${tabId} was closed outside of Antigravity in Chrome (most likely by the user). ` +
    'This may be intentional: the user may not want you to see or open that page. ' +
    'Do not reopen the tab or its URL, and do not open the same page another way. ' +
    'Ask the user why it was closed and whether and how to continue.'
  );
}

export function isHttpUrl(rawUrl) {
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

export function normalizeUrlForMatch(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function createServiceWorkerRuntime(options = {}) {
  const getChrome = options.getChrome ?? (() => globalThis.chrome);
  const chromeApi = getChrome();
  const TAB_GROUP_ID_NONE = chromeApi?.tabGroups?.TAB_GROUP_ID_NONE ?? -1;
  const WINDOW_ID_NONE = chromeApi?.windows?.WINDOW_ID_NONE ?? -1;
  const diagnostics = options.diagnostics ?? createDiagnosticsStore(getChrome);
  const windowDetachGraceMs = options.windowDetachGraceMs ?? WINDOW_DETACH_OWNERSHIP_GRACE_MS;
  const preDetachUngroupWindowMs = options.preDetachUngroupWindowMs ?? PRE_DETACH_UNGROUP_WINDOW_MS;
  const conflictReconnectMs = options.conflictReconnectMs ?? CONFLICT_RECONNECT_MS;

  let aiTabIds = new Set();
  let managedGroupIds = new Set();
  let managedGroupBootstrapped = false;
  let selectedPageId = null;
  let recentCreateRequests = new Map();
  let allNormalWindowsClosed = false;
  let lastActiveNormalWindowId = null;
  const activeAiOps = new Map();

  let stateLoadPromise = null;
  let opQueue = Promise.resolve();
  let persistQueue = Promise.resolve();
  let inFlightAiCreateCount = 0;
  let activitySinceStartup = false;

  const recentCreatedTabs = new Map();
  const recentAnyCreatedTabs = new Map();
  const inFlightCreateRequests = new Map();
  const pendingAdoptTabIds = new Set();
  const knownManagedGroupTabIds = new Set();
  const detachedTabGrace = new Map();
  const recentlyUngroupedTabs = new Map();

  let stoppedByUser = false;
  let stoppedAt = null;
  const stopWaiters = new Set();

  const closingByAiTabIds = new Set();
  const externallyClosedTabs = new Map();
  const pendingExternalCloseNotices = [];
  const inFlightTabCloseWaiters = new Map();

  let connectedBrowser = detectBrowserFallbackFromNavigator();
  let hostConflict = null;

  let nativePort = null;
  let nativeConnectInFlight = false;
  let nativeConnectGeneration = 0;
  const intentionalDisconnectPorts = new WeakSet();
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let keepAliveTimer = null;
  let disposed = false;

  function enqueueSwOp(fn) {
    const run = opQueue.then(fn, fn);
    opQueue = run.catch(() => {});
    return run;
  }

  function pruneRecentCreateRequests() {
    const now = Date.now();
    for (const [reqId, rec] of recentCreateRequests.entries()) {
      if (!rec || typeof rec.createdAt !== 'number' || now - rec.createdAt > CREATE_REQUEST_RETENTION_MS) {
        recentCreateRequests.delete(reqId);
      }
    }
    while (recentCreateRequests.size > MAX_CREATE_REQUESTS) {
      const oldestKey = recentCreateRequests.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      recentCreateRequests.delete(oldestKey);
    }
  }

  function pruneRecentCreatedTabs() {
    const now = Date.now();
    for (const [id, rec] of recentCreatedTabs.entries()) {
      if (now - rec.createdAt > RECENT_TAB_RETENTION_MS) {
        recentCreatedTabs.delete(id);
      }
    }
    for (const [id, rec] of recentAnyCreatedTabs.entries()) {
      if (now - rec.createdAt > RECENT_TAB_RETENTION_MS) {
        recentAnyCreatedTabs.delete(id);
      }
    }
    for (const [id, rec] of recentlyUngroupedTabs.entries()) {
      if (now - rec.leftAt > RECENT_TAB_RETENTION_MS) {
        recentlyUngroupedTabs.delete(id);
      }
    }
    for (const [id, rec] of externallyClosedTabs.entries()) {
      if (now - rec.closedAt > EXTERNALLY_CLOSED_RETENTION_MS) {
        externallyClosedTabs.delete(id);
      }
    }
  }

  function isExternallyClosedTab(tabId) {
    const rec = externallyClosedTabs.get(tabId);
    if (!rec) {
      return false;
    }
    if (Date.now() - rec.closedAt > EXTERNALLY_CLOSED_RETENTION_MS) {
      externallyClosedTabs.delete(tabId);
      return false;
    }
    return true;
  }

  function removePendingExternalCloseNotice(tabId) {
    const idx = pendingExternalCloseNotices.indexOf(tabId);
    if (idx !== -1) {
      pendingExternalCloseNotices.splice(idx, 1);
    }
  }

  function prependExternalCloseNotices(result, alreadyReportedTabId = null) {
    if (alreadyReportedTabId !== null) {
      removePendingExternalCloseNotice(alreadyReportedTabId);
    }
    if (pendingExternalCloseNotices.length === 0) {
      return result;
    }
    const ids = pendingExternalCloseNotices.splice(0, pendingExternalCloseNotices.length);
    const notices = ids.map((id) => formatExternallyClosedMessage(id)).join('\n\n');
    const out = result && typeof result === 'object' ? { ...result } : { content: [] };
    const content = Array.isArray(out.content) ? [...out.content] : [];
    const firstTextIdx = content.findIndex((c) => c && c.type === 'text' && typeof c.text === 'string');
    if (firstTextIdx >= 0) {
      content[firstTextIdx] = {
        ...content[firstTextIdx],
        text: `${notices}\n\n${content[firstTextIdx].text}`,
      };
    } else {
      content.unshift({ type: 'text', text: notices });
    }
    out.content = content;
    return out;
  }

  function isOwnershipProtected(tabId) {
    return pendingAdoptTabIds.has(tabId) || detachedTabGrace.has(tabId);
  }

  function clearDetachedGrace(tabId) {
    const existing = detachedTabGrace.get(tabId);
    if (existing?.timer) {
      clearTimeout(existing.timer);
    }
    detachedTabGrace.delete(tabId);
  }

  function clearAllDetachedGrace() {
    for (const rec of detachedTabGrace.values()) {
      if (rec?.timer) {
        clearTimeout(rec.timer);
      }
    }
    detachedTabGrace.clear();
  }

  async function finalizeDetachedGrace(tabId) {
    const rec = detachedTabGrace.get(tabId);
    if (!rec) {
      return;
    }
    clearDetachedGrace(tabId);
    if (disposed) {
      return;
    }
    await ensureStateLoaded();
    if (pendingAdoptTabIds.has(tabId)) {
      return;
    }
    let inGroup = await isTabInAgyGroup(tabId);
    if (!inGroup && rec.wasInManagedGroup) {
      try {
        const tab = await chromeApi.tabs.get(tabId);
        if (tab && tab.groupId !== TAB_GROUP_ID_NONE) {
          inGroup = await tryAdoptMovedGroupForDetachedTab(tabId, tab.groupId, tab.windowId, rec);
        }
      } catch {
        // Tab no longer exists.
      }
    }
    if (inGroup) {
      knownManagedGroupTabIds.add(tabId);
      if (rec.wasAiOwned) {
        aiTabIds.add(tabId);
      }
      await persistState();
      return;
    }
    knownManagedGroupTabIds.delete(tabId);
    if (aiTabIds.delete(tabId)) {
      await persistState();
    }
    if (cdp.isAttached(tabId)) {
      await cdp.forceDetach(tabId, 'tab_detached_grace_expired');
    }
  }

  function scheduleDetachedGrace(tabId, { wasAiOwned, wasInManagedGroup, oldWindowId = null }) {
    clearDetachedGrace(tabId);
    const timer = setTimeout(() => {
      void finalizeDetachedGrace(tabId).catch(() => {});
    }, windowDetachGraceMs);
    detachedTabGrace.set(tabId, {
      wasAiOwned: Boolean(wasAiOwned),
      wasInManagedGroup: Boolean(wasInManagedGroup),
      oldWindowId,
      detachedAt: Date.now(),
      timer,
    });
  }

  async function tryAdoptMovedGroupForDetachedTab(tabId, groupId, windowId, graceOverride = null) {
    const grace = graceOverride ?? detachedTabGrace.get(tabId);
    if (!grace || !grace.wasInManagedGroup) {
      return false;
    }
    if (typeof groupId !== 'number' || groupId <= 0 || groupId === TAB_GROUP_ID_NONE) {
      return false;
    }
    if (!(await isNormalWindow(windowId))) {
      return false;
    }
    let grp = null;
    try {
      if (typeof chromeApi.tabGroups.get === 'function') {
        grp = await chromeApi.tabGroups.get(groupId);
      } else {
        const matched = await chromeApi.tabGroups.query({ windowId, title: GROUP_TITLE });
        grp = matched.find((g) => g && g.id === groupId) ?? null;
      }
    } catch {
      grp = null;
    }
    if (!grp || grp.title !== GROUP_TITLE) {
      return false;
    }
    managedGroupIds.add(groupId);
    return true;
  }

  async function getNormalWindowStateMap() {
    try {
      const windows = await chromeApi.windows.getAll({ windowTypes: ['normal'] });
      const map = new Map();
      for (const w of windows) {
        if (typeof w?.id === 'number') {
          map.set(w.id, typeof w.state === 'string' ? w.state : 'normal');
        }
      }
      return map;
    } catch {
      return new Map();
    }
  }

  async function getNormalWindowIdSet() {
    try {
      const windows = await chromeApi.windows.getAll({ windowTypes: ['normal'] });
      return new Set(windows.map((w) => w.id).filter((id) => typeof id === 'number'));
    } catch {
      return new Set();
    }
  }

  function persistState() {
    const run = persistQueue.then(async () => {
      pruneRecentCreateRequests();
      try {
        await Promise.allSettled([
          chromeApi.storage.local.set({
            [OWNERSHIP_STORAGE_KEY]: {
              aiTabIds: [...aiTabIds],
              managedGroupIds: [...managedGroupIds],
              selectedPageId,
            },
          }),
          chromeApi.storage.local.set({
            [STOP_STATE_STORAGE_KEY]: {
              stopped: stoppedByUser,
              stoppedAt,
            },
          }),
          chromeApi.storage.session.set({
            [STORAGE_KEY]: {
              recentCreateRequests: [...recentCreateRequests.entries()],
              allNormalWindowsClosed,
              lastActiveNormalWindowId,
            },
          }),
        ]);
      } catch {
        // Ignore transient storage errors.
      }
    });
    persistQueue = run.catch(() => {});
    return run;
  }

  async function ensureStateLoaded() {
    if (stateLoadPromise) {
      return stateLoadPromise;
    }
    stateLoadPromise = (async () => {
      try {
        const [localData, stopData, sessionData] = await Promise.all([
          chromeApi.storage.local.get(OWNERSHIP_STORAGE_KEY).catch(() => ({})),
          chromeApi.storage.local.get(STOP_STATE_STORAGE_KEY).catch(() => ({})),
          chromeApi.storage.session.get(STORAGE_KEY).catch(() => ({})),
        ]);

        const savedStop = stopData?.[STOP_STATE_STORAGE_KEY];
        if (savedStop && typeof savedStop === 'object' && savedStop.stopped === true) {
          stoppedByUser = true;
          stoppedAt = typeof savedStop.stoppedAt === 'number' ? savedStop.stoppedAt : Date.now();
        }

        const savedOwn = localData?.[OWNERSHIP_STORAGE_KEY];
        if (savedOwn && typeof savedOwn === 'object') {
          if (Array.isArray(savedOwn.aiTabIds)) {
            aiTabIds = new Set(savedOwn.aiTabIds.filter((id) => Number.isInteger(id) && id > 0));
          }
          if (Array.isArray(savedOwn.managedGroupIds)) {
            managedGroupIds = new Set(savedOwn.managedGroupIds.filter((id) => Number.isInteger(id) && id > 0));
            if (managedGroupIds.size > 0) {
              managedGroupBootstrapped = true;
            }
          }
          if (Number.isInteger(savedOwn.selectedPageId) && savedOwn.selectedPageId > 0) {
            selectedPageId = savedOwn.selectedPageId;
          }
        }

        const saved = sessionData?.[STORAGE_KEY];
        if (saved && typeof saved === 'object') {
          if (Array.isArray(saved.recentCreateRequests)) {
            recentCreateRequests = new Map(
              saved.recentCreateRequests.filter(
                (entry) =>
                  Array.isArray(entry) &&
                  typeof entry[0] === 'string' &&
                  entry[1] &&
                  typeof entry[1] === 'object' &&
                  Number.isInteger(entry[1].tabId) &&
                  typeof entry[1].createdAt === 'number',
              ),
            );
            pruneRecentCreateRequests();
          }
          if (saved.allNormalWindowsClosed === true) {
            allNormalWindowsClosed = true;
          }
          if (Number.isInteger(saved.lastActiveNormalWindowId) && saved.lastActiveNormalWindowId > 0) {
            lastActiveNormalWindowId = saved.lastActiveNormalWindowId;
          }
        }

        // Validate loaded ownership against live Chrome tabs & groups so stale IDs from prior runs are dropped.
        const [existingGroups, normalWinIds, allTabs] = await Promise.all([
          chromeApi.tabGroups.query({ title: GROUP_TITLE }).catch(() => []),
          getNormalWindowIdSet(),
          chromeApi.tabs.query({}).catch(() => []),
        ]);
        const liveAgyGroups = existingGroups.filter(
          (g) => g && g.title === GROUP_TITLE && normalWinIds.has(g.windowId),
        );
        const liveAgyGroupIdSet = new Set(liveAgyGroups.map((g) => g.id));

        let changed = false;
        if (!managedGroupBootstrapped) {
          managedGroupBootstrapped = true;
          for (const g of liveAgyGroups) {
            managedGroupIds.add(g.id);
            changed = true;
          }
        } else {
          for (const gid of [...managedGroupIds]) {
            if (!liveAgyGroupIdSet.has(gid)) {
              managedGroupIds.delete(gid);
              changed = true;
            }
          }
          if (managedGroupIds.size === 0 && liveAgyGroups.length > 0) {
            for (const g of liveAgyGroups) {
              managedGroupIds.add(g.id);
              changed = true;
            }
          }
        }

        const liveTabsInManagedGroups = new Set(
          allTabs
            .filter((t) => typeof t?.id === 'number' && managedGroupIds.has(t.groupId))
            .map((t) => t.id),
        );
        for (const tid of liveTabsInManagedGroups) {
          knownManagedGroupTabIds.add(tid);
        }
        for (const tid of [...aiTabIds]) {
          if (!liveTabsInManagedGroups.has(tid) && !isOwnershipProtected(tid)) {
            aiTabIds.delete(tid);
            changed = true;
          }
        }
        if (
          selectedPageId !== null &&
          !liveTabsInManagedGroups.has(selectedPageId) &&
          !isOwnershipProtected(selectedPageId)
        ) {
          selectedPageId = null;
          changed = true;
        }
        if (changed) {
          await persistState();
        }
      } catch {
        // Continue with clean state if storage read fails.
      }
    })();
    return stateLoadPromise;
  }

  async function recordActiveNormalWindow(windowId) {
    if (typeof windowId !== 'number' || windowId <= 0 || windowId === WINDOW_ID_NONE) {
      return;
    }
    try {
      const win = await chromeApi.windows.get(windowId);
      if (win && win.type === 'normal' && win.state !== 'minimized') {
        await ensureStateLoaded();
        if (lastActiveNormalWindowId !== win.id) {
          lastActiveNormalWindowId = win.id;
          await persistState();
        }
      }
    } catch {
      // Ignore transient window lookup errors.
    }
  }

  async function isNormalWindow(windowId) {
    if (typeof windowId !== 'number' || windowId < 0) {
      return false;
    }
    try {
      const win = await chromeApi.windows.get(windowId);
      return win?.type === 'normal';
    } catch {
      return false;
    }
  }

  async function getNormalAgyGroups(windowId) {
    await ensureStateLoaded();
    if (managedGroupIds.size === 0) {
      return [];
    }
    const queryInfo = { title: GROUP_TITLE };
    if (typeof windowId === 'number' && windowId > 0) {
      queryInfo.windowId = windowId;
    }
    try {
      const [groups, normalWindowIds] = await Promise.all([
        chromeApi.tabGroups.query(queryInfo),
        getNormalWindowIdSet(),
      ]);
      return groups.filter(
        (g) => g.title === GROUP_TITLE && normalWindowIds.has(g.windowId) && managedGroupIds.has(g.id),
      );
    } catch {
      return [];
    }
  }

  async function getNormalAgyGroupIds(windowId) {
    const groups = await getNormalAgyGroups(windowId);
    return new Set(groups.map((g) => g.id));
  }

  async function isTabInAgyGroup(tabId) {
    if (typeof tabId !== 'number' || tabId < 0) {
      return false;
    }
    try {
      const tab = await chromeApi.tabs.get(tabId);
      if (!tab || tab.groupId === TAB_GROUP_ID_NONE) {
        return false;
      }
      const agyGroupIds = await getNormalAgyGroupIds(tab.windowId);
      return agyGroupIds.has(tab.groupId);
    } catch {
      return false;
    }
  }

  async function resolveTargetNormalWindowId() {
    await ensureStateLoaded();
    let allNormal = [];
    try {
      allNormal = await chromeApi.windows.getAll({ windowTypes: ['normal'] });
    } catch {
      allNormal = [];
    }
    const validNormal = allNormal.filter((w) => typeof w?.id === 'number' && w.id > 0);
    if (validNormal.length === 0) {
      return null;
    }

    const nonMinimized = validNormal.filter((w) => w.state !== 'minimized');
    const nonMinimizedIds = new Set(nonMinimized.map((w) => w.id));

    const currentlyFocused = nonMinimized.find((w) => w.focused === true);
    if (currentlyFocused) {
      lastActiveNormalWindowId = currentlyFocused.id;
      return currentlyFocused.id;
    }

    if (lastActiveNormalWindowId !== null && nonMinimizedIds.has(lastActiveNormalWindowId)) {
      return lastActiveNormalWindowId;
    }

    try {
      const focused = await chromeApi.windows.getLastFocused({ windowTypes: ['normal'] });
      if (focused && typeof focused.id === 'number' && nonMinimizedIds.has(focused.id)) {
        lastActiveNormalWindowId = focused.id;
        return focused.id;
      }
    } catch {
      // Continue to next fallback.
    }

    const agyGroups = await getNormalAgyGroups();
    const groupNonMin = agyGroups.find((g) => nonMinimizedIds.has(g.windowId));
    if (groupNonMin) {
      return groupNonMin.windowId;
    }

    if (nonMinimized.length > 0) {
      return nonMinimized[0].id;
    }

    const allIds = new Set(validNormal.map((w) => w.id));
    if (lastActiveNormalWindowId !== null && allIds.has(lastActiveNormalWindowId)) {
      return lastActiveNormalWindowId;
    }
    try {
      const focused = await chromeApi.windows.getLastFocused({ windowTypes: ['normal'] });
      if (focused && typeof focused.id === 'number' && allIds.has(focused.id)) {
        return focused.id;
      }
    } catch {
      // Fall through to first normal window.
    }
    return validNormal[0].id;
  }

  async function ensureTabInAgyGroup(tabId, windowId) {
    const existing = await getNormalAgyGroups(windowId);
    if (existing.length > 0) {
      const groupId = existing[0].id;
      managedGroupIds.add(groupId);
      await chromeApi.tabs.group({ tabIds: tabId, groupId });
      if (existing[0].color !== GROUP_COLOR || existing[0].title !== GROUP_TITLE) {
        await chromeApi.tabGroups
          .update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR })
          .catch(() => {});
      }
      await persistState();
      return groupId;
    }
    const groupId = await chromeApi.tabs.group({
      tabIds: tabId,
      createProperties: { windowId },
    });
    managedGroupIds.add(groupId);
    await persistState();
    await chromeApi.tabGroups.update(groupId, {
      title: GROUP_TITLE,
      color: GROUP_COLOR,
    });
    return groupId;
  }

  async function waitForTabComplete(tabId, timeoutMs) {
    const clampedTimeout =
      timeoutMs === 0
        ? 15_000
        : Math.min(Math.max(Number(timeoutMs) || 15_000, 1_000), 60_000);
    try {
      const current = await chromeApi.tabs.get(tabId);
      if (current?.status === 'complete' && isHttpUrl(current.url)) {
        return current;
      }
    } catch {
      return null;
    }

    return await new Promise((resolve) => {
      let settled = false;
      let timer = null;

      const finish = async () => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
        }
        chromeApi.tabs.onUpdated.removeListener(onUpdated);
        chromeApi.tabs.onRemoved.removeListener(onRemoved);
        try {
          resolve(await chromeApi.tabs.get(tabId));
        } catch {
          resolve(null);
        }
      };

      const onUpdated = (updatedId, changeInfo, tab) => {
        if (updatedId !== tabId) {
          return;
        }
        if (changeInfo.status === 'complete' && isHttpUrl(tab?.url)) {
          void finish();
        }
      };

      const onRemoved = (removedId) => {
        if (removedId === tabId) {
          void finish();
        }
      };

      chromeApi.tabs.onUpdated.addListener(onUpdated);
      chromeApi.tabs.onRemoved.addListener(onRemoved);
      timer = setTimeout(() => {
        void finish();
      }, clampedTimeout);
    });
  }

  function getActiveAiOpForOpener(openerTabId) {
    if (typeof openerTabId !== 'number') {
      return null;
    }
    const op = activeAiOps.get(openerTabId);
    if (!op) {
      return null;
    }
    if (Date.now() > op.expiresAt) {
      activeAiOps.delete(openerTabId);
      return null;
    }
    return op;
  }

  function findMatchingUrlOp(windowId, rawUrl) {
    const normalized = normalizeUrlForMatch(rawUrl);
    if (!normalized || typeof windowId !== 'number') {
      return null;
    }
    const now = Date.now();
    for (const [openerId, op] of activeAiOps.entries()) {
      if (now > op.expiresAt) {
        activeAiOps.delete(openerId);
        continue;
      }
      if (op.windowId === windowId && op.expectedUrl && op.expectedUrl === normalized) {
        return op;
      }
    }
    return null;
  }

  function adoptTabForOp(tab, op) {
    if (!tab || typeof tab.id !== 'number' || !op) {
      return Promise.resolve(false);
    }
    if (op.adoptionPromises?.has(tab.id)) {
      return op.adoptionPromises.get(tab.id);
    }
    if (op.adoptedTabIds.has(tab.id)) {
      return Promise.resolve(true);
    }

    const tabId = tab.id;
    const windowId = tab.windowId;
    pendingAdoptTabIds.add(tabId);
    inFlightAiCreateCount += 1;

    const work = (async () => {
      try {
        if (!(await isNormalWindow(windowId))) {
          return false;
        }

        let grouped = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            await ensureTabInAgyGroup(tabId, windowId);
            grouped = true;
            break;
          } catch (err) {
            diagnostics.record('adopt_group_retry', {
              tabId,
              attempt: attempt + 1,
              error: err instanceof Error ? err.message : String(err),
            });
            await new Promise((r) => setTimeout(r, 100));
          }
        }
        if (!grouped) {
          return false;
        }

        aiTabIds.add(tabId);
        knownManagedGroupTabIds.add(tabId);
        op.adoptedTabIds.add(tabId);
        await persistState();

        // Restore user's previously active foreground tab if the newly opened tab stole focus.
        if (Number.isInteger(op.prevActiveTabId) && op.prevActiveTabId > 0 && op.prevActiveTabId !== tabId) {
          let adoptedIsActive = Boolean(tab.active);
          if (!adoptedIsActive) {
            try {
              const fresh = await chromeApi.tabs.get(tabId);
              adoptedIsActive = Boolean(fresh?.active);
            } catch {
              adoptedIsActive = false;
            }
          }
          if (adoptedIsActive && typeof chromeApi.tabs.update === 'function') {
            await chromeApi.tabs.update(op.prevActiveTabId, { active: true }).catch(() => {});
          }
        }
        return true;
      } finally {
        pendingAdoptTabIds.delete(tabId);
        inFlightAiCreateCount -= 1;
      }
    })();

    if (op.adoptionPromises) {
      op.adoptionPromises.set(tabId, work);
    }
    return work;
  }

  async function checkTabBoundary(tabId, { toolName = '', requireAiOwned = false, allowNonHttp = false } = {}) {
    await ensureStateLoaded();
    if (stoppedByUser) {
      return { ok: false, code: 'USER_STOPPED', reason: USER_STOP_MESSAGE };
    }
    if (!Number.isInteger(tabId) || tabId <= 0) {
      return { ok: false, code: 'INVALID_TAB_ID', reason: `Invalid pageId=${String(tabId)}.` };
    }

    let tab = null;
    try {
      tab = await chromeApi.tabs.get(tabId);
    } catch {
      tab = null;
    }
    if (!tab) {
      if (aiTabIds.delete(tabId)) {
        await persistState();
      }
      if (isExternallyClosedTab(tabId)) {
        removePendingExternalCloseNotice(tabId);
        return {
          ok: false,
          code: 'TAB_CLOSED_EXTERNALLY',
          reason: formatExternallyClosedMessage(tabId),
        };
      }
      return {
        ok: false,
        code: 'TAB_NOT_FOUND',
        reason: `Access denied for pageId=${tabId}: tab does not exist. Call list_pages to see permitted tabs.`,
      };
    }

    let win = null;
    try {
      win = await chromeApi.windows.get(tab.windowId);
    } catch {
      win = null;
    }
    if (!win || win.type !== 'normal') {
      if (aiTabIds.delete(tabId)) {
        await persistState();
      }
      return {
        ok: false,
        code: 'NON_NORMAL_WINDOW',
        reason: `Access denied for pageId=${tabId}: only tabs inside a normal Chrome window are permitted.`,
      };
    }

    let inGroup = false;
    if (tab.groupId !== TAB_GROUP_ID_NONE) {
      const agyGroups = await getNormalAgyGroups(tab.windowId);
      inGroup = agyGroups.some((g) => g.id === tab.groupId);
    }
    if (!inGroup) {
      if (!isOwnershipProtected(tabId)) {
        knownManagedGroupTabIds.delete(tabId);
        if (aiTabIds.delete(tabId)) {
          await persistState();
        }
      }
      return {
        ok: false,
        code: 'OUTSIDE_GROUP',
        reason: `Access denied for pageId=${tabId}: tab is not in the "${GROUP_TITLE}" group. Call list_pages or open a tab with new_page.`,
      };
    }

    const effectiveUrl = tab.url || tab.pendingUrl || '';
    if (!allowNonHttp && !isHttpUrl(effectiveUrl)) {
      return {
        ok: false,
        code: 'DISALLOWED_URL',
        reason: `Access denied for pageId=${tabId}: only http/https pages are permitted (current URL: "${effectiveUrl}").`,
      };
    }

    const isAiOwned = aiTabIds.has(tabId);
    if (requireAiOwned && !isAiOwned) {
      let reason = `Tool "${toolName}" is not allowed on user-shared tab pageId=${tabId}.`;
      if (toolName === 'close_page') {
        reason = 'This tab was shared by the user and cannot be closed by AI. Ask the user to close it if needed.';
      } else if (toolName === 'navigate_page') {
        reason = 'Navigation on user-shared tabs is blocked to protect unsaved state. Open a different URL with new_page instead.';
      } else if (toolName === 'evaluate_script') {
        reason = 'Script evaluation on user-shared tabs is blocked for security.';
      }
      return {
        ok: false,
        code: 'USER_SHARED_RESTRICTED',
        reason,
      };
    }

    return {
      ok: true,
      tab,
      windowState: typeof win.state === 'string' ? win.state : 'normal',
      isAiOwned,
    };
  }

  let coreTools = null;

  async function triggerUserStop(tabId = null) {
    // Flip flag synchronously before any await so in-flight tool loops (e.g. wait_for)
    // can NEVER slip through checkTabBoundary and re-attach after detachAll.
    stoppedByUser = true;
    stoppedAt = Date.now();
    for (const notify of [...stopWaiters]) {
      notify();
    }
    stopWaiters.clear();
    diagnostics.record('user_stop_triggered', { tabId });
    await ensureStateLoaded();
    stoppedByUser = true;
    const persistPromise = persistState();
    await Promise.allSettled([cdp.detachAll('user_stop'), persistPromise]);
    return { ok: true, stoppedByUser: true };
  }

  async function resumeFromUserStop() {
    await ensureStateLoaded();
    stoppedByUser = false;
    stoppedAt = null;
    diagnostics.record('user_stop_resumed', {});
    await persistState();
    return { ok: true, stoppedByUser: false };
  }

  const cdp = new CdpSessionManager({
    getChrome,
    boundaryCheck: checkTabBoundary,
    diagnostics,
    onTabNavigated: (tabId) => {
      coreTools?.invalidateTabSnapshot(tabId);
    },
    onStopRequested: (tabId) => {
      void triggerUserStop(tabId).catch(() => {});
    },
  });

  const overlay =
    options.overlay !== undefined
      ? options.overlay
      : new OverlayManager({
          cdp,
          getChrome,
          diagnostics,
          moveDurationMs: options.overlayMoveDurationMs,
          heartbeatIntervalMs: options.overlayHeartbeatIntervalMs,
          frameFadeMs: options.overlayFrameFadeMs,
        });
  if (overlay) {
    cdp.setOverlayHooks(overlay);
  }

  async function ungroupAllAgyGroups() {
    await ensureStateLoaded();
    const groups = await chromeApi.tabGroups.query({ title: GROUP_TITLE }).catch(() => []);
    const groupIdSet = new Set(groups.filter((g) => g.title === GROUP_TITLE).map((g) => g.id));
    let ungroupedCount = 0;
    if (groupIdSet.size > 0) {
      const allTabs = await chromeApi.tabs.query({});
      const tabIds = allTabs
        .filter((t) => groupIdSet.has(t.groupId) && typeof t.id === 'number')
        .map((t) => t.id);
      if (tabIds.length > 0) {
        await Promise.allSettled(tabIds.map((id) => cdp.forceDetach(id, 'startup_ungroup')));
        await chromeApi.tabs.ungroup(tabIds);
        ungroupedCount = tabIds.length;
      }
    }
    clearAllDetachedGrace();
    recentlyUngroupedTabs.clear();
    knownManagedGroupTabIds.clear();
    aiTabIds.clear();
    managedGroupIds.clear();
    selectedPageId = null;
    recentCreateRequests.clear();
    activeAiOps.clear();
    await persistState();
    return { ok: true, ungroupedCount };
  }

  function scheduleStartupUngroup() {
    activitySinceStartup = false;
    void enqueueSwOp(() => ungroupAllAgyGroups()).catch(() => {});
    setTimeout(() => {
      if (!activitySinceStartup && !disposed) {
        void enqueueSwOp(() => ungroupAllAgyGroups()).catch(() => {});
      }
    }, 1_500);
    setTimeout(() => {
      if (!activitySinceStartup && !disposed) {
        void enqueueSwOp(() => ungroupAllAgyGroups()).catch(() => {});
      }
    }, 4_000);
  }

  const groupManager = {
    getConnectedBrowser() {
      return { ...connectedBrowser };
    },

    getSelectedPageId() {
      return selectedPageId;
    },

    async setSelectedPageId(tabId) {
      await ensureStateLoaded();
      selectedPageId = tabId;
      await persistState();
    },

    async closeAiTab(tabId) {
      await ensureStateLoaded();
      clearDetachedGrace(tabId);
      recentlyUngroupedTabs.delete(tabId);
      knownManagedGroupTabIds.delete(tabId);
      aiTabIds.delete(tabId);
      if (selectedPageId === tabId) {
        selectedPageId = null;
      }
      activeAiOps.delete(tabId);
      await persistState();
      closingByAiTabIds.add(tabId);
      try {
        await chromeApi.tabs.remove(tabId);
      } catch (err) {
        closingByAiTabIds.delete(tabId);
        throw err;
      }
    },

    async registerManagedGroup(groupId, tabId = null) {
      await ensureStateLoaded();
      if (Number.isInteger(groupId) && groupId > 0) {
        managedGroupIds.add(groupId);
        if (Number.isInteger(tabId) && tabId > 0) {
          knownManagedGroupTabIds.add(tabId);
        }
        await persistState();
      }
    },

    async getGroupState() {
      await ensureStateLoaded();
      const [groups, windowStateMap] = await Promise.all([
        getNormalAgyGroups(),
        getNormalWindowStateMap(),
      ]);
      const groupIdSet = new Set(groups.map((g) => g.id));
      const liveTabIdSet = new Set();
      const tabs = [];

      if (groupIdSet.size > 0) {
        const allTabs = await chromeApi.tabs.query({});
        for (const tab of allTabs) {
          if (!groupIdSet.has(tab.groupId) || typeof tab.id !== 'number') {
            continue;
          }
          liveTabIdSet.add(tab.id);
          knownManagedGroupTabIds.add(tab.id);
          tabs.push({
            tabId: tab.id,
            windowId: tab.windowId,
            windowState: windowStateMap.get(tab.windowId) ?? 'normal',
            groupId: tab.groupId,
            url: tab.url || tab.pendingUrl || '',
            title: tab.title || '',
            active: Boolean(tab.active),
            isAiOwned: aiTabIds.has(tab.id),
          });
        }
      }

      let pruned = false;
      if (inFlightAiCreateCount === 0) {
        for (const id of [...knownManagedGroupTabIds]) {
          if (!liveTabIdSet.has(id) && !isOwnershipProtected(id)) {
            knownManagedGroupTabIds.delete(id);
          }
        }
        for (const id of [...aiTabIds]) {
          if (!liveTabIdSet.has(id) && !isOwnershipProtected(id)) {
            aiTabIds.delete(id);
            pruned = true;
          }
        }
        if (detachedTabGrace.size === 0 && pendingAdoptTabIds.size === 0) {
          for (const gid of [...managedGroupIds]) {
            if (!groupIdSet.has(gid)) {
              managedGroupIds.delete(gid);
              pruned = true;
            }
          }
        }
        if (
          selectedPageId !== null &&
          !liveTabIdSet.has(selectedPageId) &&
          !isOwnershipProtected(selectedPageId)
        ) {
          selectedPageId = null;
          pruned = true;
        }
      }
      if (pruned) {
        await persistState();
      }

      return { ok: true, groups, tabs };
    },

    async createAiTab({ url, background = true, timeoutMs, requestId = '' }) {
      if (!isHttpUrl(url)) {
        return { ok: false, error: 'new_page rejected: URL must use http or https.' };
      }
      const cleanReqId = typeof requestId === 'string' ? requestId.trim() : '';
      if (cleanReqId && inFlightCreateRequests.has(cleanReqId)) {
        return await inFlightCreateRequests.get(cleanReqId);
      }

      const work = enqueueSwOp(async () => {
        await ensureStateLoaded();
        pruneRecentCreateRequests();

        if (cleanReqId && recentCreateRequests.has(cleanReqId)) {
          const cached = recentCreateRequests.get(cleanReqId);
          let existingTab = null;
          if (cached && Number.isInteger(cached.tabId)) {
            try {
              existingTab = await chromeApi.tabs.get(cached.tabId);
            } catch {
              existingTab = null;
            }
          }
          if (existingTab) {
            aiTabIds.add(existingTab.id);
            const groupId = await ensureTabInAgyGroup(existingTab.id, existingTab.windowId).catch(
              () => cached.groupId,
            );
            await persistState();
            return {
              ok: true,
              tabId: existingTab.id,
              windowId: existingTab.windowId,
              groupId,
              url: existingTab.url || existingTab.pendingUrl || cached.url,
              title: existingTab.title || cached.title || '',
              status: existingTab.status || 'complete',
              deduplicated: true,
            };
          }
          recentCreateRequests.delete(cleanReqId);
        }

        const windowId = await resolveTargetNormalWindowId();
        if (windowId === null) {
          return { ok: false, error: 'No normal Chrome window is available.' };
        }

        activitySinceStartup = true;
        inFlightAiCreateCount += 1;
        let tabId = null;
        try {
          const createdTab = await chromeApi.tabs.create({
            windowId,
            url,
            active: !background,
          });
          tabId = createdTab.id;
          aiTabIds.add(tabId);
          await persistState();

          const groupId = await ensureTabInAgyGroup(tabId, windowId);
          knownManagedGroupTabIds.add(tabId);
          if (cleanReqId) {
            recentCreateRequests.set(cleanReqId, {
              tabId,
              windowId,
              groupId,
              url,
              title: '',
              status: 'loading',
              createdAt: Date.now(),
            });
            await persistState();
          }

          const finalTab = await waitForTabComplete(tabId, timeoutMs);
          if (!finalTab) {
            aiTabIds.delete(tabId);
            if (cleanReqId) {
              recentCreateRequests.delete(cleanReqId);
            }
            await persistState();
            return { ok: false, error: 'Newly created tab closed before initialization completed.' };
          }

          const finalUrl = finalTab.url || finalTab.pendingUrl || url;
          const finalTitle = finalTab.title || '';
          const finalStatus = finalTab.status || 'loading';
          if (cleanReqId) {
            recentCreateRequests.set(cleanReqId, {
              tabId,
              windowId: finalTab.windowId,
              groupId,
              url: finalUrl,
              title: finalTitle,
              status: finalStatus,
              createdAt: Date.now(),
            });
            await persistState();
          }

          return {
            ok: true,
            tabId,
            windowId: finalTab.windowId,
            groupId,
            url: finalUrl,
            title: finalTitle,
            status: finalStatus,
          };
        } catch (err) {
          if (typeof tabId === 'number') {
            aiTabIds.delete(tabId);
            if (cleanReqId) {
              recentCreateRequests.delete(cleanReqId);
            }
            await persistState();
          }
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        } finally {
          inFlightAiCreateCount -= 1;
        }
      });

      if (cleanReqId) {
        inFlightCreateRequests.set(cleanReqId, work);
      }
      try {
        return await work;
      } finally {
        if (cleanReqId) {
          inFlightCreateRequests.delete(cleanReqId);
        }
      }
    },

    async beginAiAction(tabId, actionOptions = {}) {
      await ensureStateLoaded();
      const opts =
        typeof actionOptions === 'number'
          ? { ttlMs: actionOptions }
          : actionOptions && typeof actionOptions === 'object'
            ? actionOptions
            : {};
      const ttlMs = opts.ttlMs ?? 20_000;
      let windowId = opts.windowId ?? null;
      let prevActiveTabId = opts.prevActiveTabId ?? null;
      const existingTabIds = new Set();

      if (windowId === null) {
        try {
          const tab = await chromeApi.tabs.get(tabId);
          windowId = tab?.windowId ?? null;
        } catch {
          windowId = null;
        }
      }
      if (typeof windowId === 'number') {
        try {
          const winTabs = await chromeApi.tabs.query({ windowId });
          for (const t of winTabs) {
            if (typeof t?.id === 'number') {
              existingTabIds.add(t.id);
            }
          }
          if (prevActiveTabId === null) {
            const active = winTabs.find((t) => t.active === true);
            prevActiveTabId = active?.id ?? null;
          }
        } catch {
          if (prevActiveTabId === null) {
            prevActiveTabId = null;
          }
        }
      }

      const handle = {
        tabId,
        windowId,
        prevActiveTabId,
        existingTabIds,
        expectedUrl: normalizeUrlForMatch(opts.expectedUrl),
        startedAt: Date.now(),
        expiresAt: Date.now() + ttlMs,
        adoptedTabIds: new Set(),
        adoptionPromises: new Map(),
      };
      activeAiOps.set(tabId, handle);
      return handle;
    },

    async waitForPendingAdoptions(handle) {
      if (!handle?.adoptionPromises || handle.adoptionPromises.size === 0) {
        return;
      }
      await Promise.allSettled([...handle.adoptionPromises.values()]);
    },

    async scanForActionOpenedTabs(handle) {
      if (!handle || typeof handle.windowId !== 'number') {
        return;
      }
      await ensureStateLoaded();
      if (inFlightAiCreateCount > 0) {
        return;
      }
      let winTabs = [];
      try {
        winTabs = await chromeApi.tabs.query({ windowId: handle.windowId });
      } catch {
        return;
      }
      for (const tab of winTabs) {
        if (
          typeof tab?.id !== 'number' ||
          handle.existingTabIds.has(tab.id) ||
          handle.adoptedTabIds.has(tab.id) ||
          handle.adoptionPromises.has(tab.id) ||
          pendingAdoptTabIds.has(tab.id) ||
          aiTabIds.has(tab.id)
        ) {
          continue;
        }
        const tabUrl = tab.url || tab.pendingUrl || '';
        const matchesOpener = typeof tab.openerTabId === 'number' && tab.openerTabId === handle.tabId;
        const matchesUrl =
          handle.expectedUrl !== null && normalizeUrlForMatch(tabUrl) === handle.expectedUrl;
        if (matchesOpener || matchesUrl) {
          await adoptTabForOp(tab, handle);
        }
      }
    },

    async endAiAction(handle, graceMs = 2_500) {
      if (handle && activeAiOps.get(handle.tabId) === handle) {
        handle.expiresAt = Math.min(handle.expiresAt, Date.now() + graceMs);
      }
    },

    async collectAdoptedTabs(handle) {
      if (!handle || handle.adoptedTabIds.size === 0) {
        return [];
      }
      const tabs = [];
      for (const tid of handle.adoptedTabIds) {
        try {
          const t = await chromeApi.tabs.get(tid);
          if (t && isHttpUrl(t.url || t.pendingUrl || '')) {
            tabs.push({
              tabId: t.id,
              url: t.url || t.pendingUrl || '',
              title: t.title || '',
            });
          }
        } catch {
          // Tab already closed.
        }
      }
      return tabs;
    },
  };

  coreTools = createCoreTools({ cdp, groupManager, diagnostics, overlay });
  const extraTools = createExtraTools({
    cdp,
    groupManager,
    coreHelpers: coreTools.helpers,
    overlay,
    dragStepDelayMs: options.dragStepDelayMs ?? 25,
    getChrome,
  });
  const allHandlers = {
    ...coreTools.handlers,
    ...extraTools.handlers,
  };

  async function dispatchToolCall(toolName, args) {
    await ensureStateLoaded();
    if (stoppedByUser) {
      return {
        isError: true,
        content: [{ type: 'text', text: USER_STOP_MESSAGE }],
      };
    }

    const handler = allHandlers[toolName];
    if (typeof handler !== 'function') {
      return {
        isError: true,
        content: [{ type: 'text', text: `Tool "${toolName}" is not available in Antigravity in Chrome.` }],
      };
    }

    const targetPageId = Number.isInteger(args?.pageId) ? args.pageId : null;
    if (targetPageId !== null && isExternallyClosedTab(targetPageId)) {
      removePendingExternalCloseNotice(targetPageId);
      const res = {
        isError: true,
        content: [{ type: 'text', text: formatExternallyClosedMessage(targetPageId) }],
      };
      return prependExternalCloseNotices(res, targetPageId);
    }

    let ceilingTimer = null;
    let stopListener = null;
    let closeListener = null;
    try {
      const work = cdp.runToolActivity(() => handler(args ?? {}));
      const racers = [work];

      const ceiling = new Promise((_, reject) => {
        ceilingTimer = setTimeout(() => {
          reject(new Error(`Tool "${toolName}" exceeded hard ceiling of ${TOOL_HARD_CEILING_MS}ms.`));
        }, TOOL_HARD_CEILING_MS);
      });
      racers.push(ceiling);

      const stopRace = new Promise((resolve) => {
        stopListener = () => {
          resolve({
            isError: true,
            content: [{ type: 'text', text: USER_STOP_MESSAGE }],
          });
        };
        stopWaiters.add(stopListener);
      });
      racers.push(stopRace);

      if (targetPageId !== null) {
        const closeRace = new Promise((resolve) => {
          closeListener = () => {
            resolve({
              isError: true,
              content: [{ type: 'text', text: formatExternallyClosedMessage(targetPageId) }],
            });
          };
          let set = inFlightTabCloseWaiters.get(targetPageId);
          if (!set) {
            set = new Set();
            inFlightTabCloseWaiters.set(targetPageId, set);
          }
          set.add(closeListener);
        });
        racers.push(closeRace);
      }

      const result = await Promise.race(racers);
      if (stoppedByUser) {
        return {
          isError: true,
          content: [{ type: 'text', text: USER_STOP_MESSAGE }],
        };
      }
      return prependExternalCloseNotices(result, null);
    } catch (err) {
      if (stoppedByUser) {
        return {
          isError: true,
          content: [{ type: 'text', text: USER_STOP_MESSAGE }],
        };
      }
      const errRes = {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
      return prependExternalCloseNotices(errRes, null);
    } finally {
      if (ceilingTimer !== null) {
        clearTimeout(ceilingTimer);
      }
      if (stopListener) {
        stopWaiters.delete(stopListener);
      }
      if (targetPageId !== null && closeListener) {
        const set = inFlightTabCloseWaiters.get(targetPageId);
        if (set) {
          set.delete(closeListener);
          if (set.size === 0) {
            inFlightTabCloseWaiters.delete(targetPageId);
          }
        }
      }
    }
  }

  function postNativeMessage(msg) {
    if (!nativePort) {
      return;
    }
    try {
      const approxBytes = new TextEncoder().encode(JSON.stringify(msg)).length;
      if (approxBytes > MAX_EXT_RESPONSE_BYTES) {
        nativePort.postMessage({
          id: msg.id,
          ok: true,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Extension response exceeded maximum transfer size (${approxBytes} bytes).`,
              },
            ],
          },
        });
        return;
      }
      nativePort.postMessage(msg);
    } catch (err) {
      diagnostics.record('nm_post_error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function notifyPopupStatusChanged() {
    try {
      const p = chromeApi.runtime?.sendMessage?.({ type: 'popupStatusChanged' });
      if (p && typeof p.catch === 'function') {
        p.catch(() => {});
      }
    } catch {
      // Ignore if no popup is open.
    }
  }

  async function handleIncomingNativeMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return;
    }

    if (msg.type === 'host_ready') {
      reconnectAttempt = 0;
      hostConflict = null;
      if (msg.browser && typeof msg.browser === 'object') {
        const incomingName = typeof msg.browser.name === 'string' ? msg.browser.name.trim() : '';
        const incomingExe = typeof msg.browser.exe === 'string' ? msg.browser.exe.trim() : '';
        if (incomingName && incomingName !== 'Unknown') {
          connectedBrowser = { name: incomingName, exe: incomingExe };
        }
      }
      diagnostics.record('nm_host_ready', {
        pid: msg.pid ?? null,
        pipePath: msg.pipePath ?? null,
        browser: connectedBrowser,
      });
      notifyPopupStatusChanged();
      return;
    }

    if (msg.type === 'host_browser_info') {
      if (msg.browser && typeof msg.browser === 'object') {
        const incomingName = typeof msg.browser.name === 'string' ? msg.browser.name.trim() : '';
        const incomingExe = typeof msg.browser.exe === 'string' ? msg.browser.exe.trim() : '';
        if (incomingName && incomingName !== 'Unknown') {
          connectedBrowser = { name: incomingName, exe: incomingExe };
          diagnostics.record('nm_host_browser_detected', { browser: connectedBrowser });
          notifyPopupStatusChanged();
        }
      }
      return;
    }

    if (msg.type === 'host_conflict') {
      const rawActiveName =
        typeof msg.activeBrowser?.name === 'string' ? msg.activeBrowser.name.trim() : '';
      const activeBrowser = {
        name: rawActiveName && rawActiveName !== 'Unknown' ? rawActiveName : 'another browser',
        exe: typeof msg.activeBrowser?.exe === 'string' ? msg.activeBrowser.exe.trim() : '',
      };
      if (msg.currentBrowser && typeof msg.currentBrowser === 'object') {
        const incomingName =
          typeof msg.currentBrowser.name === 'string' ? msg.currentBrowser.name.trim() : '';
        const incomingExe =
          typeof msg.currentBrowser.exe === 'string' ? msg.currentBrowser.exe.trim() : '';
        if (incomingName && incomingName !== 'Unknown') {
          connectedBrowser = { name: incomingName, exe: incomingExe };
        }
      }
      hostConflict = {
        activeBrowser,
        activeHostPid: msg.activeHostPid ?? null,
        currentBrowser: { ...connectedBrowser },
        detectedAt: Date.now(),
      };
      diagnostics.record('nm_host_conflict', {
        activeBrowser,
        activeHostPid: msg.activeHostPid ?? null,
        currentBrowser: connectedBrowser,
      });
      notifyPopupStatusChanged();
      return;
    }

    const reqId = msg.id;
    if (reqId === undefined || reqId === null) {
      return;
    }

    try {
      if (msg.type === 'ping') {
        postNativeMessage({
          id: reqId,
          ok: true,
          result: {
            ok: true,
            version: EXTENSION_VERSION,
            phase: 2,
            browser: connectedBrowser,
            stoppedByUser,
            attachedTabIds: cdp.getAttachedTabIds(),
            ts: Date.now(),
          },
        });
        return;
      }

      if (msg.type === 'diagnostics') {
        await ensureStateLoaded();
        const [logs, testConfig] = await Promise.all([
          diagnostics.getEntries(msg.limit ?? 500),
          diagnostics.getTestConfig(),
        ]);
        postNativeMessage({
          id: reqId,
          ok: true,
          result: {
            nativeConnected: nativePort !== null,
            browser: connectedBrowser,
            hostConflict,
            stoppedByUser,
            attachedTabIds: cdp.getAttachedTabIds(),
            aiTabIds: [...aiTabIds],
            managedGroupIds: [...managedGroupIds],
            testConfig,
            logs,
          },
        });
        return;
      }

      if (msg.type === 'set_test_config') {
        const effective = await diagnostics.setTestConfig(msg.config ?? null);
        cdp.rescheduleIdleTimer();
        postNativeMessage({
          id: reqId,
          ok: true,
          result: { ok: true, config: effective },
        });
        return;
      }

      if (msg.type === 'tool_call') {
        activitySinceStartup = true;
        const result = await dispatchToolCall(msg.tool, msg.args ?? {});
        postNativeMessage({
          id: reqId,
          ok: true,
          result,
        });
        return;
      }

      postNativeMessage({
        id: reqId,
        ok: false,
        error: `Unknown native message type "${String(msg.type)}".`,
      });
    } catch (err) {
      postNativeMessage({
        id: reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function disconnectNativeHost(reason = 'no_normal_windows') {
    nativeConnectGeneration += 1;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    hostConflict = null;
    reconnectAttempt = 0;
    const port = nativePort;
    nativePort = null;
    if (!port) {
      return false;
    }
    intentionalDisconnectPorts.add(port);
    try {
      port.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    diagnostics.record('nm_disconnected_local', { reason });
    return true;
  }

  function scheduleNativeReconnect() {
    if (disposed || reconnectTimer !== null || nativePort !== null) {
      return;
    }
    const delayMs = hostConflict
      ? conflictReconnectMs
      : RECONNECT_BACKOFF_MS[Math.min(reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)];
    reconnectAttempt += 1;
    diagnostics.record('nm_reconnect_scheduled', { delayMs, attempt: reconnectAttempt });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void ensureNativeConnected('reconnect_timer');
    }, delayMs);
  }

  async function ensureNativeConnected(trigger = 'startup') {
    if (disposed || nativePort !== null || nativeConnectInFlight) {
      return;
    }
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    nativeConnectInFlight = true;
    const myGen = nativeConnectGeneration;
    try {
      const normalWinIds = await getNormalWindowIdSet();
      if (disposed || nativePort !== null || myGen !== nativeConnectGeneration) {
        return;
      }
      if (normalWinIds.size === 0) {
        diagnostics.record('nm_skipped_no_window', { trigger });
        return;
      }

      const port = chromeApi.runtime.connectNative(NATIVE_HOST_NAME);
      nativePort = port;
      diagnostics.record('nm_connected', { trigger, hostName: NATIVE_HOST_NAME });

      port.onMessage.addListener((msg) => {
        void handleIncomingNativeMessage(msg);
      });

      port.onDisconnect.addListener(() => {
        const wasIntentional = intentionalDisconnectPorts.delete(port);
        const lastErr = chromeApi.runtime?.lastError?.message || 'port closed';
        if (nativePort === port) {
          nativePort = null;
        }
        if (wasIntentional || disposed) {
          return;
        }
        diagnostics.record('nm_disconnected', { reason: lastErr });
        void getNormalWindowIdSet().then((ids) => {
          if (!disposed && nativePort === null && ids.size > 0) {
            scheduleNativeReconnect();
          }
        });
      });

      port.postMessage({ type: 'host_hello', version: EXTENSION_VERSION, ts: Date.now() });
    } catch (err) {
      nativePort = null;
      diagnostics.record('nm_connect_failed', {
        trigger,
        error: err instanceof Error ? err.message : String(err),
      });
      const ids = await getNormalWindowIdSet();
      if (!disposed && ids.size > 0) {
        scheduleNativeReconnect();
      }
    } finally {
      nativeConnectInFlight = false;
    }
  }

  async function auditAttachedTabsAgainstGroup(reason) {
    await ensureStateLoaded();
    if (inFlightAiCreateCount > 0) {
      return;
    }
    const attached = cdp.getAttachedTabIds();
    const checkSet = new Set([...attached, ...aiTabIds]);
    let aiChanged = false;
    for (const tabId of checkSet) {
      if (pendingAdoptTabIds.has(tabId)) {
        continue;
      }
      const inGroup = await isTabInAgyGroup(tabId);
      if (!inGroup) {
        if (cdp.isAttached(tabId)) {
          await cdp.forceDetach(tabId, reason);
        }
        if (!isOwnershipProtected(tabId)) {
          knownManagedGroupTabIds.delete(tabId);
          if (aiTabIds.delete(tabId)) {
            aiChanged = true;
          }
        }
      }
    }
    if (aiChanged) {
      await persistState();
    }
  }

  function registerListeners() {
    keepAliveTimer = setInterval(() => {
      try {
        chromeApi.runtime.getPlatformInfo(() => {
          void chromeApi.runtime?.lastError;
        });
      } catch {
        // Ignore transient wakeup errors.
      }
    }, KEEP_ALIVE_INTERVAL_MS);

    chromeApi.debugger.onEvent.addListener((source, method, params) => {
      cdp.handleDebuggerEvent(source, method, params);
    });

    chromeApi.debugger.onDetach.addListener((source, reason) => {
      cdp.handleDebuggerDetachEvent(source, reason);
    });

    chromeApi.runtime.onStartup.addListener(() => {
      allNormalWindowsClosed = false;
      void ensureNativeConnected('onStartup');
      scheduleStartupUngroup();
    });

    chromeApi.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg?.type === 'popupGroupAction') {
        activitySinceStartup = true;
        void (async () => {
          if (Number.isInteger(msg.windowId) && msg.windowId > 0) {
            await recordActiveNormalWindow(msg.windowId).catch(() => {});
          }
          if (Number.isInteger(msg.groupId) && msg.groupId > 0) {
            await groupManager.registerManagedGroup(msg.groupId, msg.tabId ?? null).catch(() => {});
          }
          sendResponse({ ok: true });
        })();
        return true;
      }
      if (msg?.type === 'resumeFromStop') {
        void resumeFromUserStop().then((r) => sendResponse(r));
        return true;
      }
      if (msg?.type === 'getPopupStatus') {
        void (async () => {
          await ensureStateLoaded();
          const [logs, testConfig] = await Promise.all([
            diagnostics.getEntries(100),
            diagnostics.getTestConfig(),
          ]);
          sendResponse({
            ok: true,
            nativeConnected: nativePort !== null,
            browser: connectedBrowser,
            hostConflict,
            stoppedByUser,
            attachedTabIds: cdp.getAttachedTabIds(),
            aiTabIds: [...aiTabIds],
            managedGroupIds: [...managedGroupIds],
            testConfig,
            logs,
          });
        })();
        return true;
      }
      if (msg?.type === 'clearDiagnostics') {
        void diagnostics.clear().then((r) => sendResponse(r));
        return true;
      }
      if (msg?.type === 'endSession') {
        void cdp
          .detachAll('popup_end_session')
          .then((res) =>
            sendResponse({
              ok: true,
              count: typeof res === 'number' ? res : res.detachedCount,
              keptForDialogTabIds: res?.keptForDialogTabIds ?? [],
            }),
          );
        return true;
      }
      return false;
    });

    chromeApi.windows.onRemoved.addListener((removedWindowId) => {
      void (async () => {
        await ensureStateLoaded();
        let changed = false;
        if (removedWindowId === lastActiveNormalWindowId) {
          lastActiveNormalWindowId = null;
          changed = true;
        }
        const normalWindowIds = await getNormalWindowIdSet();
        if (normalWindowIds.size === 0) {
          allNormalWindowsClosed = true;
          lastActiveNormalWindowId = null;
          clearAllDetachedGrace();
          recentlyUngroupedTabs.clear();
          knownManagedGroupTabIds.clear();
          aiTabIds.clear();
          managedGroupIds.clear();
          selectedPageId = null;
          recentCreateRequests.clear();
          activeAiOps.clear();
          changed = true;
          await cdp.detachAll('all_normal_windows_closed');
          disconnectNativeHost('all_normal_windows_closed');
        }
        if (changed) {
          await persistState();
        }
      })().catch(() => {});
    });

    chromeApi.windows.onFocusChanged.addListener((windowId) => {
      if (windowId === WINDOW_ID_NONE || typeof windowId !== 'number' || windowId <= 0) {
        return;
      }
      void recordActiveNormalWindow(windowId).catch(() => {});
    });

    chromeApi.tabs.onActivated.addListener((activeInfo) => {
      if (inFlightAiCreateCount > 0) {
        return;
      }
      if (typeof activeInfo?.windowId === 'number' && activeInfo.windowId > 0) {
        void recordActiveNormalWindow(activeInfo.windowId).catch(() => {});
      }
    });

    chromeApi.windows.onCreated.addListener((win) => {
      if (win?.type !== 'normal') {
        return;
      }
      void (async () => {
        await ensureStateLoaded();
        if (nativePort === null) {
          reconnectAttempt = 0;
          void ensureNativeConnected('normal_window_created');
        }
        if (!allNormalWindowsClosed) {
          return;
        }
        allNormalWindowsClosed = false;
        await persistState();
        scheduleStartupUngroup();
      })().catch(() => {});
    });

    chromeApi.tabs.onCreated.addListener((tab) => {
      if (typeof tab?.id !== 'number') {
        return;
      }
      pruneRecentCreatedTabs();
      const createdAt = Date.now();
      recentAnyCreatedTabs.set(tab.id, {
        createdAt,
        windowId: tab.windowId,
      });
      if (typeof tab.openerTabId === 'number') {
        recentCreatedTabs.set(tab.id, {
          createdAt,
          openerTabId: tab.openerTabId,
          openerWasInAgyGroupPromise: isTabInAgyGroup(tab.openerTabId),
        });
      }

      void (async () => {
        await ensureStateLoaded();
        if (inFlightAiCreateCount > 0 || aiTabIds.has(tab.id) || pendingAdoptTabIds.has(tab.id)) {
          return;
        }

        if (activeAiOps.size > 0) {
          diagnostics.record('tab_created_during_op', {
            tabId: tab.id,
            windowId: tab.windowId,
            openerTabId: tab.openerTabId ?? null,
            active: Boolean(tab.active),
          });
        }

        // Case 1: openerTabId matches an active AI action.
        const matchingOp =
          typeof tab.openerTabId === 'number' ? getActiveAiOpForOpener(tab.openerTabId) : null;
        if (matchingOp) {
          const tabUrl = tab.url || tab.pendingUrl || '';
          if (!tabUrl || tabUrl === 'about:blank' || isHttpUrl(tabUrl)) {
            await adoptTabForOp(tab, matchingOp);
            return;
          }
        }

        // Case 2: target="_blank" (noopener or different opener) -- adopt strictly when URL matches clicked link.
        const tabUrl = tab.url || tab.pendingUrl || '';
        const urlOp = findMatchingUrlOp(tab.windowId, tabUrl);
        if (urlOp) {
          await adoptTabForOp(tab, urlOp);
          return;
        }

        if (tab.groupId === TAB_GROUP_ID_NONE) {
          return;
        }
        const agyGroupIds = await getNormalAgyGroupIds(tab.windowId);
        if (!agyGroupIds.has(tab.groupId)) {
          return;
        }
        if (typeof tab.openerTabId === 'number') {
          if (aiTabIds.has(tab.id) || pendingAdoptTabIds.has(tab.id)) {
            return;
          }
          await chromeApi.tabs.ungroup(tab.id).catch(() => {});
        }
      })().catch(() => {});
    });

    chromeApi.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      // Handle deferred URL arrival on newly created tabs (e.g. target="_blank" noopener).
      const updatedUrl = changeInfo.url || tab?.url || tab?.pendingUrl || '';
      if (
        updatedUrl &&
        recentAnyCreatedTabs.has(tabId) &&
        !aiTabIds.has(tabId) &&
        !pendingAdoptTabIds.has(tabId)
      ) {
        const rec = recentAnyCreatedTabs.get(tabId);
        if (rec && Date.now() - rec.createdAt <= OPENER_AUTO_UNGROUP_WINDOW_MS) {
          void (async () => {
            await ensureStateLoaded();
            if (inFlightAiCreateCount > 0 || aiTabIds.has(tabId) || pendingAdoptTabIds.has(tabId)) {
              return;
            }
            const urlOp = findMatchingUrlOp(tab?.windowId ?? rec.windowId, updatedUrl);
            if (urlOp) {
              await adoptTabForOp(
                tab ?? { id: tabId, windowId: rec.windowId, url: updatedUrl, active: false },
                urlOp,
              );
            }
          })().catch(() => {});
        }
      }

      if (changeInfo.groupId === undefined) {
        return;
      }
      void (async () => {
        await ensureStateLoaded();
        if (inFlightAiCreateCount > 0 || pendingAdoptTabIds.has(tabId)) {
          return;
        }
        const agyGroupIds = await getNormalAgyGroupIds(tab?.windowId);
        let inAgyGroup =
          changeInfo.groupId !== TAB_GROUP_ID_NONE && agyGroupIds.has(changeInfo.groupId);

        if (!inAgyGroup && changeInfo.groupId !== TAB_GROUP_ID_NONE && detachedTabGrace.has(tabId)) {
          const adoptedMovedGroup = await tryAdoptMovedGroupForDetachedTab(
            tabId,
            changeInfo.groupId,
            tab?.windowId,
          );
          if (adoptedMovedGroup) {
            inAgyGroup = true;
          }
        }

        if (!inAgyGroup) {
          if (pendingAdoptTabIds.has(tabId) || (await isTabInAgyGroup(tabId))) {
            return;
          }
          await cdp.forceDetach(tabId, 'tab_left_group');
          if (detachedTabGrace.has(tabId)) {
            return;
          }
          const wasAiOwned = aiTabIds.has(tabId);
          const wasInManagedGroup = knownManagedGroupTabIds.has(tabId) || wasAiOwned;
          if (wasInManagedGroup) {
            recentlyUngroupedTabs.set(tabId, {
              leftAt: Date.now(),
              wasAiOwned,
              wasInManagedGroup,
            });
          }
          knownManagedGroupTabIds.delete(tabId);
          if (aiTabIds.delete(tabId)) {
            await persistState();
          }
          return;
        }

        knownManagedGroupTabIds.add(tabId);
        const grace = detachedTabGrace.get(tabId);
        if (grace) {
          clearDetachedGrace(tabId);
          if (grace.wasAiOwned) {
            aiTabIds.add(tabId);
          }
          await persistState();
          return;
        }

        if (aiTabIds.has(tabId) || pendingAdoptTabIds.has(tabId)) {
          return;
        }

        const rec = recentCreatedTabs.get(tabId);
        if (!rec || Date.now() - rec.createdAt > OPENER_AUTO_UNGROUP_WINDOW_MS) {
          return;
        }

        const openerWasInGroup = await rec.openerWasInAgyGroupPromise;
        if (!openerWasInGroup) {
          return;
        }

        const matchingOp = getActiveAiOpForOpener(rec.openerTabId);
        if (matchingOp && (await isNormalWindow(tab?.windowId))) {
          await adoptTabForOp(tab ?? { id: tabId, windowId: tab?.windowId }, matchingOp);
          return;
        }

        if (aiTabIds.has(tabId) || pendingAdoptTabIds.has(tabId)) {
          return;
        }
        await chromeApi.tabs.ungroup(tabId).catch(() => {});
      })().catch(() => {});
    });

    chromeApi.tabs.onRemoved.addListener((tabId, removeInfo) => {
      const closedByAi = closingByAiTabIds.delete(tabId);
      const wasInManagedGroup =
        knownManagedGroupTabIds.has(tabId) || aiTabIds.has(tabId) || detachedTabGrace.has(tabId);

      recentCreatedTabs.delete(tabId);
      recentAnyCreatedTabs.delete(tabId);
      recentlyUngroupedTabs.delete(tabId);
      clearDetachedGrace(tabId);
      knownManagedGroupTabIds.delete(tabId);

      if (!closedByAi && wasInManagedGroup) {
        pruneRecentCreatedTabs();
        externallyClosedTabs.set(tabId, { closedAt: Date.now() });
        diagnostics.record('tab_closed_externally', {
          tabId,
          isWindowClosing: Boolean(removeInfo?.isWindowClosing),
        });
        const waiters = inFlightTabCloseWaiters.get(tabId);
        if (waiters && waiters.size > 0) {
          for (const notify of [...waiters]) {
            notify();
          }
          inFlightTabCloseWaiters.delete(tabId);
        } else if (!pendingExternalCloseNotices.includes(tabId)) {
          pendingExternalCloseNotices.push(tabId);
        }
      }

      void (async () => {
        await ensureStateLoaded();
        if (aiTabIds.delete(tabId)) {
          await persistState();
        }
        if (selectedPageId === tabId) {
          selectedPageId = null;
          await persistState();
        }
        activeAiOps.delete(tabId);
        await cdp.forceDetach(tabId, 'tab_removed');
      })().catch(() => {});
    });

    if (chromeApi.tabs.onDetached) {
      chromeApi.tabs.onDetached.addListener((tabId, detachInfo) => {
        const hadLoadedState = stateLoadPromise !== null;
        let wasAiOwned = aiTabIds.has(tabId);
        let wasInManagedGroup = knownManagedGroupTabIds.has(tabId) || wasAiOwned;
        let restoredFromRecentUngroup = false;
        const recentUngroup = recentlyUngroupedTabs.get(tabId);
        if (recentUngroup && Date.now() - recentUngroup.leftAt <= preDetachUngroupWindowMs) {
          if (recentUngroup.wasAiOwned) {
            wasAiOwned = true;
            restoredFromRecentUngroup = true;
          }
          if (recentUngroup.wasInManagedGroup) {
            wasInManagedGroup = true;
          }
          recentlyUngroupedTabs.delete(tabId);
        }
        if (wasAiOwned || wasInManagedGroup || !hadLoadedState) {
          if (wasAiOwned) {
            aiTabIds.add(tabId);
          }
          scheduleDetachedGrace(tabId, {
            wasAiOwned,
            wasInManagedGroup: wasInManagedGroup || !hadLoadedState,
            oldWindowId: detachInfo?.oldWindowId ?? null,
          });
        }
        void (async () => {
          await cdp.forceDetach(tabId, 'tab_detached_window');
          if (!hadLoadedState) {
            await ensureStateLoaded();
            const grace = detachedTabGrace.get(tabId);
            if (grace) {
              const loadedAi = aiTabIds.has(tabId);
              const loadedManaged = knownManagedGroupTabIds.has(tabId) || loadedAi;
              if (!loadedAi && !loadedManaged) {
                clearDetachedGrace(tabId);
              } else {
                grace.wasAiOwned = grace.wasAiOwned || loadedAi;
                grace.wasInManagedGroup = loadedManaged;
              }
            }
          } else if (restoredFromRecentUngroup) {
            await persistState();
          }
        })().catch(() => {});
      });
    }

    if (chromeApi.tabs.onAttached) {
      chromeApi.tabs.onAttached.addListener((tabId, attachInfo) => {
        void (async () => {
          await ensureStateLoaded();
          let tab = null;
          try {
            tab = await chromeApi.tabs.get(tabId);
          } catch {
            tab = null;
          }

          let inGroup = await isTabInAgyGroup(tabId);
          if (!inGroup && tab && tab.groupId !== TAB_GROUP_ID_NONE && detachedTabGrace.has(tabId)) {
            inGroup = await tryAdoptMovedGroupForDetachedTab(
              tabId,
              tab.groupId,
              attachInfo?.newWindowId ?? tab.windowId,
            );
          }

          if (inGroup) {
            knownManagedGroupTabIds.add(tabId);
            const grace = detachedTabGrace.get(tabId);
            if (grace) {
              clearDetachedGrace(tabId);
              if (grace.wasAiOwned) {
                aiTabIds.add(tabId);
              }
              await persistState();
            }
            return;
          }

          if (cdp.isAttached(tabId)) {
            await cdp.forceDetach(tabId, 'tab_attached_outside_group');
          }
          if (!detachedTabGrace.has(tabId) && !pendingAdoptTabIds.has(tabId)) {
            knownManagedGroupTabIds.delete(tabId);
            if (aiTabIds.delete(tabId)) {
              await persistState();
            }
          }
        })().catch(() => {});
      });
    }

    if (chromeApi.tabGroups.onUpdated) {
      chromeApi.tabGroups.onUpdated.addListener(() => {
        void auditAttachedTabsAgainstGroup('group_updated').catch(() => {});
      });
    }

    if (chromeApi.tabGroups.onRemoved) {
      chromeApi.tabGroups.onRemoved.addListener(() => {
        void auditAttachedTabsAgainstGroup('group_removed').catch(() => {});
      });
    }
  }

  function start() {
    registerListeners();
    void ensureNativeConnected('sw_boot');
  }

  function dispose() {
    disposed = true;
    clearAllDetachedGrace();
    for (const tabId of cdp.getAttachedTabIds()) {
      overlay?.onDetached?.(tabId);
    }
    if (keepAliveTimer !== null) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (nativePort) {
      try {
        nativePort.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      nativePort = null;
    }
  }

  return {
    start,
    dispose,
    ensureNativeConnected,
    dispatchToolCall,
    handleIncomingNativeMessage,
    cdp,
    overlay,
    groupManager,
    diagnostics,
    getAiTabIds: () => new Set(aiTabIds),
    getManagedGroupIds: () => new Set(managedGroupIds),
    isNativeConnected: () => nativePort !== null,
    isStoppedByUser: () => stoppedByUser,
    getHostConflict: () => (hostConflict ? { ...hostConflict } : null),
    getConnectedBrowser: () => ({ ...connectedBrowser }),
    triggerUserStop,
    resumeFromUserStop,
  };
}

if (
  !globalThis.__AGY_V2_DISABLE_AUTOSTART__ &&
  typeof globalThis.chrome === 'object' &&
  typeof globalThis.chrome?.runtime?.connectNative === 'function'
) {
  const runtime = createServiceWorkerRuntime();
  runtime.start();
  globalThis.__agyV2Runtime = runtime;
}
