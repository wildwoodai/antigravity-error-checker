/**
 * Zero-dependency Node 24 Chrome DevTools Protocol (CDP) client & launcher,
 * plus an optional auto-detected Playwright adapter.
 *
 * Uses only Node 24 built-ins (`WebSocket`, `fetch`, `node:child_process`,
 * `node:fs`, `node:os`, `node:path`, `node:zlib`). Zero npm dependencies.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ORPHAN_PROFILE_RE = /^(?:mqa-chrome-profile-|bs-pdf-chrome-|bs-[a-z0-9_-]*chrome-)/i;
const activeHeadlessProcs = new Map();
let exitCleanupInstalled = false;

/** Synchronously terminate a Chrome process and its entire helper/renderer process tree. */
export function killProcessTreeSync(pid, sig = 'SIGKILL') {
  if (!Number.isInteger(pid) || pid <= 1) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 3000 });
      return;
    } catch {
      // fall through
    }
  } else {
    try {
      // Negative PID targets the entire process group created via `detached: true`
      process.kill(-pid, sig);
      return;
    } catch {
      // fall back to direct PID if not a process group leader
    }
  }
  try {
    process.kill(pid, sig);
  } catch {
    // already exited
  }
}

function cleanupAllActiveHeadlessSync() {
  for (const [pid, meta] of Array.from(activeHeadlessProcs.entries())) {
    killProcessTreeSync(pid, 'SIGKILL');
    if (meta?.userDataDir) {
      try {
        fs.rmSync(meta.userDataDir, { recursive: true, force: true });
      } catch {
        // best-effort on exit
      }
    }
    activeHeadlessProcs.delete(pid);
  }
}

function installProcessExitCleanup() {
  if (exitCleanupInstalled) return;
  exitCleanupInstalled = true;
  process.on('exit', () => {
    cleanupAllActiveHeadlessSync();
  });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      cleanupAllActiveHeadlessSync();
      // Preserve default termination behavior if no other signal handler is attached
      if (process.listenerCount(sig) <= 1) {
        process.exit(sig === 'SIGINT' ? 130 : sig === 'SIGHUP' ? 129 : 143);
      }
    });
  }
}

function trackHeadlessProc(pid, userDataDir = '') {
  if (!Number.isInteger(pid) || pid <= 1) return;
  installProcessExitCleanup();
  activeHeadlessProcs.set(pid, { userDataDir: userDataDir || '' });
}

function untrackHeadlessProc(pid) {
  if (!Number.isInteger(pid)) return;
  activeHeadlessProcs.delete(pid);
}

/**
 * Safely reap ONLY orphaned (`PPID === 1`) Builder Suite / MQA headless Chrome processes
 * whose `--user-data-dir` resides inside `os.tmpdir()` with a known temp profile prefix.
 * Never touches the user's real Chrome window or active child processes (`PPID !== 1`).
 */
export function reapOrphanedHeadlessChrome() {
  if (process.platform === 'win32') return { reapedPids: [], removedDirs: [] };
  const tmpRoots = new Set();
  for (const raw of [os.tmpdir(), '/tmp']) {
    if (!raw) continue;
    tmpRoots.add(path.resolve(raw));
    try {
      tmpRoots.add(fs.realpathSync(raw));
    } catch {
      // ignore
    }
  }
  const isInsideTmp = (dirPath) => {
    if (!dirPath) return false;
    const resolved = path.resolve(dirPath);
    for (const root of tmpRoots) {
      const rel = path.relative(root, resolved);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        const topSeg = rel.split(path.sep)[0] || '';
        if (ORPHAN_PROFILE_RE.test(topSeg)) return true;
      }
    }
    return false;
  };

  let psOut = '';
  try {
    const r = spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 3000 });
    if (r.status !== 0 || !r.stdout) return { reapedPids: [], removedDirs: [] };
    psOut = r.stdout;
  } catch {
    return { reapedPids: [], removedDirs: [] };
  }

  const orphanRoots = new Set();
  const orphanProfileDirs = new Set();
  const allRows = [];
  for (const line of psOut.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const cmd = m[3];
    allRows.push({ pid, ppid, cmd });
    if (ppid !== 1 || activeHeadlessProcs.has(pid)) continue;
    if (!/(?:Chrome|Chromium|chrome-headless-shell|Microsoft Edge|Brave Browser|msedge|brave)/i.test(cmd)) continue;
    const udm = cmd.match(/--user-data-dir=([^\s]+)/);
    if (!udm) continue;
    const profDir = udm[1];
    if (isInsideTmp(profDir) && (cmd.includes('--headless') || cmd.includes('chrome-headless-shell') || cmd.includes('--type='))) {
      orphanRoots.add(pid);
      orphanProfileDirs.add(profDir);
    }
  }

  if (orphanRoots.size === 0) return { reapedPids: [], removedDirs: [] };

  const toKill = new Set(orphanRoots);
  for (const row of allRows) {
    if (orphanRoots.has(row.ppid)) {
      toKill.add(row.pid);
    } else if (orphanProfileDirs.size > 0) {
      const udm = row.cmd.match(/--user-data-dir=([^\s]+)/);
      if (udm && orphanProfileDirs.has(udm[1]) && !activeHeadlessProcs.has(row.pid)) {
        toKill.add(row.pid);
      }
    }
  }

  const reapedPids = [];
  for (const pid of toKill) {
    try {
      process.kill(pid, 'SIGKILL');
      reapedPids.push(pid);
    } catch {
      // already gone
    }
  }
  const removedDirs = [];
  for (const dir of orphanProfileDirs) {
    try {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
        removedDirs.push(dir);
      }
    } catch {
      // ignore
    }
  }
  return { reapedPids, removedDirs };
}

