import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  MAX_EXT_TO_HOST_BYTES,
  MAX_HOST_TO_EXT_BYTES,
  NativeMessageDecoder,
  NdjsonDecoder,
  encodeNativeMessage,
  resolvePipeName,
} from './nm-protocol.mjs';

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const LISTEN_RETRY_COUNT = 2;
const LISTEN_RETRY_DELAY_MS = 100;
const WATCHER_ACK_TIMEOUT_MS = 1_000;
const WATCHER_RECLAIM_BASE_DELAY_MS = 25;
const WATCHER_RECLAIM_JITTER_MS = 35;
const WATCHER_ERROR_BACKOFF_MS = 200;
const BROWSER_DETECT_TIMEOUT_MS = 8_000;
const BROWSER_DETECT_RETRY_DELAY_MS = 2_000;

const KNOWN_BROWSERS = new Map([
  ['chrome.exe', 'Chrome'],
  ['msedge.exe', 'Edge'],
  ['brave.exe', 'Brave'],
  ['chromium.exe', 'Chromium'],
  ['chrome', 'Chrome'],
  ['msedge', 'Edge'],
  ['brave', 'Brave'],
  ['chromium', 'Chromium'],
]);

export function mapBrowserExeToInfo(exeName) {
  const clean = typeof exeName === 'string' ? path.basename(exeName.trim()) : '';
  const lower = clean.toLowerCase();
  if (!lower) {
    return { name: 'Unknown', exe: '' };
  }
  const known = KNOWN_BROWSERS.get(lower);
  if (known) {
    return { name: known, exe: clean };
  }
  return { name: clean.replace(/\.exe$/i, ''), exe: clean };
}

export async function detectParentBrowserInfo(pid = process.pid, { timeoutMs = BROWSER_DETECT_TIMEOUT_MS } = {}) {
  if (process.platform !== 'win32') {
    return { name: 'Unknown', exe: '' };
  }
  const psScript = [
    `$cur = ${Number(pid) || process.pid};`,
    '$map = @{};',
    'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name | ForEach-Object { $map[[int]$_.ProcessId] = $_ };',
    '$names = @();',
    'for ($i = 0; $i -lt 8; $i++) {',
    '  if (-not $map.ContainsKey($cur)) { break }',
    '  $p = $map[$cur];',
    '  $ppid = [int]$p.ParentProcessId;',
    '  if ($ppid -le 0 -or $ppid -eq $cur -or -not $map.ContainsKey($ppid)) { break }',
    '  $parent = $map[$ppid];',
    '  if ($parent.Name) { $names += $parent.Name }',
    '  $cur = $ppid;',
    '}',
    'Write-Output ($names -join "`n")',
  ].join(' ');

  return await new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') {
          resolve({ name: 'Unknown', exe: '' });
          return;
        }
        const candidates = stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        for (const exe of candidates) {
          if (KNOWN_BROWSERS.has(exe.toLowerCase())) {
            resolve(mapBrowserExeToInfo(exe));
            return;
          }
        }
        const fallback = candidates.find((c) => c.toLowerCase() !== 'cmd.exe' && c.toLowerCase() !== 'conhost.exe');
        resolve(mapBrowserExeToInfo(fallback || ''));
      },
    );
  });
}

function resolveDefaultLogPath() {
  const base = process.env.LOCALAPPDATA || os.tmpdir();
  return path.join(base, 'agy-in-chrome', 'host.log');
}

