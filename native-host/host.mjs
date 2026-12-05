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
const LISTEN_RETRY_COUNT = 3;
const LISTEN_RETRY_DELAY_MS = 250;
const CONFLICT_PROBE_TIMEOUT_MS = 1_000;
const BROWSER_DETECT_TIMEOUT_MS = 8_000;
const BROWSER_DETECT_INITIAL_WAIT_MS = 1_500;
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

function probeExistingPipeHost(pipePath) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // Ignore cleanup errors.
      }
      resolve(val);
    };

    const timer = setTimeout(() => finish(null), CONFLICT_PROBE_TIMEOUT_MS);
    const sock = net.createConnection(pipePath);
    const dec = new NdjsonDecoder({
      onMessage: (msg) => {
        if (msg && msg.id === 'conflict_probe' && msg.ok && msg.result) {
          finish(msg.result);
        }
      },
      onError: () => {},
    });

    sock.on('connect', () => {
      writePipeJson(sock, { id: 'conflict_probe', type: 'host_ping' });
    });
    sock.on('data', (chunk) => dec.push(chunk));
    sock.on('error', () => finish(null));
    sock.on('close', () => finish(null));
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
  #server = null;
  #connections = new Map();
  #pending = new Map();
  #nextConnId = 1;
  #stdoutWriteQueue = Promise.resolve();
  #readySent = false;
  #closed = false;
  #onShutdown;

  constructor({ stdin, stdout, pipePath, log, onShutdown, allowDevConfig, browserInfo }) {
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
    }
    return changed;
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
    this.#connections.delete(connId);
    for (const [wireId, entry] of this.#pending.entries()) {
      if (entry.connId === connId) {
        this.#pending.delete(wireId);
      }
    }
  }

  async start() {
    this.#log('INFO', 'Starting native host bridge', { pipePath: this.#pipePath });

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

    const server = net.createServer((socket) => {
      const connId = this.#nextConnId++;
      this.#connections.set(connId, socket);
      this.#log('INFO', 'MCP client connected to pipe', {
        connId,
        activeClients: this.#connections.size,
      });

      const pipeDecoder = new NdjsonDecoder({
        onMessage: (msg) => this.#handlePipeMessage(connId, socket, msg),
        onError: (err) => {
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
        this.#cleanupConnection(connId);
        this.#log('INFO', 'MCP client disconnected from pipe', {
          connId,
          activeClients: this.#connections.size,
        });
      });
    });

    this.#server = server;

    let lastErr = null;
    for (let attempt = 1; attempt <= LISTEN_RETRY_COUNT; attempt++) {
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
        if (err && err.code === 'EADDRINUSE' && attempt < LISTEN_RETRY_COUNT) {
          this.#log('WARN', 'Pipe path currently in use; retrying listen', {
            attempt,
            pipePath: this.#pipePath,
          });
          await new Promise((r) => setTimeout(r, LISTEN_RETRY_DELAY_MS));
          continue;
        }
        break;
      }
    }

    if (lastErr) {
      this.#log('ERROR', 'Failed to bind pipe; exiting host', {
        code: lastErr.code ?? null,
        error: lastErr instanceof Error ? lastErr.message : String(lastErr),
        pipePath: this.#pipePath,
        browser: this.#browserInfo,
      });
      if (lastErr.code === 'EADDRINUSE') {
        const activeInfo = await probeExistingPipeHost(this.#pipePath);
        await this.#sendToExtension({
          type: 'host_conflict',
          reason: 'pipe_in_use',
          activeBrowser: activeInfo?.browser ?? { name: 'another browser', exe: '' },
          activeHostPid: activeInfo?.hostPid ?? null,
          currentBrowser: this.#browserInfo,
          pipePath: this.#pipePath,
          ts: Date.now(),
        }).catch(() => {});
      }
      await this.stop('listen failed');
      return { ok: false, error: lastErr };
    }

    server.on('error', (err) => {
      this.#log('ERROR', 'Pipe server runtime error', {
        error: err instanceof Error ? err.message : String(err),
      });
    });

    this.#log('INFO', 'Pipe server listening', {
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

    return { ok: true };
  }

  async stop(reason = '') {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#log('INFO', 'Stopping native host bridge', { reason });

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

  const detectPromise = detectParentBrowserInfo(process.pid);
  const initialBrowserInfo = await Promise.race([
    detectPromise,
    new Promise((resolve) => setTimeout(() => resolve({ name: 'Unknown', exe: '' }), BROWSER_DETECT_INITIAL_WAIT_MS)),
  ]);

  const bridge = new NativeHostBridge({
    stdin: process.stdin,
    stdout: process.stdout,
    pipePath,
    log,
    browserInfo: initialBrowserInfo,
    onShutdown: () => {
      process.exit(0);
    },
  });

  const startRes = await bridge.start();
  if (startRes?.ok && (!initialBrowserInfo || initialBrowserInfo.name === 'Unknown')) {
    void (async () => {
      const firstResult = await detectPromise;
      if (firstResult && firstResult.name !== 'Unknown') {
        bridge.updateBrowserInfo(firstResult);
        return;
      }
      await new Promise((r) => setTimeout(r, BROWSER_DETECT_RETRY_DELAY_MS));
      const retryResult = await detectParentBrowserInfo(process.pid);
      if (retryResult && retryResult.name !== 'Unknown') {
        bridge.updateBrowserInfo(retryResult);
      }
    })().catch(() => {});
  }
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  void main();
}
