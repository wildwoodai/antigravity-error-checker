import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { need, needPositiveInt, only } from './args.mjs';
import { sha256File, hashPath, listFiles } from './hashing.mjs';
import { appendEntry, validateTriageFinding } from './ledger.mjs';
import { QA_DIR, lockedPathsProblems } from './project.mjs';
import { lockedPaths, resolveLock, freeze, workingReader, liveDecisions, verifySkillManifest } from './lock.mjs';
import { SIGNAL_KINDS } from './signals.mjs';
import { judgeRecord, rowStatus } from './verdicts.mjs';
import { computeBuildId, isUrlArtifact, skillHashes } from './build.mjs';
import { openRun, requireInit, loadRunProject, findRun, anomalyOf } from './run-context.mjs';
import { evaluateCells, TELEMETRY_NUMBERS } from './realworld.mjs';

export { validateTriageFinding };

const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFile = (p) => fs.existsSync(p) && fs.statSync(p).isFile();
const hashOrNull = (p) => (isFile(p) ? sha256File(p) : null);

export function cmdInit(flags, deps) {
  only(flags, 'project', 'run', 'draft', 'build-id', 'tool');
  need(flags, 'project', 'run');
  if ('draft' in flags && flags.draft !== true) throw new Error('--draft takes no value');
  if ('tool' in flags) need(flags, 'tool');
  const root = path.resolve(flags.project);
  const runDir = path.resolve(flags.run);
  const ledgerPath = path.join(runDir, 'ledger.jsonl');
  if (fs.existsSync(ledgerPath)) throw new Error(`a ledger already exists: ${ledgerPath}. One ledger per build; start a new run folder.`);

  const manifestPath = path.resolve(SCRIPTS_DIR, '..', 'MANIFEST.sha256');
  const manifestCheck = verifySkillManifest(SCRIPTS_DIR, manifestPath);
  if (!manifestCheck.ok) {
    throw new Error(
      `skill manifest verification failed (${manifestPath}):\n${manifestCheck.problems.map((p) => `  - ${p}`).join('\n')}`
    );
  }

  const profileText = workingReader(root)('profile.json');
  if (profileText === null) throw new Error(`${QA_DIR}/profile.json is missing`);
  let profile;
  try { profile = JSON.parse(profileText); }
  catch (e) { throw new Error(`profile.json is not valid JSON: ${e.message}`); }

  const pathProblems = lockedPathsProblems(profile);
  if (pathProblems.length) throw new Error(`the project files have problems:\n${pathProblems.map((p) => `  - ${p}`).join('\n')}`);
  const paths = lockedPaths(profile);
  const lock = resolveLock(root, deps.git, paths);
  if (lock.draft && !flags.draft) {
    throw new Error(`${lock.draft_reason} Commit them yourself, or pass --draft for a result that does not count.`);
  }
  if (deps.git.insideRepo(root) && deps.git.show(root, 'HEAD', `${QA_DIR}/local.json`) !== null) {
    throw new Error("local.json holds this machine's paths and must not be committed. Remove it from git and add it to .gitignore.");
  }
  const file_hashes = freeze(root, runDir, lock, deps.git);
  const decisions_text = liveDecisions(root, deps.git) ?? null;
  const project = loadRunProject(root, runDir, decisions_text);

  const artifact = project.profile.artifact;
  const isUrl = isUrlArtifact(artifact);
  let build_id;
  let artifactPath = artifact;
  if (isUrl) {
    if (flags['build-id'] === undefined || flags['build-id'] === true) throw new Error('a URL artifact needs --build-id (the deployed commit)');
    need(flags, 'build-id');
    build_id = String(flags['build-id']);
  } else {
    if (flags['build-id'] !== undefined) throw new Error('--build-id is only for a URL artifact; a file or folder is identified by its bytes');
    artifactPath = path.resolve(root, artifact);
    if (!fs.existsSync(artifactPath)) throw new Error(`The app at ${artifact} is missing.`);
    if (fs.statSync(artifactPath).isDirectory() && listFiles(artifactPath).length === 0) throw new Error(`the app at ${artifact} holds no files`);
    build_id = computeBuildId(artifactPath);
  }
  const signature = deps.signatureCheck(project.profile.platform, artifactPath);
  const snapshot = {};
  for (const p of paths) snapshot[p] = hashPath(path.join(root, p));

  appendEntry(ledgerPath, 'init', {
    app: project.profile.app, platform: project.profile.platform, artifact, build_id, signature,
    lock, file_hashes, snapshot, skill_hashes: skillHashes(), decisions_text,
    tool: 'tool' in flags ? String(flags.tool) : 'unknown',
  }, deps.now());
  deps.log(`[mqa] run started for build ${build_id.slice(0, 12)}${lock.draft ? ' (draft: this result does not count)' : ''}`);
  deps.log(`[mqa] ${project.rows.length} row(s) to check. Run "status" to list them.`);
  return 0;
}

