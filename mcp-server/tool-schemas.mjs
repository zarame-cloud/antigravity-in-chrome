import crypto from 'node:crypto';

export const MAX_ARGS_UTF8_BYTES = 512 * 1024;
export const MAX_TOOL_TIMEOUT_MS = 60_000;
export const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

export const STRIPPED_PARAMS = new Set([
  'sourcePath',
  'filePath',
  'serviceWorkerId',
  'isolatedContext',
]);

export const TOOL_STRIPPED_PARAMS = {
  take_screenshot: new Set(['fullPage', 'uid']),
};

export const HIDDEN_ALLOWED_PARAMS = {
  list_pages: new Set(['includeDiagnostics', 'diagnosticsLimit']),
};

export const ALL_TOOLS = [
  {
    name: 'list_pages',
    description:
      'Get a list of permitted pages inside the "Antigravity in Chrome" tab group. pageId equals Chrome tabId.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'new_page',
    description:
      'Open a new http/https tab in the "Antigravity in Chrome" group. Defaults to background: true. Timeout is capped at 60000ms (0 uses default).',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'The http or https URL to load in the new tab.',
        },
        background: {
          type: 'boolean',
          description: 'Open the tab in the background without stealing focus. Default is true.',
        },
        timeout: {
          type: 'integer',
          description: 'Maximum load wait time in milliseconds (capped at 60000ms; 0 uses default).',
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'select_page',
    description:
      'Remember a permitted page as selected context (bringToFront is always forced to false).',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {
          type: 'integer',
          description: 'Target permitted page ID.',
        },
        bringToFront: {
          type: 'boolean',
          description: 'Ignored: bringToFront is always forced to false.',
        },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'close_page',
    description: 'Close an AI-created page by pageId. User-shared pages cannot be closed by AI.',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {
          type: 'integer',
          description: 'Target AI-created page ID to close.',
        },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'navigate_page',
    description:
      'Navigate an AI-created page by http/https URL, back, forward, or reload. Not allowed on user-shared pages. Timeout is capped at 60000ms (0 uses default).',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {
          type: 'integer',
          description: 'Target AI-created page ID.',
        },
        type: {
          type: 'string',
          enum: ['url', 'back', 'forward', 'reload'],
          description: 'Navigation type. Defaults to "url".',
        },
        url: {
          type: 'string',
          description: 'Target http/https URL (used when type is "url").',
        },
        ignoreCache: {
          type: 'boolean',
          description: 'Whether to ignore cache when type is "reload".',
        },
        timeout: {
          type: 'integer',
          description: 'Maximum load wait time in milliseconds (capped at 60000ms; 0 uses default).',
        },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'wait_for',
    description:
      'Wait for any of the specified texts to appear on a permitted page. Set visible: true to match only visible text. Timeout is capped at 60000ms (0 uses default 15000ms).',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {
          type: 'integer',
          description: 'Target permitted page ID.',
        },
        text: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description: 'Non-empty list of texts to wait for (case-sensitive substring match).',
        },
        timeout: {
          type: 'integer',
          description: 'Maximum wait time in milliseconds (capped at 60000ms; 0 uses default).',
        },
        visible: {
          type: 'boolean',
          default: false,
          description: 'If true, only match visible text. Default is false.',
        },
      },
      required: ['pageId', 'text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'take_snapshot',
    description:
      'Take a text snapshot of a permitted page based on the accessibility tree. Prefer take_snapshot over take_screenshot for text/DOM inspection.',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {
          type: 'integer',
          description: 'Target permitted page ID (Chrome tabId from list_pages or new_page).',
        },
        verbose: {
          type: 'boolean',
          description: 'Include ignored, empty generic, and InlineTextBox nodes. Default is false.',
        },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'take_screenshot',
    description:
      'Take a viewport screenshot of a permitted page (pageId required). Defaults to JPEG format; rejected when the Chrome window is minimized. Prefer take_snapshot for text/DOM inspection.',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {
          type: 'integer',
          description: 'Target permitted page ID.',
        },
        format: {
          type: 'string',
          enum: ['jpeg', 'png', 'webp'],
          default: 'jpeg',
          description: 'Image format. Default is "jpeg".',
        },
        quality: {
          type: 'number',
          minimum: 0,
          maximum: 100,
          description: 'Compression quality (0-100) for jpeg and webp. Ignored for png.',
        },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'click',
    description: 'Click an element on a permitted page by its uid from the latest take_snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {
          type: 'integer',
          description: 'Target permitted page ID.',
        },
        uid: {
          type: 'string',
          description: 'Element uid from the latest take_snapshot on this page.',
        },
        dblClick: {
          type: 'boolean',
          description: 'Set to true for double-click. Default is false.',
        },
        includeSnapshot: {
          type: 'boolean',
          description: 'Include a fresh take_snapshot in the response after clicking. Default is false.',
        },
      },
      required: ['pageId', 'uid'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'fill',
    description:
      'Fill an input/textarea/contentEditable, select an option from <select>, or set checkbox/radio ("true"/"false").',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {
          type: 'integer',
          description: 'Target permitted page ID.',
        },
        uid: {
          type: 'string',
          description: 'Element uid from the latest take_snapshot.',
        },
        value: {
          type: 'string',
          description: 'Value to fill. Use "true" or "false" for checkboxes/switches/radios.',
        },
        includeSnapshot: {
          type: 'boolean',
          description: 'Include a fresh take_snapshot after filling. Default is false.',
        },
      },
      required: ['pageId', 'uid', 'value'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'fill_form',
    description: 'Fill multiple form elements sequentially in a single tool call.',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {
          type: 'integer',
          description: 'Target permitted page ID.',
        },
        elements: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              uid: { type: 'string', description: 'Element uid from the latest take_snapshot.' },
              value: { type: 'string', description: 'Value to fill.' },
            },
            required: ['uid', 'value'],
            additionalProperties: false,
          },
          description: 'Ordered list of { uid, value } items to fill.',
        },
        includeSnapshot: {
          type: 'boolean',
          description: 'Include a fresh take_snapshot after filling all elements. Default is false.',
        },
      },
      required: ['pageId', 'elements'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'type_text',
    description: 'Type text into the currently focused element, optionally followed by a submitKey (e.g. "Enter").',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {
          type: 'integer',
          description: 'Target permitted page ID.',
        },
        text: {
          type: 'string',
          description: 'Text to insert.',
        },
        submitKey: {
          type: 'string',
          description: 'Optional key or key combination to press after typing (e.g. "Enter", "Tab").',
        },
      },
      required: ['pageId', 'text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'press_key',
    description:
      'Press a key or key combination (e.g. "Enter", "Escape", "Control+A", "Control++", "Control+Shift+R").',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {
          type: 'integer',
          description: 'Target permitted page ID.',
        },
        key: {
          type: 'string',
          description: 'Key name or combination with modifiers Control, Shift, Alt, Meta.',
        },
        includeSnapshot: {
          type: 'boolean',
          description: 'Include a fresh take_snapshot after pressing the key. Default is false.',
        },
      },
      required: ['pageId', 'key'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'hover',
    description: 'Move the pointer over an element by its uid from the latest take_snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {
          type: 'integer',
          description: 'Target permitted page ID.',
        },
        uid: {
          type: 'string',
          description: 'Element uid from the latest take_snapshot.',
        },
        includeSnapshot: {
          type: 'boolean',
          description: 'Include a fresh take_snapshot after hovering. Default is false.',
        },
      },
      required: ['pageId', 'uid'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'drag',
    description: 'Drag an element (from_uid) onto another element (to_uid).',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {
          type: 'integer',
          description: 'Target permitted page ID.',
        },
        from_uid: {
          type: 'string',
          description: 'Source element uid.',
        },
        to_uid: {
          type: 'string',
          description: 'Destination element uid.',
        },
        includeSnapshot: {
          type: 'boolean',
          description: 'Include a fresh take_snapshot after dragging. Default is false.',
        },
      },
      required: ['pageId', 'from_uid', 'to_uid'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'handle_dialog',
    description: 'Accept or dismiss an open JavaScript dialog (alert/confirm/prompt/beforeunload).',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {
          type: 'integer',
          description: 'Target permitted page ID.',
        },
        action: {
          type: 'string',
          enum: ['accept', 'dismiss'],
          description: 'Whether to accept or dismiss the dialog.',
        },
        promptText: {
          type: 'string',
          description: 'Optional text to enter for window.prompt dialogs.',
        },
      },
      required: ['pageId', 'action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'evaluate_script',
    description:
      'Evaluate a JavaScript function inside an AI-created page (requires pageId). Not allowed on user-shared pages. Timeout defaults to 15000ms and is capped at 60000ms.',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {
          type: 'integer',
          description: 'Target AI-created page ID.',
        },
        function: {
          type: 'string',
          description:
            'JavaScript function declaration or arrow function, e.g. `() => document.title` or `(el) => el.innerText`.',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of element uids from the latest take_snapshot to pass as arguments.',
        },
        timeout: {
          type: 'integer',
          description: 'Maximum execution time in milliseconds (capped at 60000ms; 0 or omitted uses default 15000ms).',
        },
      },
      required: ['pageId', 'function'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'end_session',
    description:
      'Detach chrome.debugger from all tabs so the debugging banner disappears. Call when finished with browser work.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
];

