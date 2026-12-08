import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { need, only } from './args.mjs';
import { chainProblems, appendEntry, refuseGateFile, withFileLock, validateTriageFinding } from './ledger.mjs';
import { QA_DIR, DECISIONS, loadProject } from './project.mjs';
import { lockProblems, workingReader, verifySkillManifest } from './lock.mjs';
import { computeBuildId, isUrlArtifact, skillHashes } from './build.mjs';
import { checkFixtures } from './realworld.mjs';
import { openRun, requireInit, findRun, anomalyOf, loadWorkingProject } from './run-context.mjs';
import { evaluateCheck, checkerVerdicts, earlierDisagreements, EXIT } from './evaluate.mjs';
import { makeBaseline, readBaseline } from './baseline.mjs';
import { fingerprint, findingsFrom, issuesFrom } from './issues.mjs';
import { renderReport } from './report.mjs';
import { renderReviewPage } from './review.mjs';
import { recordUiHelpers } from './ui/index.mjs';

const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function manifestIntegrityProblems(scriptsDir = SCRIPTS_DIR) {
  const manifestPath = path.resolve(scriptsDir, '..', 'MANIFEST.sha256');
  const res = verifySkillManifest(scriptsDir, manifestPath);
  if (res.ok) return [];
  return res.problems.map((p) => `Skill manifest integrity: ${p}`);
}

/** The profile's locked_paths as the working copy gives them, for a project that could not be loaded otherwise. */
function workingLockedPaths(root) {
  try {
    const list = JSON.parse(workingReader(root)('profile.json') ?? 'null')?.locked_paths;
    return Array.isArray(list) ? list.filter((p) => typeof p === 'string') : [];
  } catch { return []; }
}

/** The build on disk now: null when the app is missing, the init build id for a URL artifact. */
function currentBuildId(run) {
  if (isUrlArtifact(run.init.artifact)) return run.init.build_id;
  return fs.existsSync(run.artifactPath) ? computeBuildId(run.artifactPath) : null;
}

function hasVerificationContract(root) {
  return fs.existsSync(path.join(root, 'VERIFICATION.md'))
    || fs.existsSync(path.join(root, QA_DIR, 'VERIFICATION.md'));
}

function loopSummaryOf(entries) {
  const attempts = entries.filter((e) => e.type === 'fix-attempt').map((e) => e.data);
  const parked = entries.filter((e) => e.type === 'fix-parked').map((e) => e.data);
  const latestExit = entries.filter((e) => e.type === 'loop-exit').at(-1)?.data || null;
  if (attempts.length === 0 && parked.length === 0 && !latestExit) return null;
  return { attempts, parked, exit: latestExit?.exit || null, summary: latestExit?.summary || null };
}

/**
 * Evaluate an opened run with what is on disk now. `fixtures` is what evaluateCheck was given:
 * null when the detector check was skipped or the run has no init entry.
 */
export function computeCheck(run, deps, { skipFixtures = false, baseline = null } = {}) {
  if (!run.init) return { res: evaluateCheck(null, run.entries, {}), fixtures: null };
  const { init } = run;
  const fixtures = skipFixtures ? null : checkFixtures(run.project, deps.runFrameAudit);
  const ctx = {
    chain_problems: chainProblems(run.entries),
    lock_problems: [
      ...lockProblems({ root: run.root, runDir: run.runDir, lock: init.lock, git: deps.git, init, paths: run.paths }),
      ...manifestIntegrityProblems(),
    ],
    current_build_id: currentBuildId(run),
    artifact_path: run.artifactPath,
    current_skill_hashes: skillHashes(),
    decisions_changed: init.lock.head === null && workingReader(run.root)(DECISIONS) !== (init.decisions_text ?? null),
    verification_contract: hasVerificationContract(run.root),
    fixtures,
    baseline,
  };
  return { res: evaluateCheck(run.project, run.entries, ctx), fixtures };
}

