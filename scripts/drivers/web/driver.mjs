/**
 * Web Platform QA Driver for `master-qa-loop` (Stage 3).
 *
 * Supports both zero-dependency local Chrome CDP mode (Node 24 native WebSocket)
 * and Playwright mode (auto-detected when installed). Provides:
 *  - Always-on Plan-1A signals (`crashes`, `hangs`, `errors`, `console_errors`, `http_errors`, `dialogs`)
 *  - Always-on Web perf/media telemetry (CLS, LoAF, rAF cadence/frame drops, HTML5 <video> quality)
 *  - Real user interaction step execution (`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`)
 *  - Plan-1B Measurement JSON + CDP rendered fonts + 2x Retina 1:1 component crops
 *  - Multi-viewport & light/dark variant sweeps
 *  - Screencast frame/video capture (`Page.startScreencast` / Playwright `recordVideo`)
 *    plus zero-dep PNG pixel luminance statistics & optional FFmpeg assembly
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import {
  detectPlaywright,
  findChromeBinary,
  launchWebBrowser,
  probeChromeVersion,
} from './cdp-client.mjs';
import {
  assembleDomMeasurement,
  buildDomMeasureExpression,
} from './dom-measure.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const DEFAULT_WEB_VIEWPORTS = {
  desktop: { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false },
  tablet: { width: 768, height: 1024, deviceScaleFactor: 2, mobile: true },
  mobile: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
};

/**
 * Injected via `Page.addScriptToEvaluateOnNewDocument` before page load.
 * Captures CLS, LoAF (Long Animation Frames), rAF frame-drop cadence, and
 * HTML5 `<video>.getVideoPlaybackQuality()` + media stall/error events.
 */
export const WEB_TELEMETRY_INIT_SCRIPT = `(() => {
  if (window.__mqaTelemetry) return;
  const state = {
    startedAt: performance.now(),
    clsScore: 0,
    layoutShifts: [],
    loafCount: 0,
    maxLoafMs: 0,
    totalLoafBlockingMs: 0,
    loafEntries: [],
    rafFrameCount: 0,
    rafDroppedFrames: 0,
    rafMaxDeltaMs: 0,
    rafDeltas: [],
    rafStalls: [],
    videoEvents: [],
  };

  if (typeof PerformanceObserver === 'function') {
    try {
      const clsObs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!entry.hadRecentInput) {
            state.clsScore += entry.value || 0;
            if (state.layoutShifts.length < 100) {
              state.layoutShifts.push({
                startTime: Math.round(entry.startTime * 100) / 100,
                value: Math.round((entry.value || 0) * 10000) / 10000,
              });
            }
          }
        }
      });
      clsObs.observe({ type: 'layout-shift', buffered: true });
    } catch {}

    let loafRegistered = false;
    try {
      const loafObs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const dur = entry.duration || 0;
          state.loafCount++;
          if (dur > state.maxLoafMs) state.maxLoafMs = dur;
          state.totalLoafBlockingMs += Math.max(0, dur - 50);
          if (state.loafEntries.length < 100) {
            state.loafEntries.push({
              startTime: Math.round(entry.startTime * 100) / 100,
              durationMs: Math.round(dur * 100) / 100,
              blockingDurationMs: Math.round((entry.blockingDuration || Math.max(0, dur - 50)) * 100) / 100,
            });
          }
        }
      });
      loafObs.observe({ type: 'long-animation-frame', buffered: true });
      loafRegistered = true;
    } catch {}

    if (!loafRegistered) {
      try {
        const ltObs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            const dur = entry.duration || 0;
            state.loafCount++;
            if (dur > state.maxLoafMs) state.maxLoafMs = dur;
            state.totalLoafBlockingMs += Math.max(0, dur - 50);
            if (state.loafEntries.length < 100) {
              state.loafEntries.push({
                startTime: Math.round(entry.startTime * 100) / 100,
                durationMs: Math.round(dur * 100) / 100,
                source: 'longtask',
              });
            }
          }
        });
        ltObs.observe({ type: 'longtask', buffered: true });
      } catch {}
    }
  }

  let lastRaf = null;
  function rafTick(now) {
    if (lastRaf !== null) {
      const dt = now - lastRaf;
      state.rafFrameCount++;
      if (dt > state.rafMaxDeltaMs) state.rafMaxDeltaMs = dt;
      if (state.rafDeltas.length < 600) state.rafDeltas.push(Math.round(dt * 100) / 100);
      if (dt > 25) state.rafDroppedFrames += Math.max(1, Math.round(dt / 16.667) - 1);
      if (dt > 100 && state.rafStalls.length < 50) {
        state.rafStalls.push({ atMs: Math.round(now), deltaMs: Math.round(dt * 100) / 100 });
      }
    }
    lastRaf = now;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(rafTick);
    }
  }
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(rafTick);
  }

  const watchedVideos = new WeakSet();
  function attachVideoWatchers() {
    if (!document || typeof document.querySelectorAll !== 'function') return;
    for (const v of document.querySelectorAll('video')) {
      if (watchedVideos.has(v)) continue;
      watchedVideos.add(v);
      const vidId = v.getAttribute('data-testid') || v.id || 'video';
      for (const evName of ['stalled', 'waiting', 'error', 'ended']) {
        v.addEventListener(evName, () => {
          if (state.videoEvents.length < 100) {
            state.videoEvents.push({
              video: vidId,
              event: evName,
              atMs: Math.round(performance.now()),
              currentTime: Math.round((v.currentTime || 0) * 1000) / 1000,
              errorCode: v.error ? v.error.code : null,
            });
          }
        });
      }
    }
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', attachVideoWatchers, { once: true });
  }

  window.__mqaTelemetry = {
    snapshot() {
      attachVideoWatchers();
      const sorted = state.rafDeltas.slice().sort((a, b) => a - b);
      const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
      const avgDelta = sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : 0;
      const videos = Array.from(document.querySelectorAll('video')).map((v, idx) => {
        const q = typeof v.getVideoPlaybackQuality === 'function' ? v.getVideoPlaybackQuality() : null;
        return {
          id: v.getAttribute('data-testid') || v.id || ('video-' + idx),
          readyState: v.readyState,
          paused: v.paused,
          ended: v.ended,
          currentTime: Math.round((v.currentTime || 0) * 1000) / 1000,
          duration: Number.isFinite(v.duration) ? Math.round(v.duration * 1000) / 1000 : null,
          totalVideoFrames: q ? q.totalVideoFrames : 0,
          droppedVideoFrames: q ? q.droppedVideoFrames : 0,
          corruptedVideoFrames: q ? q.corruptedVideoFrames : 0,
          errorCode: v.error ? v.error.code : null,
        };
      });
      return {
        elapsedMs: Math.round((performance.now() - state.startedAt) * 100) / 100,
        cls: Math.round(state.clsScore * 10000) / 10000,
        layoutShifts: state.layoutShifts,
        loaf: {
          count: state.loafCount,
          maxMs: Math.round(state.maxLoafMs * 100) / 100,
          totalBlockingMs: Math.round(state.totalLoafBlockingMs * 100) / 100,
          entries: state.loafEntries,
        },
        raf: {
          frameCount: state.rafFrameCount,
          droppedFrames: state.rafDroppedFrames,
          maxFrameDeltaMs: Math.round(state.rafMaxDeltaMs * 100) / 100,
          p95FrameDeltaMs: Math.round(p95 * 100) / 100,
          avgFps: avgDelta > 0 ? Math.round((1000 / avgDelta) * 10) / 10 : 0,
          stalls: state.rafStalls,
        },
        videos,
        videoEvents: state.videoEvents,
      };
    },
  };
})();`;

