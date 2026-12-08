import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const AUDIT_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'detectors', 'temporal-video-audit.py');

/**
 * The arguments the frame detector is run with. Python runs isolated (-I: the script's folder is not
 * on the import path and PYTHON* variables are ignored) and writes no bytecode (-B).
 */
export function auditArgs(video, outDir, { motion, roi, ffmpeg, fps } = {}) {
  const args = ['-I', '-B', AUDIT_SCRIPT, video, '--out-dir', outDir];
  if (motion) args.push('--expect-motion');
  if (roi) args.push('--roi', roi);
  if (ffmpeg) args.push('--ffmpeg', ffmpeg);
  if (fps !== undefined && fps !== null) args.push('--fps', String(fps));
  return args;
}

/** Start the detector: `python3 <args>`, as spawnSync returns it. */
function spawnDetector(cmd, args) {
  return spawnSync(cmd, args, { encoding: 'utf8' });
}

/**
 * Run the frame detector on one recording, writing its output to `outDir`, and return its summary. `outDir` is
 * removed first, so only an audit.json the detector wrote now is read. Exit 0 counts only with verdict PASS and exit
 * 2 only with verdict FAIL, and audit.json must name this recording; `could_not_run` or anything else is an error,
 * never a verdict.
 */
export function runFrameAudit(video, outDir, opts = {}, spawn = spawnDetector) {
  const couldNot = (why) => new Error(`frame audit could not run on ${video}: ${why}`);
  fs.rmSync(outDir, { recursive: true, force: true });
  const py = process.platform === 'win32' ? 'python' : 'python3';
  const r = spawn(py, auditArgs(video, outDir, opts));
  const said = () => String(r.stderr || r.stdout || '').trim().slice(0, 400);
  if (r.error) throw couldNot(r.error.message);
  if (r.status !== 0 && r.status !== 2) throw couldNot(`the detector exited ${r.status ?? r.signal}: ${said()}`);
  const auditPath = path.join(outDir, 'audit.json');
  if (!fs.existsSync(auditPath)) throw couldNot(`the detector exited ${r.status} and wrote no audit.json: ${said()}`);
  let a;
  try { a = JSON.parse(fs.readFileSync(auditPath, 'utf8')); }
  catch { throw couldNot('audit.json cannot be read'); }
  if (a === null || typeof a !== 'object') throw couldNot('audit.json cannot be read');
  if (a.status === 'could_not_run' || a.verdict === 'COULD_NOT_RUN') {
    throw couldNot(String(a.reason || a.error || 'detector reported could_not_run'));
  }
  const expected = r.status === 0 ? 'PASS' : 'FAIL';
  if (a.verdict !== expected) throw couldNot(`the detector exited ${r.status} but audit.json says ${JSON.stringify(a.verdict)}`);
  if (typeof a.video !== 'string' || path.resolve(a.video) !== path.resolve(video)) throw couldNot('audit.json is for another recording');
  const summary = {
    audit_json: auditPath,
    verdict: a.verdict,
    analysis_fps: a.analysis_fps,
    duration_sec: a.duration_sec,
    expect_motion: !!a.expect_motion,
    roi: a.roi || null,
    anomalies: (a.anomalies || []).map((x) => ({ id: x.id, type: x.type, peak_sec: x.peak_sec })),
    anomalies_contact_sheet: a.anomalies_contact_sheet || null,
  };
  if (a.status !== undefined) summary.status = a.status;
  if (a.decoder !== undefined) summary.decoder = a.decoder;
  if (a.decoder_version !== undefined) summary.decoder_version = a.decoder_version;
  if (a.capture_health !== undefined) summary.capture_health = a.capture_health;
  if (a.infra_noise !== undefined) summary.infra_noise = a.infra_noise;
  if (a.evidence_frames !== undefined) summary.evidence_frames = a.evidence_frames;
  return summary;
}