/** Locate standalone Playwright `chrome-headless-shell` (no macOS `com.google.Chrome` bundle ID). */
function findPlaywrightHeadlessShell(platform = process.platform) {
  const cacheRoots =
    platform === 'darwin'
      ? [path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')]
      : platform === 'linux'
        ? [path.join(os.homedir(), '.cache', 'ms-playwright')]
        : [];
  for (const root of cacheRoots) {
    if (!fs.existsSync(root)) continue;
    try {
      const dirs = fs
        .readdirSync(root)
        .filter((d) => d.startsWith('chromium_headless_shell-'))
        .sort()
        .reverse();
      for (const d of dirs) {
        const base = path.join(root, d);
        const subdirs =
          platform === 'darwin'
            ? ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell-mac-x64', 'chrome-mac']
            : ['chrome-linux', 'chrome-headless-shell-linux64'];
        for (const sub of subdirs) {
          const bin = path.join(base, sub, 'chrome-headless-shell');
          if (fs.existsSync(bin) && fs.statSync(bin).isFile()) {
            return { path: bin, channel: 'chrome-headless-shell' };
          }
        }
      }
    } catch {
      // ignore unreadable cache
    }
  }
  return null;
}

/** Candidate browser executables per OS (never contains personal paths). */
function chromeCandidatePaths(platform = process.platform, env = process.env, { preferNonDefaultHeadless = false } = {}) {
  const candidates = [];
  for (const key of ['CHROME_BIN', 'CHROME_PATH', 'PUPPETEER_EXECUTABLE_PATH']) {
    if (env[key] && typeof env[key] === 'string' && env[key].trim()) {
      candidates.push({ path: env[key].trim(), channel: 'env' });
    }
  }

  if (platform === 'darwin') {
    const headlessShell = preferNonDefaultHeadless ? findPlaywrightHeadlessShell(platform) : null;
    if (headlessShell) candidates.push(headlessShell);
    if (preferNonDefaultHeadless) {
      // Prefer Chromium / headless-shell on macOS when running headless so LaunchServices never associates it with com.google.Chrome
      candidates.push(
        { path: '/Applications/Chromium.app/Contents/MacOS/Chromium', channel: 'chromium' },
        { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', channel: 'chrome' },
        { path: '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary', channel: 'chrome-canary' },
        { path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', channel: 'msedge' },
        { path: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', channel: 'brave' },
      );
    } else {
      candidates.push(
        { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', channel: 'chrome' },
        { path: '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary', channel: 'chrome-canary' },
        { path: '/Applications/Chromium.app/Contents/MacOS/Chromium', channel: 'chromium' },
        { path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', channel: 'msedge' },
        { path: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', channel: 'brave' },
      );
    }
  } else if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      candidates.push(
        { path: path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'), channel: 'chrome' },
        { path: path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), channel: 'msedge' },
        { path: path.join(root, 'Chromium', 'Application', 'chrome.exe'), channel: 'chromium' },
      );
    }
  } else {
    candidates.push(
      { path: '/usr/bin/google-chrome', channel: 'chrome' },
      { path: '/usr/bin/google-chrome-stable', channel: 'chrome' },
      { path: '/usr/bin/chromium', channel: 'chromium' },
      { path: '/usr/bin/chromium-browser', channel: 'chromium' },
      { path: '/snap/bin/chromium', channel: 'chromium' },
      { path: '/usr/bin/microsoft-edge', channel: 'msedge' },
    );
  }
  return candidates;
}

/**
 * Locate an installed Chrome/Chromium executable on the host.
 * Returns `{ path, channel }` or `null`.
 */
export function findChromeBinary(
  customPath = null,
  { platform = process.platform, env = process.env, preferNonDefaultHeadless = false } = {},
) {
  if (customPath) {
    const resolved = path.resolve(customPath);
    if (fs.existsSync(resolved)) return { path: resolved, channel: 'custom' };
    return null;
  }

  for (const cand of chromeCandidatePaths(platform, env, { preferNonDefaultHeadless })) {
    try {
      if (fs.existsSync(cand.path) && fs.statSync(cand.path).isFile()) {
        return cand;
      }
    } catch {
      // ignore inaccessible paths
    }
  }

  // PATH lookup fallback on Unix/Windows
  const lookupCmd = platform === 'win32' ? 'where' : 'which';
  for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome']) {
    try {
      const r = spawnSync(lookupCmd, [bin], { encoding: 'utf8', timeout: 2000 });
      if (r.status === 0 && r.stdout) {
        const first = r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
        if (first && fs.existsSync(first)) {
          return { path: first, channel: bin.includes('chromium') ? 'chromium' : 'chrome' };
        }
      }
    } catch {
      // ignore
    }
  }

  return null;
}

/** Query the version string of a Chrome binary (e.g. "Google Chrome 158.0.8127.108"). */
export function probeChromeVersion(chromePath) {
  if (!chromePath) return null;
  try {
    const r = spawnSync(chromePath, ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (r.status === 0) return (r.stdout || r.stderr || '').trim() || null;
  } catch {
    // ignore
  }
  return null;
}

/**
 * Auto-detect whether `playwright` or `playwright-core` is importable in the current environment.
 */
export async function detectPlaywright() {
  for (const name of ['playwright', 'playwright-core']) {
    try {
      const mod = await import(name);
      if (mod && (mod.chromium || mod.default?.chromium)) {
        return { available: true, name, module: mod.chromium ? mod : mod.default };
      }
    } catch {
      // not installed
    }
  }
  return { available: false, name: null, module: null };
}

/** Key definition table for Input.dispatchKeyEvent. */
const SPECIAL_KEYS = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9, text: '' },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27, text: '' },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8, text: '' },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46, text: '' },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38, text: '' },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, text: '' },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37, text: '' },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, text: '' },
  Home: { key: 'Home', code: 'Home', keyCode: 36, text: '' },
  End: { key: 'End', code: 'End', keyCode: 35, text: '' },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33, text: '' },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34, text: '' },
};

