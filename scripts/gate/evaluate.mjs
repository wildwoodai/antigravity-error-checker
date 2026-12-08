import { rowStatus } from './verdicts.mjs';
import { evaluateCells, calibrationStatus } from './realworld.mjs';
import { compareToBaseline } from './baseline.mjs';
import { evaluateDesign } from './ui/index.mjs';
import { evaluateState } from './state/index.mjs';

export const EXIT = { PASS: 0, ERROR: 1, FAIL: 2, INCOMPLETE: 3 };

/** Entry types that record a result: a checker verdict counts only when it comes after the last of them. */
const RESULT_TYPES = ['feature', 'reading', 'run', 'run-reading', 'ui', 'ui-measurement', 'state-check'];
const LOOK_LATER = ['blocked', 'inconclusive', 'untested'];

/** The index of the last entry that records a result, or -1. */
function lastResultIndex(entries) {
  let last = -1;
  entries.forEach((e, i) => { if (RESULT_TYPES.includes(e.type)) last = i; });
  return last;
}

/** The `verifier` entries after the last result, in order. */
function checkerEntries(entries) {
  return entries.slice(lastResultIndex(entries) + 1).filter((e) => e.type === 'verifier');
}

/**
 * Every `disagree` recorded before the last result, in ledger order, as { seq, context, cleared_by }: it is cleared
 * only by a later `agree` of the same context, and `cleared_by` is the seq of the first one (null when none).
 */
export function earlierDisagreements(entries) {
  const last = lastResultIndex(entries);
  return entries.slice(0, Math.max(last, 0)).flatMap((e, i) => {
    if (e.type !== 'verifier' || e.data.verdict !== 'disagree') return [];
    const agree = entries.slice(i + 1).find((x) => x.type === 'verifier' && x.data.verdict === 'agree' && x.data.context === e.data.context);
    return [{ seq: e.seq, context: e.data.context, cleared_by: agree ? agree.seq : null }];
  });
}

/** The line an earlier disagreement that is not cleared adds; `baseline` refuses with the same words. */
export const earlierLine = (d) => `An earlier checker disagreed (entry #${d.seq}, context ${d.context}) and has not agreed since. Read its notes.`;

/** The verdicts of the `verifier` entries after the last result, in order. */
export function checkerVerdicts(entries) {
  return checkerEntries(entries).map((e) => e.data.verdict);
}

function emptyCounts() {
  return {
    rows: { total: 0, working: 0, not_working: 0, blocked: 0, inconclusive: 0, untested: 0, spot_check: 0, current_behaviour: 0 },
    cells: { total: 0, passed: 0, failed: 0, untested: 0 },
  };
}

function countRows(rows) {
  const c = emptyCounts().rows;
  for (const s of rows) {
    c.total++;
    if (s.class === 'spot-check' && LOOK_LATER.includes(s.verdict)) c.spot_check++;
    else c[s.verdict.replace('-', '_')]++;
    if (s.class === 'current-behaviour') c.current_behaviour++;
  }
  return c;
}

function countCells(cells) {
  const c = emptyCounts().cells;
  for (const cell of cells) {
    c.total++;
    c[cell.status.toLowerCase()]++;
  }
  return c;
}

function gateScriptLines(recorded, current) {
  const out = [];
  for (const [file, hash] of Object.entries(recorded)) {
    if (!(file in current)) out.push(`Gate script ${file} was removed after this run started.`);
    else if (current[file] !== hash) out.push(`Gate script ${file} changed after this run started.`);
  }
  for (const file of Object.keys(current)) {
    if (!(file in recorded)) out.push(`Gate script ${file} was added after this run started.`);
  }
  return out;
}

function fixtureLines(fixtures, project) {
  if (fixtures === null) return ['Detector check skipped (--skip-fixtures). A release check must run it.'];
  const out = [];
  if (project.realWorld.cases.length && project.realWorld.known_bad.length === 0) {
    out.push('No known-bad recordings are listed, so the frame detector has never been shown to catch a real fault in this app.');
  }
  for (const f of fixtures) {
    if (f.error) out.push(`Detector check ${f.id}: ${f.error}`);
    else if (f.kind === 'bad' && f.verdict !== 'FAIL') {
      out.push(`Detector check ${f.id}: a recording of a known fault was not flagged, so the frame detector's passes do not count.`);
    } else if (f.kind === 'bad' && (f.expect_types || []).some((t) => !f.types.includes(t))) {
      out.push(`Detector check ${f.id}: flagged, but not as ${f.expect_types.join('/')}.`);
    } else if (f.kind === 'good' && f.verdict !== 'PASS') {
      out.push(`Detector check ${f.id}: a known-good recording was flagged (${f.types.join(', ')}), so the frame detector's results do not count.`);
    }
  }
  return out;
}