function checkObservation(obs, file) {
  const refuse = (what) => { throw new Error(`observation ${file}: ${what}`); };
  if (!isObject(obs)) refuse('must be a JSON object');
  const allowed = ['row', 'input', 'blocked', 'before', 'after', 'signals', 'evidence'];
  for (const key of Object.keys(obs)) if (!allowed.includes(key)) refuse(`unknown field "${key}"`);
  if (typeof obs.row !== 'string' || obs.row === '') refuse('"row" must be a row id');
  if (obs.input !== 'real' && obs.input !== 'shortcut') refuse('"input" must be "real" or "shortcut"');
  if ('blocked' in obs && (typeof obs.blocked !== 'string' || obs.blocked.trim() === '')) refuse('"blocked" must be a non-empty string');
  for (const key of ['before', 'after']) if (key in obs && !isObject(obs[key])) refuse(`"${key}" must be an object`);
  if ('signals' in obs) {
    if (!isObject(obs.signals)) refuse('"signals" must be an object');
    for (const [kind, list] of Object.entries(obs.signals)) {
      if (!SIGNAL_KINDS.includes(kind)) refuse(`signals has unknown kind "${kind}"`);
      if (!Array.isArray(list) || !list.every((x) => typeof x === 'string')) refuse(`signals.${kind} must be a list of strings`);
    }
  }
  if (!Array.isArray(obs.evidence) || !obs.evidence.every((x) => typeof x === 'string')) {
    refuse('"evidence" must be a list of strings');
  }
}

/** The build on disk when a result is recorded: a URL artifact keeps the init build id; a missing app is refused. */
function buildIdAtRecord(run) {
  if (isUrlArtifact(run.init.artifact)) return run.init.build_id;
  if (!fs.existsSync(run.artifactPath)) throw new Error(`The app at ${run.init.artifact} is missing.`);
  return computeBuildId(run.artifactPath);
}

function findRow(project, id) {
  const row = project.rows.find((r) => r.id === id);
  if (!row) throw new Error(`--row ${id} is not a row in the feature map`);
  return row;
}

export function cmdRecordFeature(flags, deps) {
  only(flags, 'project', 'run', 'row', 'observation', 'context');
  need(flags, 'project', 'run', 'row', 'observation', 'context');
  const run = requireInit(openRun(flags, deps));
  const row = findRow(run.project, flags.row);
  const obsFile = path.resolve(flags.observation);
  let text;
  try { text = fs.readFileSync(obsFile, 'utf8'); }
  catch { throw new Error(`observation ${flags.observation}: cannot be read`); }
  let obs;
  try { obs = JSON.parse(text); }
  catch { throw new Error(`observation ${flags.observation}: is not valid JSON`); }
  checkObservation(obs, flags.observation);
  if (obs.row !== row.id) throw new Error(`observation ${flags.observation}: is for row ${obs.row}, not ${row.id}`);

  const context = String(flags.context);
  if (run.entries.some((e) => e.type === 'reading' && e.data.row === row.id && e.data.role === 'checker' && e.data.context === context)) {
    throw new Error(`the context that gave the checker reading for row ${row.id} cannot record a result for it`);
  }
  const build_id_at_record = buildIdAtRecord(run);
  const base = path.dirname(obsFile);
  const evidence = obs.evidence.map((e) => {
    const p = path.resolve(base, e);
    const sha = hashOrNull(p);
    return { path: p, exists: sha !== null, sha256: sha };
  });
  let result = judgeRecord(row, obs);
  if (result.machine_ok && !evidence.some((e) => e.exists)) {
    result = { ...result, machine_ok: false, verdict: 'inconclusive', strength: null, notes: ['no evidence file', ...result.notes] };
  }
  appendEntry(run.ledgerPath, 'feature', {
    row: row.id, context, input: obs.input, build_id_at_record, result,
    observation_file: obsFile, observation_sha256: sha256File(obsFile), evidence,
  }, deps.now());
  deps.log(`[mqa] ${row.id}: ${result.verdict}${result.strength ? ` (${result.strength})` : ''}`);
  return 0;
}

