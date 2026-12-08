import fs from 'node:fs';
import path from 'node:path';
import { readLedger, chainProblems } from './ledger.mjs';

const BROKEN_NOW = ['not-working', 'FAILED', 'deviates', 'fail'];
const LOOK_LATER_NOW = ['blocked', 'inconclusive', 'untested', 'UNTESTED', 'unmeasured', 'no-match', 'not-shown'];
const WORKS_NOW = ['working', 'PASSED', 'conforms', 'pass'];

const cellKey = (c) => `${c.case}::${c.media}`;

/** Map each key in `field` (or any field name in an array) to its latest ruling in `rulings` (append-only log: latest ruling always wins). */
export function latestRulingsByKey(rulings, field = 'row') {
  const fields = Array.isArray(field) ? field : [field];
  const latest = new Map();
  for (const g of Array.isArray(rulings) ? rulings : []) {
    if (!g || typeof g !== 'object') continue;
    for (const f of fields) {
      if (typeof g[f] === 'string' && g[f] !== '') latest.set(g[f], g);
    }
  }
  return latest;
}

/** Build a generic pillar baseline slice (`{ entries, protected }`) for composable UI & State baselines. */
export function makePillarBaseline(items, { idOf = (x) => x.key ?? x.id, stateOf = (x) => x.status ?? x.verdict, projectItem = (x) => x } = {}) {
  const list = Array.isArray(items) ? items : [];
  const entries = list.map(projectItem);
  const protectedIds = list.filter((x) => WORKS_NOW.includes(stateOf(x))).map(idOf);
  return { entries, protected: protectedIds };
}

/** Compare one pillar's baseline slice against current items using latest-ruling removal semantics. */
export function comparePillarItems({ baselineItems = [], protectedIds = [], currentItems = [], isRemoved = () => false, skipNotReshown = () => false }) {
  const then = new Map(baselineItems.map((b) => [b.id, b.state]));
  const isProtected = new Set(protectedIds);
  const wasBroken = (id) => BROKEN_NOW.includes(then.get(id));
  const pick = (keep) => currentItems.filter(keep).map((i) => i.id);
  return {
    newly_broken: pick((i) => isProtected.has(i.id) && BROKEN_NOW.includes(i.state)),
    not_reshown: pick((i) => isProtected.has(i.id) && LOOK_LATER_NOW.includes(i.state) && !skipNotReshown(i)),
    newly_visible: pick((i) => !isProtected.has(i.id) && !wasBroken(i.id) && BROKEN_NOW.includes(i.state)),
    fixed: pick((i) => wasBroken(i.id) && WORKS_NOW.includes(i.state)),
    missing: protectedIds.filter((id) => !currentItems.some((i) => i.id === id) && !isRemoved(id)),
  };
}

/** What works on a build: every row, cell (and optional UI / State slice) as it stands, plus the protected list. */
export function makeBaseline(res) {
  const rows = res.rows.map((s) => ({ id: s.id, verdict: s.verdict, class: s.class }));
  const cells = res.cells.map((c) => ({ key: cellKey(c), status: c.status }));
  const base = {
    build_id: res.build_id,
    rows,
    cells,
    protected: {
      rows: rows.filter((r) => r.verdict === 'working').map((r) => r.id),
      cells: cells.filter((c) => c.status === 'PASSED').map((c) => c.key),
    },
  };
  if (res.ui && Array.isArray(res.ui.pairs)) {
    const classOf = new Map((res.ui.rules || []).map((r) => [r.id, r.class]));
    const uiSlice = makePillarBaseline(res.ui.pairs, {
      idOf: (p) => p.key,
      stateOf: (p) => p.status,
      projectItem: (p) => ({ key: p.key, status: p.status, class: classOf.get(p.rule) || p.class || 'judged' }),
    });
    base.ui = uiSlice.entries;
    base.protected.ui = uiSlice.protected;
  }
  if (res.state && Array.isArray(res.state.checks)) {
    const stateSlice = makePillarBaseline(res.state.checks, {
      idOf: (s) => s.id ?? s.spec_id,
      stateOf: (s) => s.verdict ?? s.status,
      projectItem: (s) => ({ id: s.id ?? s.spec_id, verdict: s.verdict ?? s.status }),
    });
    base.state = stateSlice.entries;
    base.protected.state = stateSlice.protected;
  }
  return base;
}

