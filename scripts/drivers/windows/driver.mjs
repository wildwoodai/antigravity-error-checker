import { execFile as execFileCb, spawn as spawnCb } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCb);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const WINDOWS_PS1_PATH = path.join(__dirname, 'mqa-windows-uia.ps1');
export const DEFAULT_HID_LOCK_PATH = path.join(os.homedir(), '.cache', 'master-qa-loop', 'locks', 'desktop-hid.lock');
export const SIGNAL_KINDS = ['crashes', 'hangs', 'errors', 'console_errors', 'http_errors', 'dialogs'];
export const WINDOWS_FLUENT_TOUCH_TARGET_EPX = 40;
export const WINDOWS_MIN_CLICK_TARGET_EPX = 24;

/**
 * Plan-1B allowed measured property names (never include derived frame properties
 * width, height, inset_*, gap_* in element.props).
 */
const ALLOWED_MEASURED_PROPS = new Set([
  'text_colour',
  'fill',
  'border_colour',
  'font_size',
  'corner_radius',
  'border_width',
  'padding_left',
  'padding_right',
  'padding_top',
  'padding_bottom',
  'line_height',
  'letter_spacing',
  'backdrop_blur',
  'font_weight',
  'opacity',
  'contrast_ratio',
  'line_count',
  'font_family',
  'rendered_font_family',
]);

const VALID_HOW = new Set(['style', 'ax', 'debug', 'pixels']);

const INTERACTIVE_ROLES = new Set([
  'button',
  'toggle',
  'slider',
  'input',
  'link',
  'tab',
  'stepper',
  'menu-item',
]);

const UIA_CONTROL_TYPE_TO_ROLE = {
  50000: 'button',
  50002: 'toggle',
  50003: 'input',
  50004: 'input',
  50005: 'link',
  50006: 'image',
  50007: 'list-item',
  50008: 'list',
  50009: 'menu',
  50010: 'menu',
  50011: 'menu-item',
  50012: 'indicator',
  50013: 'toggle',
  50014: 'scroll',
  50015: 'slider',
  50016: 'stepper',
  50017: 'status-bar',
  50018: 'tabbar',
  50019: 'tab',
  50020: 'text',
  50021: 'toolbar',
  50022: 'tooltip',
  50023: 'list',
  50024: 'list-item',
  50026: 'group',
  50030: 'text',
  50032: 'window',
  50033: 'group',
  50035: 'navigation',
};

const SUSPICIOUS_MODAL_PROCS = new Set([
  'credentialuibroker.exe',
  'consent.exe',
  'werfault.exe',
  'wermgr.exe',
  'smartscreen.exe',
]);

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round4(n) {
  return Math.round(n * 10_000) / 10_000;
}

function defaultRunner(cmd, args, opts = {}) {
  return execFileAsync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
    timeout: opts.timeoutMs ?? 60_000,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
  }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' }),
    (err) => ({
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message ?? '',
      error: err,
    }),
  );
}

export function emptySignals() {
  return {
    crashes: [],
    hangs: [],
    errors: [],
    console_errors: [],
    http_errors: [],
    dialogs: [],
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return err && err.code === 'EPERM';
  }
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Single-Seat Desktop Mutex (`hid-lock`) using atomic O_CREAT|O_EXCL lockfile creation
 * with stale-PID & age recovery so parallel swarm workers NEVER fight over desktop HID
 * input or contaminate each other's screen recordings.
 */
export async function acquireHidLock(options = {}) {
  const lockPath = path.resolve(options.lockPath ?? DEFAULT_HID_LOCK_PATH);
  const holder = String(options.holder ?? `windows-driver:${process.pid}`);
  const timeoutMs = options.timeoutMs ?? 0;
  const pollMs = Math.max(10, options.pollMs ?? 50);
  const staleMs = options.staleMs ?? 10 * 60_000;
  const checkPid = options.isPidAlive ?? isPidAlive;
  const token = crypto.randomBytes(12).toString('hex');

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + Math.max(0, timeoutMs);

  while (true) {
    const payload = {
      token,
      pid: options.pid ?? process.pid,
      holder,
      platform: options.platform ?? process.platform,
      acquiredAt: new Date().toISOString(),
    };
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      } finally {
        fs.closeSync(fd);
      }

      let released = false;
      const release = () => {
        if (released) return false;
        released = true;
        return releaseHidLock(lockPath, token);
      };

      return {
        acquired: true,
        lockPath,
        token,
        holder,
        pid: payload.pid,
        acquiredAt: payload.acquiredAt,
        release,
      };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;

      // Inspect existing lock for staleness (dead PID or expired TTL)
      let existing = null;
      let isStale = false;
      try {
        const raw = fs.readFileSync(lockPath, 'utf8');
        existing = JSON.parse(raw);
        const ageMs = existing.acquiredAt ? Date.now() - Date.parse(existing.acquiredAt) : Infinity;
        const pidDead = Number.isInteger(existing.pid) && !checkPid(existing.pid);
        if (pidDead || ageMs > staleMs) {
          isStale = true;
        }
      } catch {
        // Corrupt or truncated lock file older than 2s can be reclaimed
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > 2_000) isStale = true;
        } catch {
          // Lock vanished; retry immediately
          continue;
        }
      }

      if (isStale) {
        try { fs.unlinkSync(lockPath); } catch { /* raced with another worker */ }
        continue;
      }

      if (Date.now() >= deadline) {
        const ownerDesc = existing ? `${existing.holder} (pid=${existing.pid}, since=${existing.acquiredAt})` : 'another process';
        const lockErr = new Error(`Desktop HID lock busy at ${lockPath}: held by ${ownerDesc}`);
        lockErr.code = 'HID_LOCK_BUSY';
        lockErr.holder = existing;
        throw lockErr;
      }
      await sleepMs(pollMs);
    }
  }
}