const ROLES = ['tester', 'checker'];
const READING_VERDICTS = ['working', 'not-working', 'cannot-tell'];

export function cmdRecordReading(flags, deps) {
  only(flags, 'project', 'run', 'row', 'role', 'verdict', 'observed', 'evidence', 'context', 'record');
  need(flags, 'project', 'run', 'row', 'role', 'verdict', 'observed', 'evidence', 'context');
  const requestedRecord = 'record' in flags ? needPositiveInt(flags, 'record') : null;
  if (!ROLES.includes(flags.role)) throw new Error(`--role must be ${ROLES.join(' or ')}`);
  if (!READING_VERDICTS.includes(flags.verdict)) throw new Error(`--verdict must be ${READING_VERDICTS.slice(0, -1).join(', ')} or ${READING_VERDICTS.at(-1)}`);
  const run = requireInit(openRun(flags, deps));
  const row = findRow(run.project, flags.row);
  const context = String(flags.context);
  const evidencePath = path.resolve(flags.evidence);

  const features = run.entries.filter((e) => e.type === 'feature' && e.data.row === row.id);
  const allRecorded = features.flatMap((e) => e.data.evidence.map((ev) => ({ seq: e.seq, ...ev })))
    .filter((e) => e.path === evidencePath && e.sha256);
  const recorded = requestedRecord !== null ? allRecorded.filter((e) => e.seq === requestedRecord) : allRecorded;
  if (recorded.length === 0) {
    throw new Error(requestedRecord !== null
      ? `--evidence must be an evidence file recorded for row ${row.id} in record #${requestedRecord}`
      : `--evidence must be an evidence file recorded for row ${row.id} in this run`);
  }
  const { sha256: evidence_sha256, seq: record } = recorded.at(-1);
  if (hashOrNull(evidencePath) !== evidence_sha256) throw new Error(`evidence ${flags.evidence} changed after it was recorded`);

  const other = flags.role === 'tester' ? 'checker' : 'tester';
  const readings = run.entries.filter((e) => e.type === 'reading' && e.data.row === row.id);
  const sameContext = readings.some((e) => e.data.role === other && e.data.context === context)
    || (flags.role === 'checker' && features.some((e) => e.data.context === context));
  if (sameContext) throw new Error('the checker must be a different context from the tester');

  appendEntry(run.ledgerPath, 'reading', {
    row: row.id, role: flags.role, verdict: flags.verdict, observed: flags.observed,
    evidence: evidencePath, evidence_sha256, record, context,
  }, deps.now());
  deps.log(`[mqa] ${row.id}: ${flags.role} reading recorded (${flags.verdict})`);
  return 0;
}

export function cmdStatus(flags, deps) {
  only(flags, 'project', 'run');
  need(flags, 'project', 'run');
  const run = requireInit(openRun(flags, deps));
  const rulings = run.project.decisions.rulings;
  for (const row of run.project.rows) {
    const s = rowStatus(row, run.entries, rulings);
    const f = s.failures[0];
    const why = f ? (f.what === 'signal' ? f.actual : `expected ${f.expected}, got ${f.actual}`) : (s.notes[0] ?? '');
    deps.log(`${s.id}  ${s.verdict}${s.strength ? ` (${s.strength})` : ''}${s.flaky ? ' flaky' : ''}${why ? `  ${why}` : ''}`);
  }
  const { cells } = evaluateCells(run.project, run.entries, { build_id: run.init.build_id, artifact_path: run.artifactPath });
  for (const c of cells) deps.log(`${c.case} / ${c.media}  ${c.status}`);
  return 0;
}

const RESULTS = ['pass', 'fail', 'untested'];
const VIDEOS = ['session.mov', 'session.mp4', 'session.webm'];