export function cmdCheck(flags, deps) {
  only(flags, 'project', 'run', 'report', 'skip-fixtures', 'against', 'json');
  if ('report' in flags) need(flags, 'report');
  if ('against' in flags) need(flags, 'against');
  if ('skip-fixtures' in flags && flags['skip-fixtures'] !== true) throw new Error('--skip-fixtures takes no value');
  if ('json' in flags && flags.json !== true) throw new Error('--json takes no value');
  const run = openRun(flags, deps);
  if (flags.report) {
    const paths = [...(run.project ? run.project.profile.locked_paths ?? [] : []), ...workingLockedPaths(run.root)];
    refuseGateFile('--report', flags.report, { root: run.root, lockedPaths: paths, runDir: run.runDir, entries: run.entries });
  }
  const baseline = 'against' in flags ? readBaseline(path.resolve(flags.against)) : null;
  const { res, fixtures } = computeCheck(run, deps, { skipFixtures: flags['skip-fixtures'] === true, baseline });
  const issues = run.init ? issuesOfResult(run, res) : [];
  const loop = run.init ? loopSummaryOf(run.entries) : null;
  const report = renderReport(run.project, res, { issues, fixtures, loop, now: deps.now() });
  if (flags.json === true) {
    deps.log(JSON.stringify({ status: res.status, exit: EXIT[res.status], ...res, issues, fixtures, loop }, null, 2));
  } else {
    deps.log(report);
  }
  if (flags.report) {
    const file = path.resolve(flags.report);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, report + '\n');
  }
  return EXIT[res.status];
}

/** Record what works on this build. The ledger entry is the baseline; baseline.json is a copy for readers. */
export function cmdBaseline(flags, deps) {
  only(flags, 'project', 'run');
  need(flags, 'project', 'run');
  const run = requireInit(openRun(flags, deps));
  if (run.init.lock.draft) throw new Error('a draft run cannot be a baseline');
  const { res } = computeCheck(run, deps, { skipFixtures: true });
  if (res.integrity.length) throw new Error(`this run cannot be a baseline: ${res.integrity[0]}`);
  const held = earlierDisagreements(run.entries).find((d) => d.cleared_by === null);
  if (held) throw new Error(`this run cannot be a baseline: an earlier checker disagreed (entry #${held.seq}, context ${held.context}) and has not agreed since`);
  const verdicts = checkerVerdicts(run.entries);
  if (verdicts.length === 0 || verdicts.includes('disagree')) {
    throw new Error('a baseline needs the independent checker to agree after the last result');
  }
  const baseline = makeBaseline(res);
  // The file first: a write that fails leaves no entry behind. A file with no entry is never read.
  fs.writeFileSync(path.join(run.runDir, 'baseline.json'), JSON.stringify(baseline, null, 2) + '\n');
  const entry = appendEntry(run.ledgerPath, 'baseline', baseline, deps.now());
  const extras = [];
  if (Array.isArray(baseline.protected.ui)) extras.push(`${baseline.protected.ui.length} design check(s)`);
  if (Array.isArray(baseline.protected.state)) extras.push(`${baseline.protected.state.length} state check(s)`);
  const summary = extras.length
    ? `${baseline.protected.rows.length} rows, ${baseline.protected.cells.length} cells, ${extras.join(' and ')} protected`
    : `${baseline.protected.rows.length} rows and ${baseline.protected.cells.length} cells protected`;
  deps.log(`[mqa] baseline recorded for build ${baseline.build_id}: ${summary}`);
  deps.log(`[mqa] baseline entry #${entry.seq}: \`${entry.hash}\` Keep this line where an agent cannot change it: a later report names the baseline entry it was compared with.`);
  return 0;
}

const triageEntries = (run) => run.entries.filter((e) => e.type === 'triage');

/** The issues of a result: its findings, grouped and dismissed by the triage entries of the run's ledger. */
function issuesOfResult(run, res) {
  return issuesFrom(findingsFrom(run.project, run.entries, res), triageEntries(run));
}

