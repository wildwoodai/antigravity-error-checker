import { isIndependent } from './project.mjs';
import { evaluateAssertion } from './assertions.mjs';
import { signalProblems } from './signals.mjs';

export const VERDICTS = ['working', 'not-working', 'blocked', 'inconclusive', 'untested'];

const result = (verdict, { strength = null, machine_ok = false, checks, notes = [], signal_problems, before_checks, negative_checks }) => ({
  verdict, strength, machine_ok, checks, notes, signal_problems,
  ...(before_checks !== undefined ? { before_checks } : {}),
  ...(negative_checks !== undefined ? { negative_checks } : {}),
});

const falseNote = (c) => `expected ${c.expected}, got ${c.actual}`;

function negativeAssertionsOf(row) {
  const nc = row && row.negative_contract;
  if (Array.isArray(nc)) return nc;
  if (nc && typeof nc === 'object' && Array.isArray(nc.assert)) return nc.assert;
  return [];
}

/** Number of clean passing trials required for a row (`pass^k`). Defaults to 1 unless configured on the row. */
export function requiredTrials(row) {
  if (row && Number.isInteger(row.min_trials) && row.min_trials >= 1) return row.min_trials;
  if (row && Number.isInteger(row.trials) && row.trials >= 1) return row.trials;
  if (row && (row.pass_k === true || row.require_pass_k === true)) {
    const highRisk = row.risk === 'state' || row.destructive === true || row.tier === 'media' || row.rank === 1;
    return highRisk ? 3 : 1;
  }
  return 1;
}

// Decides one record. The rules run in order and the first match wins.
export function judgeRecord(row, obs) {
  const o = obs !== null && typeof obs === 'object' ? obs : {};
  const assertions = Array.isArray(row && row.assert) ? row.assert : [];
  const checks = assertions.map((assertion) => ({
    assertion: assertion !== null && typeof assertion === 'object' ? { ...assertion } : assertion,
    ...evaluateAssertion(assertion, o),
  }));
  const beforeAsserts = Array.isArray(row && row.before_assert) ? row.before_assert : [];
  const beforeChecks = beforeAsserts.length
    ? beforeAsserts.map((assertion) => ({
      assertion: assertion !== null && typeof assertion === 'object' ? { ...assertion } : assertion,
      ...evaluateAssertion(assertion, { after: o.before }),
    }))
    : undefined;
  const negAsserts = negativeAssertionsOf(row);
  const negChecks = negAsserts.length
    ? negAsserts.map((assertion) => ({
      assertion: assertion !== null && typeof assertion === 'object' ? { ...assertion } : assertion,
      ...evaluateAssertion(assertion, o),
    }))
    : undefined;
  const allChecks = negChecks ? [...checks, ...negChecks] : checks;
  const extra = { before_checks: beforeChecks, negative_checks: negChecks };
  const { collected, problems } = signalProblems(o.signals);

  if (problems.length) return result('not-working', { signal_problems: problems, checks: allChecks, notes: problems, ...extra });
  if (o.blocked) return result('blocked', { signal_problems: problems, checks: allChecks, notes: [String(o.blocked)], ...extra });
  if (checks.some((c) => c.ok === false)) {
    return result('not-working', { signal_problems: problems, checks: allChecks, notes: checks.filter((c) => c.ok === false).map(falseNote), ...extra });
  }
  if (negChecks && negChecks.some((c) => c.ok === false)) {
    const notes = negChecks.filter((c) => c.ok === false).map((c) => `negative contract: ${falseNote(c)}`);
    return result('not-working', { signal_problems: problems, checks: allChecks, notes, ...extra });
  }
  if (!collected) return result('inconclusive', { signal_problems: problems, checks: allChecks, notes: ['always-on signals were not collected'], ...extra });
  if (o.input === 'shortcut' && !(row && row.allow_shortcut)) {
    return result('inconclusive', { signal_problems: problems, checks: allChecks, notes: ['the trigger was not real input'], ...extra });
  }
  if (beforeChecks && beforeChecks.some((c) => c.ok === false)) {
    const notes = beforeChecks.filter((c) => c.ok === false).map((c) => `precondition failed: ${falseNote(c)}`);
    return result('inconclusive', { signal_problems: problems, checks: allChecks, notes, ...extra });
  }
  if (beforeChecks && beforeChecks.some((c) => c.ok === null)) {
    const notes = beforeChecks.filter((c) => c.ok === null).map((c) => `could not check precondition ${c.expected} (${c.actual})`);
    return result('inconclusive', { signal_problems: problems, checks: allChecks, notes, ...extra });
  }
  if (checks.some((c) => c.ok === null)) {
    return result('inconclusive', { signal_problems: problems, checks: allChecks, notes: checks.filter((c) => c.ok === null).map((c) => `could not check ${c.expected} (${c.actual})`), ...extra });
  }
  if (negChecks && negChecks.some((c) => c.ok === null)) {
    const notes = negChecks.filter((c) => c.ok === null).map((c) => `could not check negative contract ${c.expected} (${c.actual})`);
    return result('inconclusive', { signal_problems: problems, checks: allChecks, notes, ...extra });
  }
  if (allChecks.length === 0) return result('inconclusive', { signal_problems: problems, checks: allChecks, machine_ok: true, notes: ['needs two readings'], ...extra });
  return result('working', { strength: 'machine', machine_ok: true, checks: allChecks, signal_problems: problems, ...extra });
}

