/**
 * scripts/drivers/macos/driver.mjs
 *
 * Node 24 zero-dependency wrapper for the native Swift macOS platform driver
 * (`mqa-macos-driver.swift`).
 *
 * Capabilities:
 * - On-demand Swift compilation with SHA-256 source caching under
 *   `~/.cache/master-qa-loop/bin/` (never writes binaries inside `scripts/`).
 * - Single-Seat Desktop Mutex (`~/.cache/master-qa-loop/locks/desktop-hid.lock`)
 *   so parallel swarm workers never fight over mouse/keyboard or contaminate
 *   full-display recordings.
 * - Quiet-Capture Quiescence check before recording (zero modals, stable window).
 * - Plan-1B-compatible Measurement JSON normalization & export (AX + Tier 2 debug
 *   + Display-P3->sRGB pixel sampling).
 * - Full-display ScreenCaptureKit / screencapture recording + 40 Hz sentinel
 *   telemetry matching `scripts/gate/realworld.mjs`.
 * - Crash `.ips`, `log show --style ndjson`, AX hang-probe, and modal signal
 *   collectors matching `scripts/gate/signals.mjs`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DRIVER_SWIFT_PATH = path.join(__dirname, 'mqa-macos-driver.swift');
export const DEFAULT_CACHE_DIR = process.env.MQA_CACHE_DIR
  ? path.resolve(process.env.MQA_CACHE_DIR)
  : path.join(os.homedir(), '.cache', 'master-qa-loop');
export const DEFAULT_HID_LOCK_PATH = path.join(DEFAULT_CACHE_DIR, 'locks', 'desktop-hid.lock');

export const SIGNAL_KINDS = Object.freeze([
  'crashes',
  'hangs',
  'errors',
  'console_errors',
  'http_errors',
  'dialogs',
]);

export const VALID_HOWS = Object.freeze(['style', 'ax', 'debug', 'pixels']);

export const ALLOWED_MEASURED_PROPS = Object.freeze({
  text_colour: 'colour',
  fill: 'colour',
  border_colour: 'colour',
  font_size: 'length',
  corner_radius: 'length',
  border_width: 'length',
  padding_left: 'length',
  padding_right: 'length',
  padding_top: 'length',
  padding_bottom: 'length',
  line_height: 'length',
  letter_spacing: 'length',
  backdrop_blur: 'length',
  font_weight: 'number',
  opacity: 'number',
  contrast_ratio: 'number',
  line_count: 'number',
  font_family: 'text',
  rendered_font_family: 'text',
});

export const DERIVED_PROPS = Object.freeze([
  'width',
  'height',
  'inset_left',
  'inset_right',
  'inset_top',
  'inset_bottom',
  'gap_right',
  'gap_below',
  'horizontal_symmetry_diff',
  'vertical_symmetry_diff',
  'parent_overflow',
  'sibling_overlap',
]);

export class MacOSDriverError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'MacOSDriverError';
    this.code = code;
    this.details = details;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256String(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function writeJsonAtomic(targetPath, obj) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, targetPath);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means process exists but owned by another user
    return err && err.code === 'EPERM';
  }
}

function parseJsonFromStdout(stdout, fallbackError = 'invalid_driver_output') {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) {
    throw new MacOSDriverError(fallbackError, 'macOS driver returned empty output');
  }
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    // In case a framework printed a stray warning line before JSON, extract trailing JSON object
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        // fall through
      }
    }
    throw new MacOSDriverError(fallbackError, `Failed to parse macOS driver JSON: ${err.message}`, {
      stdout: trimmed.slice(0, 500),
    });
  }
}

function runDriverSync(binaryPath, args, { timeoutMs = 30_000 } = {}) {
  const res = spawnSync(binaryPath, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) {
    throw new MacOSDriverError('driver_exec_failed', `Failed to run macOS driver: ${res.error.message}`, {
      args,
      cause: res.error.code,
    });
  }
  let parsed = null;
  if (res.stdout && res.stdout.trim()) {
    try {
      parsed = parseJsonFromStdout(res.stdout);
    } catch {
      parsed = null;
    }
  }
  if (res.status !== 0) {
    const code = parsed?.error || (res.status === 2 ? 'permission_required' : 'driver_command_failed');
    const message = parsed?.message || res.stderr?.trim() || `mqa-macos-driver exited with status ${res.status}`;
    throw new MacOSDriverError(code, message, {
      status: res.status,
      args,
      parsed,
      stderr: (res.stderr || '').trim(),
    });
  }
  return parsed ?? parseJsonFromStdout(res.stdout);
}

// ============================================================================
// 1. On-Demand Swift Driver Compilation & SHA-256 Caching
// ============================================================================

/**
 * Compiles `mqa-macos-driver.swift` on demand using `swiftc -O`, caching the
 * compiled executable under `<cacheDir>/bin/mqa-macos-driver-<hash16>`.
 * Never writes binaries inside `scripts/`.
 */
