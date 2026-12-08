#!/usr/bin/env python3
"""
temporal-video-audit.py — Zero-dependency frame-by-frame temporal & GPU glitch detector
for real-world UI, desktop, mobile, web, and video/media QA.

Uses pure Python 3 stdlib + FFmpeg (or native macOS AVFoundation Swift helper when FFmpeg
is unavailable on macOS) to analyze 100% of native video frames with exact millisecond PTS
timestamps (never dropping short flashes on VFR recordings) across a fine 16x9 spatial cell
grid with connected-component clustering, variance-collapse detection, and dual-pass ROI:

  1.  BLACK_FLASH               - 1 frame .. 140 ms dark plunge with triad rebound
  2.  TILE_SCISSOR_GLITCH       - Localized partial/quadrant blackout + rebound
  3.  STROBE_FLICKER            - Rapid oscillating flicker bursts or transient triad pops
  4.  VIEWPORT_DRAG_BLACKOUT    - Sustained blackout (140 ms .. 8 s) rebounding to content
  5.  TONE_COLOR_SNAP           - Persistent or transient brightness/highlight/chroma step on same scene
  6.  FREEZE_STALL              - Unexpected mid-motion freeze (--expect-motion) or >= 1 s freeze to end
  7.  BLACK_HOLD                - Contiguous >= 18% lit/structured region goes flat black for >= 500 ms
  8.  WHITE_FLASH               - Contiguous >= 18% structured/non-white region flashes pure white (1f .. 2 s)
  9.  WHITE_HOLD                - Contiguous >= 18% structured/non-white region holds solid white (> 2 s)
  10. GREEN_CORRUPTION_FRAME    - YUV (0,0,0) / hardware decoder flat green corruption frame
  11. MAGENTA_CHECKERBOARD      - Missing GPU texture solid magenta or alternating checkerboard corruption
  12. NAN_SHADER_EXPLOSION      - Localized clamped extreme-color/NaN shader block explosion
  13. TEAR_SLICE_DISCONTINUITY  - Horizontal screen tear / decoder slice split between adjacent frames
  14. CADENCE_STUTTER           - Pulldown-safe micro-stutter / irregular frame-pacing gaps (--expect-motion)
  15. AUDIO_DROPOUT_GLITCH      - Unexpected mid-playback audio silence dropout (>= 150 ms)

Outputs:
  - audit.json                   Structured machine-readable metrics, decoder metadata & verdict
  - audit.md                     Concise human-readable defect summary
  - anomalies_contact_sheet.png  3-up [BEFORE | GLITCH | AFTER] panel grid (if anomalies)
  - keyframes_contact_sheet.png  3x2 representative session summary grid
  - evidence/                    Timestamped glitch keyframes + evidence_manifest.json (if anomalies / --evidence-dir)

Exit codes:
  0 = PASS (0 anomalies, status="ok")
  2 = FAIL (>= 1 temporal anomaly detected, status="ok")
  1 = Operational / CLI error OR status="could_not_run" (too short / critically degraded capture)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections import Counter, deque
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

ANALYSIS_W = 96    # Divisible by 16 (6 px/cell), 3 (32 px/tile), and 2 (48 px chroma)
ANALYSIS_H = 54    # Divisible by 9 (6 px/cell), 3 (18 px/tile), and 2 (27 px chroma)
TILE_COLS = 3
TILE_ROWS = 3
TILE_W = ANALYSIS_W // TILE_COLS   # 32
TILE_H = ANALYSIS_H // TILE_ROWS   # 18
CELL_COLS = 16
CELL_ROWS = 9
CELL_W = ANALYSIS_W // CELL_COLS   # 6
CELL_H = ANALYSIS_H // CELL_ROWS   # 6
CELL_COUNT = CELL_COLS * CELL_ROWS  # 144
THUMB_STEP = 3                     # 32x18 = 576 luma samples for corr/MAD

MIN_USABLE_FRAMES = 10
MIN_USABLE_DURATION_SEC = 0.5
MIN_USABLE_FPS = 5.0

# C-speed translation LUTs for exact bit-accurate pure-Python statistics
_DARK_LUT = bytes(1 if v < 24 else 0 for v in range(256))
_NEAR_BLACK_LUT = bytes(1 if v <= 14 else 0 for v in range(256))
_WHITE_LUT = bytes(1 if v >= 242 else 0 for v in range(256))
_SQ_HI_LUT = bytes((v * v) >> 8 for v in range(256))
_SQ_LO_LUT = bytes((v * v) & 255 for v in range(256))

# Precompute 4-neighbor adjacency for 16x9 fine cell grid
_CELL_NEIGHBORS: List[Tuple[int, ...]] = []
for _r in range(CELL_ROWS):
    for _c in range(CELL_COLS):
        _nbrs = []
        if _r > 0:
            _nbrs.append((_r - 1) * CELL_COLS + _c)
        if _r + 1 < CELL_ROWS:
            _nbrs.append((_r + 1) * CELL_COLS + _c)
        if _c > 0:
            _nbrs.append(_r * CELL_COLS + (_c - 1))
        if _c + 1 < CELL_COLS:
            _nbrs.append(_r * CELL_COLS + (_c + 1))
        _CELL_NEIGHBORS.append(tuple(_nbrs))


def find_ffmpeg(explicit: Optional[str] = None) -> Tuple[str, Optional[str]]:
    """The ffmpeg to run, and the ffprobe beside it (else on the PATH, else None).

    A path named with --ffmpeg is used exactly, or not at all. With none named, the first ffmpeg on the PATH is
    used, and nowhere else is looked at.
    """
    is_win = sys.platform == "win32"
    probe_name = "ffprobe.exe" if is_win else "ffprobe"

    def runnable(p: str) -> bool:
        return os.path.isfile(p) and (is_win or os.access(p, os.X_OK))

    if explicit:
        if not runnable(explicit):
            raise FileNotFoundError(f"ffmpeg not found at {explicit}. Fix the path given with --ffmpeg.")
        ffmpeg_path = explicit
    else:
        found = shutil.which("ffmpeg")
        if not found:
            raise FileNotFoundError("ffmpeg not found on the PATH. Install ffmpeg, or name it with --ffmpeg.")
        ffmpeg_path = found

    sibling = os.path.join(os.path.dirname(ffmpeg_path), probe_name)
    ffprobe_path: Optional[str] = sibling if runnable(sibling) else shutil.which("ffprobe")
    return ffmpeg_path, ffprobe_path


def _ffmpeg_capabilities(ffmpeg_path: str) -> Dict[str, Any]:
    """Check ffmpeg version, rawvideo support, and zscale availability."""
    caps: Dict[str, Any] = {"usable": False, "version": "unknown", "has_zscale": False}
    try:
        rv = subprocess.run([ffmpeg_path, "-version"], capture_output=True, text=True, timeout=10)
        if rv.returncode != 0:
            return caps
        first_line = (rv.stdout.splitlines() or ["unknown"])[0].strip()
        caps["version"] = first_line
        rm = subprocess.run([ffmpeg_path, "-hide_banner", "-muxers"], capture_output=True, text=True, timeout=10)
        if rm.returncode == 0 and "rawvideo" in rm.stdout:
            caps["usable"] = True
        rf = subprocess.run([ffmpeg_path, "-hide_banner", "-filters"], capture_output=True, text=True, timeout=10)
        if rf.returncode == 0 and re.search(r"\bzscale\b", rf.stdout):
            caps["has_zscale"] = True
    except Exception:
        pass
    return caps


def ensure_macos_avf_tool(swift_filename: str, bin_prefix: str) -> str:
    """Compile a Swift helper in scripts/detectors/ into ~/.cache/master-qa-loop/bin/ (NEVER inside scripts/)."""
    if sys.platform != "darwin":
        raise RuntimeError(f"{swift_filename} is only supported on macOS.")
    src_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), swift_filename)
    if not os.path.isfile(src_path):
        raise FileNotFoundError(f"Swift helper source not found: {src_path}")
    swiftc = shutil.which("swiftc")
    if not swiftc:
        raise FileNotFoundError("swiftc not found on PATH; cannot compile native macOS AVFoundation helper.")

    src_hash = hashlib.sha256(Path(src_path).read_bytes()).hexdigest()[:12]
    cache_dir = os.path.join(os.path.expanduser("~"), ".cache", "master-qa-loop", "bin")
    os.makedirs(cache_dir, exist_ok=True)
    bin_path = os.path.join(cache_dir, f"{bin_prefix}-{src_hash}")
    if os.path.isfile(bin_path) and os.access(bin_path, os.X_OK):
        return bin_path

    tmp_bin = f"{bin_path}.tmp.{os.getpid()}"
    try:
        res = subprocess.run(
            [swiftc, "-O", "-suppress-warnings", "-parse-as-library", src_path, "-o", tmp_bin],
            capture_output=True,
            text=True,
            timeout=120,
        )
        if res.returncode != 0:
            raise RuntimeError(f"swiftc failed compiling {swift_filename}: {(res.stderr or res.stdout).strip()}")
        os.chmod(tmp_bin, 0o755)
        os.replace(tmp_bin, bin_path)
    finally:
        if os.path.exists(tmp_bin):
            try:
                os.remove(tmp_bin)
            except OSError:
                pass
    return bin_path


def resolve_decoder(explicit_ffmpeg: Optional[str] = None) -> Dict[str, Any]:
    """Resolve active video decoder: explicit --ffmpeg strictly, else PATH ffmpeg, else macOS AVFoundation Swift."""
    if explicit_ffmpeg:
        ff, fp = find_ffmpeg(explicit_ffmpeg)
        caps = _ffmpeg_capabilities(ff)
        return {
            "kind": "ffmpeg",
            "path": ff,
            "ffprobe": fp,
            "version": caps["version"],
            "has_zscale": caps["has_zscale"],
        }

    try:
        ff, fp = find_ffmpeg(None)
        caps = _ffmpeg_capabilities(ff)
        if caps["usable"]:
            return {
                "kind": "ffmpeg",
                "path": ff,
                "ffprobe": fp,
                "version": caps["version"],
                "has_zscale": caps["has_zscale"],
            }
    except FileNotFoundError:
        pass

    if sys.platform == "darwin":
        avf_bin = ensure_macos_avf_tool("macos-avf-decode.swift", "mqa-avf-decode")
        return {
            "kind": "avfoundation-swift",
            "path": avf_bin,
            "ffprobe": None,
            "version": "avfoundation-swift-1",
            "has_zscale": False,
        }

    # Re-raise standard FileNotFoundError message on non-macOS
    find_ffmpeg(None)
    raise FileNotFoundError("ffmpeg not found on the PATH. Install ffmpeg, or name it with --ffmpeg.")


def _parse_rate(rate_str: str) -> Optional[float]:
    if not rate_str or "/" not in rate_str:
        return None
    try:
        num_s, den_s = rate_str.split("/", 1)
        num, den = float(num_s), float(den_s)
        if den > 0 and num > 0:
            fps = num / den
            if 5.0 <= fps <= 240.0:
                return round(fps, 3)
    except ValueError:
        pass
    return None


def _probe_pts_with_ffprobe(
    video_path: str,
    ffprobe_path: str,
    start_sec: Optional[float] = None,
    end_sec: Optional[float] = None,
) -> List[float]:
    """Read native per-frame PTS timestamps without pixel decoding (fast packet-table probe)."""
    cmd = [
        ffprobe_path, "-v", "error", "-select_streams", "v:0",
        "-show_entries", "packet=pts_time",
        "-of", "csv=p=0", video_path,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0 or not res.stdout.strip():
        return []
    pts: List[float] = []
    for line in res.stdout.splitlines():
        s = line.strip().rstrip(",")
        if not s or s == "N/A":
            continue
        try:
            t = float(s)
            if math.isfinite(t):
                pts.append(t)
        except ValueError:
            continue
    pts.sort()
    if start_sec is not None and start_sec > 0:
        pts = [t for t in pts if t + 0.0005 >= start_sec]
    if end_sec is not None and end_sec > 0:
        pts = [t for t in pts if t <= end_sec + 0.0005]
    return pts


def _calibrate_ffmpeg_color_range(video_path: str, ffmpeg_path: str) -> str:
    """Empirically classify unknown H.264/HEVC color range as 'limited' or 'full' via signalstats."""
    cmd = [
        ffmpeg_path, "-v", "info", "-nostdin", "-i", video_path,
        "-vf", "signalstats,metadata=print:file=-",
        "-frames:v", "30", "-an", "-f", "null", "-",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    text = (res.stdout or "") + "\n" + (res.stderr or "")
    ymins = [float(m) for m in re.findall(r"lavfi\.signalstats\.YMIN=([0-9.]+)", text)]
    ymaxs = [float(m) for m in re.findall(r"lavfi\.signalstats\.YMAX=([0-9.]+)", text)]
    if not ymins or not ymaxs:
        return "auto"
    lo = min(ymins)
    hi = max(ymaxs)
    # 10-bit scale (> 255) vs 8-bit scale
    if hi > 260:
        if lo >= 56 and hi <= 955:
            return "limited"
        if lo <= 24 or hi >= 995:
            return "full"
        return "auto"
    if lo >= 14 and hi <= 239:
        return "limited"
    if lo <= 6 or hi >= 249:
        return "full"
    return "auto"


def probe_video(
    video_path: str,
    ffprobe_path: Optional[str],
    ffmpeg_path: str,
    decoder_kind: str = "ffmpeg",
) -> Dict[str, Any]:
    """Return width, height, duration_sec, source_fps, VFR stats, color metadata, and audio presence."""
    if decoder_kind == "avfoundation-swift":
        res = subprocess.run([ffmpeg_path, "probe", video_path], capture_output=True, text=True)
        if res.returncode != 0:
            raise RuntimeError(f"avfoundation probe failed: {(res.stderr or res.stdout).strip()}")
        data = json.loads(res.stdout)
        return data

    info: Dict[str, Any] = {
        "width": 0,
        "height": 0,
        "duration_sec": 0.0,
        "source_fps": 30.0,
        "nominal_fps": 30.0,
        "avg_fps": 30.0,
        "active_fps": 30.0,
        "frame_count": 0,
        "is_vfr": False,
        "has_audio": False,
        "color_range": "unknown",
        "color_primaries": "unknown",
        "color_transfer": "unknown",
        "color_space": "unknown",
        "is_hdr": False,
        "decoder": "ffmpeg",
    }
    if ffprobe_path:
        cmd = [
            ffprobe_path, "-v", "error",
            "-show_entries",
            "stream=codec_type,width,height,avg_frame_rate,r_frame_rate,duration,nb_frames,"
            "pix_fmt,color_range,color_space,color_transfer,color_primaries",
            "-show_entries", "format=duration",
            "-of", "json", video_path,
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode == 0 and res.stdout.strip():
            data = json.loads(res.stdout)
            streams = data.get("streams") or []
            v_stream = next((s for s in streams if s.get("codec_type") == "video"), streams[0] if streams else None)
            info["has_audio"] = any(s.get("codec_type") == "audio" for s in streams)
            if v_stream:
                info["width"] = int(v_stream.get("width") or 0)
                info["height"] = int(v_stream.get("height") or 0)
                r_fps = _parse_rate(v_stream.get("r_frame_rate") or "")
                avg_fps = _parse_rate(v_stream.get("avg_frame_rate") or "")
                # Fix B1: NEVER let low VFR avg_frame_rate override r_frame_rate
                if r_fps is not None:
                    info["nominal_fps"] = r_fps
                if avg_fps is not None:
                    info["avg_fps"] = avg_fps
                dur = v_stream.get("duration") or (data.get("format") or {}).get("duration")
                if dur:
                    try:
                        info["duration_sec"] = float(dur)
                    except ValueError:
                        pass
                if v_stream.get("nb_frames"):
                    try:
                        info["frame_count"] = int(v_stream["nb_frames"])
                    except ValueError:
                        pass
                cr = (v_stream.get("color_range") or "unknown").lower()
                trc = (v_stream.get("color_transfer") or "unknown").lower()
                info["color_range"] = cr
                info["color_primaries"] = v_stream.get("color_primaries") or "unknown"
                info["color_transfer"] = trc
                info["color_space"] = v_stream.get("color_space") or "unknown"
                info["is_hdr"] = any(k in trc for k in ("smpte2084", "arib-std-b67", "pq", "hlg"))

                # Fast PTS scan to measure true VFR cadence & active capture fps
                pts = _probe_pts_with_ffprobe(video_path, ffprobe_path)
                if len(pts) >= 2:
                    info["frame_count"] = len(pts)
                    dts_ms = sorted((pts[j] - pts[j - 1]) * 1000.0 for j in range(1, len(pts)) if pts[j] > pts[j - 1] + 1e-4)
                    if dts_ms:
                        min_dt = dts_ms[0]
                        med_dt = dts_ms[len(dts_ms) // 2]
                        max_dt = dts_ms[-1]
                        p10_dt = dts_ms[int((len(dts_ms) - 1) * 0.10)]
                        active_fps = round(min(240.0, 1000.0 / max(0.5, p10_dt)), 3)
                        info["active_fps"] = active_fps
                        info["min_dt_ms"] = round(min_dt, 2)
                        info["median_dt_ms"] = round(med_dt, 2)
                        info["max_dt_ms"] = round(max_dt, 2)
                        info["is_vfr"] = max_dt > med_dt * 1.45 or (med_dt - min_dt) > 3.5

                # Select reliable source_fps: prefer active_fps / r_frame_rate over depressed VFR avg_fps
                cands = [x for x in (r_fps, info.get("active_fps"), avg_fps) if x and 5.0 <= x <= 240.0]
                if info["is_vfr"] and info.get("active_fps", 0) >= 5.0:
                    info["source_fps"] = min(120.0, max(info["active_fps"], r_fps or 0.0))
                elif r_fps is not None:
                    info["source_fps"] = r_fps
                elif cands:
                    info["source_fps"] = cands[0]
            return info

    # Fallback: parse ffmpeg -i stderr if ffprobe is unavailable (handles both fps and tbr)
    res = subprocess.run([ffmpeg_path, "-hide_banner", "-i", video_path], capture_output=True, text=True)
    for line in res.stderr.splitlines():
        if "Audio:" in line:
            info["has_audio"] = True
        if "Video:" in line:
            m_dim = re.search(r"\b(\d{2,5})x(\d{2,5})\b", line)
            if m_dim:
                info["width"], info["height"] = int(m_dim.group(1)), int(m_dim.group(2))
            m_fps = re.search(r"([0-9]+(?:\.[0-9]+)?)\s*(?:fps|tbr)\b", line)
            if m_fps:
                fps = float(m_fps.group(1))
                if 5.0 <= fps <= 240.0:
                    info["source_fps"] = round(fps, 3)
                    info["nominal_fps"] = info["source_fps"]
                    info["active_fps"] = info["source_fps"]
        if "Duration:" in line:
            m_dur = re.search(r"Duration:\s*(\d+):(\d+):([0-9.]+)", line)
            if m_dur:
                info["duration_sec"] = int(m_dur.group(1)) * 3600 + int(m_dur.group(2)) * 60 + float(m_dur.group(3))
    return info


def parse_roi(
    roi_str: Optional[str],
    video_w: int = 0,
    video_h: int = 0,
) -> Optional[Tuple[float, float, float, float]]:
    """Parse --roi x,y,w,h as either normalized [0..1] fractions or pixel coordinates."""
    if not roi_str:
        return None
    parts = [float(p.strip()) for p in roi_str.split(",")]
    if len(parts) != 4:
        raise ValueError("--roi must be x,y,w,h (normalized 0..1 or pixels)")
    x, y, w, h = parts
    # Pixel-coordinate mode when any value exceeds 1.001
    if max(x, y, w, h) > 1.001:
        if video_w <= 0 or video_h <= 0:
            raise ValueError("--roi pixel coordinates require known video width/height")
        x = x / float(video_w)
        y = y / float(video_h)
        w = w / float(video_w)
        h = h / float(video_h)
    if not (0.0 <= x < 1.0 and 0.0 <= y < 1.0 and 0.01 <= w <= 1.0 and 0.01 <= h <= 1.0):
        raise ValueError("--roi values must satisfy 0<=x,y<1 and 0.01<=w,h<=1")
    if x + w > 1.005 or y + h > 1.005:
        raise ValueError("--roi x+w and y+h must be <= 1.0")
    return x, y, min(w, 1.0 - x), min(h, 1.0 - y)


def build_vf_prefix(
    fps: Optional[float],
    roi: Optional[Tuple[float, float, float, float]],
    native_passthrough: bool = False,
) -> str:
    filters: List[str] = []
    if not native_passthrough and fps is not None:
        filters.append(f"fps={fps:.4f}")
    if roi:
        x, y, w, h = roi
        filters.append(f"crop=iw*{w:.6f}:ih*{h:.6f}:iw*{x:.6f}:ih*{y:.6f}")
    return ",".join(filters)


def percentile_from_counter(counts: Counter, total: int, q: float) -> float:
    target = total * q
    acc = 0
    for val in range(256):
        c = counts.get(val, 0)
        if c:
            acc += c
            if acc >= target:
                return float(val)
    return 255.0


def _largest_component(mask: Sequence[bool]) -> Tuple[int, List[int]]:
    """Return (size, cell_indices) of the largest 4-connected True cluster on the 16x9 fine cell grid."""
    visited = [False] * CELL_COUNT
    best_cells: List[int] = []
    for idx in range(CELL_COUNT):
        if not mask[idx] or visited[idx]:
            continue
        comp: List[int] = []
        q = deque([idx])
        visited[idx] = True
        while q:
            cur = q.popleft()
            comp.append(cur)
            for nb in _CELL_NEIGHBORS[cur]:
                if mask[nb] and not visited[nb]:
                    visited[nb] = True
                    q.append(nb)
        if len(comp) > len(best_cells):
            best_cells = comp
    return len(best_cells), best_cells


def _all_components(mask: Sequence[bool]) -> List[List[int]]:
    """Return all 4-connected True clusters on the 16x9 fine cell grid."""
    visited = [False] * CELL_COUNT
    comps: List[List[int]] = []
    for idx in range(CELL_COUNT):
        if not mask[idx] or visited[idx]:
            continue
        comp: List[int] = []
        q = deque([idx])
        visited[idx] = True
        while q:
            cur = q.popleft()
            comp.append(cur)
            for nb in _CELL_NEIGHBORS[cur]:
                if mask[nb] and not visited[nb]:
                    visited[nb] = True
                    q.append(nb)
        comps.append(comp)
    return comps


def _yuv_to_rgb(y: float, u: float, v: float) -> Tuple[float, float, float]:
    """Inverse full-range BT.709 YUV -> RGB approximation for per-cell corruption detection."""
    du = u - 128.0
    dv = v - 128.0
    r = max(0.0, min(255.0, y + 1.5748 * dv))
    g = max(0.0, min(255.0, y - 0.1873 * du - 0.4681 * dv))
    b = max(0.0, min(255.0, y + 1.8556 * du))
    return r, g, b


# Precompute geometry slice tables once at module load
_TILE_SLICES: List[List[Tuple[int, int]]] = []
for _tr in range(TILE_ROWS):
    for _tc in range(TILE_COLS):
        _r0 = _tr * TILE_H
        _c0 = _tc * TILE_W
        _TILE_SLICES.append([(_r * ANALYSIS_W + _c0, _r * ANALYSIS_W + _c0 + TILE_W) for _r in range(_r0, _r0 + TILE_H)])

_CELL_Y_SLICES: List[List[Tuple[int, int]]] = []
_CELL_C_SLICES: List[List[Tuple[int, int]]] = []
_CW = ANALYSIS_W // 2  # 48
_CH = ANALYSIS_H // 2  # 27
for _cr in range(CELL_ROWS):
    for _cc in range(CELL_COLS):
        _r0 = _cr * CELL_H
        _c0 = _cc * CELL_W
        _CELL_Y_SLICES.append([(_r * ANALYSIS_W + _c0, _r * ANALYSIS_W + _c0 + CELL_W) for _r in range(_r0, _r0 + CELL_H)])
        _cr0 = _cr * (CELL_H // 2)
        _cc0 = _cc * (CELL_W // 2)
        _CELL_C_SLICES.append([(_r * _CW + _cc0, _r * _CW + _cc0 + (CELL_W // 2)) for _r in range(_cr0, _cr0 + (CELL_H // 2))])

_THUMB_OFFSETS: List[int] = [
    r * ANALYSIS_W + c
    for r in range(1, ANALYSIS_H, THUMB_STEP)
    for c in range(1, ANALYSIS_W, THUMB_STEP)
]


def _compute_frame_record(idx: int, t: float, buf: bytes) -> Dict[str, Any]:
    """Compute exact global, 3x3 tile, 16x9 fine cell, row-tear, and checkerboard metrics from one YUV420P frame."""
    y_size = ANALYSIS_W * ANALYSIS_H
    c_size = _CW * _CH
    y_plane = buf[:y_size]
    u_plane = buf[y_size : y_size + c_size]
    v_plane = buf[y_size + c_size :]

    # C-speed translated planes for exact variance & threshold ratios
    dark_m = y_plane.translate(_DARK_LUT)
    nb_m = y_plane.translate(_NEAR_BLACK_LUT)
    wh_m = y_plane.translate(_WHITE_LUT)
    sq_hi = y_plane.translate(_SQ_HI_LUT)
    sq_lo = y_plane.translate(_SQ_LO_LUT)

    y_counts = Counter(y_plane)
    mean_y = sum(y_plane) / float(y_size)
    sum_sq_y = (sum(sq_hi) << 8) + sum(sq_lo)
    std_y = math.sqrt(max(0.0, (sum_sq_y / float(y_size)) - (mean_y * mean_y)))
    p50_y = percentile_from_counter(y_counts, y_size, 0.50)
    p95_y = percentile_from_counter(y_counts, y_size, 0.95)
    dark_ratio = sum(dark_m) / float(y_size)
    near_black_ratio = sum(nb_m) / float(y_size)
    white_ratio = sum(wh_m) / float(y_size)

    u_counts = Counter(u_plane)
    v_counts = Counter(v_plane)
    chroma_sat = (
        sum(abs(val - 128) * c for val, c in u_counts.items())
        + sum(abs(val - 128) * c for val, c in v_counts.items())
    ) / float(c_size)

    # 3x3 coarse tiles (kept for backward-compatible metrics & TONE_COLOR_SNAP coherence)
    tile_pixels = float(TILE_W * TILE_H)
    tile_pixels_int = TILE_W * TILE_H
    tile_means: List[float] = []
    tile_darks: List[float] = []
    tile_p95s: List[float] = []
    for rows in _TILE_SLICES:
        t_bytes = b"".join(y_plane[s:e] for s, e in rows)
        t_sum = sum(t_bytes)
        tile_means.append(t_sum / tile_pixels)
        tile_darks.append(sum(dark_m[s:e].count(1) for s, e in rows) / tile_pixels)
        tile_p95s.append(percentile_from_counter(Counter(t_bytes), tile_pixels_int, 0.95))

    # 16x9 fine cells (144 cells: exact mean, std, dark/black/white fractions, chroma, reconstructed RGB)
    cell_px = float(CELL_W * CELL_H)  # 36.0
    cell_c_px = float((CELL_W // 2) * (CELL_H // 2))  # 9.0
    cell_means: List[float] = []
    cell_stds: List[float] = []
    cell_near_blacks: List[float] = []
    cell_darks: List[float] = []
    cell_whites: List[float] = []
    cell_u: List[float] = []
    cell_v: List[float] = []
    cell_rgb: List[Tuple[float, float, float]] = []
    cell_cb_score: List[float] = []  # checkerboard high-frequency alternation score per cell

    for ci in range(CELL_COUNT):
        y_rows = _CELL_Y_SLICES[ci]
        s_y = 0
        s_hi = 0
        s_lo = 0
        s_nb = 0
        s_dk = 0
        s_wh = 0
        # Also sample intra-cell horizontal/vertical edge energy for checkerboard detection
        dx_sum = 0
        dx_flips = 0
        dy_sum = 0
        prev_row: Optional[bytes] = None
        for s, e in y_rows:
            row_b = y_plane[s:e]
            s_y += sum(row_b)
            s_hi += sum(sq_hi[s:e])
            s_lo += sum(sq_lo[s:e])
            s_nb += sum(nb_m[s:e])
            s_dk += sum(dark_m[s:e])
            s_wh += sum(wh_m[s:e])
            prev_sign = 0
            for k in range(1, CELL_W):
                diff = row_b[k] - row_b[k - 1]
                ad = abs(diff)
                dx_sum += ad
                if ad >= 30:
                    sgn = 1 if diff > 0 else -1
                    if prev_sign != 0 and sgn != prev_sign:
                        dx_flips += 1
                    prev_sign = sgn
            if prev_row is not None:
                for k in range(CELL_W):
                    dy_sum += abs(row_b[k] - prev_row[k])
            prev_row = row_b

        cm = s_y / cell_px
        csq = ((s_hi << 8) + s_lo) / cell_px
        cstd = math.sqrt(max(0.0, csq - cm * cm))
        cell_means.append(cm)
        cell_stds.append(cstd)
        cell_near_blacks.append(s_nb / cell_px)
        cell_darks.append(s_dk / cell_px)
        cell_whites.append(s_wh / cell_px)

        c_rows = _CELL_C_SLICES[ci]
        cu = sum(sum(u_plane[s:e]) for s, e in c_rows) / cell_c_px
        cv = sum(sum(v_plane[s:e]) for s, e in c_rows) / cell_c_px
        cell_u.append(cu)
        cell_v.append(cv)
        cell_rgb.append(_yuv_to_rgb(cm, cu, cv))

        avg_dx = dx_sum / float(CELL_H * (CELL_W - 1))
        avg_dy = dy_sum / float((CELL_H - 1) * CELL_W)
        # Checkerboard cell has high horizontal & vertical alternating steps
        cb_val = min(avg_dx, avg_dy) if dx_flips >= 6 else 0.0
        cell_cb_score.append(cb_val)

    # Compact row-sampled luma (every 3rd col = 32 samples per row x 54 rows) for razor-sharp tear detection
    row_samples = [y_plane[r * ANALYSIS_W : (r + 1) * ANALYSIS_W : 3] for r in range(ANALYSIS_H)]
    thumb = bytes(y_plane[o] for o in _THUMB_OFFSETS)

    return {
        "idx": idx,
        "t": t,
        "mean_y": mean_y,
        "std_y": std_y,
        "p50_y": p50_y,
        "p95_y": p95_y,
        "dark_ratio": dark_ratio,
        "near_black_ratio": near_black_ratio,
        "white_ratio": white_ratio,
        "chroma_sat": chroma_sat,
        "tile_means": tile_means,
        "tile_darks": tile_darks,
        "tile_p95s": tile_p95s,
        "cell_means": cell_means,
        "cell_stds": cell_stds,
        "cell_near_blacks": cell_near_blacks,
        "cell_darks": cell_darks,
        "cell_whites": cell_whites,
        "cell_u": cell_u,
        "cell_v": cell_v,
        "cell_rgb": cell_rgb,
        "cell_cb_score": cell_cb_score,
        "row_samples": row_samples,
        "thumb": thumb,
    }


def extract_frame_metrics(
    video_path: str,
    ffmpeg_path: str,
    fps: float,
    roi: Optional[Tuple[float, float, float, float]] = None,
    start_sec: Optional[float] = None,
    end_sec: Optional[float] = None,
    *,
    decoder_kind: str = "ffmpeg",
    native_passthrough: bool = False,
    pts_times: Optional[Sequence[float]] = None,
    color_range: str = "auto",
    is_hdr: bool = False,
    has_zscale: bool = False,
) -> List[Dict[str, Any]]:
    """Stream full-range 96x54 YUV420P frames from ffmpeg or macOS AVFoundation and compute per-frame metrics."""
    y_size = ANALYSIS_W * ANALYSIS_H
    c_size = _CW * _CH
    frame_bytes = y_size + 2 * c_size

    avf_pts_file: Optional[str] = None
    tmp_pts_dir: Optional[tempfile.TemporaryDirectory] = None

    if decoder_kind == "avfoundation-swift":
        tmp_pts_dir = tempfile.TemporaryDirectory(prefix="mqa_pts_")
        avf_pts_file = os.path.join(tmp_pts_dir.name, "pts.txt")
        cmd: List[str] = [
            ffmpeg_path, "stream", video_path,
            "--width", str(ANALYSIS_W),
            "--height", str(ANALYSIS_H),
            "--pts-file", avf_pts_file,
        ]
        if roi:
            cmd.extend(["--roi", f"{roi[0]:.6f},{roi[1]:.6f},{roi[2]:.6f},{roi[3]:.6f}"])
        if start_sec is not None and start_sec > 0:
            cmd.extend(["--start", f"{start_sec:.4f}"])
        if end_sec is not None and end_sec > 0:
            cmd.extend(["--end", f"{end_sec:.4f}"])
    else:
        vf_parts: List[str] = []
        vf_prefix = build_vf_prefix(fps, roi, native_passthrough=native_passthrough)
        if vf_prefix:
            vf_parts.append(vf_prefix)
        in_rng = "limited" if color_range in ("tv", "mpeg", "limited") else ("full" if color_range in ("pc", "jpeg", "full") else "auto")
        if is_hdr and has_zscale:
            vf_parts.append(
                f"zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,"
                f"tonemap=tonemap=bt2390:desat=0,"
                f"zscale=w={ANALYSIS_W}:h={ANALYSIS_H}:t=bt709:m=bt709:r=full,format=yuv420p"
            )
        elif has_zscale and in_rng != "auto":
            vf_parts.append(
                f"zscale=w={ANALYSIS_W}:h={ANALYSIS_H}:in_range={in_rng}:out_range=full,format=yuv420p"
            )
        else:
            vf_parts.append(
                f"scale={ANALYSIS_W}:{ANALYSIS_H}:flags=area:in_range={in_rng}:out_range=full,format=yuv420p"
            )
        vf = ",".join(vf_parts)

        cmd = [ffmpeg_path, "-v", "error", "-nostdin"]
        if start_sec is not None and start_sec > 0:
            cmd.extend(["-ss", f"{start_sec:.4f}"])
        cmd.extend(["-i", video_path])
        if end_sec is not None and end_sec > 0:
            if start_sec is not None and start_sec > 0:
                cmd.extend(["-t", f"{max(0.05, end_sec - start_sec):.4f}"])
            else:
                cmd.extend(["-t", f"{end_sec:.4f}"])
        cmd.extend(["-vf", vf])
        if native_passthrough:
            cmd.extend(["-vsync", "0"])
        cmd.extend(["-color_range", "pc", "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"])

    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert proc.stdout is not None

    frames: List[Dict[str, Any]] = []
    idx = 0
    base_time = start_sec if (start_sec is not None and start_sec > 0) else 0.0

    try:
        while True:
            buf = proc.stdout.read(frame_bytes)
            if not buf or len(buf) < frame_bytes:
                break
            t_val = pts_times[idx] if (pts_times is not None and idx < len(pts_times)) else (base_time + (idx / fps))
            frames.append(_compute_frame_record(idx, t_val, buf))
            idx += 1
    finally:
        proc.stdout.close()
        stderr_txt = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
        if proc.stderr:
            proc.stderr.close()
        rc = proc.wait()
        loaded_pts: List[float] = []
        if avf_pts_file and os.path.isfile(avf_pts_file):
            for line in Path(avf_pts_file).read_text(encoding="utf-8").splitlines():
                s = line.strip()
                if s:
                    try:
                        loaded_pts.append(float(s))
                    except ValueError:
                        pass
        if tmp_pts_dir is not None:
            tmp_pts_dir.cleanup()
        # Fix B5: NEVER silently accept non-zero decoder exit after partial frames
        if rc != 0:
            raise RuntimeError(f"{decoder_kind} frame extraction failed (rc={rc}): {stderr_txt.strip()}")

    if loaded_pts and len(loaded_pts) == len(frames):
        for i, t_real in enumerate(loaded_pts):
            frames[i]["t"] = t_real

    # Attach per-frame dt_ms
    default_dt = 1000.0 / max(1.0, fps)
    for i in range(len(frames)):
        if i == 0:
            frames[i]["dt_ms"] = (frames[1]["t"] - frames[0]["t"]) * 1000.0 if len(frames) > 1 else default_dt
        else:
            dt = (frames[i]["t"] - frames[i - 1]["t"]) * 1000.0
            frames[i]["dt_ms"] = dt if dt > 0.1 else default_dt

    return frames


def thumb_mad(a: bytes, b: bytes) -> float:
    return sum(abs(x - y) for x, y in zip(a, b)) / float(len(a))


def thumb_corr(a: bytes, b: bytes) -> float:
    n = float(len(a))
    ma = sum(a) / n
    mb = sum(b) / n
    num = 0.0
    da = 0.0
    db = 0.0
    for x, y in zip(a, b):
        xa = x - ma
        yb = y - mb
        num += xa * yb
        da += xa * xa
        db += yb * yb
    if da < 1e-6 and db < 1e-6:
        return 1.0 if abs(ma - mb) < 4.0 else 0.0
    if da < 1e-6 or db < 1e-6:
        return 0.0
    return num / math.sqrt(da * db)


def tile_thumb_mad(a: bytes, b: bytes, tile_idx: int) -> float:
    """Compute MAD within one 3x3 tile on the 32x18 thumbnail."""
    tr = tile_idx // 3
    tc = tile_idx % 3
    r0, r1 = tr * 6, (tr + 1) * 6
    c0, c1 = [(0, 11), (11, 21), (21, 32)][tc]
    total = 0
    cnt = 0
    for r in range(r0, r1):
        base = r * 32
        for c in range(c0, c1):
            total += abs(a[base + c] - b[base + c])
            cnt += 1
    return total / float(max(1, cnt))


def _span_duration_ms(frames: Sequence[Dict[str, Any]], a: int, b: int, fps: float) -> float:
    """Exact PTS-derived duration of inclusive frame span [a..b] in milliseconds."""
    n = len(frames)
    if a > b or n == 0:
        return 0.0
    t_start = frames[a]["t"]
    if b + 1 < n and frames[b + 1]["t"] > frames[b]["t"]:
        t_end = frames[b + 1]["t"]
    else:
        tail_dt = frames[b].get("dt_ms", 1000.0 / max(1.0, fps)) / 1000.0
        t_end = frames[b]["t"] + max(1.0 / max(1.0, fps), tail_dt)
    return max((b - a + 1) * (1000.0 / max(1.0, fps)) * 0.25, (t_end - t_start) * 1000.0)


def _window_bounds_ms(frames: Sequence[Dict[str, Any]], center: int, half_sec: float, min_frames: int = 3) -> Tuple[int, int]:
    """Return [lo, hi) frame indices covering center +/- half_sec in PTS time."""
    n = len(frames)
    tc = frames[center]["t"]
    lo = center
    while lo > 0 and (tc - frames[lo - 1]["t"] <= half_sec or center - lo < min_frames):
        lo -= 1
    hi = center + 1
    while hi < n and (frames[hi]["t"] - tc <= half_sec or hi - center <= min_frames):
        hi += 1
    return lo, hi


def _overlap_fraction(a: int, b: int, spans: Sequence[Tuple[int, int]]) -> float:
    length = max(1, b - a + 1)
    covered = 0
    for f in range(a, b + 1):
        if any(s <= f <= e for s, e in spans):
            covered += 1
    return covered / float(length)


def detect_audio_dropouts(
    video_path: str,
    decoder: Dict[str, Any],
    start_sec: Optional[float] = None,
    end_sec: Optional[float] = None,
) -> List[Dict[str, Any]]:
    """Detect mid-playback audio silence dropouts (>= 150 ms) via AVFoundation or FFmpeg silencedetect."""
    dropouts: List[Dict[str, Any]] = []
    try:
        if decoder["kind"] == "avfoundation-swift":
            cmd = [decoder["path"], "audio", video_path]
            if start_sec is not None and start_sec > 0:
                cmd.extend(["--start", f"{start_sec:.4f}"])
            if end_sec is not None and end_sec > 0:
                cmd.extend(["--end", f"{end_sec:.4f}"])
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
            if res.returncode == 0 and res.stdout.strip():
                info = json.loads(res.stdout)
                for d in info.get("dropouts") or []:
                    dropouts.append(d)
        elif decoder["kind"] == "ffmpeg":
            cmd = [decoder["path"], "-hide_banner", "-nostdin"]
            if start_sec is not None and start_sec > 0:
                cmd.extend(["-ss", f"{start_sec:.4f}"])
            cmd.extend(["-i", video_path])
            if end_sec is not None and end_sec > 0:
                dur = max(0.05, end_sec - (start_sec or 0.0))
                cmd.extend(["-t", f"{dur:.4f}"])
            cmd.extend(["-vn", "-af", "silencedetect=noise=-45dB:d=0.15", "-f", "null", "-"])
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
            if res.returncode != 0:
                return []
            base_t = start_sec if (start_sec is not None and start_sec > 0) else 0.0
            cur_start: Optional[float] = None
            for line in res.stderr.splitlines():
                ms = re.search(r"silence_start:\s*([0-9.]+)", line)
                if ms:
                    cur_start = float(ms.group(1))
                me = re.search(r"silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)", line)
                if me and cur_start is not None:
                    end_rel = float(me.group(1))
                    dur_s = float(me.group(2))
                    # Ignore leading silence starting at t < 0.05s
                    if cur_start >= 0.08 and dur_s >= 0.15:
                        dropouts.append({
                            "start_sec": round(base_t + cur_start, 3),
                            "end_sec": round(base_t + end_rel, 3),
                            "duration_ms": round(dur_s * 1000.0, 1),
                            "min_rms_db": -45.0,
                        })
                    cur_start = None
    except Exception:
        return []
    return dropouts


def detect_anomalies(
    frames: List[Dict[str, Any]],
    fps: float,
    expect_motion: bool = False,
    max_freeze_ms: float = 400.0,
) -> List[Dict[str, Any]]:
    """Run all deterministic temporal & GPU visual glitch detectors and return merged anomalies."""
    n = len(frames)
    if n < 5:
        return []

    raw_events: List[Dict[str, Any]] = []
    short_max_ms = max(140.0, (3.0 / max(1.0, fps)) * 1000.0)
    sustained_max_ms = 8000.0

    def best_lit_ref(indices: Sequence[int]) -> int:
        return max(indices, key=lambda i: frames[i]["mean_y"] - 40.0 * frames[i]["dark_ratio"])

    # Pre-identify green/magenta chroma-corruption frames so dark/blackout detectors don't misclassify
    # bright magenta-and-black checkerboards or green frames as VIEWPORT_DRAG_BLACKOUT
    green_sizes: List[int] = []
    mag_sizes: List[int] = []
    mag_modes: List[str] = []
    base_cb_cells = sum(1 for c in range(CELL_COUNT) if frames[0]["cell_cb_score"][c] >= 40.0)
    chroma_corrupt_frames: Set[int] = set()
    for i in range(n):
        f = frames[i]
        g_mask = [
            (f["cell_rgb"][c][1] - max(f["cell_rgb"][c][0], f["cell_rgb"][c][2]) >= 55.0)
            and f["cell_u"][c] <= 95.0
            and f["cell_v"][c] <= 95.0
            and f["cell_stds"][c] <= 6.0
            for c in range(CELL_COUNT)
        ]
        g_sz = _largest_component(g_mask)[0]
        green_sizes.append(g_sz)
        m_mask = [
            (min(f["cell_rgb"][c][0], f["cell_rgb"][c][2]) - f["cell_rgb"][c][1] >= 55.0)
            and f["cell_u"][c] >= 152.0
            and f["cell_v"][c] >= 152.0
            for c in range(CELL_COUNT)
        ]
        m_sz = _largest_component(m_mask)[0]
        cb_mask = [f["cell_cb_score"][c] >= 42.0 for c in range(CELL_COUNT)]
        cb_sz = _largest_component(cb_mask)[0] if base_cb_cells < 18 else 0
        if m_sz >= 18:
            mag_sizes.append(m_sz)
            mag_modes.append("magenta_checkerboard" if cb_sz >= 12 else "solid_magenta")
        elif cb_sz >= 22:
            mag_sizes.append(cb_sz)
            mag_modes.append("checkerboard")
        else:
            mag_sizes.append(0)
            mag_modes.append("")
        if g_sz >= 22 or mag_sizes[-1] > 0:
            chroma_corrupt_frames.add(i)

    # ------------------------------------------------------------------
    # 1. Whole-frame BLACK_FLASH & VIEWPORT_DRAG_BLACKOUT (PTS-aware)
    # ------------------------------------------------------------------
    dark_flag = [False] * n
    dark_tile_counts = [0] * n

    for i in range(n):
        if i in chroma_corrupt_frames:
            continue
        lo, hi = _window_bounds_ms(frames, i, 0.40, min_frames=6)
        nbr_y = sorted(frames[j]["mean_y"] for j in range(lo, hi))
        nbr_d = sorted(frames[j]["dark_ratio"] for j in range(lo, hi))
        base_y = nbr_y[int(0.80 * (len(nbr_y) - 1))]
        base_d = nbr_d[int(0.20 * (len(nbr_d) - 1))]

        f = frames[i]
        whole_drop = (
            base_y >= 24.0
            and (base_y - f["mean_y"]) >= 16.0
            and (f["dark_ratio"] - base_d >= 0.22 or (f["mean_y"] <= 16.0 and base_y >= 32.0))
        )

        plunged_tiles = 0
        for k in range(9):
            t_nbr_y = sorted(frames[j]["tile_means"][k] for j in range(lo, hi))
            t_nbr_d = sorted(frames[j]["tile_darks"][k] for j in range(lo, hi))
            tb_y = t_nbr_y[int(0.80 * (len(t_nbr_y) - 1))]
            tb_d = t_nbr_d[int(0.20 * (len(t_nbr_d) - 1))]
            if (
                tb_y >= 26.0
                and tb_d <= 0.55
                and (tb_y - f["tile_means"][k]) >= 18.0
                and f["tile_darks"][k] >= 0.68
                and (f["tile_darks"][k] - tb_d) >= 0.35
            ):
                plunged_tiles += 1
        dark_tile_counts[i] = plunged_tiles

        if whole_drop or plunged_tiles >= 3:
            dark_flag[i] = True

    i = 0
    covered_flash_frames: Set[int] = set()
    drag_blackout_spans: List[Tuple[int, int]] = []
    black_flash_spans: List[Tuple[int, int]] = []

    while i < n:
        if not dark_flag[i]:
            i += 1
            continue
        a = i
        while i < n and dark_flag[i]:
            i += 1
        b = i - 1
        run_len = b - a + 1
        if a == 0 or b == n - 1:
            continue

        pre_cands = list(range(max(0, a - 4), a))
        post_cands = list(range(b + 1, min(n, b + 5)))
        pre = best_lit_ref(pre_cands)
        post = best_lit_ref(post_cands)
        peak = min(range(a, b + 1), key=lambda j: frames[j]["mean_y"] - 35.0 * frames[j]["dark_ratio"])
        f_pre, f_peak, f_post = frames[pre], frames[peak], frames[post]

        pre_post_lit = min(f_pre["mean_y"], f_post["mean_y"]) >= 22.0
        drop_vs_both = min(f_pre["mean_y"], f_post["mean_y"]) - f_peak["mean_y"]
        dark_jump = f_peak["dark_ratio"] - max(f_pre["dark_ratio"], f_post["dark_ratio"])
        max_tiles_dark = max(dark_tile_counts[j] for j in range(a, b + 1))

        rebounded_tiles = 0
        for k in range(9):
            if (
                min(f_pre["tile_means"][k], f_post["tile_means"][k]) >= 26.0
                and max(f_pre["tile_darks"][k], f_post["tile_darks"][k]) <= 0.55
                and f_peak["tile_darks"][k] >= 0.68
                and (min(f_pre["tile_means"][k], f_post["tile_means"][k]) - f_peak["tile_means"][k]) >= 18.0
            ):
                rebounded_tiles += 1

        if not pre_post_lit:
            continue
        if not ((drop_vs_both >= 15.0 and dark_jump >= 0.20) or rebounded_tiles >= 3):
            continue

        dur_ms = _span_duration_ms(frames, a, b, fps)
        if dur_ms <= short_max_ms + 1.0:
            if rebounded_tiles >= 6 or (drop_vs_both >= 18.0 and dark_jump >= 0.24):
                kind = "BLACK_FLASH"
                severity = 95.0 + min(5.0, drop_vs_both / 20.0)
                black_flash_spans.append((a, b))
            else:
                kind = "TILE_SCISSOR_GLITCH"
                severity = 85.0 + min(10.0, rebounded_tiles * 2.0)
            for idx_f in range(max(0, a - 1), min(n, b + 2)):
                covered_flash_frames.add(idx_f)
            raw_events.append({
                "type": kind,
                "severity": round(severity, 2),
                "start_frame": a,
                "peak_frame": peak,
                "end_frame": b,
                "pre_frame": pre,
                "post_frame": post,
                "start_sec": round(frames[a]["t"], 3),
                "peak_sec": round(f_peak["t"], 3),
                "duration_ms": round(dur_ms, 1),
                "metrics": {
                    "pre_mean_y": round(f_pre["mean_y"], 2),
                    "peak_mean_y": round(f_peak["mean_y"], 2),
                    "post_mean_y": round(f_post["mean_y"], 2),
                    "dark_ratio_jump": round(dark_jump, 3),
                    "rebounded_tiles": rebounded_tiles,
                },
                "summary": (
                    f"{kind} at t={f_peak['t']:.2f}s ({run_len}f / {dur_ms:.0f}ms): "
                    f"luma {f_pre['mean_y']:.1f} -> {f_peak['mean_y']:.1f} -> {f_post['mean_y']:.1f}, "
                    f"dark_jump={dark_jump:+.2f}, tiles={rebounded_tiles}/9"
                ),
            })
        elif dur_ms <= sustained_max_ms:
            drag_blackout_spans.append((a, b))
            for idx_f in range(a, b + 1):
                covered_flash_frames.add(idx_f)
            raw_events.append({
                "type": "VIEWPORT_DRAG_BLACKOUT",
                "severity": 92.0,
                "start_frame": a,
                "peak_frame": peak,
                "end_frame": b,
                "pre_frame": pre,
                "post_frame": post,
                "start_sec": round(frames[a]["t"], 3),
                "peak_sec": round(f_peak["t"], 3),
                "duration_ms": round(dur_ms, 1),
                "metrics": {
                    "pre_mean_y": round(f_pre["mean_y"], 2),
                    "peak_mean_y": round(f_peak["mean_y"], 2),
                    "post_mean_y": round(f_post["mean_y"], 2),
                    "dark_ratio_jump": round(dark_jump, 3),
                    "rebounded_tiles": rebounded_tiles,
                    "max_tiles_dark": max_tiles_dark,
                },
                "summary": (
                    f"VIEWPORT_DRAG_BLACKOUT at t={frames[a]['t']:.2f}s..{frames[b]['t']:.2f}s "
                    f"({dur_ms:.0f}ms): luma {f_pre['mean_y']:.1f} -> {f_peak['mean_y']:.1f} -> "
                    f"{f_post['mean_y']:.1f}, tiles={rebounded_tiles}/9"
                ),
            })

    # ------------------------------------------------------------------
    # 2. Fine-Grid 16x9 BLACK_HOLD, WHITE_FLASH, WHITE_HOLD (Connected Components + Variance Collapse)
    #    Solves 80%x80% centered & 50% sidebar blackouts/white flashes, light-UI white flashes,
    #    >1s fades to black, >2s solid white holds, and flicker-then-black non-suppression!
    # ------------------------------------------------------------------
    # Track per-cell running history of "was lit/structured recently" (up to 6.0s lookback for slow fades)
    # and "was non-white/structured recently" (for white flash/hold).
    cell_last_lit_t = [-1e9] * CELL_COUNT
    cell_last_nonwhite_t = [-1e9] * CELL_COUNT
    cell_ever_lit = [False] * CELL_COUNT

    black_hold_mask_per_frame: List[List[bool]] = [[False] * CELL_COUNT for _ in range(n)]
    white_mask_per_frame: List[List[bool]] = [[False] * CELL_COUNT for _ in range(n)]

    for i in range(n):
        f = frames[i]
        ti = f["t"]
        c_means = f["cell_means"]
        c_stds = f["cell_stds"]
        c_nb = f["cell_near_blacks"]
        c_dk = f["cell_darks"]
        c_wh = f["cell_whites"]

        bh_mask = black_hold_mask_per_frame[i]
        wh_mask = white_mask_per_frame[i]

        for c in range(CELL_COUNT):
            cm = c_means[c]
            cs = c_stds[c]
            nb = c_nb[c]
            dk = c_dk[c]
            wh = c_wh[c]

            # A cell counts as flat-black plunge when truly near-black & collapsed variance
            is_flat_black = nb >= 0.90 and cm <= 12.0 and cs <= 3.5
            # A cell counts as flat-white spike when nearly pure white & collapsed variance
            is_flat_white = wh >= 0.90 and cm >= 242.0 and cs <= 3.5

            if is_flat_black and cell_ever_lit[c] and (ti - cell_last_lit_t[c]) <= 6.0:
                bh_mask[c] = True
            if is_flat_white and (ti - cell_last_nonwhite_t[c]) <= 2.5:
                wh_mask[c] = True

            # Update lit / structured history (dark-theme chrome with std >= 5 OR lit cells >= 26)
            if (cm >= 26.0 and dk <= 0.55) or (cm >= 20.0 and cs >= 6.0 and nb <= 0.35):
                cell_last_lit_t[c] = ti
                cell_ever_lit[c] = True
            # Update non-white / structured history (even light UIs have mean < 245 or std >= 4.0)
            if cm <= 215.0 or (cm <= 245.0 and cs >= 4.0) or (wh <= 0.70 and cm <= 240.0):
                cell_last_nonwhite_t[c] = ti

    # Group contiguous runs where largest 4-connected cluster covers >= 18% of frame (26/144 cells)
    HOLD_MIN_CELLS = 26  # 26 / 144 = 18.05% of frame (catches 50% sidebar & 80%x80% centered cleanly)
    hold_spans: List[Tuple[int, int]] = []
    white_flash_frames: Set[int] = set()

    # 2a. BLACK_HOLD (>= 500 ms contiguous flat-black cluster; NOT suppressed by prior strobe/1-frame flash)
    black_comp_sizes = [_largest_component(black_hold_mask_per_frame[i])[0] for i in range(n)]
    a = 1
    while a < n:
        if black_comp_sizes[a] < HOLD_MIN_CELLS:
            a += 1
            continue
        b = a
        while b + 1 < n and black_comp_sizes[b + 1] >= HOLD_MIN_CELLS:
            b += 1
        dur_ms = _span_duration_ms(frames, a, b, fps)
        # Suppress ONLY if VIEWPORT_DRAG_BLACKOUT already covers >= 80% of this exact span
        already_drag = _overlap_fraction(a, b, drag_blackout_spans) >= 0.80
        already_bf = _overlap_fraction(a, b, black_flash_spans) >= 0.80
        if dur_ms >= 500.0 and not already_drag and not already_bf:
            to_end = b == n - 1
            mid = (a + b) // 2
            max_cells = max(black_comp_sizes[j] for j in range(a, b + 1))
            area_pct = round((max_cells / float(CELL_COUNT)) * 100.0, 1)
            hold_spans.append((a, b))
            for idx_f in range(a, b + 1):
                covered_flash_frames.add(idx_f)
            raw_events.append({
                "type": "BLACK_HOLD",
                "severity": 96.0,
                "start_frame": a,
                "peak_frame": mid,
                "end_frame": b,
                "pre_frame": max(0, a - 1),
                "post_frame": min(n - 1, b + 1),
                "start_sec": round(frames[a]["t"], 3),
                "peak_sec": round(frames[mid]["t"], 3),
                "duration_ms": round(dur_ms, 1),
                "metrics": {
                    "cells": max_cells,
                    "area_pct": area_pct,
                    "tiles": min(9, max(3, int(round(max_cells / 16.0)))),
                    "to_end": to_end,
                },
                "summary": (
                    f"BLACK_HOLD at t={frames[a]['t']:.2f}s..{frames[b]['t']:.2f}s ({dur_ms:.0f}ms, "
                    f"{b - a + 1}f, area={area_pct:.1f}% / {max_cells}/144 cells)"
                    f"{', to the end of the recording' if to_end else ''}"
                ),
            })
        a = b + 1

    # 2b. WHITE_FLASH (1 frame .. 2000 ms) & WHITE_HOLD (> 2000 ms)
    white_comp_sizes = [_largest_component(white_mask_per_frame[i])[0] for i in range(n)]
    a = 1
    while a < n:
        if white_comp_sizes[a] < HOLD_MIN_CELLS:
            a += 1
            continue
        b = a
        while b + 1 < n and white_comp_sizes[b + 1] >= HOLD_MIN_CELLS:
            b += 1
        dur_ms = _span_duration_ms(frames, a, b, fps)
        to_end = b == n - 1
        mid = (a + b) // 2
        max_cells = max(white_comp_sizes[j] for j in range(a, b + 1))
        area_pct = round((max_cells / float(CELL_COUNT)) * 100.0, 1)
        kind = "WHITE_FLASH" if dur_ms <= 2000.0 else "WHITE_HOLD"
        severity = 93.0 if kind == "WHITE_FLASH" else 95.0
        hold_spans.append((a, b))
        for idx_f in range(a, b + 1):
            white_flash_frames.add(idx_f)
            covered_flash_frames.add(idx_f)
        raw_events.append({
            "type": kind,
            "severity": severity,
            "start_frame": a,
            "peak_frame": mid,
            "end_frame": b,
            "pre_frame": max(0, a - 1),
            "post_frame": min(n - 1, b + 1),
            "start_sec": round(frames[a]["t"], 3),
            "peak_sec": round(frames[mid]["t"], 3),
            "duration_ms": round(dur_ms, 1),
            "metrics": {
                "cells": max_cells,
                "area_pct": area_pct,
                "tiles": min(9, max(3, int(round(max_cells / 16.0)))),
                "to_end": to_end,
            },
            "summary": (
                f"{kind} at t={frames[a]['t']:.2f}s..{frames[b]['t']:.2f}s ({dur_ms:.0f}ms, "
                f"{b - a + 1}f, area={area_pct:.1f}% / {max_cells}/144 cells)"
                f"{', to the end of the recording' if to_end else ''}"
            ),
        })
        a = b + 1

    # ------------------------------------------------------------------
    # 3. Localized TILE_SCISSOR_GLITCH (1..25 cells / partial quadrant flash during static or fast motion)
    # ------------------------------------------------------------------
    # Catches localized scissor/quadrant blackouts even on fast-moving pictures (fixes test_detector_limits #7)
    scissor_runs: List[Tuple[int, int, int, int, int, float]] = []
    # Build per-frame localized flat-black cell mask (cells that were lit within 0.4s before AND after)
    loc_flag = [False] * n
    loc_sizes = [0] * n
    loc_cells_map: Dict[int, List[int]] = {}
    for i in range(1, n - 1):
        if i in covered_flash_frames:
            continue
        c_nb = frames[i]["cell_near_blacks"]
        c_m = frames[i]["cell_means"]
        c_s = frames[i]["cell_stds"]
        mask = [c_nb[c] >= 0.90 and c_m[c] <= 12.0 and c_s[c] <= 3.0 for c in range(CELL_COUNT)]
        comps = _all_components(mask)
        # Look for localized block (4..50 cells ~ 2.8%..35% of frame)
        cand_cells: List[int] = []
        for comp in comps:
            if len(comp) >= 4:
                cand_cells.extend(comp)
        if cand_cells:
            loc_flag[i] = True
            loc_sizes[i] = len(cand_cells)
            loc_cells_map[i] = cand_cells

    j = 1
    while j < n - 1:
        if not loc_flag[j]:
            j += 1
            continue
        a = j
        while j < n - 1 and loc_flag[j]:
            j += 1
        b = j - 1
        dur_ms = _span_duration_ms(frames, a, b, fps)
        if dur_ms > short_max_ms + 1.0:
            continue
        pre = max(0, a - 1)
        post = min(n - 1, b + 1)
        # Verify the affected cells were genuinely lit BEFORE and REBOUNDED lit AFTER (works during fast motion!)
        peak = max(range(a, b + 1), key=lambda idx_: loc_sizes[idx_])
        cells = loc_cells_map.get(peak, [])
        rebounded = [
            c for c in cells
            if min(frames[pre]["cell_means"][c], frames[post]["cell_means"][c]) >= 28.0
            and max(frames[pre]["cell_darks"][c], frames[post]["cell_darks"][c]) <= 0.55
            and (min(frames[pre]["cell_means"][c], frames[post]["cell_means"][c]) - frames[peak]["cell_means"][c]) >= 20.0
        ]
        if len(rebounded) >= 4:
            max_drop = max(
                min(frames[pre]["cell_means"][c], frames[post]["cell_means"][c]) - frames[peak]["cell_means"][c]
                for c in rebounded
            )
            scissor_runs.append((a, peak, b, pre, post, max_drop))
            for idx_f in range(max(0, a - 1), min(n, b + 2)):
                covered_flash_frames.add(idx_f)
            area_pct = round((len(rebounded) / float(CELL_COUNT)) * 100.0, 1)
            raw_events.append({
                "type": "TILE_SCISSOR_GLITCH",
                "severity": round(84.0 + min(10.0, area_pct * 0.5), 2),
                "start_frame": a,
                "peak_frame": peak,
                "end_frame": b,
                "pre_frame": pre,
                "post_frame": post,
                "start_sec": round(frames[a]["t"], 3),
                "peak_sec": round(frames[peak]["t"], 3),
                "duration_ms": round(dur_ms, 1),
                "metrics": {
                    "cells_affected": len(rebounded),
                    "area_pct": area_pct,
                    "max_cell_luma_drop": round(max_drop, 2),
                },
                "summary": (
                    f"TILE_SCISSOR_GLITCH at t={frames[peak]['t']:.2f}s ({len(rebounded)}/144 cells, "
                    f"{area_pct:.1f}% area, {dur_ms:.0f}ms): max luma drop={max_drop:.1f}"
                ),
            })

    # ------------------------------------------------------------------
    # 4. STROBE_FLICKER (A: Rapid oscillation bursts, B: Triad-rebound transient pops)
    # ------------------------------------------------------------------
    impulses: List[Tuple[int, int, float]] = []
    for i in range(1, n):
        dy = frames[i]["mean_y"] - frames[i - 1]["mean_y"]
        tile_deltas = [frames[i]["tile_means"][k] - frames[i - 1]["tile_means"][k] for k in range(9)]
        max_td = max(tile_deltas, key=lambda v: abs(v))
        if abs(dy) >= 5.5:
            impulses.append((i, 1 if dy > 0 else -1, abs(dy)))
        elif abs(max_td) >= 15.0:
            sgn = 1 if max_td > 0 else -1
            same_dir = sum(1 for td in tile_deltas if td * sgn >= 10.0)
            if same_dir >= 2:
                impulses.append((i, sgn, abs(max_td) * 0.5))

    idx_imp = 0
    strobe_covered: Set[int] = set()
    while idx_imp < len(impulses):
        seq = [impulses[idx_imp]]
        j = idx_imp + 1
        while j < len(impulses):
            if (frames[impulses[j][0]]["t"] - frames[seq[-1][0]]["t"]) > 0.28:
                break
            if impulses[j][1] != seq[-1][1]:
                seq.append(impulses[j])
            elif impulses[j][2] > seq[-1][2]:
                seq[-1] = impulses[j]
            j += 1
        if len(seq) >= 4:
            a_f = seq[0][0]
            b_f = seq[-1][0]
            span_s = max(1.0 / max(1.0, fps), frames[b_f]["t"] - frames[a_f]["t"])
            reversals = len(seq) - 1
            if reversals >= 3 and span_s <= 3.0:
                step_corrs = [
                    thumb_corr(frames[max(0, seq[k][0] - 1)]["thumb"], frames[seq[k][0]]["thumb"])
                    for k in range(len(seq))
                ]
                step_corrs.sort()
                med_corr = step_corrs[len(step_corrs) // 2] if step_corrs else 1.0
                has_extreme_dip = any(
                    frames[pt[0]]["dark_ratio"] >= 0.70 or frames[pt[0]]["white_ratio"] >= 0.70
                    for pt in seq
                )
                if med_corr < 0.72 and not has_extreme_dip:
                    idx_imp = j
                    continue
                peak_imp = max(seq, key=lambda x: x[2])
                pre_f = max(0, a_f - 2)
                post_f = min(n - 1, b_f + 2)
                for cf in range(a_f, b_f + 1):
                    strobe_covered.add(cf)
                raw_events.append({
                    "type": "STROBE_FLICKER",
                    "severity": round(88.0 + min(10.0, reversals * 1.2), 2),
                    "start_frame": a_f,
                    "peak_frame": peak_imp[0],
                    "end_frame": b_f,
                    "pre_frame": pre_f,
                    "post_frame": post_f,
                    "start_sec": round(frames[a_f]["t"], 3),
                    "peak_sec": round(frames[peak_imp[0]]["t"], 3),
                    "duration_ms": round(span_s * 1000.0, 1),
                    "metrics": {
                        "mode": "oscillating_burst",
                        "sign_reversals": reversals,
                        "peak_delta_y": round(peak_imp[2], 2),
                        "oscillation_hz": round(reversals / (2.0 * span_s), 2),
                    },
                    "summary": (
                        f"STROBE_FLICKER at t={frames[a_f]['t']:.2f}s..{frames[b_f]['t']:.2f}s "
                        f"({reversals} reversals, ~{reversals / (2.0 * span_s):.1f} Hz, "
                        f"peak dY={peak_imp[2]:.1f})"
                    ),
                })
                idx_imp = j
                continue
        idx_imp += 1

    # Mode B: Transient Triad-Rebound Pops (up to ~90 ms)
    max_pop_span = max(2, int(round(fps * 0.09)))
    i = 2
    while i < n - 2:
        if i in covered_flash_frames or i in strobe_covered or i in white_flash_frames:
            i += 1
            continue
        best_hit: Optional[Tuple[int, int, float, float, float]] = None
        for span in range(1, max_pop_span + 1):
            pre = i - 1
            post = i + span
            if post >= n or (frames[post]["t"] - frames[i]["t"]) > 0.11:
                break
            pp_mad = thumb_mad(frames[pre]["thumb"], frames[post]["thumb"])
            if pp_mad > 7.5:
                continue
            pk = max(
                range(i, post),
                key=lambda j_: min(
                    thumb_mad(frames[j_]["thumb"], frames[pre]["thumb"]),
                    thumb_mad(frames[j_]["thumb"], frames[post]["thumb"]),
                ),
            )
            if pk in covered_flash_frames or pk in strobe_covered or pk in white_flash_frames:
                continue
            m_pre = thumb_mad(frames[pk]["thumb"], frames[pre]["thumb"])
            m_post = thumb_mad(frames[pk]["thumb"], frames[post]["thumb"])
            min_exc = min(m_pre, m_post)
            dy_exc = min(
                abs(frames[pk]["mean_y"] - frames[pre]["mean_y"]),
                abs(frames[pk]["mean_y"] - frames[post]["mean_y"]),
            )
            if min_exc >= max(9.5, 2.7 * max(pp_mad, 1.0)) and (dy_exc >= 7.0 or min_exc >= 14.0):
                if best_hit is None or min_exc > best_hit[2]:
                    best_hit = (pre, post, min_exc, pp_mad, dy_exc)
        if best_hit is not None:
            pre, post, min_exc, pp_mad, dy_exc = best_hit
            pk = max(
                range(i, post),
                key=lambda j_: min(
                    thumb_mad(frames[j_]["thumb"], frames[pre]["thumb"]),
                    thumb_mad(frames[j_]["thumb"], frames[post]["thumb"]),
                ),
            )
            dur_ms = _span_duration_ms(frames, i, post - 1, fps)
            raw_events.append({
                "type": "STROBE_FLICKER",
                "severity": round(82.0 + min(12.0, min_exc * 0.4), 2),
                "start_frame": i,
                "peak_frame": pk,
                "end_frame": post - 1,
                "pre_frame": pre,
                "post_frame": post,
                "start_sec": round(frames[i]["t"], 3),
                "peak_sec": round(frames[pk]["t"], 3),
                "duration_ms": round(dur_ms, 1),
                "metrics": {
                    "mode": "triad_rebound_pop",
                    "min_excursion_mad": round(min_exc, 2),
                    "pre_post_mad": round(pp_mad, 2),
                    "luma_excursion": round(dy_exc, 2),
                },
                "summary": (
                    f"STROBE_FLICKER (transient pop) at t={frames[pk]['t']:.2f}s ({dur_ms:.0f}ms): "
                    f"triad MAD={min_exc:.1f} vs pre-post={pp_mad:.1f}, dY={dy_exc:.1f}"
                ),
            })
            i = post + 1
            continue
        i += 1

    # ------------------------------------------------------------------
    # 5. TONE_COLOR_SNAP (HDR <-> Rec.709 / gamma / LUT step on SAME scene)
    # ------------------------------------------------------------------
    step_hold = max(3, int(round(fps * 0.08)))
    last_snap_frame = -100
    for i in range(step_hold, n - step_hold - 2):
        if i - last_snap_frame < max(8, int(round(fps * 0.35))):
            continue
        if i in covered_flash_frames or i in strobe_covered:
            continue
        pre = i - 2
        post = i + 2
        if any(idx_ in covered_flash_frames for idx_ in range(pre, post + 1)):
            continue

        pre_stable = thumb_mad(frames[max(0, pre - 2)]["thumb"], frames[pre]["thumb"]) <= 6.0
        post_stable = thumb_mad(frames[post]["thumb"], frames[min(n - 1, post + 2)]["thumb"]) <= 6.0
        if not (pre_stable and post_stable):
            continue

        corr = thumb_corr(frames[pre]["thumb"], frames[post]["thumb"])
        if corr < 0.87:
            continue

        f_pre, f_post = frames[pre], frames[post]
        if max(f_pre["mean_y"], f_post["mean_y"]) < 20.0:
            continue

        dy = f_post["mean_y"] - f_pre["mean_y"]
        dp95 = f_post["p95_y"] - f_pre["p95_y"]
        dchr = f_post["chroma_sat"] - f_pre["chroma_sat"]

        tile_dy = [f_post["tile_means"][k] - f_pre["tile_means"][k] for k in range(9)]
        tile_dp95 = [f_post["tile_p95s"][k] - f_pre["tile_p95s"][k] for k in range(9)]
        pos_y = sum(1 for d in tile_dy if d >= 5.5)
        neg_y = sum(1 for d in tile_dy if d <= -5.5)
        pos_p95 = sum(1 for d in tile_dp95 if d >= 10.0)
        neg_p95 = sum(1 for d in tile_dp95 if d <= -10.0)
        coherent_y = max(pos_y, neg_y) >= 5
        coherent_p95 = max(pos_p95, neg_p95) >= 5

        luma_snap = abs(dy) >= 10.5 and coherent_y
        highlight_snap = abs(dp95) >= 18.0 and (coherent_p95 or coherent_y)
        chroma_snap = abs(dchr) >= 6.5 and corr >= 0.90 and (abs(dy) >= 4.0 or abs(dp95) >= 8.0 or abs(dchr) >= 9.0)

        if luma_snap or highlight_snap or chroma_snap:
            hold_end = min(n - 1, post + step_hold)
            still_shifted = (
                abs(frames[hold_end]["mean_y"] - f_pre["mean_y"]) >= abs(dy) * 0.60
                if luma_snap
                else (
                    abs(frames[hold_end]["p95_y"] - f_pre["p95_y"]) >= abs(dp95) * 0.60
                    if highlight_snap
                    else abs(frames[hold_end]["chroma_sat"] - f_pre["chroma_sat"]) >= abs(dchr) * 0.60
                )
            )
            if not still_shifted:
                continue
            last_snap_frame = i
            raw_events.append({
                "type": "TONE_COLOR_SNAP",
                "severity": round(86.0 + min(10.0, (abs(dy) + abs(dp95) * 0.5 + abs(dchr)) / 5.0), 2),
                "start_frame": i - 1,
                "peak_frame": post,
                "end_frame": post,
                "pre_frame": pre,
                "post_frame": min(n - 1, post + 2),
                "start_sec": round(frames[i]["t"], 3),
                "peak_sec": round(f_post["t"], 3),
                "duration_ms": round(_span_duration_ms(frames, pre, post, fps), 1),
                "metrics": {
                    "structural_corr": round(corr, 4),
                    "delta_mean_y": round(dy, 2),
                    "delta_p95_y": round(dp95, 2),
                    "delta_chroma_sat": round(dchr, 2),
                    "coherent_tiles_y": max(pos_y, neg_y),
                },
                "summary": (
                    f"TONE_COLOR_SNAP at t={frames[i]['t']:.2f}s (corr={corr:.3f}, same scene): "
                    f"dMeanY={dy:+.1f}, dP95={dp95:+.1f}, dChroma={dchr:+.1f}"
                ),
            })

    # Mode B: Transient Triad Tone-Color Pop (16..240 ms)
    max_tone_pop_span = max(3, int(round(fps * 0.24)))
    t_idx = 2
    while t_idx < n - 3:
        if t_idx in covered_flash_frames or t_idx in strobe_covered:
            t_idx += 1
            continue
        best_tone_pop = None
        for span in range(1, max_tone_pop_span + 1):
            pre = t_idx - 1
            post = t_idx + span
            if post >= n or (frames[post]["t"] - frames[t_idx]["t"]) > 0.28:
                break
            if thumb_mad(frames[pre]["thumb"], frames[post]["thumb"]) > 6.5:
                continue
            corr_pp = thumb_corr(frames[pre]["thumb"], frames[post]["thumb"])
            if corr_pp < 0.90:
                continue
            f_pre, f_post = frames[pre], frames[post]
            if max(f_pre["mean_y"], f_post["mean_y"]) < 20.0:
                continue
            for pk in range(t_idx, post):
                if pk in covered_flash_frames or pk in strobe_covered:
                    continue
                corr_pk = thumb_corr(f_pre["thumb"], frames[pk]["thumb"])
                if corr_pk < 0.85:
                    continue
                dy_pre = frames[pk]["mean_y"] - f_pre["mean_y"]
                dy_post = frames[pk]["mean_y"] - f_post["mean_y"]
                dp95_pre = frames[pk]["p95_y"] - f_pre["p95_y"]
                dp95_post = frames[pk]["p95_y"] - f_post["p95_y"]
                dchr_pre = frames[pk]["chroma_sat"] - f_pre["chroma_sat"]
                dchr_post = frames[pk]["chroma_sat"] - f_post["chroma_sat"]
                same_dir_y = (dy_pre * dy_post > 0) and min(abs(dy_pre), abs(dy_post)) >= 7.5
                same_dir_p95 = (dp95_pre * dp95_post > 0) and min(abs(dp95_pre), abs(dp95_post)) >= 16.0
                same_dir_chr = (dchr_pre * dchr_post > 0) and min(abs(dchr_pre), abs(dchr_post)) >= 6.0
                if not (same_dir_y or same_dir_p95 or same_dir_chr):
                    continue
                tile_dy = [frames[pk]["tile_means"][k] - f_pre["tile_means"][k] for k in range(9)]
                tile_dp95 = [frames[pk]["tile_p95s"][k] - f_pre["tile_p95s"][k] for k in range(9)]
                coh_y = max(sum(1 for d in tile_dy if d >= 4.5), sum(1 for d in tile_dy if d <= -4.5)) >= 5
                coh_p95 = max(sum(1 for d in tile_dp95 if d >= 9.0), sum(1 for d in tile_dp95 if d <= -9.0)) >= 5
                if (same_dir_y and coh_y) or (same_dir_p95 and (coh_p95 or coh_y)) or (same_dir_chr and corr_pk >= 0.90):
                    score = abs(dy_pre) + abs(dp95_pre) * 0.5 + abs(dchr_pre)
                    if best_tone_pop is None or score > best_tone_pop[0]:
                        best_tone_pop = (score, pre, pk, post, corr_pk, dy_pre, dp95_pre, dchr_pre)
        if best_tone_pop is not None:
            _, pre, pk, post, corr_pk, dy_pre, dp95_pre, dchr_pre = best_tone_pop
            dur_ms = _span_duration_ms(frames, t_idx, post - 1, fps)
            for cf in range(t_idx, post):
                strobe_covered.add(cf)
            raw_events.append({
                "type": "TONE_COLOR_SNAP",
                "severity": round(87.0 + min(10.0, (abs(dy_pre) + abs(dp95_pre) * 0.5) / 5.0), 2),
                "start_frame": t_idx,
                "peak_frame": pk,
                "end_frame": post - 1,
                "pre_frame": pre,
                "post_frame": post,
                "start_sec": round(frames[t_idx]["t"], 3),
                "peak_sec": round(frames[pk]["t"], 3),
                "duration_ms": round(dur_ms, 1),
                "metrics": {
                    "mode": "transient_tone_pop",
                    "structural_corr": round(corr_pk, 4),
                    "delta_mean_y": round(dy_pre, 2),
                    "delta_p95_y": round(dp95_pre, 2),
                    "delta_chroma_sat": round(dchr_pre, 2),
                },
                "summary": (
                    f"TONE_COLOR_SNAP (transient {dur_ms:.0f}ms HDR/SDR pop) at t={frames[pk]['t']:.2f}s "
                    f"(corr={corr_pk:.3f}): dMeanY={dy_pre:+.1f}, dP95={dp95_pre:+.1f}, dChroma={dchr_pre:+.1f}"
                ),
            })
            t_idx = post + 1
            continue
        t_idx += 1

    # ------------------------------------------------------------------
    # 6. GREEN_CORRUPTION_FRAME (YUV (0,0,0) / hardware decoder zero-fill green)
    # ------------------------------------------------------------------
    i = 0
    while i < n:
        if green_sizes[i] < 22:  # >= 15.3% contiguous frame area
            i += 1
            continue
        a = i
        while i < n and green_sizes[i] >= 22:
            i += 1
        b = i - 1
        max_cells = max(green_sizes[j] for j in range(a, b + 1))
        # Avoid flagging a persistent green UI element unless it floods >= 85% of the entire screen
        if a == 0 and b == n - 1 and max_cells < int(CELL_COUNT * 0.85):
            continue
        dur_ms = _span_duration_ms(frames, a, b, fps)
        mid = (a + b) // 2
        area_pct = round((max_cells / float(CELL_COUNT)) * 100.0, 1)
        hold_spans.append((a, b))
        for idx_f in range(a, b + 1):
            covered_flash_frames.add(idx_f)
        raw_events.append({
            "type": "GREEN_CORRUPTION_FRAME",
            "severity": 97.0,
            "start_frame": a,
            "peak_frame": mid,
            "end_frame": b,
            "pre_frame": max(0, a - 1),
            "post_frame": min(n - 1, b + 1),
            "start_sec": round(frames[a]["t"], 3),
            "peak_sec": round(frames[mid]["t"], 3),
            "duration_ms": round(dur_ms, 1),
            "metrics": {"cells": max_cells, "area_pct": area_pct, "to_end": b == n - 1},
            "summary": (
                f"GREEN_CORRUPTION_FRAME at t={frames[a]['t']:.2f}s..{frames[b]['t']:.2f}s "
                f"({dur_ms:.0f}ms, {b - a + 1}f, area={area_pct:.1f}%)"
            ),
        })

    # ------------------------------------------------------------------
    # 7. MAGENTA_CHECKERBOARD (missing GPU texture magenta fill or alternating checkerboard)
    # ------------------------------------------------------------------
    i = 0
    while i < n:
        if mag_sizes[i] == 0:
            i += 1
            continue
        a = i
        while i < n and mag_sizes[i] > 0:
            i += 1
        b = i - 1
        max_cells = max(mag_sizes[j] for j in range(a, b + 1))
        if a == 0 and b == n - 1 and max_cells < int(CELL_COUNT * 0.50):
            continue
        dur_ms = _span_duration_ms(frames, a, b, fps)
        mid = (a + b) // 2
        area_pct = round((max_cells / float(CELL_COUNT)) * 100.0, 1)
        mode_lbl = mag_modes[mid] or "magenta"
        hold_spans.append((a, b))
        for idx_f in range(a, b + 1):
            covered_flash_frames.add(idx_f)
        raw_events.append({
            "type": "MAGENTA_CHECKERBOARD",
            "severity": 96.0,
            "start_frame": a,
            "peak_frame": mid,
            "end_frame": b,
            "pre_frame": max(0, a - 1),
            "post_frame": min(n - 1, b + 1),
            "start_sec": round(frames[a]["t"], 3),
            "peak_sec": round(frames[mid]["t"], 3),
            "duration_ms": round(dur_ms, 1),
            "metrics": {"mode": mode_lbl, "cells": max_cells, "area_pct": area_pct, "to_end": b == n - 1},
            "summary": (
                f"MAGENTA_CHECKERBOARD ({mode_lbl}) at t={frames[a]['t']:.2f}s..{frames[b]['t']:.2f}s "
                f"({dur_ms:.0f}ms, {b - a + 1}f, area={area_pct:.1f}%)"
            ),
        })

    # ------------------------------------------------------------------
    # 8. NAN_SHADER_EXPLOSION (localized flat saturated extreme-channel block onset)
    # ------------------------------------------------------------------
    nan_sizes: List[int] = []
    for i in range(n):
        if i == 0 or i in covered_flash_frames or green_sizes[i] >= 22 or mag_sizes[i] > 0:
            nan_sizes.append(0)
            continue
        f = frames[i]
        prev = frames[i - 1]
        n_mask = [False] * CELL_COUNT
        for c in range(CELL_COUNT):
            r, g, b_ch = f["cell_rgb"][c]
            # Clamped pure-channel NaN/Inf explosion block (cyan/yellow/red/blue extreme saturation, flat std;
            # calibrated for real H.264 4:2:0 chroma quantization where R=0 lifts to ~20-25)
            extreme_sat = (max(r, g, b_ch) >= 235.0 and min(r, g, b_ch) <= 28.0 and (max(r, g, b_ch) - min(r, g, b_ch)) >= 205.0)
            if extreme_sat and f["cell_stds"][c] <= 4.0:
                # Must be absent in frame 0 (sudden onset)
                r0, g0, b0 = frames[0]["cell_rgb"][c]
                was_extreme0 = (max(r0, g0, b0) >= 235.0 and min(r0, g0, b0) <= 30.0)
                if not was_extreme0:
                    n_mask[c] = True
        sz = _largest_component(n_mask)[0]
        # Localized 2..55 cell NaN explosion block (~1.4%..38% of frame)
        nan_sizes.append(sz if 2 <= sz <= 55 else 0)

    i = 1
    while i < n:
        if nan_sizes[i] == 0:
            i += 1
            continue
        a = i
        while i < n and nan_sizes[i] > 0:
            i += 1
        b = i - 1
        dur_ms = _span_duration_ms(frames, a, b, fps)
        mid = (a + b) // 2
        max_cells = max(nan_sizes[j] for j in range(a, b + 1))
        area_pct = round((max_cells / float(CELL_COUNT)) * 100.0, 1)
        raw_events.append({
            "type": "NAN_SHADER_EXPLOSION",
            "severity": 94.0,
            "start_frame": a,
            "peak_frame": mid,
            "end_frame": b,
            "pre_frame": max(0, a - 1),
            "post_frame": min(n - 1, b + 1),
            "start_sec": round(frames[a]["t"], 3),
            "peak_sec": round(frames[mid]["t"], 3),
            "duration_ms": round(dur_ms, 1),
            "metrics": {"cells": max_cells, "area_pct": area_pct},
            "summary": (
                f"NAN_SHADER_EXPLOSION at t={frames[a]['t']:.2f}s..{frames[b]['t']:.2f}s "
                f"({dur_ms:.0f}ms, {b - a + 1}f, {max_cells}/144 cells / {area_pct:.1f}%)"
            ),
        })

    # ------------------------------------------------------------------
    # 9. TEAR_SLICE_DISCONTINUITY (horizontal scanline tear / decoder slice split)
    # ------------------------------------------------------------------
    def _row_mad(ra: bytes, rb: bytes) -> float:
        return sum(abs(x - y) for x, y in zip(ra, rb)) / float(len(ra))

    tear_frames: List[Tuple[int, int, float]] = []
    for i in range(1, n - 1):
        # Never fire tear on flash/blackout/corruption frames or their immediate transition boundaries
        if (
            i in covered_flash_frames
            or (i - 1) in covered_flash_frames
            or (i + 1) in covered_flash_frames
            or i in chroma_corrupt_frames
        ):
            continue
        d_prev_next = thumb_mad(frames[i - 1]["thumb"], frames[i + 1]["thumb"])
        d_cur_prev = thumb_mad(frames[i]["thumb"], frames[i - 1]["thumb"])
        d_cur_next = thumb_mad(frames[i]["thumb"], frames[i + 1]["thumb"])
        if d_prev_next < 5.0 or min(d_cur_prev, d_cur_next) < 3.0:
            continue
        rows_cur = frames[i]["row_samples"]
        rows_pre = frames[i - 1]["row_samples"]
        rows_nxt = frames[i + 1]["row_samples"]
        ep = [_row_mad(rows_cur[r], rows_pre[r]) for r in range(ANALYSIS_H)]
        en = [_row_mad(rows_cur[r], rows_nxt[r]) for r in range(ANALYSIS_H)]

        ps_p = [0.0] * (ANALYSIS_H + 1)
        ps_n = [0.0] * (ANALYSIS_H + 1)
        for r in range(ANALYSIS_H):
            ps_p[r + 1] = ps_p[r] + ep[r]
            ps_n[r + 1] = ps_n[r] + en[r]

        best_split = (-1, 0.0)
        for r in range(8, ANALYSIS_H - 8):
            top_p = ps_p[r] / float(r)
            bot_p = (ps_p[ANALYSIS_H] - ps_p[r]) / float(ANALYSIS_H - r)
            top_n = ps_n[r] / float(r)
            bot_n = (ps_n[ANALYSIS_H] - ps_n[r]) / float(ANALYSIS_H - r)
            jump_p = abs(ep[r] - ep[r - 1])
            jump_n = abs(en[r] - en[r - 1])
            # True horizontal tear: top half closely tracks one neighbor while bottom half closely tracks the other!
            top_prev_bot_next = (
                top_p <= 4.5 and bot_n <= 4.5
                and top_n >= max(10.0, 2.8 * max(1.0, top_p))
                and bot_p >= max(10.0, 2.8 * max(1.0, bot_n))
                and max(jump_p, jump_n) >= 7.0
            )
            top_next_bot_prev = (
                top_n <= 4.5 and bot_p <= 4.5
                and top_p >= max(10.0, 2.8 * max(1.0, top_n))
                and bot_n >= max(10.0, 2.8 * max(1.0, bot_p))
                and max(jump_p, jump_n) >= 7.0
            )
            if top_prev_bot_next or top_next_bot_prev:
                score = max(jump_p, jump_n) + abs(bot_p - top_p) + abs(top_n - bot_n)
                if score > best_split[1]:
                    best_split = (r, score)
        if best_split[0] != -1:
            tear_frames.append((i, best_split[0], best_split[1]))

    # Merge contiguous tear frames into events
    ti_idx = 0
    while ti_idx < len(tear_frames):
        a_f, split_r, best_sc = tear_frames[ti_idx]
        b_f = a_f
        peak_f = a_f
        ti_idx += 1
        while ti_idx < len(tear_frames) and tear_frames[ti_idx][0] <= b_f + 2:
            cf, sr, sc = tear_frames[ti_idx]
            b_f = cf
            if sc > best_sc:
                best_sc, peak_f, split_r = sc, cf, sr
            ti_idx += 1
        dur_ms = _span_duration_ms(frames, a_f, b_f, fps)
        split_pct = round((split_r / float(ANALYSIS_H)) * 100.0, 1)
        raw_events.append({
            "type": "TEAR_SLICE_DISCONTINUITY",
            "severity": 91.0,
            "start_frame": a_f,
            "peak_frame": peak_f,
            "end_frame": b_f,
            "pre_frame": max(0, a_f - 1),
            "post_frame": min(n - 1, b_f + 1),
            "start_sec": round(frames[a_f]["t"], 3),
            "peak_sec": round(frames[peak_f]["t"], 3),
            "duration_ms": round(dur_ms, 1),
            "metrics": {"split_row": split_r, "split_pct_y": split_pct, "discontinuity_score": round(best_sc, 2)},
            "summary": (
                f"TEAR_SLICE_DISCONTINUITY at t={frames[peak_f]['t']:.2f}s (row {split_r}/{ANALYSIS_H}, "
                f"y={split_pct:.0f}%, {b_f - a_f + 1}f / {dur_ms:.0f}ms)"
            ),
        })

    # ------------------------------------------------------------------
    # 10. FREEZE_STALL & CADENCE_STUTTER (--expect-motion, PTS-aware & pulldown-safe)
    # ------------------------------------------------------------------
    def in_hold(f_idx: int) -> bool:
        return any(s <= f_idx <= e for s, e in hold_spans)

    if expect_motion and n >= 10:
        f2f_mad = [0.0] + [thumb_mad(frames[k - 1]["thumb"], frames[k]["thumb"]) for k in range(1, n)]
        strong_moves = sorted(m for m in f2f_mad[1:] if m >= 1.2)
        if strong_moves:
            med_move_mad = strong_moves[len(strong_moves) // 2]
            freeze_step_thresh = min(1.25, max(0.45, 0.14 * med_move_mad))
            move_thresh = max(0.55, freeze_step_thresh)
        else:
            freeze_step_thresh = 0.42
            move_thresh = 0.45
        anchor_thresh = max(1.5, 1.5 * freeze_step_thresh)

        moving_indices = [k for k in range(1, n) if f2f_mad[k] >= move_thresh]
        freeze_spans: List[Tuple[int, int]] = []

        if not moving_indices:
            mid = n // 2
            dur_ms = _span_duration_ms(frames, 0, n - 1, fps)
            freeze_spans.append((0, n - 1))
            raw_events.append({
                "type": "FREEZE_STALL",
                "severity": 90.0,
                "start_frame": 0,
                "peak_frame": mid,
                "end_frame": n - 1,
                "pre_frame": 0,
                "post_frame": n - 1,
                "start_sec": round(frames[0]["t"], 3),
                "peak_sec": round(frames[mid]["t"], 3),
                "duration_ms": round(dur_ms, 1),
                "metrics": {"max_f2f_mad": round(max(f2f_mad), 3), "entire_clip_frozen": True, "to_end": True},
                "summary": f"FREEZE_STALL: entire clip static ({n} frames / {dur_ms / 1000.0:.2f}s) while motion expected",
            })
        else:
            first_move = moving_indices[0]
            last_move = moving_indices[-1]
            min_freeze_frames = max(4, int(round(fps * (max_freeze_ms / 1000.0))))
            k = first_move
            while k <= last_move:
                if f2f_mad[k] >= freeze_step_thresh:
                    k += 1
                    continue
                a = k
                anchor = frames[max(0, a - 1)]["thumb"]
                # Anchor-tracked freeze run tolerates H.264 IDR/B-frame quantization ripples (<1.25 MAD)
                # while refusing slow continuous pans whose drift from anchor exceeds anchor_thresh
                while k <= last_move and f2f_mad[k] < freeze_step_thresh and thumb_mad(anchor, frames[k]["thumb"]) <= anchor_thresh:
                    k += 1
                b = k - 1
                run_len = b - a + 1
                dur_ms = _span_duration_ms(frames, a, b, fps)
                if (dur_ms >= max_freeze_ms - 1.0 or run_len >= min_freeze_frames) and not in_hold(a):
                    mid = (a + b) // 2
                    freeze_spans.append((a, b))
                    raw_events.append({
                        "type": "FREEZE_STALL",
                        "severity": round(75.0 + min(15.0, dur_ms / 100.0), 2),
                        "start_frame": a,
                        "peak_frame": mid,
                        "end_frame": b,
                        "pre_frame": max(0, a - 2),
                        "post_frame": min(n - 1, b + 2),
                        "start_sec": round(frames[a]["t"], 3),
                        "peak_sec": round(frames[mid]["t"], 3),
                        "duration_ms": round(dur_ms, 1),
                        "metrics": {"frozen_frames": run_len, "duration_ms": round(dur_ms, 1)},
                        "summary": f"FREEZE_STALL at t={frames[a]['t']:.2f}s..{frames[b]['t']:.2f}s ({dur_ms:.0f}ms, {run_len} dup frames)",
                    })
                if k == a:
                    k += 1

            # Freeze that never resumes: >= 1.0 s after last moving frame
            a = last_move + 1
            if a < n and not in_hold(a):
                b = n - 1
                dur_ms = _span_duration_ms(frames, a, b, fps)
                if dur_ms >= 1000.0 - 1.0:
                    mid = (a + b) // 2
                    freeze_spans.append((a, b))
                    raw_events.append({
                        "type": "FREEZE_STALL",
                        "severity": 90.0,
                        "start_frame": a,
                        "peak_frame": mid,
                        "end_frame": b,
                        "pre_frame": max(0, a - 2),
                        "post_frame": b,
                        "start_sec": round(frames[a]["t"], 3),
                        "peak_sec": round(frames[mid]["t"], 3),
                        "duration_ms": round(dur_ms, 1),
                        "metrics": {"frozen_frames": b - a + 1, "duration_ms": round(dur_ms, 1), "to_end": True},
                        "summary": (
                            f"FREEZE_STALL at t={frames[a]['t']:.2f}s..{frames[b]['t']:.2f}s "
                            f"({dur_ms:.0f}ms, {b - a + 1} dup frames, to the end of the recording)"
                        ),
                    })

            # Pulldown-safe CADENCE_STUTTER: detects micro-stutter bursts (120ms .. max_freeze_ms)
            # without flagging legitimate 24-in-60 (33ms/50ms) or 30-in-60 (33ms) pulldown cadences!
            change_idx = [idx_m for idx_m in moving_indices if not in_hold(idx_m)]
            if len(change_idx) >= 12:
                gaps: List[Tuple[int, int, float]] = []
                for j_c in range(1, len(change_idx)):
                    prev_i = change_idx[j_c - 1]
                    cur_i = change_idx[j_c]
                    dt_ms = (frames[cur_i]["t"] - frames[prev_i]["t"]) * 1000.0
                    gaps.append((prev_i, cur_i, dt_ms))
                dts_sorted = sorted(g[2] for g in gaps)
                med_dt = dts_sorted[len(dts_sorted) // 2]
                stutter_floor = max(120.0, min(max_freeze_ms - 10.0, max(3.0 * med_dt, 110.0 + med_dt)))
                stutter_hits = [
                    g for g in gaps
                    if stutter_floor <= g[2] < max_freeze_ms - 1.0
                    and not any(s <= g[0] <= e or s <= g[1] <= e or (g[0] <= s and e <= g[1]) for s, e in freeze_spans)
                    and not any(s <= g[0] <= e or s <= g[1] <= e for s, e in hold_spans)
                ]
                severe_hits = [g for g in stutter_hits if g[2] >= 180.0]
                if len(stutter_hits) >= 2 or severe_hits:
                    worst = max(stutter_hits, key=lambda g: g[2])
                    a_s, b_s = stutter_hits[0][0], stutter_hits[-1][1]
                    pk_s = (worst[0] + worst[1]) // 2
                    p95_dt = dts_sorted[int((len(dts_sorted) - 1) * 0.95)]
                    raw_events.append({
                        "type": "CADENCE_STUTTER",
                        "severity": round(78.0 + min(12.0, len(stutter_hits) * 2.0), 2),
                        "start_frame": a_s,
                        "peak_frame": pk_s,
                        "end_frame": b_s,
                        "pre_frame": max(0, worst[0] - 1),
                        "post_frame": min(n - 1, worst[1] + 1),
                        "start_sec": round(frames[a_s]["t"], 3),
                        "peak_sec": round(frames[pk_s]["t"], 3),
                        "duration_ms": round(worst[2], 1),
                        "metrics": {
                            "stutter_count": len(stutter_hits),
                            "max_gap_ms": round(worst[2], 1),
                            "median_cadence_ms": round(med_dt, 1),
                            "p95_cadence_ms": round(p95_dt, 1),
                        },
                        "summary": (
                            f"CADENCE_STUTTER ({len(stutter_hits)} stutter gaps, max={worst[2]:.0f}ms "
                            f"vs median={med_dt:.1f}ms, p95={p95_dt:.1f}ms) around t={frames[pk_s]['t']:.2f}s"
                        ),
                    })

    # Remove redundant 1..2 frame WHITE_FLASH entries strictly nested inside an oscillating STROBE_FLICKER burst
    osc_spans = [
        (e["start_frame"], e["end_frame"])
        for e in raw_events
        if e["type"] == "STROBE_FLICKER" and (e.get("metrics") or {}).get("mode") == "oscillating_burst"
    ]
    if osc_spans:
        raw_events = [
            e for e in raw_events
            if not (
                e["type"] == "WHITE_FLASH"
                and (e["end_frame"] - e["start_frame"] + 1) <= 2
                and any(s <= e["start_frame"] and e["end_frame"] <= end for s, end in osc_spans)
            )
        ]

    raw_events.sort(key=lambda e: (e["start_frame"], -e["severity"]))
    for idx_e, ev in enumerate(raw_events, start=1):
        ev["id"] = f"ANOM-{idx_e:03d}"
    return raw_events


def render_frames_subset(
    video_path: str,
    ffmpeg_path: str,
    fps: float,
    roi: Optional[Tuple[float, float, float, float]],
    frame_indices: List[int],
    temp_dir: str,
    start_sec: Optional[float] = None,
    end_sec: Optional[float] = None,
    panel_w: int = 480,
    panel_h: int = 270,
    *,
    decoder_kind: str = "ffmpeg",
    native_passthrough: bool = False,
) -> Dict[int, str]:
    """Extract exact unique frame indices as PNGs via one single ffmpeg or AVFoundation pass."""
    unique_sorted = sorted(set(i for i in frame_indices if i >= 0))
    if not unique_sorted:
        return {}

    if decoder_kind == "avfoundation-swift":
        cmd: List[str] = [
            ffmpeg_path, "extract", video_path,
            "--frames", ",".join(str(i) for i in unique_sorted),
            "--out-dir", temp_dir,
            "--panel-w", str(panel_w),
            "--panel-h", str(panel_h),
        ]
        if roi:
            cmd.extend(["--roi", f"{roi[0]:.6f},{roi[1]:.6f},{roi[2]:.6f},{roi[3]:.6f}"])
        if start_sec is not None and start_sec > 0:
            cmd.extend(["--start", f"{start_sec:.4f}"])
        if end_sec is not None and end_sec > 0:
            cmd.extend(["--end", f"{end_sec:.4f}"])
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode != 0:
            raise RuntimeError(f"avfoundation frame extract failed: {(res.stderr or res.stdout).strip()}")
    else:
        select_expr = "+".join(f"eq(n\\,{i})" for i in unique_sorted)
        vf_prefix = build_vf_prefix(fps, roi, native_passthrough=native_passthrough)
        vf_parts = [vf_prefix] if vf_prefix else []
        vf_parts.append(
            f"select='{select_expr}',"
            f"scale={panel_w}:{panel_h}:force_original_aspect_ratio=decrease,"
            f"pad={panel_w}:{panel_h}:(ow-iw)/2:(oh-ih)/2:color=#101318"
        )
        vf = ",".join(vf_parts)
        out_pattern = os.path.join(temp_dir, "f_%05d.png")
        cmd = [ffmpeg_path, "-v", "error", "-nostdin"]
        if start_sec is not None and start_sec > 0:
            cmd.extend(["-ss", f"{start_sec:.4f}"])
        cmd.extend(["-i", video_path])
        if end_sec is not None and end_sec > 0:
            if start_sec is not None and start_sec > 0:
                cmd.extend(["-t", f"{max(0.05, end_sec - start_sec):.4f}"])
            else:
                cmd.extend(["-t", f"{end_sec:.4f}"])
        cmd.extend(["-vf", vf, "-vsync", "0", out_pattern])
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode != 0:
            raise RuntimeError(f"ffmpeg frame extract failed: {res.stderr.strip()}")

    mapping: Dict[int, str] = {}
    for seq_i, fidx in enumerate(unique_sorted, start=1):
        p = os.path.join(temp_dir, f"f_{seq_i:05d}.png")
        if os.path.isfile(p):
            mapping[fidx] = p
    return mapping


def render_contact_sheets(
    video_path: str,
    ffmpeg_path: str,
    fps: float,
    roi: Optional[Tuple[float, float, float, float]],
    total_frames: int,
    anomalies: List[Dict[str, Any]],
    out_dir: str,
    start_sec: Optional[float] = None,
    end_sec: Optional[float] = None,
    max_anomaly_rows: int = 8,
    *,
    decoder_kind: str = "ffmpeg",
    native_passthrough: bool = False,
    evidence_dir: Optional[str] = None,
) -> Tuple[Optional[str], Optional[str], Optional[str]]:
    """Build keyframes_contact_sheet.png, anomalies_contact_sheet.png, and optional evidence keyframes + manifest."""
    if total_frames < 2:
        return None, None, None

    kf_fracs = [0.05, 0.23, 0.41, 0.59, 0.77, 0.95]
    kf_indices = [min(total_frames - 1, max(0, int(round(f * (total_frames - 1))))) for f in kf_fracs]

    selected_anoms: List[Dict[str, Any]] = []
    if anomalies:
        ranked = sorted(anomalies, key=lambda e: (-e["severity"], e["start_frame"]))
        for ev in ranked:
            if len(selected_anoms) >= max_anomaly_rows:
                break
            if any(abs(ev["peak_frame"] - s["peak_frame"]) <= 4 and ev.get("scope") == s.get("scope") for s in selected_anoms):
                continue
            selected_anoms.append(ev)
        selected_anoms.sort(key=lambda e: e["start_frame"])

    needed: List[int] = list(kf_indices)
    for ev in selected_anoms:
        needed.extend([ev["pre_frame"], ev["peak_frame"], ev["post_frame"]])

    kf_sheet_path: Optional[str] = None
    anom_sheet_path: Optional[str] = None
    manifest_path: Optional[str] = None

    with tempfile.TemporaryDirectory(prefix="rwqa_sheet_") as tmp:
        fmap = render_frames_subset(
            video_path, ffmpeg_path, fps, roi, needed, tmp,
            start_sec=start_sec, end_sec=end_sec,
            decoder_kind=decoder_kind, native_passthrough=native_passthrough,
        )

        # 1. Keyframes 3x2 sheet
        kf_files = [fmap[i] for i in kf_indices if i in fmap]
        if len(kf_files) == 6:
            kf_sheet_path = os.path.join(out_dir, "keyframes_contact_sheet.png")
            if decoder_kind == "avfoundation-swift":
                subprocess.run(
                    [ffmpeg_path, "sheet", "--mode", "keyframes", "--out", kf_sheet_path, "--inputs", ",".join(kf_files)],
                    check=True, capture_output=True,
                )
            else:
                cmd = [ffmpeg_path, "-y", "-v", "error"]
                for p in kf_files:
                    cmd.extend(["-i", p])
                fc = (
                    "[0:v]drawbox=x=0:y=0:w=iw:h=ih:color=#334155@0.9:t=2,pad=iw+6:ih+6:3:3:color=#0b0e14[k0];"
                    "[1:v]drawbox=x=0:y=0:w=iw:h=ih:color=#334155@0.9:t=2,pad=iw+6:ih+6:3:3:color=#0b0e14[k1];"
                    "[2:v]drawbox=x=0:y=0:w=iw:h=ih:color=#334155@0.9:t=2,pad=iw+6:ih+6:3:3:color=#0b0e14[k2];"
                    "[3:v]drawbox=x=0:y=0:w=iw:h=ih:color=#334155@0.9:t=2,pad=iw+6:ih+6:3:3:color=#0b0e14[k3];"
                    "[4:v]drawbox=x=0:y=0:w=iw:h=ih:color=#334155@0.9:t=2,pad=iw+6:ih+6:3:3:color=#0b0e14[k4];"
                    "[5:v]drawbox=x=0:y=0:w=iw:h=ih:color=#334155@0.9:t=2,pad=iw+6:ih+6:3:3:color=#0b0e14[k5];"
                    "[k0][k1][k2]hstack=inputs=3[r0];"
                    "[k3][k4][k5]hstack=inputs=3[r1];"
                    "[r0][r1]vstack=inputs=2[out]"
                )
                cmd.extend(["-filter_complex", fc, "-map", "[out]", "-frames:v", "1", kf_sheet_path])
                subprocess.run(cmd, check=True, capture_output=True)

        # 2. 3-up Anomalies Sheet: [BLUE=BEFORE | RED=GLITCH | GREEN=AFTER]
        valid_rows = [
            ev for ev in selected_anoms
            if ev["pre_frame"] in fmap and ev["peak_frame"] in fmap and ev["post_frame"] in fmap
        ]
        if valid_rows:
            anom_sheet_path = os.path.join(out_dir, "anomalies_contact_sheet.png")
            if decoder_kind == "avfoundation-swift":
                flat_inputs = []
                for ev in valid_rows:
                    flat_inputs.extend([fmap[ev["pre_frame"]], fmap[ev["peak_frame"]], fmap[ev["post_frame"]]])
                subprocess.run(
                    [ffmpeg_path, "sheet", "--mode", "anomalies", "--out", anom_sheet_path, "--inputs", ",".join(flat_inputs)],
                    check=True, capture_output=True,
                )
            else:
                cmd = [ffmpeg_path, "-y", "-v", "error"]
                filter_parts: List[str] = []
                row_labels: List[str] = []
                in_idx = 0
                for r_idx, ev in enumerate(valid_rows):
                    for col, (fkey, color, thick) in enumerate([
                        ("pre_frame", "#38bdf8@0.9", 3),
                        ("peak_frame", "#ef4444@1.0", 6),
                        ("post_frame", "#22c55e@0.9", 3),
                    ]):
                        cmd.extend(["-i", fmap[ev[fkey]]])
                        filter_parts.append(
                            f"[{in_idx}:v]drawbox=x=0:y=0:w=iw:h=ih:color={color}:t={thick},"
                            f"pad=iw+8:ih+8:4:4:color=#0b0e14[p{r_idx}_{col}]"
                        )
                        in_idx += 1
                    filter_parts.append(f"[p{r_idx}_0][p{r_idx}_1][p{r_idx}_2]hstack=inputs=3[row{r_idx}]")
                    row_labels.append(f"[row{r_idx}]")
                if len(row_labels) == 1:
                    fc = ";".join(filter_parts) + ";[row0]copy[out]"
                else:
                    fc = ";".join(filter_parts) + f";{''.join(row_labels)}vstack=inputs={len(row_labels)}[out]"
                cmd.extend(["-filter_complex", fc, "-map", "[out]", "-frames:v", "1", anom_sheet_path])
                subprocess.run(cmd, check=True, capture_output=True)

        # 3. Export timestamped keyframes + evidence_manifest.json for Evidence Review
        if evidence_dir and (valid_rows or kf_files):
            os.makedirs(evidence_dir, exist_ok=True)
            manifest_items: List[Dict[str, Any]] = []
            for ev in valid_rows:
                eid = ev["id"]
                before_dst = os.path.join(evidence_dir, f"{eid}_before.png")
                glitch_dst = os.path.join(evidence_dir, f"{eid}_glitch.png")
                after_dst = os.path.join(evidence_dir, f"{eid}_after.png")
                shutil.copy2(fmap[ev["pre_frame"]], before_dst)
                shutil.copy2(fmap[ev["peak_frame"]], glitch_dst)
                shutil.copy2(fmap[ev["post_frame"]], after_dst)
                manifest_items.append({
                    "id": eid,
                    "type": ev["type"],
                    "scope": ev.get("scope", "full_frame"),
                    "severity": ev["severity"],
                    "start_sec": ev["start_sec"],
                    "peak_sec": ev["peak_sec"],
                    "duration_ms": ev["duration_ms"],
                    "summary": ev["summary"],
                    "before_png": os.path.abspath(before_dst),
                    "glitch_png": os.path.abspath(glitch_dst),
                    "after_png": os.path.abspath(after_dst),
                })
            manifest_path = os.path.join(evidence_dir, "evidence_manifest.json")
            manifest = {
                "schema_version": 1,
                "video": os.path.abspath(video_path),
                "anomalies_contact_sheet": os.path.abspath(anom_sheet_path) if anom_sheet_path else None,
                "keyframes_contact_sheet": os.path.abspath(kf_sheet_path) if kf_sheet_path else None,
                "items": manifest_items,
            }
            Path(manifest_path).write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    return kf_sheet_path, anom_sheet_path, manifest_path


def write_markdown_report(report: Dict[str, Any], md_path: str) -> None:
    lines = [
        f"# Temporal Video Audit Report — `{report['verdict']}`",
        "",
        f"- **Input:** `{report['video']}`",
        f"- **Status:** `{report.get('status', 'ok')}` · **Decoder:** `{(report.get('decoder') or {}).get('kind', 'ffmpeg')}`",
        f"- **Analysis FPS / Frames:** `{report['analysis_fps']} fps` · `{report['total_frames']}` frames (`{report['duration_sec']:.2f}s`)",
        f"- **ROI:** `{report['roi'] or 'full-frame'}` · **Expect Motion:** `{report['expect_motion']}`",
        f"- **Anomalies Detected:** `{report['anomaly_count']}`",
    ]
    if report.get("could_not_run_reason"):
        lines.append(f"- **Could Not Run Reason:** {report['could_not_run_reason']}")
    lines.extend([
        "",
        "## Detector Counts",
        "",
        "| Detector | Count |",
        "| :--- | ---: |",
    ])
    for k, v in report["counts_by_type"].items():
        lines.append(f"| `{k}` | {v} |")
    lines.append("")
    if report["anomalies"]:
        lines.extend([
            "## Detected Anomalies",
            "",
            "| ID | Type | Scope | Time (s) | Duration (ms) | Pre / Peak / Post Frames | Summary |",
            "| :--- | :--- | :--- | ---: | ---: | :--- | :--- |",
        ])
        for ev in report["anomalies"]:
            lines.append(
                f"| `{ev['id']}` | `{ev['type']}` | `{ev.get('scope', 'full_frame')}` | `{ev['peak_sec']:.3f}` | "
                f"`{ev['duration_ms']:.0f}` | `{ev['pre_frame']} / {ev['peak_frame']} / {ev['post_frame']}` | {ev['summary']} |"
            )
        lines.append("")
        if report.get("anomalies_contact_sheet"):
            lines.append(
                f"**3-Up Anomaly Contact Sheet** (`Blue = BEFORE`, `Red = GLITCH`, `Green = AFTER`): "
                f"`{report['anomalies_contact_sheet']}`"
            )
    elif report.get("status") == "could_not_run":
        lines.append(f"Audit could not run reliably: {report.get('could_not_run_reason')}")
    else:
        lines.append("Zero temporal anomalies detected across analyzed frames (within compositor capture limits).")
    if report.get("keyframes_contact_sheet"):
        lines.append(f"\n**Keyframes Summary Sheet:** `{report['keyframes_contact_sheet']}`")
    Path(md_path).write_text("\n".join(lines) + "\n", encoding="utf-8")


ALL_ANOMALY_TYPES = [
    "BLACK_FLASH",
    "TILE_SCISSOR_GLITCH",
    "STROBE_FLICKER",
    "VIEWPORT_DRAG_BLACKOUT",
    "TONE_COLOR_SNAP",
    "FREEZE_STALL",
    "BLACK_HOLD",
    "WHITE_FLASH",
    "WHITE_HOLD",
    "GREEN_CORRUPTION_FRAME",
    "MAGENTA_CHECKERBOARD",
    "NAN_SHADER_EXPLOSION",
    "TEAR_SLICE_DISCONTINUITY",
    "CADENCE_STUTTER",
    "AUDIO_DROPOUT_GLITCH",
]


def _merge_dual_pass_anomalies(
    roi_anoms: List[Dict[str, Any]],
    full_anoms: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Merge Dual-Pass ROI + Full-Display anomalies without double-counting the same timestamp/type."""
    merged: List[Dict[str, Any]] = []
    for ev in roi_anoms:
        e = dict(ev)
        e["scope"] = "roi"
        merged.append(e)
    for ev in full_anoms:
        dup = any(
            m["type"] == ev["type"] and abs(m["peak_sec"] - ev["peak_sec"]) <= 0.25
            for m in merged
        )
        if not dup:
            e = dict(ev)
            e["scope"] = "full_frame"
            merged.append(e)
    merged.sort(key=lambda e: (e["start_sec"], -e["severity"]))
    for idx_e, ev in enumerate(merged, start=1):
        ev["id"] = f"ANOM-{idx_e:03d}"
    return merged