/** Rule 8: the lines one row adds to `fail` and `incomplete`, and whether it is a spot check left for the owner. */
function rowLines(row, s) {
  const fail = [];
  const incomplete = [];
  const tag = `${row.id} ${row.trigger}`;
  if (s.verdict === 'not-working') {
    for (const f of s.failures) {
      if (f.what === 'signal') fail.push(`${tag}: ${f.actual}`);
      else if (s.class === 'current-behaviour') {
        incomplete.push(`${tag}: the app does not do what the map says it does today (expected ${f.expected}, got ${f.actual}). Needs your ruling.`);
      } else fail.push(`${tag}: expected ${f.expected}, got ${f.actual}`);
    }
    // A not-working row always fails, even if nothing says why: the check does not rely on rowStatus listing a failure.
    if (s.failures.length === 0 && !s.flaky) fail.push(`${tag}: not-working${s.notes.length ? ` (${s.notes[0]})` : ''}`);
    if (s.flaky) fail.push(`${tag}: passes and fails on the same build`);
  }
  const spotCheck = s.class === 'spot-check' && LOOK_LATER.includes(s.verdict);
  if (LOOK_LATER.includes(s.verdict) && !spotCheck) {
    incomplete.push(`${tag}: ${s.verdict}${s.notes.length ? ` (${s.notes[0]})` : ''}`);
  }
  return { fail, incomplete, spotCheck };
}

/**
 * Decide a run: PASS, FAIL or INCOMPLETE, from the project, the ledger entries and what was found on disk (ctx).
 * The rules apply in the order the plan gives them.
 */