/** Create an empty Plan-1A signals object matching `scripts/gate/signals.mjs`. */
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

/** Check whether a full `ffmpeg` binary (not Playwright's stripped cache binary) is available. */
export function probeFfmpeg() {
  const candidates = [];
  if (process.env.MQA_FFMPEG) candidates.push(process.env.MQA_FFMPEG);
  candidates.push('ffmpeg');

  for (const bin of candidates) {
    try {
      const r = spawnSync(bin, ['-hide_banner', '-version'], { encoding: 'utf8', timeout: 3000 });
      if (r.status === 0) {
        const out = `${r.stdout || ''}\n${r.stderr || ''}`;
        if (out.includes('--disable-everything')) continue; // skip stripped builds
        const firstLine = out.split(/\r?\n/).find((l) => l.trim()) || '';
        return { available: true, path: bin, version: firstLine.trim() };
      }
    } catch {
      // try next
    }
  }
  return { available: false, path: null, version: null };
}

/**
 * Preflight check of local Web QA environment (Node, Chrome, Playwright, FFmpeg).
 */
export async function preflight(options = {}) {
  const chrome = findChromeBinary(options.chromePath || null);
  const chromeVersion = chrome ? probeChromeVersion(chrome.path) : null;
  const playwright = await detectPlaywright();
  const ffmpeg = probeFfmpeg();
  const hasNativeWebSocket = typeof globalThis.WebSocket === 'function';

  return {
    ready: Boolean(chrome && hasNativeWebSocket) || playwright.available,
    nodeVersion: process.version,
    hasNativeWebSocket,
    chrome: {
      found: Boolean(chrome),
      path: chrome?.path || null,
      channel: chrome?.channel || null,
      version: chromeVersion,
    },
    playwright: {
      available: playwright.available,
      packageName: playwright.name,
    },
    ffmpeg,
    recommendedMode: chrome && hasNativeWebSocket ? 'cdp' : playwright.available ? 'playwright' : null,
  };
}

function formatCdpRemoteArgs(args = []) {
  return args
    .map((a) => {
      if (a.value !== undefined) return typeof a.value === 'string' ? a.value : JSON.stringify(a.value);
      if (a.description) return a.description;
      if (a.type) return `[${a.type}]`;
      return '';
    })
    .filter(Boolean)
    .join(' ');
}

/**
 * Attach always-on signal listeners to a CDP or Playwright controller.
 * Captures all 6 Plan-1A signal kinds and auto-dismisses JS dialogs without hanging.
 */