def audit_video(
    video_path: str,
    out_dir: str,
    ffmpeg_path: str,
    ffprobe_path: Optional[str],
    fps_override: Optional[float] = None,
    roi: Optional[Tuple[float, float, float, float]] = None,
    expect_motion: bool = False,
    max_freeze_ms: float = 400.0,
    start_sec: Optional[float] = None,
    end_sec: Optional[float] = None,
    max_sheet_rows: int = 8,
    *,
    decoder: Optional[Dict[str, Any]] = None,
    evidence_dir: Optional[str] = None,
) -> Dict[str, Any]:
    os.makedirs(out_dir, exist_ok=True)
    dec = decoder or {
        "kind": "ffmpeg",
        "path": ffmpeg_path,
        "ffprobe": ffprobe_path,
        "version": "unknown",
        "has_zscale": False,
    }
    decoder_kind = dec["kind"]
    meta = probe_video(video_path, ffprobe_path, ffmpeg_path, decoder_kind=decoder_kind)

    # Color range calibration for FFmpeg when container range is untagged/unknown
    eff_color_range = meta.get("color_range") or "unknown"
    if decoder_kind == "ffmpeg" and eff_color_range in ("unknown", ""):
        eff_color_range = _calibrate_ffmpeg_color_range(video_path, ffmpeg_path)
        meta["calibrated_color_range"] = eff_color_range

    # Native PTS passthrough preserves 100% of VFR bursts without avg_frame_rate starvation (Fix B1)
    native_passthrough = (decoder_kind == "avfoundation-swift") or (fps_override is None)
    pts_times: Optional[List[float]] = None
    if decoder_kind == "ffmpeg" and native_passthrough and ffprobe_path:
        pts_times = _probe_pts_with_ffprobe(video_path, ffprobe_path, start_sec=start_sec, end_sec=end_sec)
        if not pts_times:
            pts_times = None

    source_fps = float(meta.get("source_fps") or 30.0)
    fps = fps_override if fps_override else min(120.0, max(15.0, source_fps))

    # Pass 1: Primary analysis (ROI if given, else full-frame)
    primary_frames = extract_frame_metrics(
        video_path=video_path,
        ffmpeg_path=ffmpeg_path,
        fps=fps,
        roi=roi,
        start_sec=start_sec,
        end_sec=end_sec,
        decoder_kind=decoder_kind,
        native_passthrough=native_passthrough,
        pts_times=pts_times,
        color_range=eff_color_range,
        is_hdr=bool(meta.get("is_hdr")),
        has_zscale=bool(dec.get("has_zscale")),
    )

    # Compute true effective duration and FPS from native PTS timestamps
    total_frames = len(primary_frames)
    if total_frames >= 2:
        t0 = primary_frames[0]["t"]
        t1 = primary_frames[-1]["t"]
        tail_dt = primary_frames[-1].get("dt_ms", 1000.0 / max(1.0, fps)) / 1000.0
        duration_sec = max(0.0, (t1 - t0) + tail_dt)
        dts = sorted(f["dt_ms"] for f in primary_frames[1:] if f.get("dt_ms", 0) > 0.1)
        p10_dt = dts[int((len(dts) - 1) * 0.10)] if dts else (1000.0 / max(1.0, fps))
        active_fps = min(120.0, 1000.0 / max(0.5, p10_dt))
        avg_fps = total_frames / max(0.001, duration_sec)
        effective_fps = fps_override if fps_override else (active_fps if meta.get("is_vfr") else avg_fps)
    else:
        duration_sec = 0.0
        active_fps = 0.0
        avg_fps = 0.0
        effective_fps = 0.0

    # Capture-health gate: never silently PASS a clip that is too short or critically degraded
    could_not_run_reason: Optional[str] = None
    if total_frames < MIN_USABLE_FRAMES:
        could_not_run_reason = f"recording has only {total_frames} decoded frames (minimum {MIN_USABLE_FRAMES})"
    elif duration_sec < MIN_USABLE_DURATION_SEC:
        could_not_run_reason = f"recording duration {duration_sec:.3f}s is below minimum {MIN_USABLE_DURATION_SEC}s"
    elif effective_fps < MIN_USABLE_FPS:
        could_not_run_reason = f"effective capture rate {effective_fps:.2f} fps is below minimum {MIN_USABLE_FPS} fps"

    if could_not_run_reason is not None:
        report: Dict[str, Any] = {
            "schema_version": 2,
            "status": "could_not_run",
            "could_not_run_reason": could_not_run_reason,
            "verdict": "COULD_NOT_RUN",
            "video": os.path.abspath(video_path),
            "decoder": {k: dec[k] for k in ("kind", "path", "version", "has_zscale") if k in dec},
            "source_meta": meta,
            "analysis_fps": round(effective_fps, 3),
            "avg_fps": round(avg_fps, 3),
            "active_fps": round(active_fps, 3),
            "roi": list(roi) if roi else None,
            "expect_motion": expect_motion,
            "total_frames": total_frames,
            "duration_sec": round(duration_sec, 3),
            "anomaly_count": 0,
            "counts_by_type": {t: 0 for t in ALL_ANOMALY_TYPES},
            "anomalies": [],
            "keyframes_contact_sheet": None,
            "anomalies_contact_sheet": None,
            "evidence_manifest": None,
        }
        Path(os.path.join(out_dir, "audit.json")).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        write_markdown_report(report, os.path.join(out_dir, "audit.md"))
        return report

    primary_anoms = detect_anomalies(
        frames=primary_frames,
        fps=effective_fps,
        expect_motion=expect_motion,
        max_freeze_ms=max_freeze_ms,
    )

    passes_info: Dict[str, Any] = {}
    if roi is not None:
        # Dual-Pass ROI: also audit the full display/window so full-screen flashes or chrome glitches aren't missed
        full_frames = extract_frame_metrics(
            video_path=video_path,
            ffmpeg_path=ffmpeg_path,
            fps=fps,
            roi=None,
            start_sec=start_sec,
            end_sec=end_sec,
            decoder_kind=decoder_kind,
            native_passthrough=native_passthrough,
            pts_times=pts_times,
            color_range=eff_color_range,
            is_hdr=bool(meta.get("is_hdr")),
            has_zscale=bool(dec.get("has_zscale")),
        )
        full_anoms = detect_anomalies(
            frames=full_frames,
            fps=effective_fps,
            expect_motion=expect_motion,
            max_freeze_ms=max_freeze_ms,
        )
        anomalies = _merge_dual_pass_anomalies(primary_anoms, full_anoms)
        passes_info = {
            "roi_anomaly_count": len(primary_anoms),
            "full_frame_anomaly_count": len(full_anoms),
        }
    else:
        for ev in primary_anoms:
            ev["scope"] = "full_frame"
        anomalies = primary_anoms
        passes_info = {"full_frame_anomaly_count": len(primary_anoms)}

    # Optional audio dropout detection when audio track is present
    if meta.get("has_audio"):
        audio_drops = detect_audio_dropouts(video_path, dec, start_sec=start_sec, end_sec=end_sec)
        for d in audio_drops:
            st_s = float(d["start_sec"])
            en_s = float(d["end_sec"])
            pk_s = (st_s + en_s) * 0.5
            # Map timestamp to nearest video frame index
            sf = min(range(total_frames), key=lambda idx_: abs(primary_frames[idx_]["t"] - st_s))
            ef = min(range(total_frames), key=lambda idx_: abs(primary_frames[idx_]["t"] - en_s))
            pf = (sf + ef) // 2
            anomalies.append({
                "id": "",
                "type": "AUDIO_DROPOUT_GLITCH",
                "scope": "audio",
                "severity": 86.0,
                "start_frame": sf,
                "peak_frame": pf,
                "end_frame": ef,
                "pre_frame": max(0, sf - 1),
                "post_frame": min(total_frames - 1, ef + 1),
                "start_sec": round(st_s, 3),
                "peak_sec": round(pk_s, 3),
                "duration_ms": round(float(d["duration_ms"]), 1),
                "metrics": {"min_rms_db": d.get("min_rms_db", -45.0), "end_sec": round(en_s, 3)},
                "summary": (
                    f"AUDIO_DROPOUT_GLITCH at t={st_s:.2f}s..{en_s:.2f}s ({d['duration_ms']:.0f}ms silence dropout, "
                    f"min_rms={d.get('min_rms_db', -45.0):.1f} dBFS)"
                ),
            })
        anomalies.sort(key=lambda e: (e["start_sec"], -e["severity"]))
        for idx_e, ev in enumerate(anomalies, start=1):
            ev["id"] = f"ANOM-{idx_e:03d}"

    ev_dir = evidence_dir or (os.path.join(out_dir, "evidence") if anomalies else None)
    kf_sheet, anom_sheet, ev_manifest = render_contact_sheets(
        video_path=video_path,
        ffmpeg_path=ffmpeg_path,
        fps=fps,
        roi=roi,
        total_frames=total_frames,
        anomalies=anomalies,
        out_dir=out_dir,
        start_sec=start_sec,
        end_sec=end_sec,
        max_anomaly_rows=max_sheet_rows,
        decoder_kind=decoder_kind,
        native_passthrough=native_passthrough,
        evidence_dir=ev_dir,
    )

    counts_by_type = {t: sum(1 for e in anomalies if e["type"] == t) for t in ALL_ANOMALY_TYPES}
    mean_y_vals = [f["mean_y"] for f in primary_frames] or [0.0]

    report = {
        "schema_version": 2,
        "status": "ok",
        "video": os.path.abspath(video_path),
        "decoder": {k: dec[k] for k in ("kind", "path", "version", "has_zscale") if k in dec},
        "source_meta": meta,
        "analysis_fps": round(effective_fps, 3),
        "avg_fps": round(avg_fps, 3),
        "active_fps": round(active_fps, 3),
        "roi": list(roi) if roi else None,
        "passes": passes_info,
        "expect_motion": expect_motion,
        "total_frames": total_frames,
        "duration_sec": round(duration_sec, 3),
        "luma_summary": {
            "min_mean_y": round(min(mean_y_vals), 2),
            "median_mean_y": round(sorted(mean_y_vals)[len(mean_y_vals) // 2], 2),
            "max_mean_y": round(max(mean_y_vals), 2),
        },
        "verdict": "PASS" if len(anomalies) == 0 else "FAIL",
        "anomaly_count": len(anomalies),
        "counts_by_type": counts_by_type,
        "anomalies": anomalies,
        "keyframes_contact_sheet": os.path.abspath(kf_sheet) if kf_sheet else None,
        "anomalies_contact_sheet": os.path.abspath(anom_sheet) if anom_sheet else None,
        "evidence_dir": os.path.abspath(ev_dir) if ev_dir and os.path.isdir(ev_dir) else None,
        "evidence_manifest": os.path.abspath(ev_manifest) if ev_manifest else None,
    }

    json_path = os.path.join(out_dir, "audit.json")
    md_path = os.path.join(out_dir, "audit.md")
    Path(json_path).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    write_markdown_report(report, md_path)
    return report


def run_self_test(decoder: Dict[str, Any]) -> int:
    """Synthesize clean + injected-glitch real compressed videos and verify 100% precision & recall."""
    print(f"[self-test] Using decoder: {decoder['kind']} ({decoder['path']})")
    with tempfile.TemporaryDirectory(prefix="rwqa_selftest_") as tmp:
        if decoder["kind"] == "avfoundation-swift":
            synth_bin = ensure_macos_avf_tool("macos-avf-synth.swift", "mqa-avf-synth")

            def gen_avf(name: str, segments: List[Dict[str, Any]], audio: Optional[Dict[str, Any]] = None) -> str:
                spec_p = os.path.join(tmp, f"{name}.json")
                out_p = os.path.join(tmp, f"{name}.mov")
                spec: Dict[str, Any] = {"width": 320, "height": 180, "fps": 60, "segments": segments}
                if audio:
                    spec["audio"] = audio
                Path(spec_p).write_text(json.dumps(spec), encoding="utf-8")
                subprocess.run([synth_bin, "--spec", spec_p, "--out", out_p], check=True, capture_output=True)
                return out_p

            avf_cases = [
                ("clean_moving", [{"kind": "moving", "frames": 120}], None, True, set(), True),
                ("escape_white_then_black", [{"kind": "moving", "frames": 60}, {"kind": "white", "frames": 8}, {"kind": "black", "frames": 90}], None, True, {"WHITE_FLASH", "BLACK_HOLD"}, False),
                ("green_corruption", [{"kind": "moving", "frames": 60}, {"kind": "green", "frames": 15}, {"kind": "moving", "frames": 60}], None, False, {"GREEN_CORRUPTION_FRAME"}, False),
                ("magenta_checkerboard", [{"kind": "moving", "frames": 60}, {"kind": "checkerboard", "frames": 15}, {"kind": "moving", "frames": 60}], None, False, {"MAGENTA_CHECKERBOARD"}, False),
                ("freeze_stall", [{"kind": "moving", "frames": 45}, {"kind": "freeze", "frames": 45}, {"kind": "moving", "frames": 45}], None, True, {"FREEZE_STALL"}, False),
                ("audio_dropout", [{"kind": "moving", "frames": 150}], {"tone_hz": 440, "amplitude": 0.35, "dropouts": [{"start_sec": 1.0, "end_sec": 1.35}]}, False, {"AUDIO_DROPOUT_GLITCH"}, False),
            ]
            failures: List[str] = []
            for name, segs, audio, expect_motion, expected_types, expect_pass in avf_cases:
                vid = gen_avf(name, segs, audio)
                out_dir = os.path.join(tmp, f"audit_{name}")
                rep = audit_video(vid, out_dir, decoder["path"], None, expect_motion=expect_motion, decoder=decoder)
                found_types = {e["type"] for e in rep["anomalies"]}
                ok = (rep["verdict"] == "PASS" and rep["anomaly_count"] == 0) if expect_pass else (
                    rep["verdict"] == "FAIL" and expected_types.issubset(found_types)
                )
                print(f"  [{'PASS' if ok else 'FAIL'}] {name:28s} verdict={rep['verdict']:4s} types={sorted(found_types)}")
                if not ok:
                    failures.append(f"{name}: expected pass={expect_pass} types={sorted(expected_types)}, got {rep['verdict']} {sorted(found_types)}")
            if failures:
                print("[self-test] FAILED:", *failures, sep="\n  - ")
                return 1
            print(f"[self-test] ALL {len(avf_cases)} AVFOUNDATION CASES PASSED.")
            return 0

        ffmpeg_path = decoder["path"]
        ffprobe_path = decoder.get("ffprobe")

        def gen(name: str, vf: str, dur: float = 3.0) -> str:
            out = os.path.join(tmp, f"{name}.mp4")
            cmd = [
                ffmpeg_path, "-y", "-v", "error",
                "-f", "lavfi", "-i", f"testsrc2=size=320x180:rate=30:duration={dur}",
                "-vf", vf,
                "-c:v", "mpeg4", "-q:v", "2", "-pix_fmt", "yuv420p",
                out,
            ]
            subprocess.run(cmd, check=True, capture_output=True)
            return out

        cases = [
            ("clean_moving", "format=yuv420p", True, set(), True),
            ("black_flash_2f", "drawbox=x=0:y=0:w=iw:h=ih:color=black@1.0:t=fill:enable='between(n,40,41)'", False, {"BLACK_FLASH"}, False),
            ("tile_scissor_2f", "drawbox=x=0:y=0:w=iw*0.42:h=ih*0.45:color=black@1.0:t=fill:enable='between(n,45,46)'", False, {"TILE_SCISSOR_GLITCH"}, False),
            ("viewport_drag_blackout_600ms", "drawbox=x=iw*0.1:y=ih*0.1:w=iw*0.8:h=ih*0.8:color=black@1.0:t=fill:enable='between(n,35,53)'", False, {"VIEWPORT_DRAG_BLACKOUT"}, False),
            ("strobe_flicker", "lutyuv=y='val*0.50':enable='eq(n,30)+eq(n,32)+eq(n,34)+eq(n,36)+eq(n,38)'", False, {"STROBE_FLICKER"}, False),
            ("tone_color_snap_hdr_to_709", "lutyuv=y='val*0.62':u='128+(val-128)*0.50':v='128+(val-128)*0.50':enable='gte(n,45)'", False, {"TONE_COLOR_SNAP"}, False),
            ("freeze_stall_700ms", "setpts=PTS", True, {"FREEZE_STALL"}, False),
        ]

        failures = []
        for name, vf, expect_motion, expected_types, expect_pass in cases:
            if name == "freeze_stall_700ms":
                vid = os.path.join(tmp, f"{name}.mp4")
                fc = (
                    "[0:v]trim=start_frame=0:end_frame=30,setpts=PTS-STARTPTS[a];"
                    "[0:v]trim=start_frame=30:end_frame=31,loop=loop=23:size=1:start=0,setpts=PTS-STARTPTS[b];"
                    "[0:v]trim=start_frame=31:end_frame=65,setpts=PTS-STARTPTS[c];"
                    "[a][b][c]concat=n=3:v=1:a=0,format=yuv420p[out]"
                )
                subprocess.run(
                    [
                        ffmpeg_path, "-y", "-v", "error",
                        "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=3.0",
                        "-filter_complex", fc, "-map", "[out]",
                        "-c:v", "mpeg4", "-q:v", "2", "-pix_fmt", "yuv420p", vid,
                    ],
                    check=True, capture_output=True,
                )
            else:
                vid = gen(name, vf)
            out_dir = os.path.join(tmp, f"audit_{name}")
            rep = audit_video(
                vid, out_dir, ffmpeg_path, ffprobe_path,
                fps_override=30.0, expect_motion=expect_motion, decoder=decoder,
            )
            found_types = {e["type"] for e in rep["anomalies"]}
            ok = (rep["verdict"] == "PASS" and rep["anomaly_count"] == 0) if expect_pass else (
                rep["verdict"] == "FAIL" and expected_types.issubset(found_types) and bool(rep.get("anomalies_contact_sheet"))
            )
            print(f"  [{'PASS' if ok else 'FAIL'}] {name:30s} verdict={rep['verdict']:4s} anomalies={rep['anomaly_count']} types={sorted(found_types)}")
            if not ok:
                failures.append(f"{name}: expected pass={expect_pass} types={sorted(expected_types)}, got {rep['verdict']} {sorted(found_types)}")

        if failures:
            print("[self-test] FAILED:", *failures, sep="\n  - ")
            return 1
        print("[self-test] ALL 7 SYNTHETIC CASES PASSED (each case found as expected, 0 false positives).")
        return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Zero-dependency frame-by-frame temporal & GPU glitch auditor for real-world QA."
    )
    parser.add_argument("video", nargs="?", help="Path to screen/window recording (.mov, .mp4, .webm)")
    parser.add_argument("--out-dir", help="Directory to write audit.json, audit.md, and contact sheets")
    parser.add_argument("--evidence-dir", default=None, help="Optional directory to export timestamped glitch PNGs & evidence_manifest.json")
    parser.add_argument("--fps", type=float, default=None, help="Optional CFR analysis fps override (default: native PTS passthrough)")
    parser.add_argument("--roi", default=None, help="Crop region x,y,w,h (normalized 0..1 or pixels); triggers Dual-Pass ROI + Full-Display audit")
    parser.add_argument("--start-sec", type=float, default=None, help="Optional trim start in seconds")
    parser.add_argument("--end-sec", type=float, default=None, help="Optional trim end in seconds")
    parser.add_argument("--expect-motion", action="store_true", help="Enable FREEZE_STALL & CADENCE_STUTTER detection during active motion")
    parser.add_argument("--max-freeze-ms", type=float, default=400.0, help="Max duplicate-frame freeze before FREEZE_STALL (default: 400)")
    parser.add_argument("--max-sheet-rows", type=int, default=8, help="Max 3-up rows in anomalies_contact_sheet.png")
    parser.add_argument("--ffmpeg", default=None, help="Path to the ffmpeg to run (used exactly; default: PATH ffmpeg, else macOS AVFoundation)")
    parser.add_argument("--self-test", action="store_true", help="Run built-in synthetic precision/recall verification")
    args = parser.parse_args()

    try:
        dec = resolve_decoder(args.ffmpeg)
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    if args.self_test:
        return run_self_test(dec)

    if not args.video:
        parser.error("video path is required unless --self-test is passed")
    if not os.path.isfile(args.video):
        print(f"ERROR: Video not found: {args.video}", file=sys.stderr)
        return 1

    out_dir = args.out_dir or os.path.join(os.path.dirname(os.path.abspath(args.video)), "temporal_audit")
    try:
        # Probe dimensions first if --roi uses pixel coordinates
        roi = None
        if args.roi:
            raw_parts = [float(p.strip()) for p in args.roi.split(",")]
            if len(raw_parts) == 4 and max(raw_parts) > 1.001:
                m = probe_video(args.video, dec.get("ffprobe"), dec["path"], decoder_kind=dec["kind"])
                roi = parse_roi(args.roi, video_w=int(m.get("width") or 0), video_h=int(m.get("height") or 0))
            else:
                roi = parse_roi(args.roi)

        rep = audit_video(
            video_path=args.video,
            out_dir=out_dir,
            ffmpeg_path=dec["path"],
            ffprobe_path=dec.get("ffprobe"),
            fps_override=args.fps,
            roi=roi,
            expect_motion=args.expect_motion,
            max_freeze_ms=args.max_freeze_ms,
            start_sec=args.start_sec,
            end_sec=args.end_sec,
            max_sheet_rows=args.max_sheet_rows,
            decoder=dec,
            evidence_dir=args.evidence_dir,
        )
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    if rep.get("status") == "could_not_run":
        print(f"ERROR: could_not_run: {rep.get('could_not_run_reason')}", file=sys.stderr)
        return 1

    print(
        f"[temporal-video-audit] {rep['verdict']} | decoder={dec['kind']} | frames={rep['total_frames']} "
        f"@ {rep['analysis_fps']}fps ({rep['duration_sec']:.2f}s) | anomalies={rep['anomaly_count']}"
    )
    for k, v in rep["counts_by_type"].items():
        if v:
            print(f"  - {k}: {v}")
    if rep["anomalies"]:
        print(f"  Contact sheet: {rep['anomalies_contact_sheet']}")
    print(f"  Report JSON  : {os.path.join(out_dir, 'audit.json')}")
    return 0 if rep["verdict"] == "PASS" else 2


if __name__ == "__main__":
    sys.exit(main())