function uiPairRemoved(key, latestRuleRulings) {
  const at = key.indexOf('@');
  if (at === -1) return latestRuleRulings.get(key)?.ruling === 'removed';
  const rule = key.slice(0, at);
  const cell = key.slice(at + 1);
  return latestRuleRulings.get(rule)?.ruling === 'removed' || latestRuleRulings.get(cell)?.ruling === 'removed';
}

/**
 * Set the current result against a baseline. `rulings` is the owner's rulings: only the LATEST ruling for a
 * row, cell key, UI rule/screen, or state check counts when deciding whether a protected check may leave.
 * Each list holds row ids, then cell keys, then (when present) UI pair keys and state check ids.
 */
export function compareToBaseline(baseline, res, rulings) {
  const latestRow = latestRulingsByKey(rulings, 'row');
  const latestRule = latestRulingsByKey(rulings, 'rule');
  const latestState = latestRulingsByKey(rulings, ['property', 'state', 'row']);

  const rowCellCmp = comparePillarItems({
    baselineItems: [
      ...(baseline.rows || []).map((r) => ({ id: r.id, state: r.verdict })),
      ...(baseline.cells || []).map((c) => ({ id: c.key, state: c.status })),
    ],
    protectedIds: [...(baseline.protected?.rows || []), ...(baseline.protected?.cells || [])],
    currentItems: [
      ...(res.rows || []).map((r) => ({ id: r.id, state: r.verdict, row: r })),
      ...(res.cells || []).map((c) => ({ id: cellKey(c), state: c.status, row: null })),
    ],
    // A row ruled spot-check-only is the owner's to look at: Task 8 lists it under the spot checks and nowhere else.
    skipNotReshown: (i) => !!(i.row && i.row.class === 'spot-check'),
    isRemoved: (id) => latestRow.get(id)?.ruling === 'removed',
  });

  const hasUi = Array.isArray(baseline.ui) || Array.isArray(baseline.protected?.ui) || Boolean(res.ui && Array.isArray(res.ui.pairs));
  const uiRuleClasses = new Map((res.ui?.rules || []).map((r) => [r.id, r.class]));
  const uiCmp = hasUi ? comparePillarItems({
    baselineItems: (baseline.ui || []).map((p) => ({ id: p.key, state: p.status })),
    protectedIds: baseline.protected?.ui || [],
    currentItems: (res.ui?.pairs || []).map((p) => ({ id: p.key, state: p.status, ruleClass: uiRuleClasses.get(p.rule) || p.class })),
    skipNotReshown: (i) => i.ruleClass === 'spot-check',
    isRemoved: (key) => uiPairRemoved(key, latestRule),
  }) : null;

  const hasState = Array.isArray(baseline.state) || Array.isArray(baseline.protected?.state) || Boolean(res.state && Array.isArray(res.state.checks));
  const stateCmp = hasState ? comparePillarItems({
    baselineItems: (baseline.state || []).map((s) => ({ id: s.id ?? s.spec_id, state: s.verdict ?? s.status })),
    protectedIds: baseline.protected?.state || [],
    currentItems: (res.state?.checks || []).map((s) => ({ id: s.id ?? s.spec_id, state: s.verdict ?? s.status })),
    isRemoved: (id) => latestState.get(id)?.ruling === 'removed',
  }) : null;

  const merge = (field) => [
    ...rowCellCmp[field],
    ...(uiCmp ? uiCmp[field] : []),
    ...(stateCmp ? stateCmp[field] : []),
  ];
  return {
    newly_broken: merge('newly_broken'),
    not_reshown: merge('not_reshown'),
    newly_visible: merge('newly_visible'),
    fixed: merge('fixed'),
    missing: merge('missing'),
  };
}

/**
 * The latest `baseline` entry of the ledger in `runDir`, with the hash of that entry as `entry_hash`. The ledger is the
 * baseline; baseline.json is never read.
 */
export function readBaseline(runDir) {
  const ledgerPath = path.join(runDir, 'ledger.jsonl');
  if (!fs.existsSync(ledgerPath)) throw new Error(`no baseline was recorded in ${runDir}`);
  const entries = readLedger(ledgerPath);
  const problems = chainProblems(entries);
  if (problems.length) throw new Error(`the ledger in ${runDir} is broken: ${problems[0]}`);
  const latest = entries.filter((e) => e.type === 'baseline').at(-1);
  if (!latest) throw new Error(`no baseline was recorded in ${runDir}`);
  return { ...latest.data, entry_hash: latest.hash };
}