export function attachSignalCollector(controller, { onDialogAccept = false } = {}) {
  let signals = emptySignals();
  const pendingRequests = new Map();
  const unsubs = [];

  const pushUnique = (list, msg) => {
    const clean = String(msg || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!clean) return;
    if (list.length < 200) list.push(clean);
  };

  unsubs.push(
    controller.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error' || params.type === 'assert') {
        const text = formatCdpRemoteArgs(params.args || []);
        pushUnique(signals.console_errors, text || `console.${params.type}()`);
      }
    }),
  );

  unsubs.push(
    controller.on('Log.entryAdded', (params) => {
      const entry = params.entry;
      if (!entry || entry.level !== 'error') return;
      // Avoid duplicating 4xx/5xx browser network logs that are already recorded in http_errors
      if (entry.source === 'network' && /status of [45]\d\d/.test(entry.text || '')) return;
      pushUnique(signals.console_errors, `${entry.source ? `[${entry.source}] ` : ''}${entry.text || 'browser error'}`);
    }),
  );

  unsubs.push(
    controller.on('Runtime.exceptionThrown', (params) => {
      const d = params.exceptionDetails || {};
      const desc = d.exception?.description || d.text || 'Uncaught exception';
      const loc = d.url ? ` (${d.url}:${(d.lineNumber ?? 0) + 1})` : '';
      pushUnique(signals.errors, `${desc}${loc}`);
    }),
  );

  unsubs.push(
    controller.on('Network.requestWillBeSent', (params) => {
      if (params.requestId && params.request?.url) {
        pendingRequests.set(params.requestId, {
          url: params.request.url,
          method: params.request.method || 'GET',
        });
      }
    }),
  );

  unsubs.push(
    controller.on('Network.responseReceived', (params) => {
      const res = params.response;
      if (!res) return;
      if (params.requestId) pendingRequests.delete(params.requestId);
      if (res.status >= 400) {
        pushUnique(signals.http_errors, `${res.status} ${res.statusText || ''} ${res.url || ''}`.trim());
      }
    }),
  );

  unsubs.push(
    controller.on('Network.loadingFailed', (params) => {
      const req = params.requestId ? pendingRequests.get(params.requestId) : null;
      if (params.requestId) pendingRequests.delete(params.requestId);
      if (params.canceled) return;
      const url = params.url || req?.url || 'unknown-url';
      const errText = params.errorText || 'network failure';
      if (errText === 'net::ERR_ABORTED') return;
      pushUnique(signals.errors, `network failed (${errText}): ${url}`);
    }),
  );

  unsubs.push(
    controller.on('Page.javascriptDialogOpening', (params) => {
      const type = params.type || 'alert';
      const msg = params.message || '';
      pushUnique(signals.dialogs, `[${type}] ${msg}`);
      // Auto-dismiss so the page never deadlocks waiting on a modal prompt
      controller.handleJavaScriptDialog(onDialogAccept, '', params).catch(() => {});
    }),
  );

  unsubs.push(
    controller.on('Inspector.targetCrashed', (params) => {
      pushUnique(signals.crashes, params.reason || 'Renderer target crashed');
    }),
  );

  return {
    recordHang(msg) {
      pushUnique(signals.hangs, msg);
    },
    recordCrash(msg) {
      pushUnique(signals.crashes, msg);
    },
    snapshot() {
      return {
        crashes: [...signals.crashes],
        hangs: [...signals.hangs],
        errors: [...signals.errors],
        console_errors: [...signals.console_errors],
        http_errors: [...signals.http_errors],
        dialogs: [...signals.dialogs],
      };
    },
    reset() {
      signals = emptySignals();
      pendingRequests.clear();
    },
    detach() {
      for (const off of unsubs) {
        try { off(); } catch { /* ignore */ }
      }
    },
  };
}

/**
 * Pure zero-dependency PNG decoder returning pixel luminance summary statistics.
 * Supports 8-bit Grayscale (0), RGB (2), Indexed (3), Gray+Alpha (4), and RGBA (6).
 */