// Alias kept for backwards compatibility with any callers referencing PHASE0_TOOLS.
export const PHASE0_TOOLS = ALL_TOOLS;

const TOOL_MAP = new Map(ALL_TOOLS.map((t) => [t.name, t]));
const NON_PAGE_SCOPED_TOOLS = new Set(['list_pages', 'new_page', 'end_session']);
const TIMEOUT_CAPPED_TOOLS = new Set(['new_page', 'navigate_page', 'wait_for', 'evaluate_script']);

export function validateHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return { ok: false, reason: 'URL must be a non-empty string.' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: `Invalid URL format: "${rawUrl}".` };
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return {
      ok: false,
      reason: `Disallowed URL scheme "${parsed.protocol}". Only http: and https: URLs are permitted.`,
    };
  }
  return { ok: true, url: parsed.href };
}

export function validateToolCall(toolName, rawArgs) {
  const tool = TOOL_MAP.get(toolName);
  if (!tool) {
    return { ok: false, error: `Tool "${toolName}" is not permitted by agy-chrome.` };
  }

  const args = rawArgs === undefined ? {} : rawArgs;
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: `Invalid arguments for "${toolName}": expected a JSON object.` };
  }

  let byteLen;
  try {
    byteLen = Buffer.byteLength(JSON.stringify(args), 'utf8');
  } catch {
    return { ok: false, error: `Arguments for "${toolName}" are not JSON-serializable.` };
  }
  if (byteLen > MAX_ARGS_UTF8_BYTES) {
    return {
      ok: false,
      error: `Arguments for "${toolName}" exceed the 512 KB limit (${byteLen} UTF-8 bytes).`,
    };
  }

  const schemaProps = new Set(Object.keys(tool.inputSchema?.properties ?? {}));
  const hiddenProps = HIDDEN_ALLOWED_PARAMS[toolName];
  const toolStripped = TOOL_STRIPPED_PARAMS[toolName];

  for (const key of Object.keys(args)) {
    if (STRIPPED_PARAMS.has(key)) {
      return { ok: false, error: `Parameter "${key}" is disabled and blocked by agy-chrome.` };
    }
    if (toolStripped?.has(key)) {
      return {
        ok: false,
        error: `Parameter "${key}" on ${toolName} is disabled. Use viewport-only take_screenshot or prefer take_snapshot.`,
      };
    }
    if (!schemaProps.has(key) && !hiddenProps?.has(key)) {
      return { ok: false, error: `Unexpected parameter "${key}" for tool "${toolName}".` };
    }
  }

  const normalized = { ...args };

  if (TIMEOUT_CAPPED_TOOLS.has(toolName) && normalized.timeout !== undefined) {
    if (
      typeof normalized.timeout !== 'number' ||
      !Number.isInteger(normalized.timeout) ||
      normalized.timeout < 0
    ) {
      return { ok: false, error: `Invalid timeout for "${toolName}": expected a non-negative integer.` };
    }
    if (normalized.timeout > 0) {
      normalized.timeout = Math.min(normalized.timeout, MAX_TOOL_TIMEOUT_MS);
    }
  }

  if (toolName === 'list_pages') {
    if (normalized.includeDiagnostics !== undefined && typeof normalized.includeDiagnostics !== 'boolean') {
      return { ok: false, error: 'list_pages parameter "includeDiagnostics" must be a boolean.' };
    }
    if (normalized.diagnosticsLimit !== undefined) {
      if (
        typeof normalized.diagnosticsLimit !== 'number' ||
        !Number.isInteger(normalized.diagnosticsLimit) ||
        normalized.diagnosticsLimit <= 0
      ) {
        return { ok: false, error: 'list_pages parameter "diagnosticsLimit" must be a positive integer.' };
      }
    }
    return { ok: true, normalizedArgs: normalized };
  }

  if (toolName === 'end_session') {
    return { ok: true, normalizedArgs: {} };
  }

  if (toolName === 'new_page') {
    const urlCheck = validateHttpUrl(normalized.url);
    if (!urlCheck.ok) {
      return { ok: false, error: `new_page rejected: ${urlCheck.reason}` };
    }
    normalized.url = urlCheck.url;
    if (normalized.background !== undefined && typeof normalized.background !== 'boolean') {
      return { ok: false, error: 'new_page parameter "background" must be a boolean.' };
    }
    if (normalized.background === undefined) {
      normalized.background = true;
    }
    normalized.requestId = crypto.randomUUID();
    return { ok: true, normalizedArgs: normalized };
  }

  if (!NON_PAGE_SCOPED_TOOLS.has(toolName)) {
    const { pageId } = normalized;
    if (typeof pageId !== 'number' || !Number.isInteger(pageId) || pageId <= 0) {
      return {
        ok: false,
        error: `Tool "${toolName}" requires a positive integer pageId. Call list_pages or open a tab via new_page.`,
      };
    }
  }

  if (toolName === 'select_page') {
    if (normalized.bringToFront !== undefined && typeof normalized.bringToFront !== 'boolean') {
      return { ok: false, error: 'select_page parameter "bringToFront" must be a boolean.' };
    }
    normalized.bringToFront = false;
    return { ok: true, normalizedArgs: normalized };
  }

  if (toolName === 'close_page') {
    return { ok: true, normalizedArgs: normalized };
  }

  if (toolName === 'navigate_page') {
    const navType = normalized.type ?? 'url';
    if (!['url', 'back', 'forward', 'reload'].includes(navType)) {
      return { ok: false, error: `Invalid navigate_page type "${String(navType)}".` };
    }
    normalized.type = navType;
    if (navType === 'url' || normalized.url !== undefined) {
      const urlCheck = validateHttpUrl(normalized.url);
      if (!urlCheck.ok) {
        return { ok: false, error: `navigate_page rejected: ${urlCheck.reason}` };
      }
      normalized.url = urlCheck.url;
    }
    if (normalized.ignoreCache !== undefined && typeof normalized.ignoreCache !== 'boolean') {
      return { ok: false, error: 'navigate_page parameter "ignoreCache" must be a boolean.' };
    }
    return { ok: true, normalizedArgs: normalized };
  }

  if (toolName === 'wait_for') {
    const rawText = normalized.text;
    const textList = typeof rawText === 'string' ? [rawText] : rawText;
    if (
      !Array.isArray(textList) ||
      textList.length === 0 ||
      !textList.every((s) => typeof s === 'string' && s.length > 0)
    ) {
      return { ok: false, error: 'wait_for requires "text" to be a non-empty array of non-empty strings.' };
    }
    normalized.text = textList;
    if (normalized.visible !== undefined && typeof normalized.visible !== 'boolean') {
      return { ok: false, error: 'wait_for parameter "visible" must be a boolean.' };
    }
    return { ok: true, normalizedArgs: normalized };
  }

  if (toolName === 'take_snapshot') {
    if (normalized.verbose !== undefined && typeof normalized.verbose !== 'boolean') {
      return { ok: false, error: 'take_snapshot parameter "verbose" must be a boolean.' };
    }
    return { ok: true, normalizedArgs: normalized };
  }

  if (toolName === 'take_screenshot') {
    if (normalized.format !== undefined) {
      if (!['jpeg', 'png', 'webp'].includes(normalized.format)) {
        return { ok: false, error: 'take_screenshot parameter "format" must be "jpeg", "png", or "webp".' };
      }
    } else {
      normalized.format = 'jpeg';
    }
    if (normalized.quality !== undefined) {
      if (
        typeof normalized.quality !== 'number' ||
        !Number.isFinite(normalized.quality) ||
        normalized.quality < 0 ||
        normalized.quality > 100
      ) {
        return { ok: false, error: 'take_screenshot parameter "quality" must be a number between 0 and 100.' };
      }
    }
    return { ok: true, normalizedArgs: normalized };
  }

  if (toolName === 'click') {
    if (typeof normalized.uid !== 'string' || normalized.uid.trim().length === 0) {
      return { ok: false, error: 'click requires a non-empty string "uid".' };
    }
    if (normalized.dblClick !== undefined && typeof normalized.dblClick !== 'boolean') {
      return { ok: false, error: 'click parameter "dblClick" must be a boolean.' };
    }
    if (normalized.includeSnapshot !== undefined && typeof normalized.includeSnapshot !== 'boolean') {
      return { ok: false, error: 'click parameter "includeSnapshot" must be a boolean.' };
    }
    return { ok: true, normalizedArgs: normalized };
  }

  if (toolName === 'hover') {
    if (typeof normalized.uid !== 'string' || normalized.uid.trim().length === 0) {
      return { ok: false, error: 'hover requires a non-empty string "uid".' };
    }
    if (normalized.includeSnapshot !== undefined && typeof normalized.includeSnapshot !== 'boolean') {
      return { ok: false, error: 'hover parameter "includeSnapshot" must be a boolean.' };
    }
    return { ok: true, normalizedArgs: normalized };
  }

  if (toolName === 'drag') {
    if (typeof normalized.from_uid !== 'string' || normalized.from_uid.trim().length === 0) {
      return { ok: false, error: 'drag requires a non-empty string "from_uid".' };
    }
    if (typeof normalized.to_uid !== 'string' || normalized.to_uid.trim().length === 0) {
      return { ok: false, error: 'drag requires a non-empty string "to_uid".' };
    }
    if (normalized.includeSnapshot !== undefined && typeof normalized.includeSnapshot !== 'boolean') {
      return { ok: false, error: 'drag parameter "includeSnapshot" must be a boolean.' };
    }
    return { ok: true, normalizedArgs: normalized };
  }

  if (toolName === 'fill') {
    if (typeof normalized.uid !== 'string' || normalized.uid.trim().length === 0) {
      return { ok: false, error: 'fill requires a non-empty string "uid".' };
    }
    if (typeof normalized.value !== 'string') {
      return { ok: false, error: 'fill requires a string "value".' };
    }
    if (normalized.includeSnapshot !== undefined && typeof normalized.includeSnapshot !== 'boolean') {
      return { ok: false, error: 'fill parameter "includeSnapshot" must be a boolean.' };
    }
    return { ok: true, normalizedArgs: normalized };
  }

  if (toolName === 'fill_form') {
    if (!Array.isArray(normalized.elements) || normalized.elements.length === 0) {
      return { ok: false, error: 'fill_form requires a non-empty "elements" array.' };
    }
    for (let i = 0; i < normalized.elements.length; i++) {
      const item = normalized.elements[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, error: `fill_form elements[${i}] must be an object with "uid" and "value".` };
      }
      for (const k of Object.keys(item)) {
        if (k !== 'uid' && k !== 'value') {
          return { ok: false, error: `Unexpected property "${k}" in fill_form elements[${i}].` };
        }
      }
      if (typeof item.uid !== 'string' || item.uid.trim().length === 0) {
        return { ok: false, error: `fill_form elements[${i}].uid must be a non-empty string.` };
      }
      if (typeof item.value !== 'string') {
        return { ok: false, error: `fill_form elements[${i}].value must be a string.` };
      }
    }
    if (normalized.includeSnapshot !== undefined && typeof normalized.includeSnapshot !== 'boolean') {
      return { ok: false, error: 'fill_form parameter "includeSnapshot" must be a boolean.' };
    }
    return { ok: true, normalizedArgs: normalized };
  }

  if (toolName === 'type_text') {
    if (typeof normalized.text !== 'string') {
      return { ok: false, error: 'type_text requires a string "text".' };
    }
    if (normalized.submitKey !== undefined && typeof normalized.submitKey !== 'string') {
      return { ok: false, error: 'type_text parameter "submitKey" must be a string.' };
    }
    return { ok: true, normalizedArgs: normalized };
  }

  if (toolName === 'press_key') {
    if (typeof normalized.key !== 'string' || normalized.key.trim().length === 0) {
      return { ok: false, error: 'press_key requires a non-empty string "key".' };
    }
    if (normalized.includeSnapshot !== undefined && typeof normalized.includeSnapshot !== 'boolean') {
      return { ok: false, error: 'press_key parameter "includeSnapshot" must be a boolean.' };
    }
    return { ok: true, normalizedArgs: normalized };
  }

  if (toolName === 'handle_dialog') {
    if (!['accept', 'dismiss'].includes(normalized.action)) {
      return { ok: false, error: 'handle_dialog requires "action" to be "accept" or "dismiss".' };
    }
    if (normalized.promptText !== undefined && typeof normalized.promptText !== 'string') {
      return { ok: false, error: 'handle_dialog parameter "promptText" must be a string.' };
    }
    return { ok: true, normalizedArgs: normalized };
  }

  if (toolName === 'evaluate_script') {
    if (typeof normalized.function !== 'string' || normalized.function.trim().length === 0) {
      return { ok: false, error: 'evaluate_script requires a non-empty "function" string.' };
    }
    if (normalized.args !== undefined) {
      if (!Array.isArray(normalized.args) || !normalized.args.every((a) => typeof a === 'string' && a.length > 0)) {
        return { ok: false, error: 'evaluate_script parameter "args" must be an array of non-empty uid strings.' };
      }
    }
    return { ok: true, normalizedArgs: normalized };
  }

  return { ok: true, normalizedArgs: normalized };
}