/** The findings of a run and the issues they make, from a result that never runs the frame audit. */
function issuesOfRun(run, deps, baseline = null) {
  const { res } = computeCheck(run, deps, { skipFixtures: true, baseline });
  return issuesOfResult(run, res);
}

/** Print every finding and write the issues to issues.json. That file is for readers; the gate never reads it back. */
export function cmdFindings(flags, deps) {
  only(flags, 'project', 'run', 'against');
  need(flags, 'project', 'run');
  if ('against' in flags) need(flags, 'against');
  const run = requireInit(openRun(flags, deps));
  const baseline = 'against' in flags ? readBaseline(path.resolve(flags.against)) : null;
  const issues = issuesOfRun(run, deps, baseline);
  const lines = issues.flatMap((i) => i.findings.map((f) => `${f.fingerprint}  rank ${f.rank}  ${i.status}  ${f.summary}`));
  for (const line of lines.length ? lines : ['no findings']) deps.log(line);
  fs.writeFileSync(path.join(run.runDir, 'issues.json'), JSON.stringify(issues, null, 2) + '\n');
  return 0;
}

const DISMISS_FAULTS = ['expectation', 'check'];
const KNOWN_SIGNAL_KINDS = ['crash', 'hang', 'error', 'console_error', 'http_error', 'dialog'];

/**
 * Valid finding fingerprints for `triage --finding`: every active finding of the run plus deterministic
 * fingerprints derived from the project's declared checks (allowing pre-grouping of real project checks
 * while strictly refusing made-up, typoed, or unrelated IDs).
 */
function validTriageFindings(run, deps) {
  const { res } = computeCheck(run, deps, { skipFixtures: true });
  const active = findingsFrom(run.project, run.entries, res);
  const seen = new Set(active.map((f) => f.fingerprint));
  const pool = [...active];
  const addFp = (fp) => {
    if (!seen.has(fp)) {
      seen.add(fp);
      pool.push({ fingerprint: fp });
    }
  };
  for (const row of run.project?.rows ?? []) {
    for (const a of row.assert ?? []) {
      addFp(fingerprint(['feature', row.id, a.channel, a.target, a.property, a.op]));
    }
    addFp(fingerprint(['reading', row.id]));
    addFp(fingerprint(['flaky', row.id]));
    for (const kind of KNOWN_SIGNAL_KINDS) addFp(fingerprint(['signal', row.id, kind]));
  }
  for (const c of run.project?.realWorld?.cases ?? []) {
    for (const media of c.media ?? []) {
      const cell = `${c.id}::${media}`;
      const count = Array.isArray(c.expectations) ? c.expectations.length : 0;
      for (let i = 1; i <= count; i += 1) addFp(fingerprint(['case', cell, i]));
    }
  }
  return pool;
}