export function analyzePngLuma(pngBuffer) {
  if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length < 33) {
    throw new Error('Invalid PNG buffer');
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!pngBuffer.subarray(0, 8).equals(sig)) {
    throw new Error('Buffer does not have a valid PNG signature');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let palette = null;
  const idatChunks = [];

  while (offset + 8 <= pngBuffer.length) {
    const length = pngBuffer.readUInt32BE(offset);
    const type = pngBuffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > pngBuffer.length) break;

    if (type === 'IHDR') {
      width = pngBuffer.readUInt32BE(dataStart);
      height = pngBuffer.readUInt32BE(dataStart + 4);
      bitDepth = pngBuffer[dataStart + 8];
      colorType = pngBuffer[dataStart + 9];
    } else if (type === 'PLTE') {
      palette = pngBuffer.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatChunks.push(pngBuffer.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4; // skip CRC
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8) {
    return { width, height, meanLuma: null, stdLuma: null, nearBlackFrac: null, nearWhiteFrac: null };
  }

  const channelsMap = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = channelsMap[colorType];
  if (!bpp) {
    return { width, height, meanLuma: null, stdLuma: null, nearBlackFrac: null, nearWhiteFrac: null };
  }

  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const prevRow = new Uint8Array(stride);
  const currRow = new Uint8Array(stride);

  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  // Sample every Nth pixel for fast O(10k) luma statistics on large Retina frames
  const stepX = Math.max(1, Math.floor(width / 160));
  const stepY = Math.max(1, Math.floor(height / 90));

  let count = 0;
  let sum = 0;
  let sumSq = 0;
  let nearBlack = 0;
  let nearWhite = 0;

  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = inflated[pos++];
    for (let i = 0; i < stride; i++) {
      const raw = inflated[pos++];
      const a = i >= bpp ? currRow[i - bpp] : 0;
      const b = prevRow[i];
      const c = i >= bpp ? prevRow[i - bpp] : 0;
      let val = raw;
      if (filter === 1) val = (raw + a) & 0xff;
      else if (filter === 2) val = (raw + b) & 0xff;
      else if (filter === 3) val = (raw + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (raw + paeth(a, b, c)) & 0xff;
      currRow[i] = val;
    }

    if (y % stepY === 0) {
      for (let x = 0; x < width; x += stepX) {
        const idx = x * bpp;
        let r = 0;
        let g = 0;
        let bVal = 0;
        if (colorType === 0 || colorType === 4) {
          r = g = bVal = currRow[idx];
        } else if (colorType === 2 || colorType === 6) {
          r = currRow[idx];
          g = currRow[idx + 1];
          bVal = currRow[idx + 2];
        } else if (colorType === 3 && palette) {
          const pi = currRow[idx] * 3;
          r = palette[pi] || 0;
          g = palette[pi + 1] || 0;
          bVal = palette[pi + 2] || 0;
        }
        const yLuma = 0.2126 * r + 0.7152 * g + 0.0722 * bVal;
        sum += yLuma;
        sumSq += yLuma * yLuma;
        if (yLuma <= 10) nearBlack++;
        if (yLuma >= 245) nearWhite++;
        count++;
      }
    }

    prevRow.set(currRow);
  }

  const mean = count ? sum / count : 0;
  const variance = count ? Math.max(0, sumSq / count - mean * mean) : 0;
  return {
    width,
    height,
    sampledPixels: count,
    meanLuma: Math.round(mean * 100) / 100,
    stdLuma: Math.round(Math.sqrt(variance) * 100) / 100,
    nearBlackFrac: count ? Math.round((nearBlack / count) * 10000) / 10000 : 0,
    nearWhiteFrac: count ? Math.round((nearWhite / count) * 10000) / 10000 : 0,
  };
}

/**
 * Summarize a screencast frame sequence for flash/black-hold diagnostics.
 */
export function summarizeScreencastFrames(frames, durationSec) {
  const analyzed = frames.filter((f) => f.luma && Number.isFinite(f.luma.meanLuma));
  const whiteFlashFrames = analyzed.filter(
    (f) => f.luma.meanLuma >= 240 && f.luma.nearWhiteFrac >= 0.85 && f.luma.stdLuma <= 12,
  );
  const blackFrames = analyzed.filter(
    (f) => f.luma.meanLuma <= 10 && f.luma.nearBlackFrac >= 0.85 && f.luma.stdLuma <= 8,
  );
  const normalFrames = analyzed.filter((f) => f.luma.meanLuma > 15 && f.luma.meanLuma < 238);

  // Measure longest contiguous black span in milliseconds using frame timestamps
  let maxBlackHoldMs = 0;
  let blackStartMs = null;
  for (let i = 0; i < analyzed.length; i++) {
    const f = analyzed[i];
    const isBlack = f.luma.meanLuma <= 10 && f.luma.nearBlackFrac >= 0.85 && f.luma.stdLuma <= 8;
    if (isBlack) {
      if (blackStartMs === null) blackStartMs = f.tMs;
      const nextMs = i + 1 < analyzed.length ? analyzed[i + 1].tMs : Math.round(durationSec * 1000);
      const span = Math.max(0, nextMs - blackStartMs);
      if (span > maxBlackHoldMs) maxBlackHoldMs = span;
    } else {
      blackStartMs = null;
    }
  }

  // Detect transient white flash: bright pure-white frame bounded by normal frames
  const hasWhiteFlash =
    whiteFlashFrames.length > 0 &&
    normalFrames.length > 0 &&
    whiteFlashFrames.some((wf) => {
      const hasBefore = normalFrames.some((nf) => nf.tMs < wf.tMs);
      const hasAfter = normalFrames.some((nf) => nf.tMs > wf.tMs);
      return hasBefore || hasAfter;
    });

  return {
    analyzedFrameCount: analyzed.length,
    normalFrameCount: normalFrames.length,
    whiteFlashFrameCount: whiteFlashFrames.length,
    blackFrameCount: blackFrames.length,
    maxBlackHoldMs: Math.round(maxBlackHoldMs),
    hasWhiteFlash,
    hasBlackHold: blackFrames.length > 0 && maxBlackHoldMs >= 450 && normalFrames.length > 0,
  };
}

/**
 * Optionally assemble captured screencast frames into a CFR MP4 video via FFmpeg
 * (suitable for `scripts/detectors/temporal-video-audit.py`).
 */
export function assembleVideoFromFrames(manifestPath, outVideoPath, { fps = 30, ffmpegPath = null } = {}) {
  const ff = ffmpegPath ? { available: true, path: ffmpegPath } : probeFfmpeg();
  if (!ff.available) return { assembled: false, reason: 'ffmpeg not available', videoPath: null };

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const framesDir = path.dirname(manifestPath);
  if (!Array.isArray(manifest.frames) || manifest.frames.length < 2) {
    return { assembled: false, reason: 'fewer than 2 frames captured', videoPath: null };
  }

  // Build FFmpeg concat demuxer file preserving exact frame hold durations
  const concatLines = ['ffconcat version 1.0'];
  for (let i = 0; i < manifest.frames.length; i++) {
    const f = manifest.frames[i];
    const nextMs = i + 1 < manifest.frames.length ? manifest.frames[i + 1].tMs : Math.round(manifest.durationSec * 1000);
    const durSec = Math.max(0.016, (nextMs - f.tMs) / 1000);
    const absFile = path.resolve(framesDir, f.file).replace(/'/g, "'\\''");
    concatLines.push(`file '${absFile}'`);
    concatLines.push(`duration ${durSec.toFixed(4)}`);
  }
  const lastAbs = path.resolve(framesDir, manifest.frames.at(-1).file).replace(/'/g, "'\\''");
  concatLines.push(`file '${lastAbs}'`);

  const concatFile = path.join(framesDir, 'ffconcat.txt');
  fs.writeFileSync(concatFile, concatLines.join('\n') + '\n');

  const r = spawnSync(
    ff.path,
    [
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', concatFile,
      '-vsync', 'cfr',
      '-r', String(fps),
      '-pix_fmt', 'yuv420p',
      '-color_range', 'pc',
      '-c:v', 'libx264',
      '-crf', '18',
      outVideoPath,
    ],
    { encoding: 'utf8', timeout: 60000 },
  );

  if (r.status !== 0) {
    return { assembled: false, reason: (r.stderr || 'ffmpeg failed').slice(-400), videoPath: null };
  }
  return { assembled: true, reason: null, videoPath: outVideoPath };
}

function slugify(str) {
  return String(str || 'item')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'item';
}

/**
 * Create a high-level Web QA Driver instance supporting both zero-dep CDP and Playwright modes.
 */
export function createWebDriver(options = {}) {
  let controller = null;
  let signalCollector = null;
  let activeRecording = null;
  let currentViewport = { ...DEFAULT_WEB_VIEWPORTS.desktop, ...(options.viewport || {}) };

  const ensureLaunched = () => {
    if (!controller) throw new Error('WebDriver is not launched. Call launch() first.');
    return controller;
  };

  const driver = {
    get backend() {
      return controller?.backend || null;
    },
    get pid() {
      return controller?.pid || null;
    },
    get userDataDir() {
      return controller?.userDataDir || null;
    },
    get controller() {
      return controller;
    },

    async launch(overrideOpts = {}) {
      if (controller) return driver;
      const merged = { ...options, ...overrideOpts };
      controller = await launchWebBrowser({
        mode: merged.mode || 'auto',
        preferPlaywright: Boolean(merged.preferPlaywright),
        chromePath: merged.chromePath || null,
        headless: merged.headless !== false,
        windowSize: { width: currentViewport.width, height: currentViewport.height },
        viewport: currentViewport,
        deviceScaleFactor: currentViewport.deviceScaleFactor,
        recordVideo: merged.recordVideo || null,
        noSandbox: merged.noSandbox,
        extraArgs: merged.extraArgs || [],
      });

      signalCollector = attachSignalCollector(controller, {
        onDialogAccept: Boolean(merged.acceptDialogs),
      });

      await controller.addInitScript(WEB_TELEMETRY_INIT_SCRIPT);
      await controller.setViewport(currentViewport);
      if (merged.colorScheme || merged.reducedMotion || merged.forcedColors || merged.contrast) {
        await controller.emulateMedia({
          colorScheme: merged.colorScheme,
          reducedMotion: merged.reducedMotion,
          forcedColors: merged.forcedColors,
          contrast: merged.contrast,
        });
      }

      return driver;
    },

    async close() {
      if (activeRecording) {
        await driver.stopRecording().catch(() => {});
      }
      if (signalCollector) {
        signalCollector.detach();
        signalCollector = null;
      }
      if (controller) {
        const c = controller;
        controller = null;
        await c.close();
      }
    },

    getSignals() {
      return signalCollector ? signalCollector.snapshot() : emptySignals();
    },

    resetSignals() {
      signalCollector?.reset();
    },

    async setViewport(vp) {
      const c = ensureLaunched();
      currentViewport = { ...currentViewport, ...vp };
      await c.setViewport(currentViewport);
    },

    async emulateMedia(mediaOpts) {
      const c = ensureLaunched();
      await c.emulateMedia(mediaOpts);
    },

    async goto(url, opts = {}) {
      const c = ensureLaunched();
      try {
        return await c.navigate(url, opts);
      } catch (err) {
        if (/timed out/i.test(err.message)) signalCollector?.recordHang(`navigation timeout: ${url}`);
        throw err;
      }
    },

    async evaluate(expression, opts = {}) {
      const c = ensureLaunched();
      try {
        return await c.evaluate(expression, opts);
      } catch (err) {
        if (/timed out/i.test(err.message)) signalCollector?.recordHang(`evaluate timeout: ${err.message}`);
        throw err;
      }
    },

    async collectTelemetry() {
      const c = ensureLaunched();
      const pageTelemetry = await driver
        .evaluate('window.__mqaTelemetry ? window.__mqaTelemetry.snapshot() : null', { timeoutMs: 8000 })
        .catch(() => null);
      const cdpMetrics = await c.getPerformanceMetrics().catch(() => ({}));
      return {
        ...(pageTelemetry || {
          elapsedMs: 0,
          cls: 0,
          layoutShifts: [],
          loaf: { count: 0, maxMs: 0, totalBlockingMs: 0, entries: [] },
          raf: { frameCount: 0, droppedFrames: 0, maxFrameDeltaMs: 0, p95FrameDeltaMs: 0, avgFps: 0, stalls: [] },
          videos: [],
          videoEvents: [],
        }),
        cdpMetrics,
      };
    },

    async captureScreenshot(outPath = null, opts = {}) {
      const c = ensureLaunched();
      const buf = await c.captureScreenshot(opts);
      if (outPath) {
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, buf);
      }
      return buf;
    },

    /**
     * Execute a list of real-user browser interaction steps.
     */
    async runSteps(steps = [], { outDir = null } = {}) {
      const c = ensureLaunched();
      const gestureEvents = [];
      const stepResults = [];
      const screenshots = [];
      const stateSnapshots = {};
      const t0 = Date.now();

      for (let idx = 0; idx < steps.length; idx++) {
        const step = steps[idx];
        const tsMs = Date.now() - t0;
        let result = null;

        switch (step.action) {
          case 'goto':
            await driver.goto(step.url, { timeoutMs: step.timeoutMs, settleMs: step.settleMs ?? 120 });
            gestureEvents.push({ type: 'goto', ts_ms: tsMs, url: step.url });
            break;

          case 'click':
            if (step.selector) {
              const pt = await c.clickSelector(step.selector, { button: step.button, clickCount: step.clickCount });
              gestureEvents.push({ type: 'click', ts_ms: tsMs, selector: step.selector, x: pt?.x, y: pt?.y });
            } else {
              await c.mouseClick(step.x, step.y, { button: step.button, clickCount: step.clickCount });
              gestureEvents.push({ type: 'click', ts_ms: tsMs, x: step.x, y: step.y });
            }
            break;

          case 'hover':
            if (step.selector) {
              await c.hoverSelector(step.selector, { steps: step.steps ?? 6 });
              gestureEvents.push({ type: 'hover', ts_ms: tsMs, selector: step.selector });
            } else {
              await c.mouseMove(step.x, step.y, { steps: step.steps ?? 6 });
              gestureEvents.push({ type: 'hover', ts_ms: tsMs, x: step.x, y: step.y });
            }
            break;

          case 'type':
            if (step.selector) await c.clickSelector(step.selector);
            if (step.clear) await c.selectAllAndClear();
            await c.typeText(step.text, { delayMs: step.delayMs ?? 12 });
            gestureEvents.push({ type: 'type', ts_ms: tsMs, selector: step.selector || null, length: String(step.text).length });
            break;

          case 'press':
            await c.keyPress(step.key, { modifiers: step.modifiers ?? 0 });
            gestureEvents.push({ type: 'key', ts_ms: tsMs, key: step.key });
            break;

          case 'drag': {
            let fromPt = step.from;
            let toPt = step.to;
            if (typeof fromPt === 'string') fromPt = await c.resolveElementCenter(fromPt);
            if (typeof toPt === 'string') toPt = await c.resolveElementCenter(toPt);
            await c.mouseDrag(fromPt.x, fromPt.y, toPt.x, toPt.y, { steps: step.steps ?? 18 });
            gestureEvents.push({ type: 'drag', ts_ms: tsMs, from: { x: fromPt.x, y: fromPt.y }, to: { x: toPt.x, y: toPt.y } });
            break;
          }

          case 'scroll':
            await c.mouseWheel(step.x ?? currentViewport.width / 2, step.y ?? currentViewport.height / 2, step.deltaX ?? 0, step.deltaY ?? 240);
            gestureEvents.push({ type: 'scroll', ts_ms: tsMs, deltaX: step.deltaX ?? 0, deltaY: step.deltaY ?? 240 });
            break;

          case 'wait':
            await sleep(step.ms ?? 100);
            break;

          case 'waitForSelector':
            await c.waitForSelector(step.selector, { timeoutMs: step.timeoutMs ?? 10000 });
            break;

          case 'setViewport':
            await driver.setViewport(step);
            break;

          case 'emulateMedia':
            await driver.emulateMedia(step);
            break;

          case 'screenshot': {
            const fname = step.name || `step-${idx + 1}.png`;
            const targetPath = outDir ? path.join(outDir, fname) : null;
            const buf = await driver.captureScreenshot(targetPath, { fullPage: Boolean(step.fullPage) });
            screenshots.push({ name: fname, path: targetPath, bytes: buf.length });
            result = { path: targetPath, bytes: buf.length };
            break;
          }

          case 'readState': {
            const val = await driver.evaluate(step.expression);
            const label = step.label || `state_${idx + 1}`;
            stateSnapshots[label] = val;
            result = val;
            break;
          }

          default:
            throw new Error(`Unsupported WebDriver step action: "${step.action}"`);
        }

        stepResults.push({ index: idx, action: step.action, ok: true, result });
      }

      return { stepResults, gestureEvents, screenshots, stateSnapshots };
    },

    /**
     * Extract deterministic Plan-1B UI Measurement JSON + CDP rendered fonts
     * + craft audit + full screenshot + 2x Retina 1:1 component crops.
     */
    async measureDom(opts = {}) {
      const c = ensureLaunched();
      const {
        screen = 'main',
        variant = null,
        outDir = null,
        screenshotName = null,
        measurementFile = null,
        captureCrops = true,
        cropLimit = 10,
        spotlightSelectors = [],
        strictPlan1B = false,
        includeExtendedProps = false,
        includeSignals = true,
        preferRenderedFont = true,
        craftTolerances = {},
        sweepOptions = {},
      } = opts;

      // Ensure web fonts have settled before measuring typography
      await driver.evaluate('document.fonts ? document.fonts.ready.then(() => true) : true').catch(() => {});

      const rawSweep = await driver.evaluate(buildDomMeasureExpression(sweepOptions));
      const platformFonts = await c.getPlatformFontsForGlobalMap(sweepOptions.globalNodeMap || '__mqaMeasureNodes');

      const resolvedVariant = variant || rawSweep.viewport?.colorScheme || 'light';
      const evidence = [];
      let screenshotPath = null;

      if (outDir) {
        fs.mkdirSync(outDir, { recursive: true });
        const shotFile = screenshotName || `${slugify(screen)}-${slugify(resolvedVariant)}.png`;
        screenshotPath = path.join(outDir, shotFile);
        await driver.captureScreenshot(screenshotPath, { format: 'png' });
        evidence.push(shotFile);
      }

      const signals = includeSignals ? driver.getSignals() : null;
      const telemetry = await driver.collectTelemetry();

      const { measurement, extended, craftChecks } = assembleDomMeasurement(rawSweep, {
        screen,
        variant: resolvedVariant,
        evidence,
        signals,
        platformFonts,
        preferRenderedFont,
        includeExtendedProps,
        strictPlan1B,
        craftTolerances,
      });

      const crops = [];
      if (outDir && captureCrops) {
        const cropsDir = path.join(outDir, 'crops');
        const seen = new Set();

        // 2x Retina 1:1 crops for detected craft violations
        for (const issue of craftChecks.allIssues) {
          if (crops.length >= cropLimit) break;
          if (!issue.rect || issue.rect.w < 4 || issue.rect.h < 4) continue;
          const dedupKey = `${issue.code}:${issue.elementId}`;
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          fs.mkdirSync(cropsDir, { recursive: true });
          const cropFile = `${slugify(screen)}-${slugify(resolvedVariant)}__${slugify(issue.code)}__${slugify(issue.elementId)}.png`;
          const cropPath = path.join(cropsDir, cropFile);
          try {
            const buf = await c.captureComponentCrop(issue.rect, { pad: 16, scale: 2, format: 'png' });
            fs.writeFileSync(cropPath, buf);
            crops.push({
              kind: 'violation',
              code: issue.code,
              elementId: issue.elementId,
              file: path.join('crops', cropFile),
              path: cropPath,
              bytes: buf.length,
            });
          } catch {
            // ignore off-surface crops
          }
        }

        // 2x Retina 1:1 crops for explicit spotlight selectors
        for (const sel of spotlightSelectors) {
          try {
            const info = await c.resolveElementCenter(sel);
            fs.mkdirSync(cropsDir, { recursive: true });
            const cropFile = `${slugify(screen)}-${slugify(resolvedVariant)}__spotlight__${slugify(sel)}.png`;
            const cropPath = path.join(cropsDir, cropFile);
            const buf = await c.captureComponentCrop(info.rect, { pad: 14, scale: 2, format: 'png' });
            fs.writeFileSync(cropPath, buf);
            crops.push({
              kind: 'spotlight',
              selector: sel,
              file: path.join('crops', cropFile),
              path: cropPath,
              bytes: buf.length,
            });
          } catch {
            // ignore missing spotlight
          }
        }
      }

      let measurementPath = null;
      if (outDir) {
        const mName = measurementFile || `measurement-${slugify(screen)}-${slugify(resolvedVariant)}.json`;
        measurementPath = path.join(outDir, mName);
        fs.writeFileSync(measurementPath, JSON.stringify(measurement, null, 2));
      }

      return {
        measurement,
        measurementPath,
        screenshotPath,
        crops,
        extended,
        craftChecks,
        signals,
        telemetry,
      };
    },

    /**
     * Sweep multiple viewport & light/dark variants in one browser session.
     */
    async measureVariants({
      url,
      screen = 'main',
      variants = [
        { id: 'desktop-light', viewport: DEFAULT_WEB_VIEWPORTS.desktop, colorScheme: 'light' },
        { id: 'desktop-dark', viewport: DEFAULT_WEB_VIEWPORTS.desktop, colorScheme: 'dark' },
        { id: 'mobile-light', viewport: DEFAULT_WEB_VIEWPORTS.mobile, colorScheme: 'light' },
      ],
      outDir = null,
      captureCrops = true,
      strictPlan1B = false,
      settleMs = 150,
    }) {
      const results = [];
      for (const v of variants) {
        if (v.viewport) await driver.setViewport(v.viewport);
        if (v.colorScheme || v.reducedMotion || v.forcedColors || v.contrast) {
          await driver.emulateMedia({
            colorScheme: v.colorScheme || null,
            reducedMotion: v.reducedMotion || null,
            forcedColors: v.forcedColors || null,
            contrast: v.contrast || null,
          });
        }
        await driver.goto(url, { settleMs });
        const res = await driver.measureDom({
          screen,
          variant: v.id,
          outDir,
          captureCrops,
          strictPlan1B,
        });
        results.push({ variant: v.id, ...res });
      }
      return results;
    },

    /**
     * Execute a Plan-1A feature verification flow and emit an observation JSON file.
     */
    async runFeatureCheck({
      url,
      rowId,
      steps = [],
      readStateExpression,
      outDir = null,
      viewport = null,
      colorScheme = null,
      settleMs = 120,
    }) {
      if (viewport) await driver.setViewport(viewport);
      if (colorScheme) await driver.emulateMedia({ colorScheme });
      driver.resetSignals();
      await driver.goto(url, { settleMs });

      const before = readStateExpression ? await driver.evaluate(readStateExpression) : {};
      const runOut = await driver.runSteps(steps, { outDir });
      if (settleMs > 0) await sleep(settleMs);
      const after = readStateExpression ? await driver.evaluate(readStateExpression) : {};
      const signals = driver.getSignals();
      const telemetry = await driver.collectTelemetry();

      const evidence = [];
      let screenshotPath = null;
      if (outDir) {
        fs.mkdirSync(outDir, { recursive: true });
        const shotName = `feature-${slugify(rowId)}-after.png`;
        screenshotPath = path.join(outDir, shotName);
        await driver.captureScreenshot(screenshotPath, { format: 'png' });
        evidence.push(shotName);
      }

      const observation = {
        row: rowId,
        input: 'real',
        before: before && typeof before === 'object' && !Array.isArray(before) ? before : { value: before },
        after: after && typeof after === 'object' && !Array.isArray(after) ? after : { value: after },
        signals,
        evidence,
      };

      let observationPath = null;
      if (outDir) {
        observationPath = path.join(outDir, `observation-${slugify(rowId)}.json`);
        fs.writeFileSync(observationPath, JSON.stringify(observation, null, 2));
      }

      return {
        observation,
        observationPath,
        screenshotPath,
        gestureEvents: runOut.gestureEvents,
        telemetry,
      };
    },

    /**
     * Start capturing screencast frames (`Page.startScreencast`) for temporal glitch auditing.
     * Supports exact compositor frame timestamps + optional idle heartbeat captures so static
     * black/white holds are accurately timed and archived.
     */
    async startRecording(opts = {}) {
      const c = ensureLaunched();
      if (activeRecording) throw new Error('A screencast recording is already active.');

      const {
        outDir,
        format = 'png',
        quality = 90,
        maxWidth = 640,
        maxHeight = 360,
        everyNthFrame = 1,
        heartbeatMs = 180,
        analyzeLuma = format === 'png',
      } = opts;

      if (!outDir) throw new Error('startRecording requires outDir');
      fs.mkdirSync(outDir, { recursive: true });

      const ext = format === 'jpeg' ? 'jpg' : 'png';
      const startWallMs = Date.now();
      let firstCdpTs = null;
      let firstCdpOffsetMs = 0;
      let lastFrameWallMs = startWallMs;
      let frameIndex = 0;
      let stopping = false;
      const frames = [];

      const saveFrameBuffer = (buf, tsSec, metadata, source) => {
        if (stopping && source === 'screencast') return;
        frameIndex += 1;
        const file = `frame-${String(frameIndex).padStart(5, '0')}.${ext}`;
        const absPath = path.join(outDir, file);
        fs.writeFileSync(absPath, buf);

        const nowMs = Date.now();
        let tMs;
        if (Number.isFinite(tsSec)) {
          if (firstCdpTs === null) {
            firstCdpTs = tsSec;
            firstCdpOffsetMs = Math.max(0, nowMs - startWallMs);
          }
          tMs = Math.max(0, Math.round(firstCdpOffsetMs + (tsSec - firstCdpTs) * 1000));
        } else {
          tMs = Math.max(0, nowMs - startWallMs);
        }
        const prevT = frames.length ? frames[frames.length - 1].tMs : 0;
        const dtMs = frames.length ? Math.max(0, tMs - prevT) : 0;
        lastFrameWallMs = nowMs;

        let luma = null;
        if (analyzeLuma && ext === 'png') {
          try {
            luma = analyzePngLuma(buf);
          } catch {
            luma = null;
          }
        }

        frames.push({
          index: frameIndex,
          file,
          source,
          tMs,
          dtMs,
          timestampSec: Number.isFinite(tsSec) ? tsSec : null,
          width: metadata?.deviceWidth || luma?.width || null,
          height: metadata?.deviceHeight || luma?.height || null,
          bytes: buf.length,
          luma,
        });
      };

      const onFrame = (params) => {
        if (params.sessionId !== undefined) {
          c.ackScreencastFrame(params.sessionId).catch(() => {});
        }
        if (stopping || !params.data) return;
        const buf = Buffer.from(params.data, 'base64');
        saveFrameBuffer(buf, params.metadata?.timestamp, params.metadata, 'screencast');
      };

      const off = c.on('Page.screencastFrame', onFrame);

      // Capture an initial anchor frame before/as screencast starts
      try {
        const initBuf = await c.captureScreenshot({ format, quality });
        saveFrameBuffer(initBuf, null, null, 'anchor-start');
      } catch {
        // ignore
      }

      await c.startScreencast({ format, quality, maxWidth, maxHeight, everyNthFrame });

      // Heartbeat sampler captures periodic frames during static holds (e.g., black-hold)
      // when Chrome's compositor stops emitting new damage frames.
      let heartbeatTimer = null;
      let heartbeatBusy = false;
      if (heartbeatMs > 0) {
        heartbeatTimer = setInterval(async () => {
          if (stopping || heartbeatBusy) return;
          if (Date.now() - lastFrameWallMs < heartbeatMs) return;
          heartbeatBusy = true;
          try {
            const buf = await c.captureScreenshot({ format, quality });
            if (!stopping) saveFrameBuffer(buf, null, null, 'heartbeat');
          } catch {
            // ignore transient screenshot race during close
          } finally {
            heartbeatBusy = false;
          }
        }, Math.max(50, Math.floor(heartbeatMs / 2)));
      }

      activeRecording = {
        outDir,
        format,
        quality,
        startWallMs,
        frames,
        off,
        saveFrameBuffer,
        stopHeartbeat() {
          stopping = true;
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
        },
      };

      return { outDir, startedAt: new Date(startWallMs).toISOString() };
    },

    async stopRecording({ assembleVideo = false, outVideoPath = null, fps = 30 } = {}) {
      const c = ensureLaunched();
      if (!activeRecording) throw new Error('No active screencast recording.');

      const rec = activeRecording;
      activeRecording = null;
      rec.stopHeartbeat();
      rec.off();

      await c.stopScreencast().catch(() => {});

      // Capture final anchor frame so end-of-clip hold duration is faithfully captured
      try {
        const endBuf = await c.captureScreenshot({ format: rec.format, quality: rec.quality });
        rec.saveFrameBuffer(endBuf, null, null, 'anchor-end');
      } catch {
        // ignore
      }

      // Normalize monotonic tMs across screencast + heartbeat frames
      const endWallMs = Date.now();
      const durationSec = Math.max(0.05, Math.round(((endWallMs - rec.startWallMs) / 1000) * 1000) / 1000);
      for (let i = 1; i < rec.frames.length; i++) {
        if (rec.frames[i].tMs < rec.frames[i - 1].tMs) {
          rec.frames[i].tMs = rec.frames[i - 1].tMs;
        }
        rec.frames[i].dtMs = rec.frames[i].tMs - rec.frames[i - 1].tMs;
      }

      const summary = summarizeScreencastFrames(rec.frames, durationSec);
      const effectiveFps = Math.round((rec.frames.length / durationSec) * 10) / 10;

      const manifest = {
        schema_version: 1,
        backend: c.backend,
        format: rec.format,
        startedAt: new Date(rec.startWallMs).toISOString(),
        endedAt: new Date(endWallMs).toISOString(),
        durationSec,
        frameCount: rec.frames.length,
        effectiveFps,
        summary,
        frames: rec.frames,
        videoPath: null,
      };

      const manifestPath = path.join(rec.outDir, 'screencast-manifest.json');
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

      if (assembleVideo) {
        const targetMp4 = outVideoPath || path.join(rec.outDir, 'recording.mp4');
        const asm = assembleVideoFromFrames(manifestPath, targetMp4, { fps });
        if (asm.assembled) {
          manifest.videoPath = asm.videoPath;
          fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
        }
      } else if (c.backend === 'playwright' && typeof c.getVideoPath === 'function') {
        manifest.videoPath = await c.getVideoPath().catch(() => null);
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      }

      return { manifest, manifestPath, outDir: rec.outDir };
    },
  };

  return driver;
}