const latestBy = (list, keep) => list.filter(keep).at(-1);

function rowClass(row, rulings) {
  const ruling = latestBy(rulings, (r) => r && r.row === row.id);
  if (ruling && ruling.ruling === 'spot-check-only') return 'spot-check';
  if (isIndependent(row.source) || (ruling && ruling.ruling === 'confirmed')) return 'judged';
  return 'current-behaviour';
}

const readingsOf = (row, readings) =>
  readings.filter((r) => r && r.row === row.id && (r.role === 'tester' || r.role === 'checker'));

function needsTwoReadings(row) {
  const hasAsserts = (Array.isArray(row.assert) && row.assert.length > 0) || negativeAssertionsOf(row).length > 0;
  return Boolean(row.needs_reading) || !hasAsserts;
}

/**
 * True when an individual record actually passed on this build:
 * - For machine-checked rows: `machine_ok` is true and no `not-working` reading cites this record.
 * - For reading-only / `needs_reading` rows: `machine_ok` is true AND this record has agreeing `working`
 *   readings from both tester and checker (and no `not-working` reading citing it).
 */
function recordPassed(row, rec, mine) {
  if (!rec || !rec.machine_ok) return false;
  const own = rec.seq !== undefined ? mine.filter((r) => r.record === rec.seq) : [];
  if (own.some((r) => r.verdict === 'not-working')) return false;
  if (!needsTwoReadings(row)) return true;
  if (own.length === 0) return false;
  const t = latestBy(own, (r) => r.role === 'tester');
  const c = latestBy(own, (r) => r.role === 'checker');
  return Boolean(t && c && t.verdict === 'working' && c.verdict === 'working');
}