/** Group a finding under a cause (`--finding`), or dismiss a cause (`--dismiss`). The two forms do not mix. */
export function cmdTriage(flags, deps) {
  only(flags, 'project', 'run', 'finding', 'cause', 'title', 'dismiss', 'fault', 'reason');
  need(flags, 'project', 'run');
  if ('dismiss' in flags && flags.dismiss !== true) throw new Error('--dismiss takes no value');
  if (!('dismiss' in flags)) {
    if ('fault' in flags || 'reason' in flags) throw new Error('--fault and --reason are for --dismiss');
    need(flags, 'finding', 'cause', 'title');
    const run = requireInit(openRun(flags, deps));
    validateTriageFinding(flags.finding, validTriageFindings(run, deps));
    appendEntry(run.ledgerPath, 'triage', { finding: String(flags.finding), cause: String(flags.cause), title: String(flags.title) }, deps.now());
    deps.log(`[mqa] finding ${flags.finding} grouped under cause ${flags.cause}`);
    return 0;
  }
  if ('finding' in flags || 'title' in flags) throw new Error('use --finding to group or --dismiss to dismiss, not both');
  need(flags, 'cause', 'fault', 'reason');
  if (flags.fault === 'app') throw new Error('a fault in the app is not a reason to dismiss');
  if (!DISMISS_FAULTS.includes(flags.fault)) throw new Error('--fault must be expectation or check');
  const run = requireInit(openRun(flags, deps));
  const cause = String(flags.cause);
  const issue = issuesOfRun(run, deps).find((i) => i.cause === cause);
  if (!issue) throw new Error(`cause ${cause} has no finding to dismiss`);
  if (issue.findings.some((f) => f.kind === 'signal' || f.kind === 'glitch')) {
    throw new Error("a crash, hang, error or glitch is not dismissed. It is cleared by a new build or, for a glitch, the owner's waiver.");
  }
  appendEntry(run.ledgerPath, 'triage', {
    cause, dismiss: true, fault: flags.fault, reason: String(flags.reason), covers: issue.findings.map((f) => f.fingerprint),
  }, deps.now());
  deps.log(`[mqa] cause ${cause} dismissed for ${issue.findings.length} finding(s)`);
  return 0;
}

/** Write the page the owner reads. With --run it also lists what could not be shown and the disputed detections. */
export function cmdReview(flags, deps) {
  only(flags, 'project', 'run', 'out');
  need(flags, 'project', 'out');
  if ('run' in flags) need(flags, 'run');
  let project;
  let res = null;
  const root = path.resolve(flags.project);
  if ('run' in flags) {
    const run = requireInit(openRun(flags, deps));
    project = run.project;
    refuseGateFile('--out', flags.out, { root, lockedPaths: [...(project.profile.locked_paths ?? []), ...workingLockedPaths(root)], runDir: run.runDir, entries: run.entries });
    res = computeCheck(run, deps, { skipFixtures: true }).res;
  } else {
    refuseGateFile('--out', flags.out, { root, lockedPaths: workingLockedPaths(root) });
    project = loadWorkingProject(root);
  }
  const page = renderReviewPage(project, res);
  const file = path.resolve(flags.out);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, page + '\n');
  deps.log(`[mqa] review page written to ${file}`);
  return 0;
}

const RULINGS = ['confirmed', 'spot-check-only', 'removed'];
const DECIDE_FORMS = 'use --row with --ruling, or --waive with --run, --number and --anomaly (or --rule / --property with --ruling)';
const ROW_FORM = ['project', 'row', 'ruling', 'reason'];
const RULE_FORM = ['project', 'rule', 'ruling', 'reason'];
const PROP_FORM = ['project', 'property', 'ruling', 'reason'];
const WAIVER_FORM = ['project', 'run', 'waive', 'number', 'anomaly', 'reason'];

/**
 * The owner's decisions as the working copy holds them, ready to add to. A folder that is not a project, a file
 * that is not valid JSON and a file that is not an object of the right shape are refused: the owner's decisions
 * are never overwritten by a guess. A lint problem in the project does not stop a decision, because a decision
 * is how the owner fixes some of them. The project is returned for the row/rule forms to look up targets in.
 */
function parseDecisionsText(text) {
  let file = { schema_version: 1, rulings: [], waivers: [] };
  if (text !== null) {
    try { file = JSON.parse(text); }
    catch (e) { throw new Error(`${DECISIONS} is not valid JSON: ${e.message}`); }
    if (file === null || typeof file !== 'object' || Array.isArray(file)) throw new Error(`${DECISIONS} must be a JSON object`);
    for (const key of ['rulings', 'waivers']) {
      if (key in file && !Array.isArray(file[key])) throw new Error(`${DECISIONS}: "${key}" must be a list`);
    }
  }
  return file;
}

function readWorkingDecisions(root) {
  const file = parseDecisionsText(workingReader(root)(DECISIONS));
  const project = loadProject(workingReader(root), null);
  return { file, project };
}