export function compileDriver({
  force = false,
  cacheDir = DEFAULT_CACHE_DIR,
  swiftSourcePath = DRIVER_SWIFT_PATH,
} = {}) {
  if (process.platform !== 'darwin') {
    throw new MacOSDriverError('unsupported_platform', `macOS driver requires darwin host (found ${process.platform})`);
  }
  if (!fs.existsSync(swiftSourcePath)) {
    throw new MacOSDriverError('missing_driver_source', `Swift driver source not found: ${swiftSourcePath}`);
  }

  const source = fs.readFileSync(swiftSourcePath, 'utf8');
  const sourceSha256 = sha256String(source);
  const shortHash = sourceSha256.slice(0, 16);
  const binDir = path.join(path.resolve(cacheDir), 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const binaryPath = path.join(binDir, `mqa-macos-driver-${shortHash}`);

  if (!force && fs.existsSync(binaryPath)) {
    try {
      fs.accessSync(binaryPath, fs.constants.X_OK);
      return { binaryPath, sourceSha256, cached: true, compileMs: 0 };
    } catch {
      // Recompile if not executable
    }
  }

  const tmpBin = path.join(binDir, `.mqa-macos-driver-${shortHash}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`);
  const t0 = Date.now();
  const res = spawnSync('swiftc', ['-O', swiftSourcePath, '-o', tmpBin], {
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const compileMs = Date.now() - t0;

  if (res.error || res.status !== 0) {
    try { fs.rmSync(tmpBin, { force: true }); } catch { /* ignore */ }
    const detail = res.error ? res.error.message : (res.stderr || res.stdout || '').trim();
    throw new MacOSDriverError('swift_compile_failed', `Failed to compile mqa-macos-driver.swift: ${detail}`, {
      status: res.status,
      stderr: res.stderr,
    });
  }

  fs.chmodSync(tmpBin, 0o755);
  fs.renameSync(tmpBin, binaryPath);
  return { binaryPath, sourceSha256, cached: false, compileMs };
}

function resolveBinary(opts = {}) {
  if (opts.binaryPath && fs.existsSync(opts.binaryPath)) {
    return { binaryPath: opts.binaryPath, sourceSha256: null, cached: true };
  }
  return compileDriver({ cacheDir: opts.cacheDir || DEFAULT_CACHE_DIR });
}

// ============================================================================
// 2. Preflight Check (Never Hangs on Permission Prompts)
// ============================================================================

export function preflight({ binaryPath, cacheDir = DEFAULT_CACHE_DIR } = {}) {
  if (process.platform !== 'darwin') {
    return {
      ok: false,
      supported: false,
      platform: process.platform,
      error: 'unsupported_host',
      accessibility_trusted: false,
      screen_recording_granted: false,
      ready_for_input: false,
      ready_for_inspect: false,
      ready_for_capture: false,
      missing_permissions: ['macos_host_required'],
      permission_hints: ['macOS platform driver can only run natively on macOS (darwin).'],
    };
  }
  const compiled = resolveBinary({ binaryPath, cacheDir });
  const raw = runDriverSync(compiled.binaryPath, ['preflight'], { timeoutMs: 15_000 });
  const missing = [];
  if (!raw.accessibility_trusted) missing.push('accessibility');
  if (!raw.screen_recording_granted) missing.push('screen_recording');
  return {
    ...raw,
    supported: true,
    binary_path: compiled.binaryPath,
    driver_sha256: compiled.sourceSha256,
    missing_permissions: missing,
  };
}

// ============================================================================
// 3. Single-Seat Desktop Mutex (`desktop-hid.lock`)
// ============================================================================

export function inspectHidLock({ lockPath = DEFAULT_HID_LOCK_PATH } = {}) {
  if (!fs.existsSync(lockPath)) {
    return { locked: false, holder: null, stale: false, lockPath };
  }
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const holder = JSON.parse(raw);
    const alive = isPidAlive(holder.pid);
    return { locked: true, holder, stale: !alive, lockPath };
  } catch {
    return { locked: true, holder: null, stale: true, lockPath };
  }
}

/**
 * Acquires the cross-process Single-Seat Desktop Mutex so parallel swarm workers
 * never collide on real mouse/keyboard input or full-display video capture.
 */
export async function acquireHidLock({
  lockPath = DEFAULT_HID_LOCK_PATH,
  owner = 'driver-macos',
  pid = process.pid,
  timeoutMs = 0,
  staleAfterMs = 15 * 60 * 1000,
  pollMs = 100,
} = {}) {
  const resolvedLock = path.resolve(lockPath);
  fs.mkdirSync(path.dirname(resolvedLock), { recursive: true });

  const token = crypto.randomBytes(12).toString('hex');
  const deadline = Date.now() + Math.max(0, timeoutMs);

  while (true) {
    const payload = {
      pid,
      owner: String(owner),
      token,
      acquired_at: new Date().toISOString(),
      acquired_ms: Date.now(),
      hostname: os.hostname(),
    };

    try {
      const fd = fs.openSync(resolvedLock, 'wx', 0o644);
      try {
        fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      } finally {
        fs.closeSync(fd);
      }

      let released = false;
      const release = () => {
        if (released) return false;
        released = true;
        try {
          const cur = JSON.parse(fs.readFileSync(resolvedLock, 'utf8'));
          if (cur && cur.token === token) {
            fs.unlinkSync(resolvedLock);
            return true;
          }
        } catch {
          // Already removed or unreadable
        }
        return false;
      };

      const isHeld = () => {
        if (released) return false;
        try {
          const cur = JSON.parse(fs.readFileSync(resolvedLock, 'utf8'));
          return Boolean(cur && cur.token === token);
        } catch {
          return false;
        }
      };

      return { lockPath: resolvedLock, token, holder: payload, release, isHeld };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw new MacOSDriverError('hid_lock_io_error', `Cannot create HID lock at ${resolvedLock}: ${err?.message}`);
      }

      // Check whether existing lock is stale (dead PID or exceeded staleAfterMs)
      let existing = null;
      let isStale = false;
      try {
        const stat = fs.statSync(resolvedLock);
        const text = fs.readFileSync(resolvedLock, 'utf8');
        try {
          existing = JSON.parse(text);
        } catch {
          // Empty or corrupted lock file older than 2s is stale
          if (Date.now() - stat.mtimeMs > 2000) isStale = true;
        }
        if (existing) {
          const dead = !isPidAlive(existing.pid);
          const age = Date.now() - (existing.acquired_ms || stat.mtimeMs);
          if (dead || age > staleAfterMs) {
            isStale = true;
          }
        }
      } catch (readErr) {
        if (readErr && readErr.code === 'ENOENT') {
          continue; // Holder just released it; retry immediately
        }
      }

      if (isStale) {
        try {
          // Atomic stale sweep via rename before unlink so we don't delete a freshly-acquired lock blindly
          const staleTrash = `${resolvedLock}.stale.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
          fs.renameSync(resolvedLock, staleTrash);
          fs.rmSync(staleTrash, { force: true });
        } catch {
          // Another waiter won the stale cleanup race; retry
        }
        continue;
      }

      if (Date.now() >= deadline) {
        throw new MacOSDriverError(
          'HID_LOCK_BUSY',
          `Desktop HID lock is currently held by ${existing?.owner || 'unknown'} (pid ${existing?.pid || '?'})`,
          { lockPath: resolvedLock, holder: existing }
        );
      }

      const jitter = Math.floor(Math.random() * Math.max(10, Math.floor(pollMs * 0.4)));
      await sleep(Math.min(pollMs + jitter, Math.max(10, deadline - Date.now())));
    }
  }
}

export async function withHidLock(opts, fn) {
  const lock = await acquireHidLock(opts);
  try {
    return await fn(lock);
  } finally {
    lock.release();
  }
}

// ============================================================================
// 4. Quiet-Capture Quiescence Check
// ============================================================================

export async function checkQuiescence({
  binaryPath,
  cacheDir = DEFAULT_CACHE_DIR,
  expectedOwner = '',
  targetPid = null,
  minIdleChecks = 2,
  intervalMs = 150,
  maxJitterPx = 2,
  snapshotFn = null,
} = {}) {
  const takeSnap = snapshotFn || (() => {
    const compiled = resolveBinary({ binaryPath, cacheDir });
    const args = ['snapshot'];
    if (expectedOwner) args.push('--owner', expectedOwner);
    if (targetPid) args.push('--pid', String(targetPid));
    return runDriverSync(compiled.binaryPath, args, { timeoutMs: 10_000 });
  });

  const checks = Math.max(1, minIdleChecks);
  let prevWin = null;
  let lastSnap = null;

  for (let i = 0; i < checks; i++) {
    if (i > 0) await sleep(intervalMs);
    const snap = await takeSnap();
    lastSnap = snap;

    const modals = Array.isArray(snap?.unexpected_modals) ? snap.unexpected_modals : [];
    if (modals.length > 0) {
      return {
        quiescent: false,
        reason: `unexpected_modal_present: ${modals.map((m) => `${m.owner}:${m.title || ''}`).join(', ')}`,
        modals,
        window: snap?.windows?.[0] || null,
        checks: i + 1,
      };
    }

    if (expectedOwner || targetPid) {
      const win = Array.isArray(snap?.windows) ? snap.windows[0] : null;
      if (!win) {
        return {
          quiescent: false,
          reason: `target_window_not_visible (${expectedOwner || `pid:${targetPid}`})`,
          modals: [],
          window: null,
          checks: i + 1,
        };
      }
      if (prevWin) {
        const dx = Math.abs(win.x - prevWin.x);
        const dy = Math.abs(win.y - prevWin.y);
        const dw = Math.abs(win.w - prevWin.w);
        const dh = Math.abs(win.h - prevWin.h);
        if (Math.max(dx, dy, dw, dh) > maxJitterPx) {
          return {
            quiescent: false,
            reason: `target_window_moving (delta=${Math.max(dx, dy, dw, dh).toFixed(1)}px)`,
            modals: [],
            window: win,
            checks: i + 1,
          };
        }
      }
      prevWin = win;
    }
  }

  return {
    quiescent: true,
    reason: null,
    modals: [],
    window: prevWin || lastSnap?.windows?.[0] || null,
    checks,
  };
}

// ============================================================================
// 5. App Launch & Clean Lifecycle Management
// ============================================================================

function resolveExecutableInsideApp(appPath) {
  const abs = path.resolve(appPath);
  if (abs.endsWith('.app') && fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    const macosDir = path.join(abs, 'Contents', 'MacOS');
    if (fs.existsSync(macosDir)) {
      const bins = fs.readdirSync(macosDir).filter((f) => {
        const p = path.join(macosDir, f);
        try {
          return fs.statSync(p).isFile();
        } catch {
          return false;
        }
      });
      if (bins.length > 0) {
        return { executable: path.join(macosDir, bins[0]), isBundle: true, bundleName: path.basename(abs, '.app') };
      }
    }
  }
  return { executable: abs, isBundle: false, bundleName: path.basename(abs) };
}

export async function launchApp({
  appPath,
  args = [],
  env = {},
  owner = '',
  waitForWindow = true,
  launchTimeoutMs = 10_000,
  settleMs = 250,
  binaryPath,
  cacheDir = DEFAULT_CACHE_DIR,
} = {}) {
  if (!appPath || typeof appPath !== 'string') {
    throw new MacOSDriverError('invalid_arguments', 'launchApp requires appPath');
  }
  const absAppPath = path.resolve(appPath);
  if (!fs.existsSync(absAppPath)) {
    throw new MacOSDriverError('app_not_found', `App not found at ${absAppPath}`);
  }

  const { executable, bundleName } = resolveExecutableInsideApp(absAppPath);
  const resolvedOwner = owner || bundleName;
  const startedAt = new Date().toISOString();

  const child = spawn(executable, args, {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let exitCode = null;
  let exitSignal = null;

  child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      resolve({ code, signal });
    });
  });

  const terminate = async () => {
    if (exitCode !== null || exitSignal !== null) return { code: exitCode, signal: exitSignal };
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    const winner = await Promise.race([
      exitPromise,
      sleep(1500).then(() => null),
    ]);
    if (!winner && exitCode === null && exitSignal === null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await Promise.race([exitPromise, sleep(1000)]);
    }
    return { code: exitCode, signal: exitSignal };
  };

  let primaryWindow = null;
  const launchModals = [];

  if (waitForWindow && process.platform === 'darwin') {
    const compiled = resolveBinary({ binaryPath, cacheDir });
    const deadline = Date.now() + launchTimeoutMs;
    while (Date.now() < deadline) {
      if (exitCode !== null || exitSignal !== null) {
        break;
      }
      const snap = runDriverSync(compiled.binaryPath, ['snapshot', '--pid', String(child.pid), '--owner', resolvedOwner], {
        timeoutMs: 5000,
      });
      if (Array.isArray(snap.unexpected_modals) && snap.unexpected_modals.length > 0) {
        launchModals.push(...snap.unexpected_modals);
      }
      if (Array.isArray(snap.windows) && snap.windows.length > 0) {
        primaryWindow = snap.windows[0];
        break;
      }
      await sleep(120);
    }
    if (primaryWindow && settleMs > 0) {
      await sleep(settleMs);
    }
  }

  return {
    pid: child.pid,
    proc: child,
    appPath: absAppPath,
    owner: resolvedOwner,
    window: primaryWindow,
    launchModals,
    startedAt,
    getOutput: () => ({ stdout, stderr, exitCode, exitSignal }),
    waitForExit: () => exitPromise,
    terminate,
  };
}

// ============================================================================
// 6. Plan-1B Measurement JSON Normalization & AX Inspection
// ============================================================================

export function canonicalSRGBHex(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  const m3 = /^#([0-9a-fA-F]{3})$/.exec(s);
  if (m3) {
    const [r, g, b] = m3[1].toUpperCase().split('');
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  const m4 = /^#([0-9a-fA-F]{4})$/.exec(s);
  if (m4) {
    const [r, g, b, a] = m4[1].toUpperCase().split('');
    return a === 'F' ? `#${r}${r}${g}${g}${b}${b}` : `#${r}${r}${g}${g}${b}${b}${a}${a}`;
  }
  const m6 = /^#([0-9a-fA-F]{6})$/.exec(s);
  if (m6) return `#${m6[1].toUpperCase()}`;
  const m8 = /^#([0-9a-fA-F]{8})$/.exec(s);
  if (m8) {
    const hex = m8[1].toUpperCase();
    return hex.endsWith('FF') ? `#${hex.slice(0, 6)}` : `#${hex}`;
  }
  return null;
}

/**
 * Normalizes a raw driver/debug measurement into strict Plan-1B Measurement JSON.
 * - Guarantees unique deterministic element IDs (`role:identifier:path`).
 * - Strips derived properties (`width`, `height`, `inset_*`, `gap_*`) from `props`.
 * - Enforces canonical uppercase sRGB hex colours and finite numeric values.
 * - Guarantees valid non-cyclic `parent` references.
 */
export function normalizeMeasurement(raw, {
  screen,
  variant,
  evidence,
  includeCapturedAt = false,
  includeSignals = false,
  signals = null,
} = {}) {
  const outScreen = String(screen || raw?.screen || 'main').trim() || 'main';
  const outVariant = String(variant || raw?.variant || 'light').trim() || 'light';

  const rawEvidence = Array.isArray(evidence)
    ? evidence
    : Array.isArray(raw?.evidence)
      ? raw.evidence
      : [];
  const cleanEvidence = rawEvidence
    .map((e) => (typeof e === 'string' ? e.trim() : ''))
    .filter(Boolean);

  const rawElements = Array.isArray(raw?.elements) ? raw.elements : [];
  if (rawElements.length === 0) {
    const blocked = (typeof raw?.blocked === 'string' && raw.blocked.trim())
      ? raw.blocked.trim()
      : 'no_elements_captured';
    const res = {
      screen: outScreen,
      variant: outVariant,
      blocked,
      elements: [],
      evidence: cleanEvidence,
    };
    if (includeCapturedAt) res.captured_at = new Date().toISOString();
    if (includeSignals && signals) res.signals = ensureSixSignals(signals);
    return res;
  }

  // First pass: sanitize IDs and ensure uniqueness
  const usedIds = new Set();
  const idRemap = new Map();
  const staged = [];

  for (let i = 0; i < rawElements.length; i++) {
    const el = rawElements[i];
    if (!el || typeof el !== 'object') continue;
    const role = typeof el.role === 'string' && el.role.trim() ? el.role.trim().toLowerCase() : 'unknown';
    const rawId = typeof el.id === 'string' && el.id.trim()
      ? el.id.trim()
      : `${role}:${(el.identifier || el.label || '_').toString().replace(/[^A-Za-z0-9._-]/g, '_')}:${i}`;
    let uniqueId = rawId;
    let suffix = 1;
    while (usedIds.has(uniqueId)) {
      uniqueId = `${rawId}_${suffix++}`;
    }
    usedIds.add(uniqueId);
    if (!idRemap.has(rawId)) idRemap.set(rawId, uniqueId);

    const fr = el.frame || {};
    const x = Number(fr.x);
    const y = Number(fr.y);
    const w = Number(fr.w);
    const h = Number(fr.h);
    if (![x, y, w, h].every(Number.isFinite)) continue;

    staged.push({
      id: uniqueId,
      role,
      component: typeof el.component === 'string' && el.component.trim() ? el.component.trim() : undefined,
      label: typeof el.label === 'string' && el.label.trim() ? el.label.trim() : undefined,
      rawParent: typeof el.parent === 'string' && el.parent.trim() ? el.parent.trim() : undefined,
      frame: {
        x: Math.round(x * 100) / 100,
        y: Math.round(y * 100) / 100,
        w: Math.round(w * 100) / 100,
        h: Math.round(h * 100) / 100,
      },
      rawProps: el.props && typeof el.props === 'object' ? el.props : null,
    });
  }

  const validIds = new Set(staged.map((e) => e.id));
  const elements = [];

  for (const item of staged) {
    const out = {
      id: item.id,
      role: item.role,
    };
    if (item.component) out.component = item.component;
    if (item.label) out.label = item.label;
    if (item.rawParent) {
      const mappedParent = idRemap.get(item.rawParent) || item.rawParent;
      if (validIds.has(mappedParent) && mappedParent !== item.id) {
        out.parent = mappedParent;
      }
    }
    out.frame = item.frame;

    if (item.rawProps) {
      const cleanProps = {};
      for (const [propName, entry] of Object.entries(item.rawProps)) {
        if (DERIVED_PROPS.includes(propName)) continue;
        const kind = ALLOWED_MEASURED_PROPS[propName];
        if (!kind || !entry || typeof entry !== 'object') continue;
        const how = VALID_HOWS.includes(entry.how) ? entry.how : null;
        if (!how) continue;

        if (kind === 'colour') {
          const hex = canonicalSRGBHex(entry.value);
          if (hex) cleanProps[propName] = { value: hex, how };
        } else if (kind === 'length' || kind === 'number') {
          const num = Number(entry.value);
          if (Number.isFinite(num)) {
            cleanProps[propName] = { value: Math.round(num * 100) / 100, how };
          }
        } else if (kind === 'text') {
          if (typeof entry.value === 'string' && entry.value.trim()) {
            cleanProps[propName] = { value: entry.value.trim(), how };
          }
        }
      }
      if (Object.keys(cleanProps).length > 0) {
        out.props = cleanProps;
      }
    }
    elements.push(out);
  }

  const res = {
    screen: outScreen,
    variant: outVariant,
    elements,
    evidence: cleanEvidence,
  };
  if (elements.length === 0) {
    res.blocked = 'no_valid_elements';
  }
  if (includeCapturedAt) res.captured_at = new Date().toISOString();
  if (includeSignals && signals) res.signals = ensureSixSignals(signals);
  return res;
}

export function inspectMeasurements({
  pid = null,
  app = '',
  screen = 'main',
  variant = 'light',
  screenshotPath = null,
  debugJsonPath = null,
  outPath = null,
  evidence = null,
  maxDepth = 12,
  timeoutSec = 2.0,
  includeCapturedAt = false,
  includeSignals = false,
  signals = null,
  binaryPath,
  cacheDir = DEFAULT_CACHE_DIR,
} = {}) {
  const compiled = resolveBinary({ binaryPath, cacheDir });
  const args = ['inspect', '--screen', screen, '--variant', variant, '--max-depth', String(maxDepth), '--timeout', String(timeoutSec)];
  if (pid) args.push('--pid', String(pid));
  if (app) args.push('--app', app);
  if (screenshotPath) args.push('--screenshot', path.resolve(screenshotPath));
  if (debugJsonPath) args.push('--debug-json', path.resolve(debugJsonPath));
  if (Array.isArray(evidence) && evidence.length > 0) {
    args.push('--evidence', evidence[0]);
  } else if (typeof evidence === 'string' && evidence.trim()) {
    args.push('--evidence', evidence.trim());
  }

  const raw = runDriverSync(compiled.binaryPath, args, { timeoutMs: Math.max(15_000, timeoutSec * 5000) });
  const normalized = normalizeMeasurement(raw.measurement, {
    screen,
    variant,
    evidence: Array.isArray(evidence) ? evidence : (typeof evidence === 'string' ? [evidence] : undefined),
    includeCapturedAt,
    includeSignals,
    signals,
  });

  if (outPath) {
    writeJsonAtomic(path.resolve(outPath), normalized);
  }

  return {
    measurement: normalized,
    raw,
    outPath: outPath ? path.resolve(outPath) : null,
  };
}

// ============================================================================
// 7. Real HID Input Driving (`CGEvent`)
// ============================================================================

export function sendInput({
  action,
  args = [],
  dryRun = false,
  binaryPath,
  cacheDir = DEFAULT_CACHE_DIR,
  timeoutMs = 30_000,
} = {}) {
  if (!action || typeof action !== 'string') {
    throw new MacOSDriverError('invalid_arguments', 'sendInput requires action');
  }
  const compiled = resolveBinary({ binaryPath, cacheDir });
  const cliArgs = ['input', action, ...args.map(String)];
  if (dryRun) cliArgs.push('--dry-run');
  return runDriverSync(compiled.binaryPath, cliArgs, { timeoutMs });
}

// ============================================================================
// 8. Full-Display Recording Lifecycle + Telemetry Sidecar
// ============================================================================

export async function recordSession({
  outMov,
  durationSec = 5.0,
  fps = 60,
  display = 'main',
  owner = '',
  pid = null,
  appPath = null,
  openFile = null,
  metaOut = null,
  telemetryOut = null,
  backend = 'auto',
  hdr = false,
  sentinelHz = 40,
  gestures = null,
  acquireLock = true,
  lockPath = DEFAULT_HID_LOCK_PATH,
  lockTimeoutMs = 5000,
  checkQuiet = true,
  binaryPath,
  cacheDir = DEFAULT_CACHE_DIR,
} = {}) {
  if (!outMov) {
    throw new MacOSDriverError('invalid_arguments', 'recordSession requires outMov');
  }
  const resolvedMov = path.resolve(outMov);
  const resolvedMeta = metaOut ? path.resolve(metaOut) : `${resolvedMov}.meta.json`;
  const compiled = resolveBinary({ binaryPath, cacheDir });

  // Fast permission gate before touching desktop or lock
  const pf = preflight({ binaryPath: compiled.binaryPath, cacheDir });
  if (!pf.screen_recording_granted) {
    throw new MacOSDriverError(
      'screen_recording_permission_required',
      'Screen Recording permission is not granted. Enable it in System Settings > Privacy & Security > Screen & System Audio Recording.',
      { preflight: pf }
    );
  }

  const runBody = async () => {
    let quiescence = { quiescent: true, reason: null, modals: [], checks: 0 };
    if (checkQuiet) {
      quiescence = await checkQuiescence({
        binaryPath: compiled.binaryPath,
        expectedOwner: owner,
        targetPid: pid,
        minIdleChecks: 2,
        intervalMs: 120,
      });
    }

    const recArgs = [
      'record',
      '--out', resolvedMov,
      '--duration', String(durationSec),
      '--fps', String(fps),
      '--display', String(display),
      '--meta-out', resolvedMeta,
      '--backend', backend,
      '--sentinel-hz', String(sentinelHz),
    ];
    if (owner) recArgs.push('--owner', owner);
    if (pid) recArgs.push('--pid', String(pid));
    if (hdr) recArgs.push('--hdr');

    // Run recording asynchronously so optional HID gestures execute concurrently during recording
    const recProc = spawn(compiled.binaryPath, recArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    let recStdout = '';
    let recStderr = '';
    recProc.stdout.on('data', (d) => { recStdout += d.toString('utf8'); });
    recProc.stderr.on('data', (d) => { recStderr += d.toString('utf8'); });
    const recDone = new Promise((resolve, reject) => {
      recProc.once('error', reject);
      recProc.once('exit', (code) => resolve(code));
    });

    let gestureEvents = [];
    if (Array.isArray(gestures) && gestures.length > 0) {
      await sleep(300); // allow ScreenCaptureKit / screencapture stream to arm
      const tmpScript = path.join(path.dirname(resolvedMov), `.mqa-gestures-${process.pid}.json`);
      writeJsonAtomic(tmpScript, gestures);
      try {
        const gArgs = [tmpScript];
        if (owner) gArgs.push('--owner', owner);
        if (pid) gArgs.push('--pid', String(pid));
        const gRes = sendInput({
          action: 'script',
          args: gArgs,
          binaryPath: compiled.binaryPath,
          timeoutMs: Math.max(30_000, durationSec * 2000),
        });
        gestureEvents = Array.isArray(gRes.events) ? gRes.events : [];
      } finally {
        try { fs.rmSync(tmpScript, { force: true }); } catch { /* ignore */ }
      }
    }

    const recCode = await recDone;
    if (recCode !== 0) {
      let parsed = null;
      try { parsed = parseJsonFromStdout(recStdout); } catch { /* ignore */ }
      throw new MacOSDriverError(
        parsed?.error || 'record_failed',
        parsed?.message || recStderr.trim() || `record exited with status ${recCode}`,
        { code: recCode, stderr: recStderr, parsed }
      );
    }

    const metadata = parseJsonFromStdout(recStdout);
    const gestureTypes = [...new Set(gestureEvents.map((e) => e.type).filter(Boolean))];
    const enriched = {
      ...metadata,
      app_path: appPath ? path.resolve(appPath) : null,
      open_file: openFile ? path.resolve(openFile) : null,
      quiescence,
      gesture_events: gestureEvents,
      gesture_types: gestureTypes,
    };

    writeJsonAtomic(resolvedMeta, enriched);
    if (telemetryOut) {
      writeJsonAtomic(path.resolve(telemetryOut), enriched);
    }

    return {
      videoPath: resolvedMov,
      metaPath: resolvedMeta,
      telemetryPath: telemetryOut ? path.resolve(telemetryOut) : resolvedMeta,
      metadata: enriched,
    };
  };

  if (acquireLock) {
    return await withHidLock({ lockPath, owner: owner || 'recordSession', timeoutMs: lockTimeoutMs }, runBody);
  }
  return await runBody();
}

// ============================================================================
// 9. Signals Collector & Deterministic Parsers (.ips, log show NDJSON, hangs)
// ============================================================================

export function ensureSixSignals(partial = {}) {
  const out = {};
  for (const kind of SIGNAL_KINDS) {
    out[kind] = Array.isArray(partial[kind]) ? [...partial[kind]] : [];
  }
  return out;
}

/**
 * Parses a macOS JSON `.ips` crash report (2-part JSON: header line + body payload).
 */
export function parseIpsReport(text, filePath = '') {
  if (typeof text !== 'string' || !text.trim()) return null;
  const idx = text.indexOf('\n');
  const firstLine = idx >= 0 ? text.slice(0, idx).trim() : text.trim();
  const rest = idx >= 0 ? text.slice(idx + 1).trim() : '';

  let header = null;
  try {
    header = JSON.parse(firstLine);
  } catch {
    return null;
  }
  let body = null;
  if (rest) {
    try {
      body = JSON.parse(rest);
    } catch {
      body = null;
    }
  }

  return {
    file: filePath,
    app_name: header.app_name || body?.procName || '',
    pid: Number.isInteger(body?.pid) ? body.pid : null,
    bug_type: String(header.bug_type || ''),
    timestamp: header.timestamp || body?.captureTime || '',
    exception: body?.exception?.type || body?.exception?.signal || '',
    termination: body?.termination?.indicator || body?.termination?.reason || '',
  };
}

/**
 * Parses `log show --style ndjson` output and extracts Error/Fault entries.
 */
export function parseLogShowNdjson(ndjsonText, { pid = null, app = '' } = {}) {
  if (typeof ndjsonText !== 'string' || !ndjsonText.trim()) return [];
  const appLower = String(app || '').toLowerCase();
  const errors = [];

  for (const rawLine of ndjsonText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const level = String(obj.messageType || '');
    if (level !== 'Error' && level !== 'Fault') continue;

    if (pid !== null && obj.processID !== undefined && Number(obj.processID) !== Number(pid)) {
      if (!appLower) continue;
    }
    if (appLower) {
      const procImg = String(obj.processImagePath || obj.process || '').toLowerCase();
      const senderImg = String(obj.senderImagePath || '').toLowerCase();
      const pidMatches = pid !== null && Number(obj.processID) === Number(pid);
      if (!pidMatches && !procImg.includes(appLower) && !senderImg.includes(appLower)) {
        continue;
      }
    }

    const msg = String(obj.eventMessage || '').trim();
    if (!msg) continue;
    errors.push({
      timestamp: obj.timestamp || '',
      level,
      pid: obj.processID ?? null,
      subsystem: obj.subsystem || '',
      category: obj.category || '',
      message: msg.slice(0, 400),
    });
  }
  return errors;
}

/**
 * Scans one or more diagnostic report directories for `.ips`, `.hang`, `.spin`, `.diag`
 * files modified at or after `sinceIso`.
 */
export function scanDiagnosticReports({
  dirs = [
    path.join(os.homedir(), 'Library', 'Logs', 'DiagnosticReports'),
    '/Library/Logs/DiagnosticReports',
  ],
  sinceIso = null,
  app = '',
  pid = null,
} = {}) {
  const sinceMs = sinceIso ? Date.parse(sinceIso) : 0;
  const appLower = String(app || '').toLowerCase();
  const crashes = [];
  const hangs = [];

  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const lower = name.toLowerCase();
      const isIps = lower.endsWith('.ips');
      const isHang = lower.endsWith('.hang') || lower.endsWith('.spin') || lower.endsWith('.diag');
      if (!isIps && !isHang) continue;

      const full = path.join(dir, name);
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      if (sinceMs > 0 && stat.mtimeMs < sinceMs - 1000) continue;

      if (isIps) {
        let text = '';
        try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
        const parsed = parseIpsReport(text, full);
        if (!parsed) continue;
        const matchesPid = pid !== null && parsed.pid !== null && Number(parsed.pid) === Number(pid);
        const matchesApp = !appLower
          || parsed.app_name.toLowerCase().includes(appLower)
          || lower.includes(appLower)
          || parsed.app_name === 'WindowServer';
        if (matchesPid || matchesApp) {
          crashes.push(parsed);
        }
      } else if (isHang) {
        if (!appLower || lower.includes(appLower) || lower.includes('windowserver')) {
          hangs.push({ file: full, kind: 'diagnostic_report', name });
        }
      }
    }
  }
  return { crashes, hangs };
}

export function collectSignals({
  pid = null,
  app = '',
  sinceIso = new Date(Date.now() - 5 * 60 * 1000).toISOString(),
  diagDirs = null,
  logShowOutput = null,
  timeoutSec = 1.5,
  skipNative = false,
  skipLogShow = false,
  binaryPath,
  cacheDir = DEFAULT_CACHE_DIR,
} = {}) {
  const merged = ensureSixSignals();
  let axProbe = 'not_checked';

  if (skipNative || process.platform !== 'darwin') {
    const diag = scanDiagnosticReports({
      dirs: diagDirs || [],
      sinceIso,
      app,
      pid,
    });
    merged.crashes.push(...diag.crashes);
    merged.hangs.push(...diag.hangs);
    if (typeof logShowOutput === 'string') {
      merged.errors.push(...parseLogShowNdjson(logShowOutput, { pid, app }));
    }
    return {
      ok: true,
      since: sinceIso,
      ax_probe: axProbe,
      signals: merged,
    };
  }

  const compiled = resolveBinary({ binaryPath, cacheDir });
  const args = ['signals', '--since', sinceIso, '--timeout', String(timeoutSec)];
  if (pid) args.push('--pid', String(pid));
  if (app) args.push('--app', app);
  if (Array.isArray(diagDirs) && diagDirs.length === 1) {
    args.push('--diag-dir', diagDirs[0]);
  }
  if (skipLogShow || typeof logShowOutput === 'string') {
    args.push('--skip-log-show');
  }

  const nativeRes = runDriverSync(compiled.binaryPath, args, { timeoutMs: 15_000 });
  axProbe = nativeRes.ax_probe || 'unknown';
  const ns = ensureSixSignals(nativeRes.signals);
  for (const k of SIGNAL_KINDS) merged[k].push(...ns[k]);

  if (Array.isArray(diagDirs) && diagDirs.length > 1) {
    const extraDiag = scanDiagnosticReports({ dirs: diagDirs, sinceIso, app, pid });
    const seenFiles = new Set(merged.crashes.map((c) => c.file));
    for (const c of extraDiag.crashes) {
      if (!seenFiles.has(c.file)) merged.crashes.push(c);
    }
    const seenHangs = new Set(merged.hangs.map((h) => h.file));
    for (const h of extraDiag.hangs) {
      if (!seenHangs.has(h.file)) merged.hangs.push(h);
    }
  }

  if (typeof logShowOutput === 'string') {
    merged.errors.push(...parseLogShowNdjson(logShowOutput, { pid, app }));
  }

  return {
    ok: true,
    since: sinceIso,
    ax_probe: axProbe,
    signals: merged,
  };
}

// ============================================================================
// 10. High-Level End-to-End Scenario Runner
// ============================================================================

export async function runScenario({
  appPath,
  appArgs = [],
  owner = '',
  screen = 'main',
  variant = 'light',
  outDir,
  durationSec = 3.0,
  fps = 60,
  gestures = [],
  collectUi = true,
  recordVideo = false,
  debugJsonPath = null,
  acquireLock = true,
  lockPath = DEFAULT_HID_LOCK_PATH,
  cacheDir = DEFAULT_CACHE_DIR,
} = {}) {
  if (!outDir) {
    throw new MacOSDriverError('invalid_arguments', 'runScenario requires outDir');
  }
  const absOut = path.resolve(outDir);
  fs.mkdirSync(absOut, { recursive: true });

  const runBody = async () => {
    const compiled = compileDriver({ cacheDir });
    const pf = preflight({ binaryPath: compiled.binaryPath, cacheDir });
    const sinceIso = new Date().toISOString();

    const appHandle = await launchApp({
      appPath,
      args: appArgs,
      owner,
      waitForWindow: true,
      binaryPath: compiled.binaryPath,
      cacheDir,
    });

    let measurementResult = null;
    let recordingResult = null;
    let signalsResult = null;

    try {
      if (collectUi) {
        const measOut = path.join(absOut, `measurement-${screen}-${variant}.json`);
        measurementResult = inspectMeasurements({
          pid: appHandle.pid,
          app: appHandle.owner,
          screen,
          variant,
          debugJsonPath,
          outPath: measOut,
          binaryPath: compiled.binaryPath,
          cacheDir,
        });
      }

      if (recordVideo) {
        recordingResult = await recordSession({
          outMov: path.join(absOut, 'session.mov'),
          telemetryOut: path.join(absOut, 'telemetry.json'),
          durationSec,
          fps,
          owner: appHandle.owner,
          pid: appHandle.pid,
          appPath,
          gestures,
          acquireLock: false, // already held by runScenario
          binaryPath: compiled.binaryPath,
          cacheDir,
        });
      }

      signalsResult = collectSignals({
        pid: appHandle.pid,
        app: appHandle.owner,
        sinceIso,
        binaryPath: compiled.binaryPath,
        cacheDir,
      });
    } finally {
      await appHandle.terminate();
    }

    const appOut = appHandle.getOutput();
    if (appOut.exitSignal && !['SIGTERM', 'SIGKILL'].includes(appOut.exitSignal)) {
      signalsResult.signals.crashes.push({
        kind: 'process_signal',
        signal: appOut.exitSignal,
        pid: appHandle.pid,
        app_name: appHandle.owner,
      });
    }

    return {
      ok: true,
      preflight: pf,
      app: {
        pid: appHandle.pid,
        owner: appHandle.owner,
        window: appHandle.window,
        exitCode: appOut.exitCode,
        exitSignal: appOut.exitSignal,
      },
      measurement: measurementResult?.measurement || null,
      measurementPath: measurementResult?.outPath || null,
      recording: recordingResult,
      signals: signalsResult?.signals || ensureSixSignals(),
    };
  };

  if (acquireLock) {
    return await withHidLock({ lockPath, owner: owner || 'runScenario', timeoutMs: 10_000 }, runBody);
  }
  return await runBody();
}
