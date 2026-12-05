export const DIAG_STORAGE_KEY = 'agy_v2_diag_logs';
export const TEST_CONFIG_STORAGE_KEY = 'agy_v2_test_config';
export const MAX_DIAG_ENTRIES = 500;

export const DEFAULT_IDLE_DETACH_MS = 300_000;
export const DEFAULT_SEND_COMMAND_TIMEOUT_MS = 15_000;
export const DEFAULT_SCREENSHOT_TIMEOUT_MS = 30_000;

const ALLOWED_DETAIL_KEYS = new Set([
  'tabId',
  'windowId',
  'openerTabId',
  'count',
  'reason',
  'tool',
  'method',
  'timeoutMs',
  'delayMs',
  'attempt',
  'pid',
  'activeHostPid',
  'pipePath',
  'hostName',
  'trigger',
  'reattachAfterCancel',
  'type',
  'result',
  'sessionId',
  'targetId',
  'browser',
  'activeBrowser',
  'currentBrowser',
  'config',
  'gracefulFade',
  'active',
  'isWindowClosing',
  'error',
]);

function redactUrlsInString(str) {
  return String(str).replace(/(?:https?|file|chrome-extension|chrome|edge|brave|data):\/\/[^\s"'<>)]+/gi, '[redacted-url]');
}

function sanitizeDetailValue(val, depth = 0) {
  if (val === null || val === undefined) {
    return val;
  }
  if (typeof val === 'number' || typeof val === 'boolean') {
    return val;
  }
  if (typeof val === 'string') {
    return redactUrlsInString(val);
  }
  if (depth >= 2) {
    return undefined;
  }
  if (Array.isArray(val)) {
    return val.slice(0, 50).map((item) => sanitizeDetailValue(item, depth + 1));
  }
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      const lower = k.toLowerCase();
      if (lower.includes('url') || lower.includes('title')) {
        continue;
      }
      const clean = sanitizeDetailValue(v, depth + 1);
      if (clean !== undefined) {
        out[k] = clean;
      }
    }
    return out;
  }
  return undefined;
}

export function sanitizeDiagnosticDetail(detail = {}) {
  if (!detail || typeof detail !== 'object') {
    return {};
  }
  const clean = {};
  for (const [key, val] of Object.entries(detail)) {
    if (!ALLOWED_DETAIL_KEYS.has(key)) {
      continue;
    }
    const sanitized = sanitizeDetailValue(val, 0);
    if (sanitized !== undefined) {
      clean[key] = sanitized;
    }
  }
  return clean;
}

function sanitizeStoredEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    return null;
  }
  const { ts, event, ...rest } = entry;
  return {
    ts: typeof ts === 'string' ? ts : new Date().toISOString(),
    event: typeof event === 'string' ? event : 'unknown',
    ...sanitizeDiagnosticDetail(rest),
  };
}

export function createDiagnosticsStore(getChrome = () => globalThis.chrome) {
  let entries = [];
  let loaded = false;
  let loadPromise = null;
  let writeChain = Promise.resolve();

  async function ensureLoaded() {
    if (loaded) {
      return;
    }
    if (loadPromise) {
      return loadPromise;
    }
    loadPromise = (async () => {
      try {
        const chromeApi = getChrome();
        const data = await chromeApi?.storage?.local?.get(DIAG_STORAGE_KEY);
        if (Array.isArray(data?.[DIAG_STORAGE_KEY])) {
          entries = data[DIAG_STORAGE_KEY].slice(-MAX_DIAG_ENTRIES);
        }
      } catch {
        // Ignore storage read failure.
      } finally {
        loaded = true;
      }
    })();
    return loadPromise;
  }

  function persistSerialized() {
    const snapshot = entries.slice(-MAX_DIAG_ENTRIES);
    writeChain = writeChain
      .then(async () => {
        try {
          const chromeApi = getChrome();
          await chromeApi?.storage?.local?.set({ [DIAG_STORAGE_KEY]: snapshot });
        } catch {
          // Ignore storage write failure.
        }
      })
      .catch(() => {});
    return writeChain;
  }

  function record(event, detail = {}) {
    const entry = {
      ts: new Date().toISOString(),
      event,
      ...sanitizeDiagnosticDetail(detail),
    };
    entries.push(entry);
    if (entries.length > MAX_DIAG_ENTRIES) {
      entries = entries.slice(-MAX_DIAG_ENTRIES);
    }
    void ensureLoaded().then(() => {
      // Ensure entry stays included if storage loaded concurrently.
      if (!entries.includes(entry)) {
        entries.push(entry);
        if (entries.length > MAX_DIAG_ENTRIES) {
          entries = entries.slice(-MAX_DIAG_ENTRIES);
        }
      }
      return persistSerialized();
    });
    return entry;
  }

  async function getEntries(limit = MAX_DIAG_ENTRIES) {
    await ensureLoaded();
    await writeChain;
    const clamped = Math.min(Math.max(Number(limit) || MAX_DIAG_ENTRIES, 1), MAX_DIAG_ENTRIES);
    return entries.slice(-clamped).map(sanitizeStoredEntry).filter(Boolean);
  }

  async function clear() {
    await ensureLoaded();
    entries = [];
    await persistSerialized();
    return { ok: true };
  }

  async function getTestConfig() {
    const defaults = {
      idleDetachMs: DEFAULT_IDLE_DETACH_MS,
      sendCommandTimeoutMs: DEFAULT_SEND_COMMAND_TIMEOUT_MS,
      screenshotTimeoutMs: DEFAULT_SCREENSHOT_TIMEOUT_MS,
    };
    try {
      const chromeApi = getChrome();
      const data = await chromeApi?.storage?.local?.get(TEST_CONFIG_STORAGE_KEY);
      const raw = data?.[TEST_CONFIG_STORAGE_KEY];
      if (!raw || typeof raw !== 'object') {
        return defaults;
      }
      return {
        idleDetachMs:
          Number.isInteger(raw.idleDetachMs) && raw.idleDetachMs > 0
            ? raw.idleDetachMs
            : defaults.idleDetachMs,
        sendCommandTimeoutMs:
          Number.isInteger(raw.sendCommandTimeoutMs) && raw.sendCommandTimeoutMs > 0
            ? raw.sendCommandTimeoutMs
            : defaults.sendCommandTimeoutMs,
        screenshotTimeoutMs:
          Number.isInteger(raw.screenshotTimeoutMs) && raw.screenshotTimeoutMs > 0
            ? raw.screenshotTimeoutMs
            : defaults.screenshotTimeoutMs,
      };
    } catch {
      return defaults;
    }
  }

  async function setTestConfig(overrides) {
    const chromeApi = getChrome();
    if (overrides === null) {
      await chromeApi?.storage?.local?.remove(TEST_CONFIG_STORAGE_KEY);
      record('test_config_reset');
      return await getTestConfig();
    }
    const current = await getTestConfig();
    const next = { ...current };
    for (const key of ['idleDetachMs', 'sendCommandTimeoutMs', 'screenshotTimeoutMs']) {
      if (overrides[key] === null) {
        delete next[key];
      } else if (Number.isInteger(overrides[key]) && overrides[key] > 0) {
        next[key] = overrides[key];
      }
    }
    await chromeApi?.storage?.local?.set({ [TEST_CONFIG_STORAGE_KEY]: next });
    const effective = await getTestConfig();
    record('test_config_updated', { config: effective });
    return effective;
  }

  return {
    record,
    getEntries,
    clear,
    getTestConfig,
    setTestConfig,
  };
}