function keySpecFor(key) {
  if (SPECIAL_KEYS[key]) return SPECIAL_KEYS[key];
  const ch = String(key);
  if (ch.length === 1) {
    const upper = ch.toUpperCase();
    const codePoint = upper.charCodeAt(0);
    let code = '';
    if (upper >= 'A' && upper <= 'Z') code = `Key${upper}`;
    else if (upper >= '0' && upper <= '9') code = `Digit${upper}`;
    return { key: ch, code, keyCode: codePoint, text: ch };
  }
  return { key: ch, code: ch, keyCode: 0, text: '' };
}

/**
 * Low-level CDP session over Node 24's built-in `WebSocket`.
 */
export function createCdpSession(wsUrl, { connectTimeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    let closed = false;
    const pending = new Map();
    const listeners = new Map();

    const connectTimer = setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error(`Timed out connecting to CDP WebSocket: ${wsUrl}`));
      }
    }, connectTimeoutMs);

    const failAllPending = (err) => {
      for (const { rej, timer } of pending.values()) {
        clearTimeout(timer);
        rej(err);
      }
      pending.clear();
    };

    const session = {
      wsUrl,
      get isClosed() {
        return closed || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING;
      },

      send(method, params = {}, timeoutMs = 30000) {
        if (session.isClosed) {
          return Promise.reject(new Error(`CDP session closed before sending ${method}`));
        }
        const id = nextId++;
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            rej(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
          }, timeoutMs);
          pending.set(id, { res, rej, timer, method });
          try {
            ws.send(JSON.stringify({ id, method, params }));
          } catch (err) {
            clearTimeout(timer);
            pending.delete(id);
            rej(err);
          }
        });
      },

      on(eventName, handler) {
        let set = listeners.get(eventName);
        if (!set) {
          set = new Set();
          listeners.set(eventName, set);
        }
        set.add(handler);
        return () => session.off(eventName, handler);
      },

      off(eventName, handler) {
        const set = listeners.get(eventName);
        if (set) {
          set.delete(handler);
          if (set.size === 0) listeners.delete(eventName);
        }
      },

      once(eventName, timeoutMs = 30000) {
        return new Promise((res, rej) => {
          const off = session.on(eventName, (params) => {
            clearTimeout(timer);
            off();
            res(params);
          });
          const timer = setTimeout(() => {
            off();
            rej(new Error(`Timed out after ${timeoutMs}ms waiting for CDP event ${eventName}`));
          }, timeoutMs);
        });
      },

      close() {
        if (closed) return;
        closed = true;
        failAllPending(new Error('CDP session closed'));
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        } catch {
          // ignore
        }
      },
    };

    ws.addEventListener('open', () => {
      clearTimeout(connectTimer);
      resolve(session);
    });

    ws.addEventListener('error', (evt) => {
      clearTimeout(connectTimer);
      const err = new Error(`CDP WebSocket error on ${wsUrl}: ${evt?.message || 'connection failed'}`);
      failAllPending(err);
      reject(err);
    });

    ws.addEventListener('close', () => {
      closed = true;
      failAllPending(new Error('CDP WebSocket closed unexpectedly'));
    });

    ws.addEventListener('message', (evt) => {
      let msg;
      try {
        msg = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data));
      } catch {
        return;
      }

      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const { res, rej, timer, method } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        if (msg.error) {
          rej(new Error(`CDP ${method} error (${msg.error.code}): ${msg.error.message}`));
        } else {
          res(msg.result ?? {});
        }
      } else if (typeof msg.method === 'string') {
        const set = listeners.get(msg.method);
        if (set) {
          for (const fn of Array.from(set)) {
            try {
              fn(msg.params ?? {});
            } catch {
              // keep event dispatch resilient
            }
          }
        }
      }
    });
  });
}

/**
 * Wait for Chrome launched with `--remote-debugging-port=0` to expose its port & WS endpoint.
 */
async function waitForChromeDebugEndpoint(proc, userDataDir, stderrRef, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  const activePortFile = path.join(userDataDir, 'DevToolsActivePort');

  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Chrome exited early with code ${proc.exitCode}. stderr: ${stderrRef.text.slice(-800)}`);
    }

    // 1. Check stderr line: "DevTools listening on ws://127.0.0.1:<port>/devtools/browser/<id>"
    const m = stderrRef.text.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)[^\s]*)/);
    if (m) {
      return { browserWsUrl: m[1], port: Number(m[2]) };
    }

    // 2. Backup: check DevToolsActivePort file written into userDataDir
    if (fs.existsSync(activePortFile)) {
      try {
        const lines = fs.readFileSync(activePortFile, 'utf8').trim().split(/\r?\n/);
        const port = Number(lines[0]);
        const wsPath = lines[1] || '';
        if (Number.isInteger(port) && port > 0 && wsPath.startsWith('/')) {
          return { browserWsUrl: `ws://127.0.0.1:${port}${wsPath}`, port };
        }
      } catch {
        // file may still be flushing
      }
    }

    await sleep(50);
  }

  throw new Error(`Chrome did not expose DevTools endpoint within ${timeoutMs}ms. stderr: ${stderrRef.text.slice(-800)}`);
}

/** Fetch the page target's WebSocket debugger URL and Chrome version metadata. */
async function resolvePageTarget(port, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let versionInfo = null;

  while (Date.now() < deadline) {
    try {
      if (!versionInfo) {
        const vRes = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (vRes.ok) versionInfo = await vRes.json();
      }
      const listRes = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (listRes.ok) {
        const targets = await listRes.json();
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) {
          return { pageWsUrl: page.webSocketDebuggerUrl, targetId: page.id, versionInfo };
        }
      }
      // If no page target yet, ask Chrome to create one (PUT is required on Chrome 111+)
      const newRes = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
      if (newRes.ok) {
        const created = await newRes.json();
        if (created?.webSocketDebuggerUrl) {
          return { pageWsUrl: created.webSocketDebuggerUrl, targetId: created.id, versionInfo };
        }
      }
    } catch {
      // retry until deadline
    }
    await sleep(80);
  }

  throw new Error(`No inspectable Chrome page target found on port ${port}`);
}