/**
 * Releases a desktop HID lock only if the stored token still matches.
 */
export function releaseHidLock(lockPath, token) {
  const resolved = path.resolve(lockPath);
  try {
    const raw = fs.readFileSync(resolved, 'utf8');
    const parsed = JSON.parse(raw);
    if (token && parsed.token !== token) return false;
    fs.unlinkSync(resolved);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    return false;
  }
}

/**
 * Runs an async callback while exclusively holding the Single-Seat Desktop Mutex.
 */
export async function withHidLock(fn, options = {}) {
  const lock = await acquireHidLock(options);
  try {
    return await fn(lock);
  } finally {
    lock.release();
  }
}

/**
 * Converts a Win32 COLORREF integer (`0x00BBGGRR` -- BGR byte order!) to uppercase sRGB `#RRGGBB`.
 */
export function convertColorRefToHex(colorRef) {
  if (typeof colorRef === 'string') {
    const trimmed = colorRef.trim();
    if (/^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{4}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/.test(trimmed)) {
      let hex = trimmed.slice(1).toUpperCase();
      if (hex.length === 3 || hex.length === 4) {
        hex = [...hex].map((ch) => ch + ch).join('');
      }
      if (hex.length === 8 && hex.endsWith('FF')) hex = hex.slice(0, 6);
      return `#${hex}`;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    colorRef = parsed;
  }
  if (typeof colorRef !== 'number' || !Number.isFinite(colorRef) || colorRef < 0) return null;
  const n = Math.trunc(colorRef);
  const r = n & 0xff;
  const g = (n >> 8) & 0xff;
  const b = (n >> 16) & 0xff;
  const hex2 = (v) => v.toString(16).padStart(2, '0').toUpperCase();
  return `#${hex2(r)}${hex2(g)}${hex2(b)}`;
}

/**
 * Platform preflight.
 * On macOS/Linux, cleanly reports structured `status: "unsupported_host"` without crashing
 * while indicating dry-run, parsing, and command-building capabilities remain available.
 */
export async function preflight(options = {}) {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? defaultRunner;

  if (platform !== 'win32') {
    return {
      ok: false,
      status: 'unsupported_host',
      platform,
      host: os.type(),
      supportedPlatforms: ['win32'],
      reason: `Windows UIA3/ddagrab live driving requires win32 host (current: "${platform}"). Dry-run, signal parsing, Measurement normalization, and FFmpeg command building remain available.`,
      scriptPath: WINDOWS_PS1_PATH,
      scriptExists: fs.existsSync(WINDOWS_PS1_PATH),
      capabilities: {
        liveDriving: false,
        dryRun: true,
        measurementNormalization: true,
        signalParsing: true,
        ffmpegCommandBuilder: true,
        hidMutex: true,
      },
      uia: null,
      ffmpeg: null,
      winappCli: null,
      warnings: [],
      errors: [],
    };
  }

  const psExe = options.powershellPath ?? 'powershell.exe';
  const psArgs = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    WINDOWS_PS1_PATH,
    '-Command',
    'preflight',
  ];
  if (options.ffmpegPath) psArgs.push('-FfmpegPath', options.ffmpegPath);

  const res = await runner(psExe, psArgs, { timeoutMs: options.timeoutMs ?? 25_000 });
  if (res.code !== 0) {
    return {
      ok: false,
      status: 'powershell_error',
      platform,
      scriptPath: WINDOWS_PS1_PATH,
      scriptExists: fs.existsSync(WINDOWS_PS1_PATH),
      capabilities: { liveDriving: false, dryRun: true, measurementNormalization: true, signalParsing: true, ffmpegCommandBuilder: true, hidMutex: true },
      uia: null,
      ffmpeg: null,
      winappCli: null,
      warnings: [],
      errors: [`mqa-windows-uia.ps1 preflight failed (exit ${res.code}): ${(res.stderr || res.stdout).trim()}`],
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (err) {
    return {
      ok: false,
      status: 'invalid_preflight_output',
      platform,
      scriptPath: WINDOWS_PS1_PATH,
      scriptExists: fs.existsSync(WINDOWS_PS1_PATH),
      capabilities: { liveDriving: false, dryRun: true, measurementNormalization: true, signalParsing: true, ffmpegCommandBuilder: true, hidMutex: true },
      uia: null,
      ffmpeg: null,
      winappCli: null,
      warnings: [],
      errors: [`Failed to parse mqa-windows-uia.ps1 preflight JSON: ${err.message}`],
    };
  }

  const warnings = [];
  const errors = [];
  if (!parsed.uia3_available) errors.push('COM UIA3 (CUIAutomation8) is unavailable on this Windows host.');
  if (!parsed.ffmpeg?.available) warnings.push('ffmpeg.exe not found on PATH; video capture requires FFmpeg with ddagrab/gfxcapture.');
  if (parsed.ffmpeg?.available && !parsed.ffmpeg?.ddagrab && !parsed.ffmpeg?.gfxcapture) {
    warnings.push('Neither ddagrab nor gfxcapture filter detected in FFmpeg; fallback gdigrab may miss DXGI flip-model surfaces.');
  }

  return {
    ok: errors.length === 0,
    status: errors.length === 0 ? 'ready' : 'missing_uia3',
    platform,
    osVersion: parsed.os_version ?? null,
    powershell: parsed.powershell ?? null,
    scriptPath: WINDOWS_PS1_PATH,
    scriptExists: fs.existsSync(WINDOWS_PS1_PATH),
    uia: {
      version: parsed.uia_version ?? 'UIA3-CUIAutomation8',
      available: Boolean(parsed.uia3_available),
      dpiAwareness: parsed.dpi_awareness ?? 'PerMonitorV2',
      uipiIntegrity: parsed.uipi_integrity ?? 'unknown',
    },
    displayMode: parsed.display_mode ?? null,
    ffmpeg: parsed.ffmpeg ?? null,
    winappCli: parsed.winapp_cli ?? null,
    capabilities: {
      liveDriving: Boolean(parsed.uia3_available),
      dryRun: true,
      measurementNormalization: true,
      signalParsing: true,
      ffmpegCommandBuilder: true,
      hidMutex: true,
    },
    warnings,
    errors,
  };
}

/**
 * Builds deterministic FFmpeg Windows capture command (`ddagrab` / `gfxcapture` / `gdigrab`)
 * with even-aligned extended-frame bounds, hardware/software encoder selection,
 * and structured capture metadata sidecar.
 */
export function buildCaptureCommand(options = {}) {
  const ffmpeg = options.ffmpegPath ?? 'ffmpeg';
  const outPath = options.outPath;
  if (typeof outPath !== 'string' || outPath.trim() === '') {
    throw new Error('buildCaptureCommand requires a non-empty outPath.');
  }
  const fps = Math.max(1, Math.round(Number(options.fps ?? 60)));
  const durationSec = Number(options.durationSec ?? 12);
  const captureMode = options.captureMode ?? 'window';
  const margin = Math.max(0, Math.round(Number(options.margin ?? 8)));
  const outputIdx = Math.max(0, Math.round(Number(options.outputIdx ?? 0)));
  const dpi = Number(options.dpi ?? 96);
  const scaleFactor = round4(dpi / 96);
  const hdr = Boolean(options.hdr);
  const warnings = [];

  const availableFilters = options.availableFilters ?? { ddagrab: true, gfxcapture: false, gdigrab: true };
  const availableEncoders = options.availableEncoders ?? { h264_nvenc: false, h264_amf: false, h264_qsv: false, libx264: true };

  let backend = options.backend ?? 'auto';
  if (backend === 'auto') {
    if (availableFilters.ddagrab) backend = 'ddagrab';
    else if (availableFilters.gfxcapture) backend = 'gfxcapture';
    else backend = 'gdigrab';
  }
  if (!['ddagrab', 'gfxcapture', 'gdigrab'].includes(backend)) {
    throw new Error(`Unsupported Windows capture backend "${backend}".`);
  }
  if (backend === 'gdigrab') {
    warnings.push('Using gdigrab fallback: hardware D3D11/D3D12 flip-model swapchains and DXGI overlays may not be captured accurately.');
  }

  let captureRect = null;
  const bounds = options.extendedFrameBounds ?? options.windowRect ?? null;
  if (captureMode === 'window' && bounds) {
    const left = Number(bounds.left ?? bounds.x ?? 0);
    const top = Number(bounds.top ?? bounds.y ?? 0);
    const width = Number(bounds.width ?? bounds.w ?? ((bounds.right ?? 0) - left));
    const height = Number(bounds.height ?? bounds.h ?? ((bounds.bottom ?? 0) - top));
    const rx = Math.max(0, Math.floor(left) - margin);
    const ry = Math.max(0, Math.floor(top) - margin);
    let rw = Math.max(2, Math.ceil(width) + 2 * margin);
    let rh = Math.max(2, Math.ceil(height) + 2 * margin);
    rw += rw % 2;
    rh += rh % 2;
    captureRect = [rx, ry, rw, rh];
  }

  let encoder = options.encoder ?? 'auto';
  if (encoder === 'auto') {
    if (availableEncoders.h264_nvenc) encoder = 'h264_nvenc';
    else if (availableEncoders.h264_amf) encoder = 'h264_amf';
    else if (availableEncoders.h264_qsv) encoder = 'h264_qsv';
    else if (availableEncoders.libx264) encoder = 'libx264';
    else encoder = 'mpeg4';
  }

  const args = ['-y', '-v', 'error', '-nostdin'];

  if (backend === 'ddagrab') {
    const zeroCopyNvenc = encoder === 'h264_nvenc' && options.zeroCopyHwEncode !== false;
    if (zeroCopyNvenc) {
      args.push('-init_hw_device', 'd3d11va');
    }
    const ddaParts = [`output_idx=${outputIdx}`, `framerate=${fps}`, 'draw_mouse=1'];
    if (captureRect) {
      ddaParts.push(`offset_x=${captureRect[0]}`, `offset_y=${captureRect[1]}`, `video_size=${captureRect[2]}x${captureRect[3]}`);
    }
    const ddaExpr = `ddagrab=${ddaParts.join(':')}`;
    if (zeroCopyNvenc) {
      args.push('-filter_complex', ddaExpr);
    } else {
      args.push('-f', 'lavfi', '-i', ddaExpr, '-vf', 'hwdownload,format=bgra,format=yuv420p', '-color_range', 'pc');
    }
  } else if (backend === 'gfxcapture') {
    const gfxParts = [`max_framerate=${fps}`, 'capture_cursor=1'];
    if (captureMode === 'window' && options.hwnd) {
      gfxParts.push(`hwnd=${options.hwnd}`);
    } else if (captureMode === 'window' && options.windowTitle) {
      gfxParts.push(`window_text=${options.windowTitle}`);
    } else {
      gfxParts.push(`monitor_idx=${outputIdx}`);
    }
    args.push('-f', 'lavfi', '-i', `gfxcapture=${gfxParts.join(':')}`, '-vf', 'hwdownload,format=bgra,format=yuv420p', '-color_range', 'pc');
  } else {
    args.push('-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', '1');
    if (captureRect) {
      args.push('-offset_x', String(captureRect[0]), '-offset_y', String(captureRect[1]), '-video_size', `${captureRect[2]}x${captureRect[3]}`);
    }
    args.push('-i', 'desktop', '-pix_fmt', 'yuv420p', '-color_range', 'pc');
  }

  if (encoder === 'h264_nvenc') {
    args.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '18');
  } else if (encoder === 'h264_amf') {
    args.push('-c:v', 'h264_amf', '-quality', 'balanced');
  } else if (encoder === 'h264_qsv') {
    args.push('-c:v', 'h264_qsv', '-global_quality', '18');
  } else if (encoder === 'libx264') {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18');
  } else {
    args.push('-c:v', 'mpeg4', '-q:v', '3');
  }

  if (Number.isFinite(durationSec) && durationSec > 0) {
    args.push('-t', durationSec.toFixed(2));
  }
  args.push(outPath);

  const isVfr = backend === 'gfxcapture';
  const metadata = {
    platform: 'windows',
    capture_backend: backend,
    capture_mode: captureMode,
    encoder,
    fps,
    vfr: isVfr,
    pts_native_required: isVfr,
    color_space: hdr ? 'scrgb-hdr' : 'srgb',
    color_range: 'pc',
    dpi,
    scale_factor: scaleFactor,
    extended_frame_bounds: bounds,
    capture_rect: captureRect,
    video_path: outPath,
    warnings,
  };

  return {
    command: ffmpeg,
    args,
    backend,
    encoder,
    captureRect,
    warnings,
    metadata,
  };
}

function sanitizeIdPart(str) {
  return String(str || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function resolveWindowsRole(node) {
  if (typeof node.role === 'string' && node.role.trim()) {
    return node.role.trim().toLowerCase();
  }
  const ct = Number(node.controlTypeId ?? node.ControlTypeId ?? node.controlType);
  if (Number.isFinite(ct) && UIA_CONTROL_TYPE_TO_ROLE[ct]) {
    return UIA_CONTROL_TYPE_TO_ROLE[ct];
  }
  return 'group';
}

function normalizeRectObject(r) {
  if (!r || typeof r !== 'object') return null;
  const left = Number(r.left ?? r.Left ?? r.x ?? r.X ?? 0);
  const top = Number(r.top ?? r.Top ?? r.y ?? r.Y ?? 0);
  const right = r.right !== undefined || r.Right !== undefined
    ? Number(r.right ?? r.Right)
    : left + Number(r.width ?? r.Width ?? r.w ?? 0);
  const bottom = r.bottom !== undefined || r.Bottom !== undefined
    ? Number(r.bottom ?? r.Bottom)
    : top + Number(r.height ?? r.Height ?? r.h ?? 0);
  if (![left, top, right, bottom].every(Number.isFinite)) return null;
  return {
    left,
    top,
    right,
    bottom,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

function normalizeProps(rawProps, node) {
  const out = {};
  if (rawProps && typeof rawProps === 'object') {
    for (const [key, entry] of Object.entries(rawProps)) {
      if (!ALLOWED_MEASURED_PROPS.has(key)) continue;
      if (!entry || typeof entry !== 'object') continue;
      const how = VALID_HOW.has(entry.how) ? entry.how : 'ax';
      let value = entry.value;
      if (key === 'text_colour' || key === 'fill' || key === 'border_colour') {
        const hex = convertColorRefToHex(value);
        if (!hex) continue;
        value = hex;
      } else if (key === 'font_family' || key === 'rendered_font_family') {
        if (typeof value !== 'string' || value.trim() === '') continue;
        value = value.trim();
      } else {
        const num = Number(value);
        if (!Number.isFinite(num)) continue;
        value = round2(num);
      }
      out[key] = { value, how };
    }
  }

  // Also lift direct UIA3 TextPattern fields if present on raw node
  if (!out.font_family && typeof node.fontFamily === 'string' && node.fontFamily.trim()) {
    out.font_family = { value: node.fontFamily.trim(), how: 'ax' };
  }
  if (!out.font_size && Number.isFinite(Number(node.fontSize)) && Number(node.fontSize) > 0) {
    out.font_size = { value: round2(Number(node.fontSize)), how: 'ax' };
  }
  if (!out.font_weight && Number.isFinite(Number(node.fontWeight)) && Number(node.fontWeight) > 0) {
    out.font_weight = { value: Math.round(Number(node.fontWeight)), how: 'ax' };
  }
  if (!out.text_colour && node.foregroundColorRef !== undefined && node.foregroundColorRef !== null) {
    const hex = convertColorRefToHex(node.foregroundColorRef);
    if (hex) out.text_colour = { value: hex, how: 'ax' };
  }
  if (!out.fill && node.backgroundColorRef !== undefined && node.backgroundColorRef !== null) {
    const hex = convertColorRefToHex(node.backgroundColorRef);
    if (hex) out.fill = { value: hex, how: 'ax' };
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Normalizes a raw Windows UIA3 snapshot (in physical screen pixels with GetWindowRect vs
 * DWMWA_EXTENDED_FRAME_BOUNDS and GetDpiForWindow DPI) into a strict Plan-1B Measurement JSON
 * in Fluent effective pixels (`epx = px / (dpi / 96)`), stripping Windows 10/11's 7-8px
 * invisible resize border cleanly.
 */
export function normalizeWindowsMeasurement(rawSnapshot, options = {}) {
  const snapshot = typeof rawSnapshot === 'string' ? JSON.parse(rawSnapshot) : rawSnapshot;
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('rawSnapshot must be an object or JSON string.');
  }

  const dpi = Number(options.dpi ?? snapshot.dpi ?? snapshot.meta?.dpi ?? 96);
  if (!Number.isFinite(dpi) || dpi <= 0) {
    throw new Error(`Invalid Windows DPI "${dpi}": expected positive number (e.g. 96, 120, 144, 192).`);
  }
  const scaleFactor = round4(dpi / 96);

  const rawWindowRect = normalizeRectObject(snapshot.rawWindowRect ?? snapshot.meta?.raw_window_rect);
  const extendedFrameBounds = normalizeRectObject(
    snapshot.extendedFrameBounds ?? snapshot.meta?.extended_frame_bounds ?? rawWindowRect,
  ) ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };

  const strippedBorderPx = rawWindowRect
    ? {
        left: round2(extendedFrameBounds.left - rawWindowRect.left),
        top: round2(extendedFrameBounds.top - rawWindowRect.top),
        right: round2(rawWindowRect.right - extendedFrameBounds.right),
        bottom: round2(rawWindowRect.bottom - extendedFrameBounds.bottom),
      }
    : { left: 0, top: 0, right: 0, bottom: 0 };

  const originMode = options.originMode ?? 'window';
  const originX = originMode === 'window' ? extendedFrameBounds.left : 0;
  const originY = originMode === 'window' ? extendedFrameBounds.top : 0;
  const alreadyNormalized = Boolean(
    snapshot.alreadyNormalized
    || snapshot.coordinateUnit === 'epx'
    || snapshot.meta?.coordinate_unit === 'epx'
    || snapshot.meta?.coordinateUnit === 'epx',
  );

  const screen = String(options.screen ?? snapshot.screen ?? snapshot.measurement?.screen ?? 'main');
  const variant = String(options.variant ?? snapshot.variant ?? snapshot.measurement?.variant ?? 'light');
  const evidence = Array.isArray(options.evidence)
    ? options.evidence.map(String)
    : Array.isArray(snapshot.evidence)
      ? snapshot.evidence.map(String)
      : Array.isArray(snapshot.measurement?.evidence)
        ? snapshot.measurement.evidence.map(String)
        : [];

  const minTargetEpx = options.minTouchTargetEpx ?? WINDOWS_FLUENT_TOUCH_TARGET_EPX;
  const elements = [];
  const touchTargetItems = [];
  const touchTargetViolations = [];
  const clippingViolations = [];
  const usedIds = new Set();
  const byId = new Map();

  function allocId(node, role, idxPath) {
    const rawIdent = sanitizeIdPart(node.automationId ?? node.AutomationId ?? node.id);
    const rawName = sanitizeIdPart(node.name ?? node.Name ?? node.label);
    const base = rawIdent
      ? (usedIds.has(rawIdent) ? `${role}:${rawIdent}:${idxPath}` : rawIdent)
      : rawName
        ? `${role}:${rawName}:${idxPath}`
        : `${role}:${idxPath}`;
    let candidate = base;
    let suffix = 2;
    while (usedIds.has(candidate)) {
      candidate = `${base}-${suffix++}`;
    }
    usedIds.add(candidate);
    return candidate;
  }

  function computeEpxFrame(node, role) {
    const rawRect = normalizeRectObject(node.boundingRectangle ?? node.rect ?? node.frame);
    if (!rawRect) return null;
    if (alreadyNormalized) {
      return {
        x: round2(rawRect.left),
        y: round2(rawRect.top),
        w: round2(rawRect.width),
        h: round2(rawRect.height),
      };
    }
    // For the top-level window element itself, snap to DWMWA_EXTENDED_FRAME_BOUNDS so
    // GetWindowRect's invisible 7-8px resize border never leaks into window dimensions or insets.
    const useExt = role === 'window' && node.useExtendedWindowBounds !== false && extendedFrameBounds.width > 0;
    const src = useExt ? extendedFrameBounds : rawRect;
    return {
      x: round2((src.left - originX) / scaleFactor),
      y: round2((src.top - originY) / scaleFactor),
      w: round2(src.width / scaleFactor),
      h: round2(src.height / scaleFactor),
    };
  }

  function ingestNode(node, parentId, idxPath) {
    if (!node || typeof node !== 'object') return;
    const role = resolveWindowsRole(node);
    const frame = computeEpxFrame(node, role);
    if (!frame) return;

    const id = allocId(node, role, idxPath);
    const el = { id, role, frame };
    if (typeof node.component === 'string' && node.component.trim()) {
      el.component = node.component.trim();
    }
    const label = String(node.label ?? node.name ?? node.Name ?? '').trim();
    if (label) el.label = label;
    if (parentId) el.parent = parentId;

    const props = normalizeProps(node.props, node);
    if (props) el.props = props;

    elements.push(el);
    byId.set(id, { el, role, isScroll: role === 'scroll' || role === 'list' });

    const enabled = node.isEnabled !== false && node.IsEnabled !== false;
    const offscreen = node.isOffscreen === true || node.IsOffscreen === true;
    if (enabled && !offscreen && frame.w > 0 && frame.h > 0 && INTERACTIVE_ROLES.has(role)) {
      const deficitW = Math.max(0, round2(minTargetEpx - frame.w));
      const deficitH = Math.max(0, round2(minTargetEpx - frame.h));
      const pass = deficitW === 0 && deficitH === 0;
      const item = {
        elementId: id,
        role,
        label: label || null,
        widthEpx: frame.w,
        heightEpx: frame.h,
        minEpx: minTargetEpx,
        pass,
        deficitW,
        deficitH,
      };
      touchTargetItems.push(item);
      if (!pass) touchTargetViolations.push(item);
    }

    if (!offscreen && parentId && byId.has(parentId)) {
      const pInfo = byId.get(parentId);
      if (!pInfo.isScroll) {
        const pf = pInfo.el.frame;
        if (frame.x < pf.x - 1 || frame.y < pf.y - 1 || (frame.x + frame.w) > (pf.x + pf.w) + 1 || (frame.y + frame.h) > (pf.y + pf.h) + 1) {
          clippingViolations.push({
            elementId: id,
            role,
            label: label || null,
            parentId,
            frame,
            parentFrame: pf,
          });
        }
      }
    }

    const children = Array.isArray(node.children) ? node.children : [];
    for (let i = 0; i < children.length; i += 1) {
      ingestNode(children[i], id, `${idxPath}.${i}`);
    }
  }

  if (Array.isArray(snapshot.nodes)) {
    const idByIndex = new Map();
    for (let i = 0; i < snapshot.nodes.length; i += 1) {
      const n = snapshot.nodes[i];
      const pIdx = n.parentIndex ?? n.ParentIndex;
      const pId = Number.isInteger(pIdx) && pIdx >= 0 ? idByIndex.get(pIdx) ?? null : (n.parent ?? null);
      const beforeLen = elements.length;
      ingestNode(n, pId, String(i));
      if (elements.length > beforeLen) {
        idByIndex.set(i, elements[beforeLen].id);
      }
    }
  } else if (Array.isArray(snapshot.elements)) {
    for (let i = 0; i < snapshot.elements.length; i += 1) {
      ingestNode(snapshot.elements[i], snapshot.elements[i]?.parent ?? null, String(i));
    }
  } else if (Array.isArray(snapshot.measurement?.elements)) {
    for (let i = 0; i < snapshot.measurement.elements.length; i += 1) {
      ingestNode(snapshot.measurement.elements[i], snapshot.measurement.elements[i]?.parent ?? null, String(i));
    }
  } else if (snapshot.root) {
    ingestNode(snapshot.root, null, '0');
  }

  const measurement = {
    screen,
    variant,
    captured_at: options.capturedAt ?? snapshot.captured_at ?? new Date().toISOString(),
    elements,
    evidence,
  };
  if (options.signals) measurement.signals = options.signals;

  return {
    measurement,
    checks: {
      touchTargets: {
        minEpx: minTargetEpx,
        checkedCount: touchTargetItems.length,
        failCount: touchTargetViolations.length,
        items: touchTargetItems,
        violations: touchTargetViolations,
      },
      clipping: {
        violationCount: clippingViolations.length,
        violations: clippingViolations,
      },
    },
    meta: {
      platform: 'windows',
      uiaVersion: 'UIA3-CUIAutomation8',
      dpi,
      scaleFactor,
      coordinateUnit: 'epx',
      originMode,
      rawWindowRect,
      extendedFrameBounds,
      strippedBorderPx,
    },
  };
}

function asArray(val) {
  if (!val) return [];
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  return Array.isArray(val) ? val : [val];
}

function parseWinEventTimestampMs(raw) {
  if (!raw) return null;
  const s = String(raw);
  // PowerShell ConvertTo-Json sometimes formats DateTime as "/Date(1733443200000)/"
  const msMatch = s.match(/\/Date\((\d+)(?:[+-]\d+)?\)\//);
  if (msMatch) return Number(msMatch[1]);
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Parses Windows Event Log records (`Application` 1000 crash, 1002 hang, 1026 .NET crash;
 * `System` 4101 GPU TDR display driver reset), WER dumps, and 40 Hz Win32 sentinel telemetry
 * into Plan-1A/1B 6-kind signals (`crashes`, `hangs`, `errors`, `console_errors`, `http_errors`, `dialogs`).
 */
export function parseWindowsSignals(input, options = {}) {
  const signals = emptySignals();
  const procFilter = options.processName ? String(options.processName).toLowerCase() : null;
  const sinceMs = options.sinceIso ? Date.parse(options.sinceIso) : null;

  let rawEvents = [];
  let werDumps = [];
  let sentinel = null;

  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed) {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        rawEvents = parsed;
      } else if (parsed && typeof parsed === 'object') {
        if (parsed.events || parsed.applicationEvents || parsed.systemEvents || parsed.werDumps || parsed.wer_dumps || parsed.sentinelTelemetry) {
          rawEvents = [
            ...asArray(parsed.events),
            ...asArray(parsed.applicationEvents),
            ...asArray(parsed.systemEvents),
          ];
          werDumps = asArray(parsed.werDumps ?? parsed.wer_dumps);
          sentinel = parsed.sentinelTelemetry ?? parsed.telemetry ?? null;
        } else {
          // Single Get-WinEvent object from PowerShell ConvertTo-Json
          rawEvents = [parsed];
        }
      }
    }
  } else if (Array.isArray(input)) {
    rawEvents = input;
  } else if (input && typeof input === 'object') {
    if (input.events || input.applicationEvents || input.systemEvents || input.werDumps || input.wer_dumps || input.sentinelTelemetry) {
      rawEvents = [
        ...asArray(input.events),
        ...asArray(input.applicationEvents),
        ...asArray(input.systemEvents),
      ];
      werDumps = asArray(input.werDumps ?? input.wer_dumps);
      sentinel = input.sentinelTelemetry ?? input.telemetry ?? null;
    } else if (input.Id !== undefined || input.id !== undefined) {
      rawEvents = [input];
    }
  }

  const counts = {
    appCrash1000: 0,
    appHang1002: 0,
    dotnetCrash1026: 0,
    gpuTdr4101: 0,
    werDumps: 0,
  };
  const matchedEvents = [];

  for (const ev of rawEvents) {
    if (!ev || typeof ev !== 'object') continue;
    const id = Number(ev.id ?? ev.Id ?? ev.EventID);
    const logName = String(ev.log_name ?? ev.LogName ?? (id === 4101 ? 'System' : 'Application'));
    const provider = String(ev.provider ?? ev.ProviderName ?? '');
    const message = String(ev.message ?? ev.Message ?? '');
    const rawTime = ev.time_created ?? ev.TimeCreated ?? ev.timestamp ?? '';
    const tsMs = parseWinEventTimestampMs(rawTime);
    const tsIso = Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : String(rawTime || 'unknown-time');

    if (Number.isFinite(sinceMs) && Number.isFinite(tsMs) && tsMs < sinceMs) {
      continue;
    }

    // Event ID 4101 (System GPU TDR reset) affects the entire desktop/GPU pipeline and is ALWAYS included!
    if (id !== 4101 && procFilter && !message.toLowerCase().includes(procFilter) && !provider.toLowerCase().includes(procFilter)) {
      continue;
    }

    const summary = `[${tsIso}] ${logName} Event ${id}${provider ? ` (${provider})` : ''}: ${message.replace(/\s+/g, ' ').trim()}`;
    const record = { id, logName, provider, timestamp: tsIso, message };

    if (id === 1000) {
      counts.appCrash1000 += 1;
      signals.crashes.push(`Application Error 1000 — ${summary}`);
      matchedEvents.push({ ...record, signalKind: 'crashes', category: 'app_crash_1000' });
    } else if (id === 1002) {
      counts.appHang1002 += 1;
      signals.hangs.push(`Application Hang 1002 — ${summary}`);
      matchedEvents.push({ ...record, signalKind: 'hangs', category: 'app_hang_1002' });
    } else if (id === 1026) {
      counts.dotnetCrash1026 += 1;
      signals.crashes.push(`.NET Runtime Crash 1026 — ${summary}`);
      matchedEvents.push({ ...record, signalKind: 'crashes', category: 'dotnet_crash_1026' });
    } else if (id === 4101) {
      counts.gpuTdr4101 += 1;
      signals.errors.push(`GPU TDR Reset 4101 — ${summary}`);
      matchedEvents.push({ ...record, signalKind: 'errors', category: 'gpu_tdr_4101' });
    }
  }

  for (const dump of werDumps) {
    if (!dump) continue;
    const dumpName = typeof dump === 'string' ? path.basename(dump) : String(dump.name || path.basename(String(dump.path || 'crash.dmp')));
    const dumpPath = typeof dump === 'string' ? dump : String(dump.path || dumpName);
    if (procFilter && !dumpPath.toLowerCase().includes(procFilter)) continue;
    const mtimeMs = typeof dump === 'object' ? parseWinEventTimestampMs(dump.mtime_utc ?? dump.mtime) : null;
    if (Number.isFinite(sinceMs) && Number.isFinite(mtimeMs) && mtimeMs < sinceMs) continue;
    counts.werDumps += 1;
    signals.crashes.push(`WER crash dump: ${dumpName}`);
  }

  if (sentinel && typeof sentinel === 'object') {
    if (Number(sentinel.zero_window_ticks) > 0) {
      signals.errors.push(`WINDOW_GONE: target window disappeared for ${sentinel.zero_window_ticks} sentinel tick(s).`);
    }
    if (Number(sentinel.hung_window_ticks) > 0) {
      signals.hangs.push(`WINDOW_HUNG: IsHungAppWindow true for ${sentinel.hung_window_ticks} sentinel tick(s).`);
    }
    if (Number(sentinel.display_modeset_count) > 0) {
      signals.errors.push(`DISPLAY_MODESET: display mode changed ${sentinel.display_modeset_count} time(s).`);
    }
    const modals = Array.isArray(sentinel.unexpected_modals)
      ? sentinel.unexpected_modals
      : Array.isArray(sentinel.unexpected_modals_summary)
        ? sentinel.unexpected_modals_summary
        : [];
    for (const m of modals) {
      const label = typeof m === 'string' ? m : `${m.owner || 'modal'}:${m.title || ''}`;
      signals.dialogs.push(`Unexpected Windows modal: ${label}`);
    }
    if (modals.length === 0 && Number(sentinel.unexpected_modal_ticks) > 0) {
      signals.dialogs.push(`Unexpected Windows modal appeared for ${sentinel.unexpected_modal_ticks} sentinel tick(s).`);
    }
  }

  return {
    signals,
    counts,
    events: matchedEvents,
  };
}

/**
 * Builds PowerShell invocation args for `mqa-windows-uia.ps1` and supports clean dry-run
 * execution on macOS/Linux hosts (or live execution on win32 with Single-Seat HID Mutex).
 */
export async function runWindowsAction(command, params = {}, options = {}) {
  const platform = options.platform ?? process.platform;
  const psExe = options.powershellPath ?? 'powershell.exe';
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    WINDOWS_PS1_PATH,
    '-Command',
    command,
  ];

  const flagMap = {
    processName: '-ProcessName',
    windowTitle: '-WindowTitle',
    targetPid: '-TargetPid',
    hwnd: '-Hwnd',
    screen: '-Screen',
    variant: '-Variant',
    evidencePath: '-EvidencePath',
    outFile: '-OutFile',
    sinceIso: '-SinceIso',
    durationSec: '-DurationSec',
    hz: '-Hz',
    fps: '-Fps',
    captureMode: '-CaptureMode',
    captureBackend: '-CaptureBackend',
    margin: '-Margin',
    ffmpegPath: '-FfmpegPath',
    outVideo: '-OutVideo',
  };

  for (const [k, flag] of Object.entries(flagMap)) {
    if (params[k] !== undefined && params[k] !== null && params[k] !== '') {
      args.push(flag, String(params[k]));
    }
  }
  if (params.actions) {
    args.push('-ActionJson', typeof params.actions === 'string' ? params.actions : JSON.stringify(params.actions));
  }

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      platform,
      command: psExe,
      args,
    };
  }

  if (platform !== 'win32') {
    return {
      ok: false,
      status: 'unsupported_host',
      platform,
      command: psExe,
      args,
      reason: `Cannot execute live Windows action "${command}" on "${platform}"; pass { dryRun: true } or use replay helpers.`,
    };
  }

  const needsHidLock = command === 'input' || command === 'record';
  const runner = options.runner ?? defaultRunner;

  const invoke = async () => {
    const res = await runner(psExe, args, { timeoutMs: options.timeoutMs ?? 120_000 });
    if (res.code !== 0) {
      throw new Error(`mqa-windows-uia.ps1 -Command ${command} failed (exit ${res.code}): ${(res.stderr || res.stdout).trim()}`);
    }
    return {
      ok: true,
      dryRun: false,
      platform,
      data: res.stdout.trim() ? JSON.parse(res.stdout) : null,
    };
  };

  if (needsHidLock && options.skipHidLock !== true) {
    return withHidLock(invoke, {
      lockPath: options.lockPath,
      holder: options.holder ?? `windows-${command}:${process.pid}`,
      timeoutMs: options.lockTimeoutMs ?? 30_000,
    });
  }
  return invoke();
}

export async function inspectWindow(params = {}, options = {}) {
  if (options.replaySnapshot) {
    return {
      ok: true,
      replayed: true,
      ...normalizeWindowsMeasurement(options.replaySnapshot, {
        screen: params.screen,
        variant: params.variant,
        evidence: params.evidencePath ? [params.evidencePath] : undefined,
        dpi: params.dpi,
      }),
    };
  }
  const res = await runWindowsAction('inspect', params, options);
  if (!res.ok || res.dryRun) return res;
  return {
    ok: true,
    ...normalizeWindowsMeasurement(res.data, {
      screen: params.screen,
      variant: params.variant,
    }),
  };
}

export async function collectSignals(params = {}, options = {}) {
  if (options.replayEvents) {
    return {
      ok: true,
      replayed: true,
      ...parseWindowsSignals(options.replayEvents, {
        processName: params.processName,
        sinceIso: params.sinceIso,
      }),
    };
  }
  const res = await runWindowsAction('signals', params, options);
  if (!res.ok || res.dryRun) return res;
  return {
    ok: true,
    ...parseWindowsSignals(res.data, {
      processName: params.processName,
      sinceIso: params.sinceIso,
    }),
  };
}

export async function sendInput(params = {}, options = {}) {
  return runWindowsAction('input', params, options);
}

export async function recordSession(params = {}, options = {}) {
  const capturePlan = buildCaptureCommand({
    ffmpegPath: params.ffmpegPath,
    outPath: params.outVideo ?? 'session.mp4',
    fps: params.fps ?? 60,
    durationSec: params.durationSec ?? 12,
    captureMode: params.captureMode ?? 'window',
    backend: params.captureBackend ?? 'auto',
    margin: params.margin ?? 8,
    extendedFrameBounds: params.extendedFrameBounds,
    dpi: params.dpi ?? 96,
    hwnd: params.hwnd,
    windowTitle: params.windowTitle,
    availableFilters: options.availableFilters,
    availableEncoders: options.availableEncoders,
  });

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      capturePlan,
      powershellPlan: await runWindowsAction('record', params, { ...options, dryRun: true }),
    };
  }

  const res = await runWindowsAction('record', params, options);
  return { ...res, capturePlan };
}

export { SUSPICIOUS_MODAL_PROCS };
