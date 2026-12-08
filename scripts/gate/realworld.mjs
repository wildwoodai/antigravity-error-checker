import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256File } from './hashing.mjs';

const DESKTOP = ['macos', 'windows'];
/** The six numbers a desktop recording's telemetry.json must give (see readTelemetry). */
export const TELEMETRY_NUMBERS = ['duration_sec', 'total_ticks', 'zero_window_ticks', 'unexpected_modal_ticks', 'display_modeset_count', 'drag_miss_count'];

function parseRoiNums(roi) {
  if (Array.isArray(roi) && roi.length === 4 && roi.every((n) => Number.isFinite(n))) return roi;
  if (typeof roi === 'string') {
    const parts = roi.split(',').map((s) => Number(s.trim()));
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) return parts;
  }
  return null;
}

function roiMatches(actual, expected) {
  const a = parseRoiNums(actual);
  const b = parseRoiNums(expected);
  if (!a || !b) return String(actual) === String(expected);
  return a.every((v, i) => Math.abs(v - b[i]) < 1e-4);
}

function infraNoiseReason(source) {
  if (!source) return null;
  if (source === true) return 'host CPU/GPU contention during capture';
  if (typeof source === 'string' && source.trim() !== '') return source.trim();
  if (typeof source === 'object' && source.degraded) return String(source.reason || 'host CPU/GPU contention during capture');
  return null;
}

/** Every case and clip that must be run: a case's `media` is a list of ids, or `*` (or nothing) for every clip. */
export function requiredCells(realWorld) {
  const cells = [];
  for (const c of realWorld.cases) {
    const ids = c.media === '*' || c.media === undefined ? realWorld.media.map((m) => m.id) : [].concat(c.media);
    for (const m of ids) {
      if (!realWorld.media.find((x) => x.id === m)) throw new Error(`case "${c.id}" names unknown media "${m}"`);
      cells.push({ case: c.id, media: m });
    }
  }
  return cells;
}

/**
 * Run the frame audit on every known-bad and known-good recording. A fixture is audited only when
 * local.json gives its path, the file is there, and it is the file whose sha256 real-world.json gives.
 */
