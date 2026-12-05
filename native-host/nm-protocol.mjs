export const MAX_HOST_TO_EXT_BYTES = 1_000_000;
export const MAX_EXT_TO_HOST_BYTES = 64 * 1024 * 1024;
export const MAX_PIPE_LINE_BYTES = 65 * 1024 * 1024;

/**
 * Encode a JSON-serializable object into a Chrome Native Messaging frame
 * (4-byte little-endian length header + UTF-8 JSON bytes).
 */
export function encodeNativeMessage(obj, maxBytes = MAX_HOST_TO_EXT_BYTES) {
  const json = JSON.stringify(obj);
  const body = Buffer.from(json, 'utf8');
  if (body.length > maxBytes) {
    const err = new Error(
      `Native message size ${body.length} bytes exceeds limit of ${maxBytes} bytes.`,
    );
    err.code = 'MESSAGE_TOO_LARGE';
    err.byteLength = body.length;
    err.maxBytes = maxBytes;
    throw err;
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

/**
 * Incremental decoder for Chrome Native Messaging binary frames.
 */
export class NativeMessageDecoder {
  #buffer = Buffer.alloc(0);
  #maxBytes;
  #onMessage;
  #onError;

  constructor({ maxBytes = MAX_EXT_TO_HOST_BYTES, onMessage, onError }) {
    this.#maxBytes = maxBytes;
    this.#onMessage = onMessage;
    this.#onError = onError;
  }

  push(chunk) {
    if (!Buffer.isBuffer(chunk)) {
      chunk = Buffer.from(chunk);
    }
    if (chunk.length === 0) {
      return;
    }
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);

    while (this.#buffer.length >= 4) {
      const msgLen = this.#buffer.readUInt32LE(0);
      if (msgLen === 0) {
        this.#buffer = this.#buffer.subarray(4);
        continue;
      }
      if (msgLen > this.#maxBytes) {
        const err = new Error(
          `Incoming native message length ${msgLen} exceeds maximum ${this.#maxBytes} bytes.`,
        );
        err.code = 'INCOMING_MESSAGE_TOO_LARGE';
        this.#buffer = Buffer.alloc(0);
        this.#onError?.(err);
        return;
      }
      if (this.#buffer.length < 4 + msgLen) {
        return;
      }
      const payloadBuf = this.#buffer.subarray(4, 4 + msgLen);
      this.#buffer = this.#buffer.subarray(4 + msgLen);

      let parsed;
      try {
        parsed = JSON.parse(payloadBuf.toString('utf8'));
      } catch (err) {
        this.#onError?.(
          new Error(`Failed to parse native JSON payload: ${err instanceof Error ? err.message : String(err)}`),
        );
        continue;
      }
      this.#onMessage?.(parsed);
    }
  }
}

/**
 * Incremental decoder for newline-delimited JSON (NDJSON) over the local Named Pipe.
 */
export class NdjsonDecoder {
  #chunks = [];
  #bufferedBytes = 0;
  #maxBytes;
  #onMessage;
  #onError;

  constructor({ maxBytes = MAX_PIPE_LINE_BYTES, onMessage, onError }) {
    this.#maxBytes = maxBytes;
    this.#onMessage = onMessage;
    this.#onError = onError;
  }

  push(chunk) {
    if (!Buffer.isBuffer(chunk)) {
      chunk = Buffer.from(chunk, 'utf8');
    }
    let start = 0;
    while (start < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, start);
      if (nlIdx === -1) {
        const tail = chunk.subarray(start);
        this.#bufferedBytes += tail.length;
        if (this.#bufferedBytes > this.#maxBytes) {
          this.#chunks = [];
          this.#bufferedBytes = 0;
          const err = new Error(`NDJSON line exceeds maximum ${this.#maxBytes} bytes.`);
          err.code = 'LINE_TOO_LARGE';
          this.#onError?.(err);
          return;
        }
        this.#chunks.push(tail);
        return;
      }

      const part = chunk.subarray(start, nlIdx);
      const totalLen = this.#bufferedBytes + part.length;
      if (totalLen > this.#maxBytes) {
        this.#chunks = [];
        this.#bufferedBytes = 0;
        const err = new Error(`NDJSON line exceeds maximum ${this.#maxBytes} bytes.`);
        err.code = 'LINE_TOO_LARGE';
        this.#onError?.(err);
        start = nlIdx + 1;
        continue;
      }

      this.#chunks.push(part);
      const fullLine = Buffer.concat(this.#chunks, totalLen).toString('utf8').trim();
      this.#chunks = [];
      this.#bufferedBytes = 0;
      start = nlIdx + 1;

      if (fullLine.length === 0) {
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(fullLine);
      } catch (err) {
        this.#onError?.(
          new Error(`Failed to parse NDJSON line: ${err instanceof Error ? err.message : String(err)}`),
        );
        continue;
      }
      this.#onMessage?.(parsed);
    }
  }
}

export function resolvePipeName(usernameOverride) {
  if (process.env.AGY_CHROME_PIPE_NAME && process.env.AGY_CHROME_PIPE_NAME.trim().length > 0) {
    return process.env.AGY_CHROME_PIPE_NAME.trim();
  }
  const rawUser = usernameOverride || process.env.USERNAME || process.env.USER || 'user';
  const safeUser = String(rawUser).replace(/[^a-zA-Z0-9._-]/g, '_');
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\agy-in-chrome-${safeUser}`;
  }
  return `/tmp/agy-in-chrome-${safeUser}.sock`;
}