export function createFileLogger(logPath = resolveDefaultLogPath()) {
  let dirReady = false;
  const ensureDir = () => {
    if (dirReady) {
      return;
    }
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      dirReady = true;
    } catch {
      // Ignore logging directory failures; never write to stdout.
    }
  };

  const rotateIfNeeded = () => {
    try {
      const stat = fs.statSync(logPath);
      if (stat.size > MAX_LOG_BYTES) {
        const oldPath = `${logPath}.old`;
        try {
          fs.unlinkSync(oldPath);
        } catch {
          // Ignore if no previous rotated log exists.
        }
        fs.renameSync(logPath, oldPath);
      }
    } catch {
      // Ignore if file does not exist yet.
    }
  };

  return function log(level, message, meta) {
    ensureDir();
    rotateIfNeeded();
    const ts = new Date().toISOString();
    const suffix = meta !== undefined ? ` ${JSON.stringify(meta)}` : '';
    const line = `[${ts}] [${level}] [pid:${process.pid}] ${message}${suffix}\n`;
    try {
      fs.appendFileSync(logPath, line, 'utf8');
    } catch {
      // Never throw or write to stdout on log failure.
    }
  };
}

function writePipeJson(socket, obj) {
  if (!socket || socket.destroyed || !socket.writable) {
    return;
  }
  try {
    socket.write(`${JSON.stringify(obj)}\n`, 'utf8');
  } catch {
    // Ignore write errors on closing sockets.
  }
}

export class NativeHostBridge {
  #stdin;
  #stdout;
  #pipePath;
  #log;
  #allowDevConfig;
  #browserInfo;
  #detectBrowser;
  #browserDetectRetryDelayMs;
  #watcherReclaimBaseDelayMs;
  #watcherReclaimJitterMs;
  #server = null;
  #connections = new Map();
  #watcherSockets = new Map();
  #pending = new Map();
  #nextConnId = 1;
  #stdoutWriteQueue = Promise.resolve();
  #stdinBound = false;
  #mode = 'idle'; // 'idle' | 'owner' | 'watcher'
  #readySent = false;
  #browserDetectionStarted = false;
  #browserDetectRetryTimer = null;
  #browserDetectRetryResolve = null;
  #watcherClientSocket = null;
  #watcherRetryTimer = null;
  #watcherRetryResolve = null;
  #watcherLoopActive = false;
  #lastConflictOwnerKey = null;
  #closed = false;
  #onShutdown;

  constructor({
    stdin,
    stdout,
    pipePath,
    log,
    onShutdown,
    allowDevConfig,
    browserInfo,
    detectBrowser = null,
    browserDetectRetryDelayMs = BROWSER_DETECT_RETRY_DELAY_MS,
    watcherReclaimBaseDelayMs = WATCHER_RECLAIM_BASE_DELAY_MS,
    watcherReclaimJitterMs = WATCHER_RECLAIM_JITTER_MS,
  }) {
    this.#stdin = stdin;
    this.#stdout = stdout;
    this.#pipePath = pipePath;
    this.#log = log ?? (() => {});
    this.#onShutdown = onShutdown ?? (() => {});
    this.#allowDevConfig =
      allowDevConfig !== undefined ? Boolean(allowDevConfig) : process.env.AGY_IN_CHROME_DEV === '1';
    this.#browserInfo =
      browserInfo && typeof browserInfo === 'object'
        ? {
            name: typeof browserInfo.name === 'string' && browserInfo.name ? browserInfo.name : 'Unknown',
            exe: typeof browserInfo.exe === 'string' ? browserInfo.exe : '',
          }
        : { name: 'Unknown', exe: '' };
    this.#detectBrowser = typeof detectBrowser === 'function' ? detectBrowser : null;
    this.#browserDetectRetryDelayMs = browserDetectRetryDelayMs;
    this.#watcherReclaimBaseDelayMs = watcherReclaimBaseDelayMs;
    this.#watcherReclaimJitterMs = watcherReclaimJitterMs;
  }

  getMode() {
    return this.#mode;
  }

  getMcpClientCount() {
    return this.#connections.size;
  }

  getWatcherCount() {
    return this.#watcherSockets.size;
  }