export function checkFixtures(project, runAudit) {
  const out = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mqa-fixtures-'));
  // Each fixture's output folder is named by its position, never by its id: an id is text from a project file.
  let position = -1;
  try {
    for (const [kind, list] of [['bad', project.realWorld.known_bad], ['good', project.realWorld.known_good]]) {
      for (const f of list) {
        position += 1;
        try {
          const given = project.local.fixtures[f.id];
          if (typeof given !== 'string' || given.trim() === '') throw new Error('no path in local.json');
          const video = path.resolve(given);
          if (!fs.existsSync(video) || !fs.statSync(video).isFile()) throw new Error('the file is missing');
          if (!f.sha256) throw new Error('no sha256 in real-world.json, so nothing shows which recording was checked');
          if (sha256File(video) !== f.sha256) throw new Error('the recording is not the file real-world.json names');
          const auditOpts = { motion: !!f.motion, roi: f.roi || null, ffmpeg: project.local.ffmpeg };
          const fps = f.fps ?? project.realWorld.audit?.analysis_fps;
          if (fps !== undefined && fps !== null) auditOpts.fps = fps;
          const a = runAudit(video, path.join(tmp, String(position)), auditOpts);
          out.push({ id: f.id, kind, verdict: a.verdict, types: [...new Set(a.anomalies.map((x) => x.type))], expect_types: f.expect_types || [] });
        } catch (err) {
          out.push({ id: f.id, kind, error: err.message });
        }
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return out;
}

/**
 * Evaluate two-sided detector calibration (`known_bad` TPR + `known_good` TNR).
 * Backward-compatible when only `known_bad` is configured; escalates missing `known_good` to `incomplete_lines`
 * when `realWorld.audit.require_known_good === true` (and always reports `two_sided` + `warnings`).
 */
export function calibrationStatus(project, fixtures) {
  const rw = project?.realWorld || { cases: [], known_bad: [], known_good: [], audit: {} };
  const hasCases = rw.cases.length > 0;
  const hasBad = rw.known_bad.length > 0;
  const hasGood = rw.known_good.length > 0;
  const incomplete_lines = [];
  const warnings = [];
  if (fixtures === null) {
    incomplete_lines.push('Detector check skipped (--skip-fixtures). A release check must run it.');
    return { has_cases: hasCases, has_known_bad: hasBad, has_known_good: hasGood, two_sided: hasBad && hasGood, bad_ok: false, good_ok: false, incomplete_lines, warnings };
  }
  if (hasCases && !hasBad) {
    incomplete_lines.push('No known-bad recordings are listed, so the frame detector has never been shown to catch a real fault in this app.');
  }
  if (hasCases && !hasGood) {
    const msg = 'No known-good recordings are listed, so the frame detector has not been calibrated against false alarms.';
    warnings.push(msg);
    if (rw.audit?.require_known_good === true) incomplete_lines.push(msg);
  }
  let badOk = hasBad;
  let goodOk = hasGood;
  for (const f of fixtures || []) {
    if (f.error) {
      incomplete_lines.push(`Detector check ${f.id}: ${f.error}`);
      if (f.kind === 'bad') badOk = false;
      else goodOk = false;
    } else if (f.kind === 'bad' && f.verdict !== 'FAIL') {
      incomplete_lines.push(`Detector check ${f.id}: a recording of a known fault was not flagged, so the frame detector's passes do not count.`);
      badOk = false;
    } else if (f.kind === 'bad' && (f.expect_types || []).some((t) => !f.types.includes(t))) {
      incomplete_lines.push(`Detector check ${f.id}: flagged, but not as ${f.expect_types.join('/')}.`);
      badOk = false;
    } else if (f.kind === 'good' && f.verdict !== 'PASS') {
      incomplete_lines.push(`Detector check ${f.id}: a known-good recording was flagged (${f.types.join(', ')}), so the frame detector's results do not count.`);
      goodOk = false;
    }
  }
  return {
    has_cases: hasCases,
    has_known_bad: hasBad,
    has_known_good: hasGood,
    two_sided: hasBad && hasGood && badOk && goodOk,
    bad_ok: badOk,
    good_ok: goodOk,
    incomplete_lines,
    warnings,
  };
}

/**
 * Decide one expectation of one run from the tester's result and every checker reading of that run.
 * Returns { fail } or { incomplete } with the line to add, or {} when it is shown.
 */
function decideExpectation(tag, x, checks) {
  const fails = checks.filter((c) => c.result === 'fail');
  if (x.result === 'fail' && fails.length) {
    return { fail: `${tag}: expectation ${x.id} failed — ${x.text} (observed: ${fails.at(-1).observed || 'not stated'})` };
  }
  if (checks.length === 0) return { incomplete: `${tag}: expectation ${x.id} has one reading only — ${x.text}` };
  if (x.result === 'pass' && checks.at(-1).result === 'pass' && fails.length === 0) {
    return x.evidence_exists ? {} : { incomplete: `${tag}: expectation ${x.id} marked pass with no evidence file` };
  }
  return { incomplete: `${tag}: expectation ${x.id}: the readings disagree or could not tell — ${x.text}` };
}

/**
 * Judge every required case and clip from the ledger. `build_id` is the init build;
 * `artifact_path` is what telemetry's app_path must name.
 */
export function evaluateCells(project, entries, { build_id, artifact_path }) {
  const { realWorld } = project;
  const waivers = project.decisions.waivers;
  const waivers_used = [];
  const waived = (run, anomaly, type) => {
    const w = waivers.find((x) => x.build_id === build_id && x.run === run.seq && x.recording === run.data.video_sha256
      && x.anomaly === anomaly && x.type === type);
    if (w && !waivers_used.includes(w)) waivers_used.push(w);
    return !!w;
  };
  const runs = entries.filter((e) => e.type === 'run');
  const readings = entries.filter((e) => e.type === 'run-reading');
  const desktop = DESKTOP.includes(project.profile.platform);
  const audit = realWorld.audit;
  const fail = [];
  const incomplete = [];
  const cells = [];
  const faults = [];

  for (const cell of requiredCells(realWorld)) {
    const kase = realWorld.cases.find((c) => c.id === cell.case);
    const media = realWorld.media.find((m) => m.id === cell.media);
    const mine = runs.filter((r) => r.data.case === cell.case && r.data.media === cell.media);
    const cFail = [];
    const cInc = [];
    // A fault is a failure that is about the app, pushed beside the line that reports it (see issues.mjs).
    // A run's faults count only if the run is tied to this build of this app playing this clip: four lines untie it.
    let runFaults = [];
    let tied = true;
    const fault = (r, f) => runFaults.push({ cell: `${cell.case}::${cell.media}`, run: r.seq, context: r.data.context, ...f });
    if (mine.length < kase.trials) cInc.push(mine.length ? `${mine.length} of ${kase.trials} required runs done` : 'not tested');
    if (!media.sha256) cInc.push(`clip "${media.id}" is not pinned: real-world.json gives no sha256 for it, so a run could have used any file`);

    for (const r of mine) {
      const d = r.data;
      const tag = `run #${r.seq}`;
      runFaults = [];
      tied = true;
      if (d.build_id_at_record !== build_id) { cFail.push(`${tag}: recorded against a different build`); tied = false; }

      const couldNotRun = d.audit?.status === 'could_not_run' || d.audit?.verdict === 'COULD_NOT_RUN';
      if (couldNotRun) {
        cInc.push(`${tag}: frame audit could not run (${d.audit.reason || 'insufficient frames'})`);
      }
      const noise = infraNoiseReason(d.telemetry?.infra_noise) || infraNoiseReason(d.audit?.infra_noise);
      if (noise) {
        cInc.push(`${tag}: inconclusive (INFRA_NOISE) — ${noise}`);
      }

      const open = (d.audit?.anomalies || []).filter((a) => !waived(r, a.id, a.type));
      if (open.length) {
        cFail.push(`${tag}: ${open.length} anomaly(s) — ${open.slice(0, 4).map((a) => `${a.id} ${a.type} @${a.peak_sec}s`).join(', ')}`);
        for (const type of new Set(open.map((a) => a.type))) fault(r, { kind: 'glitch', type });
      }
      const yesNo = (b) => (b ? 'yes' : 'no');
      if (!couldNotRun) {
        if (d.audit.expect_motion !== !!kase.motion) {
          cFail.push(`${tag}: the recording was audited with motion expected ${yesNo(d.audit.expect_motion)}, but the case says ${yesNo(kase.motion)}`);
        }
        if (typeof kase.roi === 'string' && kase.roi.trim() !== '' && !roiMatches(d.audit.roi, kase.roi)) {
          cFail.push(`${tag}: the recording was audited with ROI ${d.audit.roi ?? 'none'}, but the case requires ${kase.roi}`);
        }
        if (!noise && (d.audit.analysis_fps || 0) < audit.min_fps) cFail.push(`${tag}: analysed at ${d.audit.analysis_fps} fps, below ${audit.min_fps}`);
        if ((d.audit.duration_sec || 0) < kase.min_duration_sec) cFail.push(`${tag}: ${d.audit.duration_sec}s recorded, case needs ${kase.min_duration_sec}s`);
      }

      if (desktop) {
        const t = d.telemetry;
        if (!t) { cFail.push(`${tag}: no telemetry.json, so window, modal, display and gesture checks did not run`); tied = false; }
        else {
          if (t.app_path !== artifact_path) { cFail.push(`${tag}: launched ${t.app_path || 'an unknown app'}, not the profile's artifact`); tied = false; }
          if (!d.media_path || t.open_file !== d.media_path) { cFail.push(`${tag}: opened ${t.open_file || 'no file'}, not clip "${cell.media}"`); tied = false; }
          if (audit.capture_mode && t.capture_mode !== audit.capture_mode) cFail.push(`${tag}: capture mode ${t.capture_mode}, real-world.json requires ${audit.capture_mode}`);
          const missing = TELEMETRY_NUMBERS.filter((k) => !Number.isFinite(t[k]));
          if (missing.length) cFail.push(`${tag}: telemetry.json gives no number for ${missing.join(', ')}, so the checks that read them did not run`);
          const sampled = Number.isFinite(t.duration_sec) && Number.isFinite(t.total_ticks);
          if (sampled && (t.duration_sec <= 0 || t.total_ticks <= 0)) {
            cFail.push(`${tag}: telemetry.json shows nothing was sampled (duration_sec ${t.duration_sec}, total_ticks ${t.total_ticks})`);
          } else if (!noise && sampled && t.total_ticks / t.duration_sec < audit.min_sentinel_hz) {
            cFail.push(`${tag}: the recorder looked at the screen ${(t.total_ticks / t.duration_sec).toFixed(1)} times a second, fewer than the ${audit.min_sentinel_hz} that real-world.json asks for, so its window, dialog and display checks cannot be relied on`);
          }
          if (t.zero_window_ticks > 0) {
            cFail.push(`${tag}: app window disappeared (${t.zero_window_ticks} ticks)`);
            fault(r, { kind: 'glitch', type: 'WINDOW_GONE' });
          }
          if (t.unexpected_modal_ticks > 0) {
            cFail.push(`${tag}: unexpected system dialog appeared`);
            fault(r, { kind: 'glitch', type: 'UNEXPECTED_DIALOG' });
          }
          if (t.display_modeset_count > 0 && !waived(r, 'DISPLAY_MODESET', 'DISPLAY_MODESET')) {
            cFail.push(`${tag}: display mode switched ${t.display_modeset_count} time(s)`);
            fault(r, { kind: 'glitch', type: 'DISPLAY_MODESET' });
          }
          if (t.drag_miss_count > 0) {
            cFail.push(`${tag}: ${t.drag_miss_count} drag(s) moved nothing on screen`);
            fault(r, { kind: 'glitch', type: 'DRAG_MISS' });
          }
          const lacking = kase.required_gesture_types.filter((g) => !t.gesture_types.includes(g));
          if (lacking.length) cFail.push(`${tag}: recorder log shows no ${lacking.join(', ')} gesture`);
        }
      }

      const mineReadings = readings.filter((e) => e.data.run === r.seq);
      for (const x of d.results) {
        const checks = mineReadings.map((e) => e.data.results.find((y) => y.id === x.id) || { result: 'untested', observed: '' });
        const decided = decideExpectation(tag, x, checks);
        if (decided.fail) {
          cFail.push(decided.fail);
          fault(r, { kind: 'case', expectation: x.id, text: x.text });
        }
        if (decided.incomplete) cInc.push(decided.incomplete);
      }
      if (tied) faults.push(...runFaults);
    }
    const status = cFail.length ? 'FAILED' : cInc.length ? 'UNTESTED' : 'PASSED';
    cells.push({ ...cell, status, runs: mine.map((r) => r.seq), notes: [...cFail, ...cInc] });
    for (const m of cFail) fail.push(`${cell.case} / ${cell.media} — ${m}`);
    for (const m of cInc) incomplete.push(`${cell.case} / ${cell.media} — ${m}`);
  }
  return { cells, fail, incomplete, waivers_used, faults };
}