function decide(row, records, readings) {
  const base = { strength: null, flaky: false, notes: [] };
  if (records.length === 0) return { ...base, verdict: 'untested', notes: ['no result recorded'] };

  const mine = readingsOf(row, readings);
  if (records.some((r) => r.verdict === 'not-working')) {
    const notes = [...new Set(records.filter((r) => r.verdict === 'not-working').flatMap((r) => r.notes || []))];
    return { ...base, verdict: 'not-working', flaky: records.some((r) => recordPassed(row, r, mine)), notes };
  }
  // Every reading of the row counts, of any record and at any time, machine-checked or not.
  const said = (role, verdict) => mine.some((r) => r.role === role && r.verdict === verdict);
  if (said('tester', 'not-working') && said('checker', 'not-working')) {
    return { ...base, verdict: 'not-working', flaky: records.some((r) => recordPassed(row, r, mine)), notes: ['both readers saw it not working'] };
  }
  if (!records.some((r) => r.machine_ok)) {
    const last = records.at(-1);
    return { ...base, verdict: last.verdict, notes: [...(last.notes || [])] };
  }
  const anyNo = mine.some((r) => r.verdict === 'not-working');
  const neededTrials = requiredTrials(row);
  if (!needsTwoReadings(row)) {
    if (anyNo) return { ...base, verdict: 'inconclusive', notes: ['a reader saw it not working'] };
    const passed = records.filter((r) => recordPassed(row, r, mine)).length;
    if (passed < neededTrials) {
      return { ...base, verdict: 'inconclusive', notes: [`pass^${neededTrials} requires ${neededTrials} passing trial(s), only ${passed} recorded`] };
    }
    return { ...base, verdict: 'working', strength: 'machine' };
  }

  // Each accepted record needs its own two readings: a reading is of the record it cites.
  const accepted = records.filter((r) => r.machine_ok);
  const judgeOwn = (rec) => {
    const own = mine.filter((r) => rec.seq !== undefined && r.record === rec.seq);
    if (own.length === 0) return 'needs two readings';
    const t = latestBy(own, (r) => r.role === 'tester');
    const c = latestBy(own, (r) => r.role === 'checker');
    if (!t || !c) return 'one reading only';
    if (anyNo) return 'readings disagree';
    return t.verdict === 'working' && c.verdict === 'working' ? null : 'readings disagree';
  };
  for (const rec of accepted) {
    const note = judgeOwn(rec);
    if (note) return { ...base, verdict: 'inconclusive', notes: [accepted.length > 1 ? `${note} (record #${rec.seq})` : note] };
  }
  if (accepted.length < neededTrials) {
    return { ...base, verdict: 'inconclusive', notes: [`pass^${neededTrials} requires ${neededTrials} passing trial(s), only ${accepted.length} recorded`] };
  }
  return { ...base, verdict: 'working', strength: 'two-readings' };
}

function failuresOf(row, records, readings) {
  const out = [];
  const seen = new Set();
  const add = (f) => {
    const key = JSON.stringify(f);
    if (!seen.has(key)) { seen.add(key); out.push(f); }
  };
  for (const rec of records.filter((r) => r.verdict === 'not-working')) {
    for (const ch of rec.checks || []) {
      if (ch.ok === false) add({ what: 'assertion', expected: ch.expected, actual: ch.actual });
    }
    for (const line of rec.signal_problems || []) add({ what: 'signal', expected: null, actual: line });
  }
  const mine = readingsOf(row, readings);
  const no = (role) => mine.filter((r) => r.role === role && r.verdict === 'not-working');
  if (no('tester').length && no('checker').length) {
    add({ what: 'reading', expected: row.expected, actual: no('checker').at(-1).observed });
  }
  return out;
}

// Rolls one row's records, readings and rulings up into the row's status.
export function rollUpRow(row, records, readings, rulings) {
  const recs = Array.isArray(records) ? records : [];
  const reads = Array.isArray(readings) ? readings : [];
  const rules = Array.isArray(rulings) ? rulings : [];
  const d = decide(row, recs, reads);
  return {
    id: row.id,
    verdict: d.verdict,
    strength: d.strength,
    flaky: d.flaky,
    class: rowClass(row, rules),
    notes: d.notes,
    failures: d.verdict === 'not-working' ? failuresOf(row, recs, reads) : [],
  };
}

/** A row's status taken from ledger entries: its records (each with its entry's seq) and its readings, in order. */
export function rowStatus(row, entries, rulings) {
  const mine = entries.filter((e) => e.data && e.data.row === row.id);
  const records = mine.filter((e) => e.type === 'feature').map((e) => ({ ...e.data.result, seq: e.seq }));
  const readings = mine.filter((e) => e.type === 'reading').map((e) => e.data);
  return rollUpRow(row, records, readings, rulings);
}