/** A results file (a list of { id, result, observed, evidence }) normalised against the case's expectations. */
function readResults(file, kase) {
  const resultsFile = path.resolve(file);
  let given;
  try { given = JSON.parse(fs.readFileSync(resultsFile, 'utf8')); }
  catch { throw new Error(`results ${file}: cannot be read as JSON`); }
  if (!Array.isArray(given) || !given.every(isObject)) throw new Error(`results ${file}: must be a list of objects`);
  const seen = new Set();
  for (const g of given) {
    if (seen.has(g.id)) throw new Error(`results ${file}: expectation ${g.id} is listed twice`);
    seen.add(g.id);
  }
  const ids = kase.expectations.map((e) => e.id);
  given.forEach((g, i) => {
    if (typeof g.id !== 'string') throw new Error(`results ${file}: item #${i + 1} has no id`);
    if (!ids.includes(g.id)) throw new Error(`results ${file}: expectation ${g.id} is not one of this case's (${ids.join(', ')})`);
    if ('result' in g && !RESULTS.includes(g.result)) {
      throw new Error(`results ${file}: expectation ${g.id} has result "${String(g.result)}"; use pass, fail or untested`);
    }
  });
  const base = path.dirname(resultsFile);
  return kase.expectations.map((e) => {
    const g = given.find((x) => x.id === e.id) || {};
    const evidence = g.evidence ? path.resolve(base, String(g.evidence)) : null;
    return {
      id: e.id, text: e.text,
      result: g.result === undefined ? 'untested' : g.result,
      observed: String(g.observed || ''), evidence,
      evidence_exists: !!evidence && isFile(evidence),
    };
  });
}