/** Safely remove a temp user-data-dir even if Chrome takes a few ms to release file handles. */
async function removeDirWithRetry(dir, attempts = 8) {
  if (!dir || !fs.existsSync(dir)) return;
  for (let i = 0; i < attempts; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      if (!fs.existsSync(dir)) return;
    } catch {
      // retry
    }
    await sleep(80);
  }
}

/**
 * Wrap a raw `CdpSession` with ergonomic, real-input browser driving & CDP inspection methods.
 */
export function buildCdpController(session, meta = {}) {
  const controller = {
    backend: 'cdp',
    session,
    meta,
    on: (ev, fn) => session.on(ev, fn),
    off: (ev, fn) => session.off(ev, fn),
    once: (ev, ms) => session.once(ev, ms),
    send: (method, params, ms) => session.send(method, params, ms),

    async enableCoreDomains() {
      await session.send('Page.enable');
      await session.send('Runtime.enable');
      await session.send('DOM.enable');
      await session.send('CSS.enable');
      await session.send('Network.enable');
      await session.send('Log.enable');
      try {
        await session.send('Performance.enable');
      } catch {
        // optional on some builds
      }
    },

    async addInitScript(source) {
      const res = await session.send('Page.addScriptToEvaluateOnNewDocument', { source });
      return res.identifier;
    },

    async setViewport({ width = 1440, height = 900, deviceScaleFactor = 2, mobile = false } = {}) {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: Math.round(width),
        height: Math.round(height),
        deviceScaleFactor,
        mobile: Boolean(mobile),
      });
    },

    async emulateMedia({ colorScheme = null, reducedMotion = null, forcedColors = null, contrast = null, media = '' } = {}) {
      const features = [];
      if (colorScheme) features.push({ name: 'prefers-color-scheme', value: String(colorScheme) });
      if (reducedMotion) features.push({ name: 'prefers-reduced-motion', value: String(reducedMotion) });
      if (forcedColors) features.push({ name: 'forced-colors', value: String(forcedColors) });
      if (contrast) features.push({ name: 'prefers-contrast', value: String(contrast) });
      await session.send('Emulation.setEmulatedMedia', { media, features });
    },

    async navigate(url, { timeoutMs = 30000, waitForFonts = true, settleMs = 100 } = {}) {
      const loadP = session.once('Page.loadEventFired', timeoutMs);
      const nav = await session.send('Page.navigate', { url }, timeoutMs);
      if (nav.errorText) {
        loadP.catch(() => {});
        throw new Error(`Navigation to ${url} failed: ${nav.errorText}`);
      }
      await loadP;
      if (waitForFonts) {
        await controller.evaluate(
          'document.fonts ? document.fonts.ready.then(() => true) : true',
          { awaitPromise: true, timeoutMs: Math.min(timeoutMs, 8000) },
        ).catch(() => {});
      }
      if (settleMs > 0) await sleep(settleMs);
      return nav;
    },

    async evaluate(expression, { awaitPromise = true, returnByValue = true, timeoutMs = 30000 } = {}) {
      const res = await session.send(
        'Runtime.evaluate',
        {
          expression,
          awaitPromise,
          returnByValue,
          userGesture: true,
        },
        timeoutMs,
      );
      if (res.exceptionDetails) {
        const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed';
        throw new Error(`Browser evaluate error: ${desc}`);
      }
      return returnByValue ? res.result?.value : res.result;
    },

    async resolveElementCenter(selector) {
      const info = await controller.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        if (typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        }
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return { hidden: true, rect: { x: r.x, y: r.y, w: r.width, h: r.height } };
        return {
          hidden: false,
          x: r.left + r.width / 2,
          y: r.top + r.height / 2,
          rect: { x: r.x, y: r.y, w: r.width, h: r.height },
        };
      })()`);
      if (!info) throw new Error(`Element not found for selector: ${selector}`);
      if (info.hidden) throw new Error(`Element is not visible (zero bounds): ${selector}`);
      return info;
    },

    async mouseMove(x, y, { fromX = null, fromY = null, steps = 1, stepDelayMs = 12, buttons = 0 } = {}) {
      const count = Math.max(1, Math.round(steps));
      const sx = fromX ?? x;
      const sy = fromY ?? y;
      for (let i = 1; i <= count; i++) {
        const t = i / count;
        const cx = sx + (x - sx) * t;
        const cy = sy + (y - sy) * t;
        await session.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: cx,
          y: cy,
          buttons,
          pointerType: 'mouse',
        });
        if (i < count && stepDelayMs > 0) await sleep(stepDelayMs);
      }
    },

    async mouseClick(x, y, { button = 'left', clickCount = 1, delayMs = 20 } = {}) {
      const buttons = button === 'left' ? 1 : button === 'right' ? 2 : 4;
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        buttons: 0,
        pointerType: 'mouse',
      });
      await session.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button,
        buttons,
        clickCount,
        pointerType: 'mouse',
      });
      if (delayMs > 0) await sleep(delayMs);
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button,
        buttons: 0,
        clickCount,
        pointerType: 'mouse',
      });
    },

    async clickSelector(selector, opts = {}) {
      const pt = await controller.resolveElementCenter(selector);
      await controller.mouseClick(pt.x, pt.y, opts);
      return pt;
    },

    async hoverSelector(selector, { steps = 6 } = {}) {
      const pt = await controller.resolveElementCenter(selector);
      await controller.mouseMove(pt.x, pt.y, { steps });
      return pt;
    },

    async mouseDrag(x1, y1, x2, y2, { steps = 18, stepDelayMs = 14, armDelayMs = 35, releaseDelayMs = 25 } = {}) {
      await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y: y1, buttons: 0, pointerType: 'mouse' });
      await session.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: x1,
        y: y1,
        button: 'left',
        buttons: 1,
        clickCount: 1,
        pointerType: 'mouse',
      });
      if (armDelayMs > 0) await sleep(armDelayMs);
      await controller.mouseMove(x2, y2, { fromX: x1, fromY: y1, steps, stepDelayMs, buttons: 1 });
      if (releaseDelayMs > 0) await sleep(releaseDelayMs);
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: x2,
        y: y2,
        button: 'left',
        buttons: 0,
        clickCount: 1,
        pointerType: 'mouse',
      });
    },

    async mouseWheel(x, y, deltaX = 0, deltaY = 120) {
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x,
        y,
        deltaX,
        deltaY,
        pointerType: 'mouse',
      });
    },

    async keyPress(key, { modifiers = 0, holdMs = 10 } = {}) {
      const spec = keySpecFor(key);
      await session.send('Input.dispatchKeyEvent', {
        type: spec.text ? 'keyDown' : 'rawKeyDown',
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.keyCode,
        nativeVirtualKeyCode: spec.keyCode,
        text: spec.text,
        unmodifiedText: spec.text,
        modifiers,
      });
      if (holdMs > 0) await sleep(holdMs);
      await session.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.keyCode,
        nativeVirtualKeyCode: spec.keyCode,
        modifiers,
      });
    },

    async typeText(text, { delayMs = 12 } = {}) {
      for (const ch of String(text)) {
        if (ch === '\n') {
          await controller.keyPress('Enter', { holdMs: 5 });
        } else if (ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) <= 126) {
          await controller.keyPress(ch, { holdMs: 5 });
        } else {
          await session.send('Input.insertText', { text: ch });
        }
        if (delayMs > 0) await sleep(delayMs);
      }
    },

    async selectAllAndClear() {
      // Clear focused input using real Select All (Meta+A on macOS, Ctrl+A elsewhere) + Backspace
      const mod = process.platform === 'darwin' ? 4 : 2; // CDP modifiers: Alt=1, Ctrl=2, Meta=4, Shift=8
      await controller.keyPress('a', { modifiers: mod, holdMs: 8 });
      await controller.keyPress('Backspace', { holdMs: 8 });
      // Also ensure empty via fallback selection check if OS modifier didn't map in headless
      await controller.evaluate(`(() => {
        const el = document.activeElement;
        if (el && ('value' in el) && el.value !== '') {
          el.select?.();
        }
      })()`);
      await controller.keyPress('Backspace', { holdMs: 8 });
    },

    async waitForSelector(selector, { timeoutMs = 10000, pollMs = 50 } = {}) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = await controller.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
        if (found) return true;
        await sleep(pollMs);
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for selector: ${selector}`);
    },

    async captureScreenshot({ format = 'png', quality = 90, fullPage = false, clip = null, captureBeyondViewport = false } = {}) {
      const params = { format, fromSurface: true };
      if (format === 'jpeg' || format === 'webp') params.quality = quality;

      if (clip) {
        params.clip = {
          x: Math.max(0, clip.x),
          y: Math.max(0, clip.y),
          width: Math.max(1, clip.width),
          height: Math.max(1, clip.height),
          scale: clip.scale ?? 1,
        };
        params.captureBeyondViewport = Boolean(captureBeyondViewport);
      } else if (fullPage) {
        const metrics = await session.send('Page.getLayoutMetrics');
        const contentSize = metrics.cssContentSize || metrics.contentSize;
        if (contentSize) {
          params.clip = {
            x: 0,
            y: 0,
            width: Math.ceil(contentSize.width),
            height: Math.ceil(contentSize.height),
            scale: 1,
          };
          params.captureBeyondViewport = true;
        }
      }

      const { data } = await session.send('Page.captureScreenshot', params);
      return Buffer.from(data, 'base64');
    },

    async captureComponentCrop(rect, { pad = 14, scale = 2, format = 'png' } = {}) {
      const x = Math.max(0, (rect.x ?? rect.left ?? 0) - pad);
      const y = Math.max(0, (rect.y ?? rect.top ?? 0) - pad);
      const width = Math.max(24, (rect.w ?? rect.width ?? 0) + pad * 2);
      const height = Math.max(24, (rect.h ?? rect.height ?? 0) + pad * 2);
      return controller.captureScreenshot({
        format,
        clip: { x, y, width, height, scale },
        captureBeyondViewport: true,
      });
    },

    /**
     * Resolve actual rendered platform fonts for elements registered in a global JS object
     * (e.g. `window.__mqaMeasureNodes`) using CDP `DOM.requestNode` + `CSS.getPlatformFontsForNode`.
     * Mutates zero DOM attributes and works reliably across Shadow DOM & frameworks.
     */
    async getPlatformFontsForGlobalMap(globalVarName = '__mqaMeasureNodes', { concurrency = 16 } = {}) {
      const out = {};
      try {
        // CDP requires DOM.getDocument at least once before DOM.requestNode issues valid nodeIds
        await session.send('DOM.getDocument', { depth: 0 });
        const remote = await controller.evaluate(`window[${JSON.stringify(globalVarName)}] || null`, {
          returnByValue: false,
          awaitPromise: false,
        });
        if (!remote?.objectId) return out;

        const { result: props } = await session.send('Runtime.getProperties', {
          objectId: remote.objectId,
          ownProperties: true,
        });

        const entries = (props || []).filter((p) => p.enumerable && p.value?.objectId && p.value.subtype === 'node');

        for (let i = 0; i < entries.length; i += concurrency) {
          const batch = entries.slice(i, i + concurrency);
          await Promise.all(
            batch.map(async (entry) => {
              try {
                const { nodeId } = await session.send('DOM.requestNode', { objectId: entry.value.objectId });
                if (!nodeId) return;
                const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId });
                if (Array.isArray(fonts) && fonts.length > 0) {
                  out[entry.name] = fonts
                    .map((f) => ({
                      familyName: f.familyName,
                      postScriptName: f.postScriptName || null,
                      isCustomFont: Boolean(f.isCustomFont),
                      glyphCount: Number(f.glyphCount) || 0,
                    }))
                    .sort((a, b) => b.glyphCount - a.glyphCount);
                }
              } catch {
                // Element may be detached or non-text
              }
            }),
          );
        }

        await session.send('Runtime.releaseObject', { objectId: remote.objectId }).catch(() => {});
      } catch {
        // Return partial fonts cleanly
      }
      return out;
    },

    async getPerformanceMetrics() {
      try {
        const { metrics } = await session.send('Performance.getMetrics');
        return Object.fromEntries((metrics || []).map((m) => [m.name, m.value]));
      } catch {
        return {};
      }
    },

    async handleJavaScriptDialog(accept = false, promptText = '') {
      await session.send('Page.handleJavaScriptDialog', { accept, promptText });
    },

    async startScreencast({ format = 'png', quality = 90, maxWidth = 1280, maxHeight = 720, everyNthFrame = 1 } = {}) {
      const params = { format, maxWidth, maxHeight, everyNthFrame };
      if (format === 'jpeg') params.quality = quality;
      await session.send('Page.startScreencast', params);
    },

    async ackScreencastFrame(sessionId) {
      await session.send('Page.screencastFrameAck', { sessionId });
    },

    async stopScreencast() {
      await session.send('Page.stopScreencast');
    },
  };

  return controller;
}

