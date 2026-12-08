import { sha256 } from './hashing.mjs';
import { uiFindingsFrom } from './ui/index.mjs';
import { stateFindingsFrom } from './state/index.mjs';

/** The first 12 hex characters of the sha256 of the parts joined with `|`. */
export const fingerprint = (parts) => sha256(parts.join('|')).slice(0, 12);

const HIGH_SIGNALS = ['crash', 'hang'];
const LOWER_GLITCHES = ['UNEXPECTED_DIALOG', 'DRAG_MISS'];

/** The word before the first colon of a signal line: `crash`, `hang`, `error`, `console_error`, `http_error` or `dialog`. */
const signalKind = (line) => String(line).split(':')[0];

/**
 * The findings of a result: one per fingerprint, in the order rows come in the feature map and then the faults of runs.
 * `res` is what evaluateCheck returned; nothing is decided again here. Rank is computed from the row's class and
 * `destructive`, the kind of fault and `res.comparison`.
 */
export function findingsFrom(project, entries, res) {
  const broken = new Set((res.comparison && res.comparison.newly_broken) || []);
  const found = new Map();
  const add = (finding, contexts) => {
    const rank = broken.has(finding.ref) ? Math.min(finding.rank, 2) : finding.rank;
    const have = found.get(finding.fingerprint);
    if (!have) found.set(finding.fingerprint, { ...finding, rank, contexts: [...new Set(contexts)] });
    else for (const c of contexts) if (!have.contexts.includes(c)) have.contexts.push(c);
  };

  for (const row of project.rows) {
    const status = res.rows.find((s) => s.id === row.id);
    if (!status) continue;
    const tag = `${row.id} ${row.trigger}`;
    const judged = status.class !== 'current-behaviour';
    const rowRank = judged ? (row.destructive ? 1 : 2) : 4;
    const features = entries.filter((e) => e.type === 'feature' && e.data.row === row.id);
    const failed = features.filter((e) => e.data.result && e.data.result.verdict === 'not-working');

    for (const e of failed) {
      for (const c of e.data.result.checks || []) {
        if (c.ok !== false) continue;
        const a = c.assertion;
        add({
          fingerprint: fingerprint(['feature', row.id, a.channel, a.target, a.property, a.op]), kind: 'feature', ref: row.id,
          summary: `${tag}: expected ${c.expected}, got ${c.actual}`, expected: c.expected, actual: c.actual, rank: rowRank, contexts: [],
        }, [e.data.context]);
      }
    }
    for (const e of failed) {
      for (const line of e.data.result.signal_problems || []) {
        const kind = signalKind(line);
        add({
          fingerprint: fingerprint(['signal', row.id, kind]), kind: 'signal', ref: row.id,
          summary: `${tag}: ${line}`, expected: null, actual: null, rank: HIGH_SIGNALS.includes(kind) ? 1 : 2, contexts: [],
        }, [e.data.context]);
      }
    }
    const reading = status.failures.find((f) => f.what === 'reading');
    if (reading) {
      const cited = entries.filter((e) => e.type === 'reading' && e.data.row === row.id && e.data.verdict === 'not-working')
        .map((e) => features.find((f) => f.seq === e.data.record))
        .filter(Boolean).map((f) => f.data.context);
      add({
        fingerprint: fingerprint(['reading', row.id]), kind: 'reading', ref: row.id,
        summary: `${tag}: both readers saw it not working`, expected: reading.expected, actual: reading.actual, rank: rowRank, contexts: [],
      }, cited);
    }
    if (status.flaky) {
      add({
        fingerprint: fingerprint(['flaky', row.id]), kind: 'flaky', ref: row.id,
        summary: `${tag}: passes and fails on the same build`, expected: null, actual: null, rank: rowRank, contexts: [],
      }, failed.map((e) => e.data.context));
    }
  }

  for (const f of res.cell_faults || []) {
    const [kase, media] = f.cell.split('::');
    if (f.kind === 'glitch') {
      add({
        fingerprint: fingerprint(['glitch', f.cell, f.type]), kind: 'glitch', ref: f.cell, summary: `${kase} / ${media}: ${f.type}`,
        expected: null, actual: null, rank: LOWER_GLITCHES.includes(f.type) ? 2 : 1, contexts: [],
      }, [f.context]);
    } else {
      add({
        fingerprint: fingerprint(['case', f.cell, f.expectation]), kind: 'case', ref: f.cell,
        summary: `${kase} / ${media}: expectation ${f.expectation} failed — ${f.text}`, expected: null, actual: null, rank: 2, contexts: [],
      }, [f.context]);
    }
  }
  if (res.ui) {
    for (const f of uiFindingsFrom(project, entries, res, res.comparison)) {
      add(f, f.contexts || []);
    }
  }
  if (res.state) {
    for (const f of stateFindingsFrom(res.state, [...broken])) {
      add(f, f.contexts || []);
    }
  }
  return [...found.values()];
}

/**
 * Group findings into issues with the `triage` entries of the ledger, in order. A finding is under the cause of the
 * latest entry that names it, else under its own fingerprint. A dismissal counts only for the fingerprints it covers.
 */
export function issuesFrom(findings, triageEntries) {
  const data = triageEntries.map((e) => e.data);
  const groupings = data.filter((d) => d.dismiss !== true && d.finding !== undefined);
  const dismissals = data.filter((d) => d.dismiss === true);
  const causeOf = (f) => (groupings.findLast((g) => g.finding === f.fingerprint) || { cause: f.fingerprint }).cause;

  // Deduplicate identical fingerprints while preserving first-seen order and object references when unique.
  const uniqueFindings = [];
  const byFp = new Map();
  for (const f of findings) {
    const existing = byFp.get(f.fingerprint);
    if (!existing) {
      byFp.set(f.fingerprint, { idx: uniqueFindings.length, cloned: false });
      uniqueFindings.push(f);
    } else {
      let target = uniqueFindings[existing.idx];
      if (!existing.cloned) {
        target = { ...target, contexts: [...new Set(target.contexts || [])] };
        uniqueFindings[existing.idx] = target;
        existing.cloned = true;
      }
      target.rank = Math.min(target.rank, f.rank);
      for (const c of f.contexts || []) if (!target.contexts.includes(c)) target.contexts.push(c);
    }
  }

  const byCause = new Map();
  for (const f of uniqueFindings) {
    const cause = causeOf(f);
    if (!byCause.has(cause)) byCause.set(cause, []);
    byCause.get(cause).push(f);
  }
  const issues = [];
  for (const [cause, members] of byCause) {
    const titled = groupings.findLast((g) => g.cause === cause && typeof g.title === 'string');
    const latest = dismissals.findLast((d) => d.cause === cause);
    const reproduced = members.some((f) => f.contexts.length >= 2);
    const covered = !!latest && members.every((f) => (latest.covers || []).includes(f.fingerprint));
    issues.push({
      cause, title: titled ? titled.title : members[0].summary, rank: Math.min(...members.map((f) => f.rank)), findings: members,
      reproduced, status: covered ? 'dismissed' : reproduced ? 'open' : 'unconfirmed',
      dismissed: covered ? { fault: latest.fault, reason: latest.reason } : null,
    });
  }
  return issues.sort((a, b) => a.rank - b.rank || (a.cause < b.cause ? -1 : a.cause > b.cause ? 1 : 0));
}
