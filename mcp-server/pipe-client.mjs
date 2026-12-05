import net from 'node:net';
import { NdjsonDecoder, resolvePipeName } from '../native-host/nm-protocol.mjs';

export const DEFAULT_REQUEST_TIMEOUT_MS = 100_000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;

export class PipeUnavailableError extends Error {
  constructor(pipePath, causeMessage) {
    super(
      `Chrome is not connected (pipe "${pipePath}" unavailable: ${causeMessage}). ` +
        'Next step: Confirm Google Chrome is running, the "Antigravity in Chrome" v2 extension is loaded and enabled, ' +
        'and the Native Messaging host is registered via install/install-host.ps1.',
    );
    this.name = 'PipeUnavailableError';
    this.code = 'PIPE_UNAVAILABLE';
    this.pipePath = pipePath;
  }
}

export class PipeBridgeClient {
  #pipePath;
  #requestTimeoutMs;
  #connectTimeoutMs;
  #socket = null;
  #socketId = 0;
  #connectPromise = null;
  #pending = new Map();
  #nextReqId = 1;
  #closed = false;

  constructor(options = {}) {
    this.#pipePath = options.pipePath ?? resolvePipeName();
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  getPipePath() {
    return this.#pipePath;
  }

  isConnected() {
    return this.#socket !== null && !this.#socket.destroyed && this.#socket.writable;
  }

  #failPendingForSocket(targetSocketId, err) {
    for (const [id, entry] of this.#pending.entries()) {
      if (targetSocketId !== null && entry.socketId !== targetSocketId) {
        continue;
      }
      clearTimeout(entry.timer);
      entry.reject(err);
      this.#pending.delete(id);
    }
  }

  #handleSocketMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return;
    }
    const id = msg.id !== undefined && msg.id !== null ? String(msg.id) : null;
    if (!id || !this.#pending.has(id)) {
      return;
    }
    const entry = this.#pending.get(id);
    this.#pending.delete(id);
    clearTimeout(entry.timer);
    if (msg.ok === false) {
      entry.reject(new Error(msg.error || 'Native host returned an error.'));
    } else {
      entry.resolve(msg.result);
    }
  }

  async #ensureConnected() {
    if (this.#closed) {
      throw new Error('PipeBridgeClient is closed.');
    }
    if (this.isConnected()) {
      return { socket: this.#socket, socketId: this.#socketId };
    }
    if (this.#connectPromise) {
      return this.#connectPromise;
    }

    this.#connectPromise = new Promise((resolve, reject) => {
      const socket = net.createConnection(this.#pipePath);
      const mySocketId = ++this.#socketId;
      let settled = false;

      const connectTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new PipeUnavailableError(this.#pipePath, `connect timed out after ${this.#connectTimeoutMs}ms`));
        }
      }, this.#connectTimeoutMs);

      const decoder = new NdjsonDecoder({
        onMessage: (msg) => this.#handleSocketMessage(msg),
        onError: (err) => {
          this.#failPendingForSocket(mySocketId, err);
        },
      });

      socket.once('connect', () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(connectTimer);
        this.#socket = socket;
        resolve({ socket, socketId: mySocketId });
      });

      socket.on('data', (chunk) => decoder.push(chunk));

      socket.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          const code = err?.code || (err instanceof Error ? err.message : String(err));
          reject(new PipeUnavailableError(this.#pipePath, code));
          return;
        }
        if (this.#socket === socket) {
          this.#socket = null;
        }
        this.#failPendingForSocket(
          mySocketId,
          new PipeUnavailableError(
            this.#pipePath,
            err instanceof Error ? err.message : String(err),
          ),
        );
      });

      socket.on('end', () => {
        if (this.#socket === socket) {
          this.#socket = null;
        }
      });

      socket.on('close', () => {
        if (this.#socket === socket) {
          this.#socket = null;
        }
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          reject(new PipeUnavailableError(this.#pipePath, 'connection closed before ready'));
          return;
        }
        this.#failPendingForSocket(
          mySocketId,
          new PipeUnavailableError(this.#pipePath, 'pipe disconnected'),
        );
      });
    }).finally(() => {
      this.#connectPromise = null;
    });

    return this.#connectPromise;
  }

  async request(payload, timeoutMs = this.#requestTimeoutMs) {
    const conn = this.isConnected()
      ? { socket: this.#socket, socketId: this.#socketId }
      : await this.#ensureConnected();
    const { socket, socketId } = conn;
    const id = String(this.#nextReqId++);
    const wireMsg = { ...payload, id };

    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending.delete(id)) {
          reject(
            new Error(
              `Request timed out after ${timeoutMs}ms waiting for Chrome extension response. ` +
                'Next step: Confirm Chrome is responsive and retry, or call list_pages.',
            ),
          );
        }
      }, timeoutMs);

      this.#pending.set(id, { resolve, reject, timer, socketId });

      try {
        socket.write(`${JSON.stringify(wireMsg)}\n`, 'utf8', (err) => {
          if (err && this.#pending.delete(id)) {
            clearTimeout(timer);
            reject(new PipeUnavailableError(this.#pipePath, err.message));
          }
        });
      } catch (err) {
        if (this.#pending.delete(id)) {
          clearTimeout(timer);
          reject(
            new PipeUnavailableError(
              this.#pipePath,
              err instanceof Error ? err.message : String(err),
            ),
          );
        }
      }
    });
  }

  async close() {
    this.#closed = true;
    this.#failPendingForSocket(null, new Error('PipeBridgeClient closed.'));
    if (this.#socket) {
      const sock = this.#socket;
      this.#socket = null;
      try {
        sock.end();
        sock.destroy();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}