/**
 * Launch local Chrome with `--remote-debugging-port=0` and return a connected zero-dep CDP client.
 * Guarantees clean teardown of both process and temporary user-data-dir via `close()`.
 */
export async function launchChromeCdp(options = {}) {
  const {
    chromePath = null,
    headless = true,
    requireBrandedChrome = false,
    windowSize = { width: 1440, height: 900 },
    hideScrollbars = true,
    noSandbox = process.platform === 'linux',
    extraArgs = [],
    startupTimeoutMs = 20000,
  } = options;

  // Best-effort sweep of any previously orphaned (PPID=1) Builder Suite / MQA headless Chrome processes
  reapOrphanedHeadlessChrome();

  const found = findChromeBinary(chromePath, {
    preferNonDefaultHeadless: Boolean(headless && !requireBrandedChrome && process.platform === 'darwin'),
  });
  if (!found) {
    throw new Error(
      'No local Chrome/Chromium binary found. Install Google Chrome or set CHROME_BIN to a Chrome executable.',
    );
  }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mqa-chrome-profile-'));
  const isHeadlessShell = found.channel === 'chrome-headless-shell';
  const args = [
    ...(headless && !isHeadlessShell ? ['--headless=new'] : []),
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${userDataDir}`,
    `--window-size=${windowSize.width},${windowSize.height}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-breakpad',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-popup-blocking',
    '--disable-sync',
    '--metrics-recording-only',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--enable-precise-memory-info',
    ...(hideScrollbars ? ['--hide-scrollbars'] : []),
    ...(noSandbox ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
    ...extraArgs,
    'about:blank',
  ];

  // Spawn in its own process group on POSIX so we can atomically kill the entire Chrome helper/renderer tree
  const proc = spawn(found.path, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  trackHeadlessProc(proc.pid, userDataDir);
  proc.once('exit', () => untrackHeadlessProc(proc.pid));

  const stderrRef = { text: '' };
  proc.on('error', (err) => {
    stderrRef.text += `\n[spawn error] ${err?.message || err}`;
  });
  proc.stderr?.on('data', (chunk) => {
    stderrRef.text += chunk.toString('utf8');
    if (stderrRef.text.length > 64000) stderrRef.text = stderrRef.text.slice(-32000);
  });

  let closed = false;
  let session = null;

  const close = async () => {
    if (closed) return;
    closed = true;

    if (session && !session.isClosed) {
      try {
        await session.send('Browser.close', {}, 1500);
      } catch {
        // ignore if already closing
      }
      session.close();
    }

    if (proc.exitCode === null) {
      const exitP = new Promise((res) => proc.once('exit', res));
      killProcessTreeSync(proc.pid, 'SIGTERM');
      await Promise.race([exitP, sleep(2500)]);
      if (proc.exitCode === null) {
        killProcessTreeSync(proc.pid, 'SIGKILL');
        await Promise.race([exitP, sleep(1500)]);
      }
    }

    untrackHeadlessProc(proc.pid);
    await removeDirWithRetry(userDataDir);
  };

  try {
    const { browserWsUrl, port } = await waitForChromeDebugEndpoint(proc, userDataDir, stderrRef, startupTimeoutMs);
    const { pageWsUrl, targetId, versionInfo } = await resolvePageTarget(port, startupTimeoutMs);
    session = await createCdpSession(pageWsUrl, { connectTimeoutMs: startupTimeoutMs });

    const controller = buildCdpController(session, {
      chromePath: found.path,
      channel: found.channel,
      port,
      pid: proc.pid,
      userDataDir,
      targetId,
      browserWsUrl,
      pageWsUrl,
      browserVersion: versionInfo?.Browser || probeChromeVersion(found.path),
      userAgent: versionInfo?.['User-Agent'] || null,
    });

    await controller.enableCoreDomains();

    return {
      ...controller,
      proc,
      pid: proc.pid,
      port,
      userDataDir,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

/**
 * Playwright adapter implementing the same unified controller surface as `launchChromeCdp`,
 * while also unlocking Chromium CDP `CSS.getPlatformFontsForNode` and Playwright `recordVideo`.
 */
export async function launchPlaywrightAdapter(pwModule, options = {}) {
  const {
    headless = true,
    // On macOS headless, prefer Playwright's bundled chromium/headless-shell (no com.google.Chrome bundle ID)
    // unless the caller explicitly requests branded `channel: 'chrome'`.
    channel = headless && process.platform === 'darwin' ? null : 'chrome',
    viewport = { width: 1440, height: 900 },
    deviceScaleFactor = 2,
    recordVideo = null,
    chromePath = null,
  } = options;

  reapOrphanedHeadlessChrome();

  const launchOpts = { headless };
  if (chromePath) launchOpts.executablePath = chromePath;
  else if (channel) launchOpts.channel = channel;

  let browser;
  try {
    browser = await pwModule.chromium.launch(launchOpts);
  } catch {
    // Fallback to default bundled chromium if system channel unavailable
    delete launchOpts.channel;
    browser = await pwModule.chromium.launch(launchOpts);
  }

  const pwPid = typeof browser?.process === 'function' ? browser.process()?.pid : null;
  if (Number.isInteger(pwPid) && pwPid > 1) {
    trackHeadlessProc(pwPid, '');
    browser.once?.('disconnected', () => untrackHeadlessProc(pwPid));
  }

  const contextOpts = { viewport, deviceScaleFactor };
  if (recordVideo) contextOpts.recordVideo = recordVideo;
  let context;
  let page;
  try {
    context = await browser.newContext(contextOpts);
    page = await context.newPage();
  } catch (setupErr) {
    if (context) await context.close().catch(() => {});
    await browser.close().catch(() => {});
    if (Number.isInteger(pwPid) && pwPid > 1) untrackHeadlessProc(pwPid);
    throw setupErr;
  }

  // Attach CDP session for exact platform fonts & screencast parity
  let cdp = null;
  try {
    cdp = await context.newCDPSession(page);
    await cdp.send('DOM.enable').catch(() => {});
    await cdp.send('CSS.enable').catch(() => {});
    await cdp.send('Performance.enable').catch(() => {});
  } catch {
    cdp = null;
  }

  const eventBus = new Map();
  const emit = (name, payload) => {
    const set = eventBus.get(name);
    if (set) {
      for (const fn of Array.from(set)) {
        try { fn(payload); } catch { /* ignore */ }
      }
    }
  };

  // Bridge Playwright native events into the unified CDP-compatible signal event names
  page.on('console', (msg) => {
    emit('Runtime.consoleAPICalled', {
      type: msg.type(),
      args: [{ value: msg.text() }],
      timestamp: Date.now() / 1000,
    });
  });
  page.on('pageerror', (err) => {
    emit('Runtime.exceptionThrown', {
      exceptionDetails: { text: err?.message || String(err), exception: { description: err?.stack || String(err) } },
    });
  });
  page.on('requestfailed', (req) => {
    emit('Network.loadingFailed', {
      url: req.url(),
      errorText: req.failure()?.errorText || 'request failed',
    });
  });
  page.on('response', (res) => {
    emit('Network.responseReceived', {
      response: { url: res.url(), status: res.status(), statusText: res.statusText() },
    });
  });
  page.on('dialog', (dialog) => {
    emit('Page.javascriptDialogOpening', {
      type: dialog.type(),
      message: dialog.message(),
      _pwDialog: dialog,
    });
  });
  page.on('crash', () => {
    emit('Inspector.targetCrashed', { reason: 'page crashed' });
  });

  let closed = false;
  const controller = {
    backend: 'playwright',
    browser,
    context,
    page,
    cdp,
    meta: {
      channel: launchOpts.channel || 'chromium',
      browserVersion: typeof browser.version === 'function' ? browser.version() : null,
    },

    on(eventName, handler) {
      let set = eventBus.get(eventName);
      if (!set) {
        set = new Set();
        eventBus.set(eventName, set);
      }
      set.add(handler);
      if (cdp && typeof cdp.on === 'function' && eventName === 'Page.screencastFrame') {
        cdp.on(eventName, handler);
      }
      return () => controller.off(eventName, handler);
    },

    off(eventName, handler) {
      const set = eventBus.get(eventName);
      if (set) set.delete(handler);
      if (cdp && typeof cdp.off === 'function' && eventName === 'Page.screencastFrame') {
        cdp.off(eventName, handler);
      }
    },

    async send(method, params = {}) {
      if (!cdp) throw new Error(`CDP session not available in Playwright adapter for ${method}`);
      return cdp.send(method, params);
    },

    async addInitScript(source) {
      await context.addInitScript(source);
    },

    async setViewport({ width = 1440, height = 900 } = {}) {
      await page.setViewportSize({ width: Math.round(width), height: Math.round(height) });
    },

    async emulateMedia({ colorScheme, reducedMotion, forcedColors, contrast } = {}) {
      const arg = {};
      if (colorScheme) arg.colorScheme = colorScheme;
      if (reducedMotion) arg.reducedMotion = reducedMotion;
      if (forcedColors) arg.forcedColors = forcedColors;
      if (contrast) arg.contrast = contrast;
      await page.emulateMedia(arg);
    },

    async navigate(url, { timeoutMs = 30000, waitForFonts = true, settleMs = 100 } = {}) {
      await page.goto(url, { waitUntil: 'load', timeout: timeoutMs });
      if (waitForFonts) {
        await page.evaluate(() => (document.fonts ? document.fonts.ready.then(() => true) : true)).catch(() => {});
      }
      if (settleMs > 0) await sleep(settleMs);
    },

    async evaluate(expression) {
      return page.evaluate((expr) => (0, eval)(expr), expression);
    },

    async mouseMove(x, y, { steps = 1 } = {}) {
      await page.mouse.move(x, y, { steps });
    },

    async mouseClick(x, y, { button = 'left', clickCount = 1, delayMs = 20 } = {}) {
      await page.mouse.click(x, y, { button, clickCount, delay: delayMs });
    },

    async clickSelector(selector) {
      await page.locator(selector).first().click();
    },

    async hoverSelector(selector) {
      await page.locator(selector).first().hover();
    },

    async mouseDrag(x1, y1, x2, y2, { steps = 18 } = {}) {
      await page.mouse.move(x1, y1);
      await page.mouse.down();
      await page.mouse.move(x2, y2, { steps });
      await page.mouse.up();
    },

    async mouseWheel(x, y, deltaX = 0, deltaY = 120) {
      await page.mouse.move(x, y);
      await page.mouse.wheel(deltaX, deltaY);
    },

    async keyPress(key) {
      await page.keyboard.press(key);
    },

    async typeText(text, { delayMs = 12 } = {}) {
      await page.keyboard.type(String(text), { delay: delayMs });
    },

    async selectAllAndClear() {
      const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
      await page.keyboard.press(`${mod}+a`);
      await page.keyboard.press('Backspace');
    },

    async waitForSelector(selector, { timeoutMs = 10000 } = {}) {
      await page.waitForSelector(selector, { timeout: timeoutMs });
      return true;
    },

    async captureScreenshot({ format = 'png', quality = 90, fullPage = false, clip = null } = {}) {
      const opts = { type: format === 'jpeg' ? 'jpeg' : 'png', fullPage: Boolean(fullPage && !clip) };
      if (opts.type === 'jpeg') opts.quality = quality;
      if (clip) opts.clip = { x: clip.x, y: clip.y, width: clip.width, height: clip.height };
      return page.screenshot(opts);
    },

    async captureComponentCrop(rect, { pad = 14, scale = 2, format = 'png' } = {}) {
      const x = Math.max(0, (rect.x ?? rect.left ?? 0) - pad);
      const y = Math.max(0, (rect.y ?? rect.top ?? 0) - pad);
      const width = Math.max(24, (rect.w ?? rect.width ?? 0) + pad * 2);
      const height = Math.max(24, (rect.h ?? rect.height ?? 0) + pad * 2);
      if (cdp) {
        const { data } = await cdp.send('Page.captureScreenshot', {
          format,
          fromSurface: true,
          captureBeyondViewport: true,
          clip: { x, y, width, height, scale },
        });
        return Buffer.from(data, 'base64');
      }
      return controller.captureScreenshot({ format, clip: { x, y, width, height } });
    },

    async getPlatformFontsForGlobalMap(globalVarName = '__mqaMeasureNodes') {
      if (!cdp) return {};
      const out = {};
      try {
        await cdp.send('DOM.getDocument', { depth: 0 });
        const remote = await cdp.send('Runtime.evaluate', {
          expression: `window[${JSON.stringify(globalVarName)}] || null`,
          returnByValue: false,
        });
        if (!remote?.result?.objectId) return out;
        const { result: props } = await cdp.send('Runtime.getProperties', {
          objectId: remote.result.objectId,
          ownProperties: true,
        });
        for (const entry of (props || []).filter((p) => p.enumerable && p.value?.objectId && p.value.subtype === 'node')) {
          try {
            const { nodeId } = await cdp.send('DOM.requestNode', { objectId: entry.value.objectId });
            if (!nodeId) continue;
            const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
            if (Array.isArray(fonts) && fonts.length > 0) {
              out[entry.name] = fonts
                .map((f) => ({
                  familyName: f.familyName,
                  postScriptName: f.postScriptName || null,
                  isCustomFont: Boolean(f.isCustomFont),
                  glyphCount: Number(f.glyphCount) || 0,
                }))
                .sort((a, b) => b.glyphCount - a.glyphCount);
            }
          } catch {
            // ignore detached node
          }
        }
        await cdp.send('Runtime.releaseObject', { objectId: remote.result.objectId }).catch(() => {});
      } catch {
        // ignore
      }
      return out;
    },

    async getPerformanceMetrics() {
      if (!cdp) return {};
      try {
        const { metrics } = await cdp.send('Performance.getMetrics');
        return Object.fromEntries((metrics || []).map((m) => [m.name, m.value]));
      } catch {
        return {};
      }
    },

    async handleJavaScriptDialog(accept = false, promptText = '', params = null) {
      if (params?._pwDialog) {
        if (accept) await params._pwDialog.accept(promptText);
        else await params._pwDialog.dismiss();
      }
    },

    async startScreencast(opts = {}) {
      if (!cdp) throw new Error('Playwright screencast requires Chromium CDP session');
      const params = {
        format: opts.format || 'png',
        maxWidth: opts.maxWidth || 1280,
        maxHeight: opts.maxHeight || 720,
        everyNthFrame: opts.everyNthFrame || 1,
      };
      if (params.format === 'jpeg') params.quality = opts.quality || 90;
      await cdp.send('Page.startScreencast', params);
    },

    async ackScreencastFrame(sessionId) {
      if (cdp) await cdp.send('Page.screencastFrameAck', { sessionId });
    },

    async stopScreencast() {
      if (cdp) await cdp.send('Page.stopScreencast');
    },

    async getVideoPath() {
      if (typeof page.video === 'function' && page.video()) {
        return page.video().path();
      }
      return null;
    },

    async close() {
      if (closed) return;
      closed = true;
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
      if (Number.isInteger(pwPid) && pwPid > 1) {
        untrackHeadlessProc(pwPid);
      }
    },
  };

  return controller;
}

/**
 * Launch a browser controller using either zero-dep Chrome CDP (default when Playwright
 * is absent or `mode: 'cdp'`) or Playwright (`mode: 'playwright'`, or `mode: 'auto'` when
 * `preferPlaywright: true` and Playwright is installed).
 */
export async function launchWebBrowser(options = {}) {
  const { mode = 'auto', preferPlaywright = false } = options;

  if (mode === 'playwright') {
    const pw = await detectPlaywright();
    if (!pw.available) {
      throw new Error('Playwright mode requested, but neither "playwright" nor "playwright-core" is installed.');
    }
    return launchPlaywrightAdapter(pw.module, options);
  }

  if (mode === 'auto' && preferPlaywright) {
    const pw = await detectPlaywright();
    if (pw.available) {
      return launchPlaywrightAdapter(pw.module, options);
    }
  }

  return launchChromeCdp(options);
}