  getBrowserInfo() {
    return { ...this.#browserInfo };
  }

  updateBrowserInfo(info) {
    if (!info || typeof info !== 'object') {
      return false;
    }
    const name = typeof info.name === 'string' ? info.name.trim() : '';
    const exe = typeof info.exe === 'string' ? info.exe.trim() : '';
    if (!name || name === 'Unknown') {
      return false;
    }
    const changed = this.#browserInfo.name !== name || this.#browserInfo.exe !== exe;
    this.#browserInfo = { name, exe };
    if (changed && this.#readySent && !this.#closed) {
      this.#log('INFO', 'Updated detected browser info', { browser: this.#browserInfo });
      this.#sendToExtension({
        type: 'host_browser_info',
        browser: this.#browserInfo,
        ts: Date.now(),
      }).catch((err) => {
        this.#log('WARN', 'Failed to send host_browser_info notification', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
      for (const ws of this.#watcherSockets.values()) {
        writePipeJson(ws, {
          type: 'watcher_owner_update',
          hostPid: process.pid,
          pipePath: this.#pipePath,
          browser: this.#browserInfo,
          ts: Date.now(),
        });
      }
    }
    return changed;
  }

  #startBrowserDetectionIfNeeded() {
    if (
      this.#closed ||
      this.#mode !== 'owner' ||
      this.#browserDetectionStarted ||
      !this.#detectBrowser ||
      (this.#browserInfo.name && this.#browserInfo.name !== 'Unknown')
    ) {
      return;
    }
    this.#browserDetectionStarted = true;
    void (async () => {
      try {
        const first = await this.#detectBrowser();
        if (this.#closed || this.#mode !== 'owner') {
          return;
        }
        if (first && first.name && first.name !== 'Unknown') {
          this.updateBrowserInfo(first);
          return;
        }
        await new Promise((resolve) => {
          this.#browserDetectRetryResolve = resolve;
          this.#browserDetectRetryTimer = setTimeout(() => {
            this.#browserDetectRetryTimer = null;
            this.#browserDetectRetryResolve = null;
            resolve();
          }, this.#browserDetectRetryDelayMs);
        });
        if (this.#closed || this.#mode !== 'owner') {
          return;
        }
        const retry = await this.#detectBrowser();
        if (!this.#closed && this.#mode === 'owner' && retry && retry.name && retry.name !== 'Unknown') {
          this.updateBrowserInfo(retry);
        }
      } catch (err) {
        this.#log('WARN', 'Parent browser detection failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  }

  #sendToExtension(obj) {
    const frame = encodeNativeMessage(obj, MAX_HOST_TO_EXT_BYTES);
    const task = this.#stdoutWriteQueue.then(
      () =>
        new Promise((resolve, reject) => {
          if (this.#closed) {
            reject(new Error('Native host stdout is closed.'));
            return;
          }
          const ok = this.#stdout.write(frame, (err) => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          });
          if (!ok) {
            this.#stdout.once('drain', () => {});
          }
        }),
    );
    this.#stdoutWriteQueue = task.catch(() => {});
    return task;
  }

  #handleExtensionMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      this.#log('WARN', 'Ignored non-object message from extension');
      return;
    }

    if (msg.type === 'host_hello') {
      this.#log('INFO', 'Received host_hello from extension', {
        version: msg.version ?? null,
      });
      return;
    }

    const wireId = msg.id;
    if (typeof wireId !== 'string' || !this.#pending.has(wireId)) {
      this.#log('WARN', 'Received response for unknown or expired wireId', { wireId });
      return;
    }

    const entry = this.#pending.get(wireId);
    this.#pending.delete(wireId);

    const out = { ...msg, id: entry.origId };
    writePipeJson(entry.socket, out);
  }

  #handlePipeMessage(connId, socket, msg) {
    if (!msg || typeof msg !== 'object') {
      return;
    }

    // Standby watcher handshake: move socket out of MCP client tracking and never forward tool traffic.
    if (msg.type === 'watcher_hello') {
      if (this.#connections.delete(connId)) {
        this.#watcherSockets.set(connId, socket);
      }
      this.#log('INFO', 'Standby watcher registered on pipe', {
        connId,
        watchers: this.#watcherSockets.size,
        activeClients: this.#connections.size,
      });
      writePipeJson(socket, {
        type: 'watcher_ack',
        hostPid: process.pid,
        pipePath: this.#pipePath,
        browser: this.#browserInfo,
        ts: Date.now(),
      });
      return;
    }

    if (this.#watcherSockets.has(connId)) {
      // Watchers never send or receive tool traffic.
      return;
    }

    const origId = msg.id;
    if (origId === undefined || origId === null) {
      writePipeJson(socket, {
        id: null,
        ok: false,
        error: 'Request is missing required "id" field.',
      });
      return;
    }

    if (msg.type === 'host_ping') {
      writePipeJson(socket, {
        id: origId,
        ok: true,
        result: {
          hostPid: process.pid,
          pipePath: this.#pipePath,
          browser: this.#browserInfo,
          activeMcpClients: this.#connections.size,
          devConfigEnabled: this.#allowDevConfig,
          ts: Date.now(),
        },
      });
      return;
    }

    if (msg.type === 'set_test_config' && !this.#allowDevConfig) {
      this.#log('WARN', 'Rejected set_test_config because AGY_IN_CHROME_DEV=1 is not set', {
        connId,
      });
      writePipeJson(socket, {
        id: origId,
        ok: false,
        error:
          'set_test_config is a development-only command and is disabled by default. ' +
          'Start the browser/host with environment variable AGY_IN_CHROME_DEV=1 to enable it.',
      });
      return;
    }

    const wireId = `${connId}:${String(origId)}`;
    const forwarded = { ...msg, id: wireId };

    let encodedCheck;
    try {
      encodedCheck = encodeNativeMessage(forwarded, MAX_HOST_TO_EXT_BYTES);
    } catch (err) {
      this.#log('WARN', 'Rejected oversized message to extension', {
        wireId,
        error: err instanceof Error ? err.message : String(err),
      });
      writePipeJson(socket, {
        id: origId,
        ok: false,
        error: err instanceof Error ? err.message : 'Message exceeds Native Messaging 1 MB limit.',
      });
      return;
    }

    this.#pending.set(wireId, { connId, origId, socket });

    const task = this.#stdoutWriteQueue.then(
      () =>
        new Promise((resolve, reject) => {
          if (this.#closed) {
            reject(new Error('Native host stdout is closed.'));
            return;
          }
          this.#stdout.write(encodedCheck, (err) => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          });
        }),
    );
    this.#stdoutWriteQueue = task.catch(() => {});

    task.catch((err) => {
      if (this.#pending.delete(wireId)) {
        this.#log('ERROR', 'Failed writing frame to extension stdout', {
          wireId,
          error: err instanceof Error ? err.message : String(err),
        });
        writePipeJson(socket, {
          id: origId,
          ok: false,
          error: `Native host failed to forward request to Chrome extension: ${
            err instanceof Error ? err.message : String(err)
          }`,
        });
      }
    });
  }

  #cleanupConnection(connId) {
    const wasWatcher = this.#watcherSockets.delete(connId);
    const wasClient = this.#connections.delete(connId);
    for (const [wireId, entry] of this.#pending.entries()) {
      if (entry.connId === connId) {
        this.#pending.delete(wireId);
      }
    }
    return { wasWatcher, wasClient };
  }

  #bindStdinOnce() {
    if (this.#stdinBound) {
      return;
    }
    this.#stdinBound = true;

    const nmDecoder = new NativeMessageDecoder({
      maxBytes: MAX_EXT_TO_HOST_BYTES,
      onMessage: (msg) => this.#handleExtensionMessage(msg),
      onError: (err) => {
        this.#log('ERROR', 'Native messaging decode error', {
          error: err instanceof Error ? err.message : String(err),
        });
      },
    });

    this.#stdin.on('data', (chunk) => {
      nmDecoder.push(chunk);
    });
    this.#stdin.on('end', () => {
      this.#log('INFO', 'Native messaging stdin ended; shutting down host');
      void this.stop('stdin end');
    });
    this.#stdin.on('close', () => {
      this.#log('INFO', 'Native messaging stdin closed; shutting down host');
      void this.stop('stdin close');
    });
    this.#stdin.on('error', (err) => {
      this.#log('ERROR', 'Native messaging stdin error; shutting down host', {
        error: err instanceof Error ? err.message : String(err),
      });
      void this.stop('stdin error');
    });
  }

  async #tryBindPipeServer(retryCount = LISTEN_RETRY_COUNT) {
    const server = net.createServer((socket) => {
      const connId = this.#nextConnId++;
      this.#connections.set(connId, socket);
      this.#log('INFO', 'Pipe connection opened', {
        connId,
        activeClients: this.#connections.size,
      });

      const pipeDecoder = new NdjsonDecoder({
        onMessage: (msg) => this.#handlePipeMessage(connId, socket, msg),
        onError: (err) => {
          if (this.#watcherSockets.has(connId)) {
            return;
          }
          this.#log('WARN', 'Pipe NDJSON decode error', {
            connId,
            error: err instanceof Error ? err.message : String(err),
          });
          writePipeJson(socket, {
            id: null,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        },
      });

      socket.on('data', (chunk) => pipeDecoder.push(chunk));
      socket.on('error', (err) => {
        this.#log('WARN', 'Pipe client socket error', {
          connId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      socket.on('close', () => {
        const { wasWatcher } = this.#cleanupConnection(connId);
        this.#log('INFO', wasWatcher ? 'Standby watcher disconnected from pipe' : 'MCP client disconnected from pipe', {
          connId,
          activeClients: this.#connections.size,
          watchers: this.#watcherSockets.size,
        });
      });
    });

    let lastErr = null;
    for (let attempt = 1; attempt <= retryCount; attempt++) {
      if (this.#closed) {
        try {
          server.close();
        } catch {
          // Ignore cleanup errors.
        }
        return { ok: false, error: new Error('Bridge closed before listen completed.') };
      }
      try {
        await new Promise((resolve, reject) => {
          const onError = (err) => {
            server.off('listening', onListening);
            reject(err);
          };
          const onListening = () => {
            server.off('error', onError);
            resolve();
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(this.#pipePath);
        });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err && err.code === 'EADDRINUSE' && attempt < retryCount) {
          await new Promise((r) => setTimeout(r, LISTEN_RETRY_DELAY_MS));
          continue;
        }
        break;
      }
    }

    if (lastErr) {
      try {
        server.close();
      } catch {
        // Ignore cleanup errors.
      }
      return { ok: false, error: lastErr };
    }

    return { ok: true, server };
  }

  #activateOwnerServer(server) {
    this.#mode = 'owner';
    this.#lastConflictOwnerKey = null;
    this.#server = server;

    server.on('error', (err) => {
      this.#log('ERROR', 'Pipe server runtime error', {
        error: err instanceof Error ? err.message : String(err),
      });
    });

    this.#log('INFO', 'Pipe server listening (owner mode)', {
      pipePath: this.#pipePath,
      browser: this.#browserInfo,
      devConfigEnabled: this.#allowDevConfig,
    });
    this.#readySent = true;
    this.#sendToExtension({
      type: 'host_ready',
      pid: process.pid,
      pipePath: this.#pipePath,
      browser: this.#browserInfo,
      devConfigEnabled: this.#allowDevConfig,
      ts: Date.now(),
    }).catch((err) => {
      this.#log('WARN', 'Failed to send host_ready notification', {
        error: err instanceof Error ? err.message : String(err),
      });
    });

    // Only detect parent browser AFTER successfully acquiring the pipe (never in watcher mode).
    this.#startBrowserDetectionIfNeeded();
  }

  async #notifyConflictToExtension(ownerInfo) {
    if (this.#closed || this.#mode !== 'watcher') {
      return;
    }
    const rawName = typeof ownerInfo?.browser?.name === 'string' ? ownerInfo.browser.name.trim() : '';
    const activeBrowser = {
      name: rawName && rawName !== 'Unknown' ? rawName : 'another browser',
      exe: typeof ownerInfo?.browser?.exe === 'string' ? ownerInfo.browser.exe.trim() : '',
    };
    const activeHostPid = ownerInfo?.hostPid ?? null;
    const ownerKey = `${String(activeHostPid)}:${activeBrowser.name}:${activeBrowser.exe}`;
    if (this.#lastConflictOwnerKey === ownerKey) {
      return;
    }
    this.#lastConflictOwnerKey = ownerKey;
    await this.#sendToExtension({
      type: 'host_conflict',
      reason: 'pipe_in_use',
      activeBrowser,
      activeHostPid,
      currentBrowser: this.#browserInfo,
      pipePath: this.#pipePath,
      ts: Date.now(),
    }).catch(() => {});
  }

  #waitWatcherDelay(ms) {
    if (ms <= 0 || this.#closed) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.#watcherRetryResolve = resolve;
      this.#watcherRetryTimer = setTimeout(() => {
        this.#watcherRetryTimer = null;
        this.#watcherRetryResolve = null;
        resolve();
      }, ms);
    });
  }

  #connectAsWatcherOnce() {
    return new Promise((resolve) => {
      if (this.#closed) {
        resolve({ outcome: 'closed' });
        return;
      }

      let closedSettled = false;
      let ackTimer = null;

      const clearAckTimer = () => {
        if (ackTimer !== null) {
          clearTimeout(ackTimer);
          ackTimer = null;
        }
      };

      const sock = net.createConnection(this.#pipePath);
      this.#watcherClientSocket = sock;

      const dec = new NdjsonDecoder({
        onMessage: (msg) => {
          if (!msg || typeof msg !== 'object') {
            return;
          }
          if (msg.type === 'watcher_ack' || msg.type === 'watcher_owner_update') {
            clearAckTimer();
            void this.#notifyConflictToExtension(msg);
          }
        },
        onError: () => {},
      });

      const finishClosed = (outcome, errorCode = null) => {
        if (closedSettled) {
          return;
        }
        closedSettled = true;
        clearAckTimer();
        if (this.#watcherClientSocket === sock) {
          this.#watcherClientSocket = null;
        }
        resolve({ outcome, errorCode });
      };

      sock.on('connect', () => {
        if (this.#closed) {
          sock.destroy();
          return;
        }
        writePipeJson(sock, { type: 'watcher_hello', pid: process.pid, ts: Date.now() });
        ackTimer = setTimeout(() => {
          ackTimer = null;
          if (!closedSettled && !this.#closed && this.#mode === 'watcher') {
            void this.#notifyConflictToExtension(null);
          }
        }, WATCHER_ACK_TIMEOUT_MS);
      });

      sock.on('data', (chunk) => dec.push(chunk));
      sock.on('end', () => finishClosed('owner_ended'));
      sock.on('error', (err) => {
        const code = err?.code ?? null;
        finishClosed(code === 'ENOENT' ? 'pipe_missing' : 'socket_error', code);
      });
      sock.on('close', () => finishClosed('owner_closed'));
    });
  }

  #startWatcherLoop() {
    if (this.#watcherLoopActive || this.#closed) {
      return;
    }
    this.#watcherLoopActive = true;
    this.#mode = 'watcher';
    this.#log('INFO', 'Entering standby watcher mode on existing pipe', { pipePath: this.#pipePath });

    void (async () => {
      try {
        while (!this.#closed && this.#mode === 'watcher') {
          const watchRes = await this.#connectAsWatcherOnce();
          if (this.#closed) {
            return;
          }

          const jitter =
            this.#watcherReclaimJitterMs > 0
              ? Math.floor(Math.random() * this.#watcherReclaimJitterMs)
              : 0;
          const delayMs =
            watchRes.outcome === 'socket_error'
              ? WATCHER_ERROR_BACKOFF_MS
              : this.#watcherReclaimBaseDelayMs + jitter;

          await this.#waitWatcherDelay(delayMs);
          if (this.#closed) {
            return;
          }

          const claim = await this.#tryBindPipeServer(1);
          if (claim.ok) {
            this.#activateOwnerServer(claim.server);
            return;
          }
          if (claim.error?.code !== 'EADDRINUSE') {
            this.#log('ERROR', 'Watcher failed to reclaim pipe with unexpected error', {
              code: claim.error?.code ?? null,
              error: claim.error instanceof Error ? claim.error.message : String(claim.error),
            });
            await this.#waitWatcherDelay(WATCHER_ERROR_BACKOFF_MS);
          }
        }
      } finally {
        this.#watcherLoopActive = false;
      }
    })();
  }

  async start() {
    this.#log('INFO', 'Starting native host bridge', { pipePath: this.#pipePath });
    this.#bindStdinOnce();

    const bindRes = await this.#tryBindPipeServer(LISTEN_RETRY_COUNT);
    if (bindRes.ok) {
      this.#activateOwnerServer(bindRes.server);
      return { ok: true, mode: 'owner' };
    }

    const lastErr = bindRes.error;
    if (lastErr && lastErr.code === 'EADDRINUSE') {
      this.#log('INFO', 'Pipe already owned by another browser; staying resident as standby watcher', {
        pipePath: this.#pipePath,
      });
      this.#startWatcherLoop();
      return { ok: true, mode: 'watcher' };
    }

    this.#log('ERROR', 'Failed to bind pipe; exiting host', {
      code: lastErr?.code ?? null,
      error: lastErr instanceof Error ? lastErr.message : String(lastErr),
      pipePath: this.#pipePath,
    });
    await this.stop('listen failed');
    return { ok: false, error: lastErr };
  }

  async stop(reason = '') {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#log('INFO', 'Stopping native host bridge', { reason, mode: this.#mode });

    if (this.#browserDetectRetryTimer !== null) {
      clearTimeout(this.#browserDetectRetryTimer);
      this.#browserDetectRetryTimer = null;
    }
    if (this.#browserDetectRetryResolve) {
      const r = this.#browserDetectRetryResolve;
      this.#browserDetectRetryResolve = null;
      r();
    }
    if (this.#watcherRetryTimer !== null) {
      clearTimeout(this.#watcherRetryTimer);
      this.#watcherRetryTimer = null;
    }
    if (this.#watcherRetryResolve) {
      const r = this.#watcherRetryResolve;
      this.#watcherRetryResolve = null;
      r();
    }
    if (this.#watcherClientSocket) {
      const ws = this.#watcherClientSocket;
      this.#watcherClientSocket = null;
      try {
        ws.destroy();
      } catch {
        // Ignore cleanup errors.
      }
    }

    for (const [wireId, entry] of this.#pending.entries()) {
      writePipeJson(entry.socket, {
        id: entry.origId,
        ok: false,
        error: 'Chrome native messaging host disconnected while request was in flight.',
      });
      this.#pending.delete(wireId);
    }

    for (const socket of this.#connections.values()) {
      try {
        socket.end();
        socket.destroy();
      } catch {
        // Ignore cleanup errors.
      }
    }
    this.#connections.clear();

    for (const socket of this.#watcherSockets.values()) {
      try {
        socket.end();
        socket.destroy();
      } catch {
        // Ignore cleanup errors.
      }
    }
    this.#watcherSockets.clear();

    if (this.#server) {
      const srv = this.#server;
      this.#server = null;
      await new Promise((resolve) => {
        try {
          srv.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }

    this.#onShutdown(reason);
  }
}

async function main() {
  const log = createFileLogger();
  const pipePath = resolvePipeName();

  process.on('uncaughtException', (err) => {
    log('ERROR', 'Uncaught exception in native host', {
      error: err instanceof Error ? err.stack || err.message : String(err),
    });
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    log('ERROR', 'Unhandled rejection in native host', {
      reason: reason instanceof Error ? reason.stack || reason.message : String(reason),
    });
  });

  const bridge = new NativeHostBridge({
    stdin: process.stdin,
    stdout: process.stdout,
    pipePath,
    log,
    detectBrowser: () => detectParentBrowserInfo(process.pid),
    onShutdown: () => {
      process.exit(0);
    },
  });

  await bridge.start();
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  void main();
}