/** Add one decision at the end of `key` and write the file back with every other key it held (read-modify-write inside file lock). */
function writeDecision(root, key, decision) {
  const target = path.join(root, QA_DIR, DECISIONS);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  withFileLock(`${target}.lock`, () => {
    const file = parseDecisionsText(workingReader(root)(DECISIONS));
    const next = { ...file, [key]: [...(file[key] ?? []), decision] };
    // The owner's file is written beside itself and moved into place: outside a repository there is no other copy, and
    // a write cut short must not leave it half written.
    const beside = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(beside, JSON.stringify(next, null, 2) + '\n');
    fs.renameSync(beside, target);
  });
}

/** Record the owner's decision in owner-decisions.json: a ruling on a row, UI rule, or state property, or a waiver for one detection. */
export function cmdDecide(flags, deps) {
  only(flags, 'project', 'run', 'row', 'rule', 'property', 'ruling', 'waive', 'number', 'anomaly', 'reason');
  if ('waive' in flags && flags.waive !== true) throw new Error('--waive takes no value');
  const waiver = 'waive' in flags;
  const isRule = 'rule' in flags;
  const isProp = 'property' in flags;
  const isRow = 'row' in flags;
  const modeCount = [waiver, isRule, isProp, isRow].filter(Boolean).length;
  if (modeCount > 1) throw new Error(DECIDE_FORMS);
  const form = waiver ? WAIVER_FORM : isRule ? RULE_FORM : isProp ? PROP_FORM : ROW_FORM;
  if (Object.keys(flags).some((name) => !form.includes(name))) throw new Error(DECIDE_FORMS);
  need(flags, ...form.filter((name) => name !== 'waive'));
  const root = path.resolve(flags.project);
  const reason = String(flags.reason);
  const date = deps.now().toISOString().slice(0, 10);

  if (!waiver) {
    if (!RULINGS.includes(flags.ruling)) throw new Error('--ruling must be confirmed, spot-check-only or removed');
    const { project } = readWorkingDecisions(root);
    let record;
    if (isRule) {
      recordUiHelpers.validateRuleDecision(project.design, { rule: String(flags.rule), ruling: flags.ruling });
      record = { rule: String(flags.rule), ruling: flags.ruling, reason, date };
    } else if (isProp) {
      record = { property: String(flags.property), ruling: flags.ruling, reason, date };
    } else {
      // A row that has left the map can be removed, and a cell key can only be removed.
      if (flags.ruling !== 'removed' && !project.rows.some((r) => r.id === flags.row)) {
        throw new Error(`row ${flags.row} is not in the feature map`);
      }
      record = { row: String(flags.row), ruling: flags.ruling, reason, date };
    }
    // git is asked first: a command it cannot answer for records nothing.
    const inside = deps.git.insideRepo(root);
    writeDecision(root, 'rulings', record);
    deps.log(inside
      ? `[mqa] Recorded. It counts once you commit ${QA_DIR}/${DECISIONS}.`
      : '[mqa] Recorded. Outside a repository it counts from the next run.');
    return 0;
  }

  if (!deps.git.insideRepo(root)) {
    throw new Error('a waiver counts only inside a repository. It names one recording of one run, and outside a repository a run does not use decisions made after it started.');
  }
  readWorkingDecisions(root);
  const run = requireInit(openRun(flags, deps));
  const target = findRun(run, flags.number);
  const anomaly = String(flags.anomaly);
  const found = anomalyOf(target, anomaly);
  if (!found) throw new Error(`run #${target.seq} has no anomaly ${anomaly}`);
  writeDecision(root, 'waivers', {
    build_id: run.init.build_id, run: target.seq, recording: target.data.video_sha256, anomaly, type: found.type, reason, date,
  });
  deps.log(`[mqa] Recorded. It counts once you commit ${QA_DIR}/${DECISIONS}.`);
  return 0;
}