/** telemetry.json summarised. Each of the six numbers is kept as null when the file gives no finite number for it, never 0. */
function readTelemetry(runDir) {
  const p = path.join(runDir, 'telemetry.json');
  if (!fs.existsSync(p)) return null;
  let t;
  try { t = JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch { throw new Error(`${p} is not valid JSON`); }
  if (!isObject(t)) throw new Error(`${p} must be a JSON object`);
  const gestures = Array.isArray(t.gesture_events) ? t.gesture_events : [];
  const summary = {
    app_path: t.app_path ?? null, open_file: t.open_file ?? null, capture_mode: t.capture_mode ?? null,
    ...Object.fromEntries(TELEMETRY_NUMBERS.map((k) => [k, Number.isFinite(t[k]) ? t[k] : null])),
    gesture_types: [...new Set(gestures.filter((g) => isObject(g) && typeof g.type === 'string').map((g) => g.type))].sort(),
    gesture_count: gestures.length,
  };
  if (t.infra_noise !== undefined) summary.infra_noise = t.infra_noise;
  if (t.host_noise !== undefined) summary.host_noise = t.host_noise;
  return summary;
}

export function cmdRecordRun(flags, deps) {
  only(flags, 'project', 'run', 'case', 'media', 'run-dir', 'results', 'context');
  need(flags, 'project', 'run', 'case', 'media', 'run-dir', 'results', 'context');
  const run = requireInit(openRun(flags, deps));
  const { realWorld, local } = run.project;
  const kase = realWorld.cases.find((c) => c.id === flags.case);
  const media = realWorld.media.find((m) => m.id === flags.media);
  if (!kase) throw new Error(`unknown case "${flags.case}"`);
  if (!media) throw new Error(`unknown media "${flags.media}"`);

  const given = local.media[media.id];
  if (typeof given !== 'string' || given.trim() === '') throw new Error(`no path for clip "${media.id}" in local.json`);
  const clip = path.resolve(given);
  if (!isFile(clip)) throw new Error(`clip "${media.id}" at ${clip} is missing`);
  const media_sha256 = sha256File(clip);
  if (media.sha256 && media.sha256 !== media_sha256) throw new Error(`clip "${media.id}" at ${clip} is not the file real-world.json names`);

  const runDir = path.resolve(flags['run-dir']);
  const video = VIDEOS.map((n) => path.join(runDir, n)).find(isFile);
  if (!video) throw new Error(`no session.mov/.mp4/.webm in ${runDir}`);
  // The recording is hashed before anything else is done with it: one recording counts as one trial, once.
  const video_sha256 = sha256File(video);
  const earlier = run.entries.find((e) => e.type === 'run' && e.data.video_sha256 === video_sha256);
  if (earlier) throw new Error(`this recording is already run #${earlier.seq} of this ledger. Each trial needs a recording of its own.`);
  const telemetry = readTelemetry(runDir);
  const results = readResults(flags.results, kase);
  const build_id_at_record = buildIdAtRecord(run);

  const seq = run.entries.length + 1;
  const auditOpts = {
    motion: kase.motion,
    roi: kase.roi ?? realWorld.audit.roi ?? null,
    ffmpeg: local.ffmpeg,
  };
  const configuredFps = kase.fps ?? realWorld.audit.analysis_fps;
  if (configuredFps !== undefined && configuredFps !== null) auditOpts.fps = configuredFps;
  const audit = deps.runFrameAudit(video, path.join(runDir, `gate-audit-${seq}`), auditOpts);
  const e = appendEntry(run.ledgerPath, 'run', {
    case: kase.id, media: media.id, context: String(flags.context), run_dir: runDir,
    video, video_sha256, media_path: clip, media_sha256, build_id_at_record,
    telemetry, audit, results,
  }, deps.now());
  deps.log(`[mqa] run #${e.seq} recorded: ${kase.id} / ${media.id} — audit ${audit.verdict}, ${audit.anomalies.length} anomaly(s)`);
  if (audit.anomalies.length) {
    deps.log(audit.anomalies_contact_sheet
      ? `[mqa] this run now counts against the build. Look at ${audit.anomalies_contact_sheet}; fix the app or file a dispute. Re-running does not clear it.`
      : '[mqa] this run now counts against the build. Fix the app or file a dispute. Re-running does not clear it.');
  }
  return 0;
}

export function cmdRecordRunReading(flags, deps) {
  only(flags, 'project', 'run', 'number', 'results', 'context');
  need(flags, 'project', 'run', 'number', 'results', 'context');
  const run = requireInit(openRun(flags, deps));
  const target = findRun(run, flags.number);
  const context = String(flags.context);
  if (context === target.data.context) throw new Error('the checker must be a different context from the tester');
  const kase = run.project.realWorld.cases.find((c) => c.id === target.data.case);
  if (!kase) throw new Error(`run #${target.seq} is for case "${target.data.case}", which real-world.json no longer lists`);
  const results = readResults(flags.results, kase);
  appendEntry(run.ledgerPath, 'run-reading', { run: target.seq, context, results }, deps.now());
  deps.log(`[mqa] run #${target.seq}: checker reading recorded`);
  return 0;
}

export function cmdDispute(flags, deps) {
  only(flags, 'project', 'run', 'number', 'anomaly', 'reason');
  need(flags, 'project', 'run', 'number', 'anomaly', 'reason');
  const run = requireInit(openRun(flags, deps));
  const target = findRun(run, flags.number);
  const anomaly = String(flags.anomaly);
  if (!anomalyOf(target, anomaly)) throw new Error(`run #${target.seq} has no anomaly ${anomaly}`);
  appendEntry(run.ledgerPath, 'dispute', { run: target.seq, anomaly, reason: String(flags.reason) }, deps.now());
  deps.log('[mqa] dispute recorded. The anomaly still counts until the owner adds a waiver to owner-decisions.json.');
  return 0;
}

const CHECKER_VERDICTS = ['agree', 'disagree'];

/** True when `context` recorded a result in this run: a feature record, tester reading, run, UI measurement, or state check. */
const recordedResults = (entries, context) => entries.some((e) => e.data && e.data.context === context
  && (e.type === 'feature' || e.type === 'run' || e.type === 'ui' || e.type === 'ui-measurement' || e.type === 'state-check'
    || (e.type === 'reading' && e.data.role === 'tester')));

export function cmdVerifier(flags, deps) {
  only(flags, 'project', 'run', 'verdict', 'model', 'tool', 'notes', 'context');
  need(flags, 'project', 'run', 'verdict', 'model', 'tool', 'notes', 'context');
  if (!CHECKER_VERDICTS.includes(flags.verdict)) throw new Error('--verdict must be agree or disagree');
  const notes = path.resolve(flags.notes);
  if (!isFile(notes)) throw new Error(`notes file not found: ${flags.notes}`);
  const run = requireInit(openRun(flags, deps));
  const context = String(flags.context);
  if (recordedResults(run.entries, context)) {
    throw new Error('the checker must be a different context from the ones that recorded the results');
  }
  appendEntry(run.ledgerPath, 'verifier', {
    verdict: flags.verdict, model: String(flags.model), tool: String(flags.tool), context,
    notes_file: notes, notes_sha256: sha256File(notes),
  }, deps.now());
  deps.log(`[mqa] checker verdict recorded: ${flags.verdict}`);
  return 0;
}

const F2P_FAIL_VERDICTS = ['not-working', 'FAILED', 'deviates', 'fail'];
const F2P_PASS_VERDICTS = ['working', 'PASSED', 'conforms', 'pass'];

/**
 * Record an anti-vacuity fail-to-pass (F2P) proof in the ledger.
 * Refuses if `preFixVerdict` is not a genuine failing verdict or if an optional `postFixBuildId`
 * matches `preFixBuildId` (no rebuild occurred) or `postFixVerdict` is not a passing verdict.
 */
export function recordF2pProof({
  ledgerPath,
  cause,
  checkId,
  preFixBuildId,
  preFixEntrySeq = null,
  preFixVerdict,
  postFixBuildId = null,
  postFixEntrySeq = null,
  postFixVerdict = null,
  context,
  evidence = [],
  notes = '',
  now = new Date(),
}) {
  if (!ledgerPath || typeof ledgerPath !== 'string') throw new Error('f2p-proof requires ledgerPath');
  if (!cause || typeof cause !== 'string' || !cause.trim()) throw new Error('f2p-proof requires a non-empty cause');
  if (!checkId || typeof checkId !== 'string' || !checkId.trim()) throw new Error('f2p-proof requires a non-empty checkId');
  if (!preFixBuildId || typeof preFixBuildId !== 'string' || !preFixBuildId.trim()) {
    throw new Error('f2p-proof requires preFixBuildId');
  }
  if (!F2P_FAIL_VERDICTS.includes(preFixVerdict)) {
    throw new Error(`f2p-proof requires a failing pre-fix verdict (${F2P_FAIL_VERDICTS.join(', ')}), got "${preFixVerdict}"`);
  }
  if (!context || typeof context !== 'string' || !context.trim()) throw new Error('f2p-proof requires context');
  if (postFixVerdict !== null && postFixVerdict !== undefined) {
    if (!F2P_PASS_VERDICTS.includes(postFixVerdict)) {
      throw new Error(`f2p-proof post-fix verdict must be passing (${F2P_PASS_VERDICTS.join(', ')}), got "${postFixVerdict}"`);
    }
    if (!postFixBuildId || typeof postFixBuildId !== 'string' || !postFixBuildId.trim()) {
      throw new Error('f2p-proof with postFixVerdict requires postFixBuildId');
    }
    if (postFixBuildId === preFixBuildId) {
      throw new Error('f2p-proof post-fix build_id must differ from pre-fix build_id');
    }
  }
  const hashedEvidence = (Array.isArray(evidence) ? evidence : []).map((ev) => {
    const p = path.resolve(String(ev));
    const sha = hashOrNull(p);
    return { path: p, exists: sha !== null, sha256: sha };
  });
  return appendEntry(ledgerPath, 'f2p-proof', {
    cause: cause.trim(),
    check_id: checkId.trim(),
    pre_fix_build_id: preFixBuildId.trim(),
    pre_fix_entry_seq: preFixEntrySeq,
    pre_fix_verdict: preFixVerdict,
    post_fix_build_id: postFixBuildId ? postFixBuildId.trim() : null,
    post_fix_entry_seq: postFixEntrySeq,
    post_fix_verdict: postFixVerdict ?? null,
    context: context.trim(),
    evidence: hashedEvidence,
    notes: String(notes || ''),
  }, now);
}

/** CLI handler for `record-f2p-proof` (wired into `mqa.mjs` in Wave 3). */
export function cmdRecordF2pProof(flags, deps) {
  only(flags, 'project', 'run', 'cause', 'check', 'pre-build', 'pre-verdict', 'pre-seq', 'post-build', 'post-verdict', 'post-seq', 'evidence', 'notes', 'context');
  need(flags, 'project', 'run', 'cause', 'check', 'pre-build', 'pre-verdict', 'context');
  const run = requireInit(openRun(flags, deps));
  const preSeq = 'pre-seq' in flags ? needPositiveInt(flags, 'pre-seq') : null;
  const postSeq = 'post-seq' in flags ? needPositiveInt(flags, 'post-seq') : null;
  const entry = recordF2pProof({
    ledgerPath: run.ledgerPath,
    cause: String(flags.cause),
    checkId: String(flags.check),
    preFixBuildId: String(flags['pre-build']),
    preFixEntrySeq: preSeq,
    preFixVerdict: String(flags['pre-verdict']),
    postFixBuildId: 'post-build' in flags ? String(flags['post-build']) : null,
    postFixEntrySeq: postSeq,
    postFixVerdict: 'post-verdict' in flags ? String(flags['post-verdict']) : null,
    context: String(flags.context),
    evidence: 'evidence' in flags ? [String(flags.evidence)] : [],
    notes: 'notes' in flags ? String(flags.notes) : '',
    now: deps.now(),
  });
  deps.log(`[mqa] f2p-proof #${entry.seq} recorded for ${entry.data.cause} (${entry.data.check_id})`);
  return 0;
}