export function evaluateCheck(project, entries, ctx) {
  const fail = [];
  const incomplete = [];
  const integrity = [];
  const res = {
    status: null, fail, incomplete, integrity, rows: [], cells: [], spot_checks: [], counts: emptyCounts(),
    lock: null, verifier: null, tool: null, build_id: null, disputes: [], waivers_used: [], baseline: null, cell_faults: [],
    earlier_disagreements: [], ledger: { entries: entries.length, last_hash: entries.length ? entries.at(-1).hash ?? null : null },
    ui: null, design: null, state: null, calibration: null,
  };
  const failRun = (line) => { fail.push(line); integrity.push(line); };

  // 1
  const init = entries[0] && entries[0].type === 'init' ? entries[0].data : null;
  if (!init) {
    failRun('ledger does not start with an init entry');
    res.status = 'FAIL';
    return res;
  }
  res.lock = init.lock;
  res.tool = init.tool;
  res.build_id = init.build_id;
  res.disputes = entries.filter((e) => e.type === 'dispute').map((e) => e.data);

  // 2
  for (const p of ctx.chain_problems) failRun(`Ledger integrity: ${p}.`);
  for (const p of ctx.lock_problems) failRun(p);
  // On purpose: an init entry that recorded no gate scripts makes every script read as added, which fails the check.
  for (const line of gateScriptLines(init.skill_hashes || {}, ctx.current_skill_hashes)) failRun(line);
  if (init.signature && init.signature.checked && !init.signature.ok) failRun(`Code signature check failed: ${init.signature.detail}`);

  // 3
  if (ctx.current_build_id === null) failRun(`The app at ${init.artifact} is missing.`);
  else if (ctx.current_build_id !== init.build_id) failRun('The app on disk is not the build this run was started for. Start a new run for the new build.');

  // 4, 5, 6
  if (init.lock.draft) incomplete.push(`This run is a draft: ${init.lock.draft_reason}`);
  if (ctx.decisions_changed) {
    incomplete.push('owner-decisions.json changed after this run started. Outside a repository nothing shows who changed it, so this run does not use the change. Start a new run to use it.');
  }
  const designEval = project.design && Array.isArray(project.design.rules) && project.design.rules.length > 0
    ? evaluateDesign(project, entries, { build_id: init.build_id })
    : { ui: null, fail: [], incomplete: [], integrity: [], counts: null };
  const hasUi = Boolean(designEval.ui);

  const hasStatePillar = entries.some((e) => e.type === 'state-check')
    || Boolean(ctx.verification_contract || project.verificationContract)
    || (Array.isArray(project.stateSpecs) && project.stateSpecs.length > 0);
  const stateEval = hasStatePillar ? evaluateState(project, entries, { build_id: init.build_id }) : null;
  const hasState = Boolean(stateEval && stateEval.specs.length > 0);

  const listed = project.rows.length > 0 || project.realWorld.cases.length > 0 || hasUi || hasState;
  if (!listed) incomplete.push('Nothing is listed to check.');

  // 7
  const elsewhere = new Set();
  const stateElsewhere = new Set();
  for (const e of entries) {
    if (e.type === 'feature' && e.data.build_id_at_record !== init.build_id && !elsewhere.has(e.data.row)) {
      elsewhere.add(e.data.row);
      failRun(`${e.data.row}: recorded against a different build`);
    }
    if (e.type === 'state-check' && e.data?.build_id_at_record !== init.build_id && !stateElsewhere.has(e.data.spec_id)) {
      stateElsewhere.add(e.data.spec_id);
      failRun(`State check ${e.data.spec_id}: recorded against a different build`);
    }
  }

  // 8
  for (const row of project.rows) {
    const s = rowStatus(row, entries, project.decisions.rulings);
    res.rows.push(s);
    const lines = rowLines(row, s);
    fail.push(...lines.fail);
    incomplete.push(...lines.incomplete);
    if (lines.spotCheck) res.spot_checks.push(s);
  }

  // 9
  const cells = evaluateCells(project, entries, { build_id: init.build_id, artifact_path: ctx.artifact_path });
  res.cells = cells.cells;
  fail.push(...cells.fail);
  incomplete.push(...cells.incomplete);
  res.waivers_used = cells.waivers_used;
  res.cell_faults = cells.faults;

  // 9b: Pillar 4 — UI adherence (when project has a design contract with rules)
  if (hasUi) {
    res.ui = designEval.ui;
    res.design = designEval.ui;
    integrity.push(...designEval.integrity);
    fail.push(...designEval.fail);
    incomplete.push(...designEval.incomplete);
  }

  // 9c: Pillar 3 — State & property-based testing (when state-check entries or VERIFICATION.md exist)
  if (stateEval) {
    res.state = { ...stateEval, checks: stateEval.specs };
    for (const line of stateEval.integrity || []) {
      if (!integrity.includes(line)) integrity.push(line);
    }
    for (const line of stateEval.fail || []) {
      if (!fail.includes(line)) fail.push(line);
    }
    incomplete.push(...stateEval.incomplete);
  }

  // 10
  const anyWorking = res.rows.some((s) => s.verdict === 'working')
    || res.cells.some((c) => c.status === 'PASSED')
    || (res.ui && res.ui.pairs.some((p) => p.status === 'conforms'))
    || (res.state && res.state.specs.some((s) => s.verdict === 'pass'));
  if (listed && !anyWorking) {
    incomplete.push('Nothing was shown working.');
  }

  // 11
  res.calibration = calibrationStatus(project, ctx.fixtures);
  incomplete.push(...fixtureLines(ctx.fixtures, project));
  if (project.realWorld.audit?.require_known_good === true && res.calibration.has_cases && !res.calibration.has_known_good && ctx.fixtures !== null) {
    incomplete.push('No known-good recordings are listed, so the frame detector has not been calibrated against false alarms.');
  }

  // 12
  const checkers = checkerEntries(entries);
  if (checkers.some((e) => e.data.verdict === 'disagree')) fail.push('The independent checker disagreed with the results. Read its notes.');
  else if (checkers.length === 0) incomplete.push('No independent checker verdict recorded after the last result.');
  res.earlier_disagreements = earlierDisagreements(entries);
  for (const d of res.earlier_disagreements) if (d.cleared_by === null) incomplete.push(earlierLine(d));
  const latest = checkers.at(-1);
  res.verifier = latest ? { verdict: latest.data.verdict, model: latest.data.model, tool: latest.data.tool, context: latest.data.context } : null;

  // 12b: what worked at the baseline (only when a baseline is given)
  if (ctx.baseline) {
    const { baseline } = ctx;
    res.comparison = compareToBaseline(baseline, res, project.decisions.rulings);
    res.baseline = {
      build_id: baseline.build_id,
      protected: (baseline.protected.rows?.length || 0)
        + (baseline.protected.cells?.length || 0)
        + (baseline.protected.ui?.length || 0)
        + (baseline.protected.state?.length || 0),
      entry_hash: baseline.entry_hash ?? null,
    };
    for (const id of res.comparison.newly_broken) fail.push(`Regression: ${id} worked at baseline and does not now.`);
    for (const id of res.comparison.missing) fail.push(`Protected check ${id} was removed.`);
    for (const id of res.comparison.not_reshown) incomplete.push(`${id} worked at baseline and was not shown again.`);
  }

  // 13
  res.counts = { rows: countRows(res.rows), cells: countCells(res.cells) };
  if (hasUi && designEval.counts) res.counts.design = designEval.counts;
  if (hasState && stateEval.counts) res.counts.state = stateEval.counts;
  res.status = fail.length ? 'FAIL' : incomplete.length ? 'INCOMPLETE' : 'PASS';
  return res;
}
