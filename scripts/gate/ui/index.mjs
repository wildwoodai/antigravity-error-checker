/**
 * Barrel & Wave-3 integration layer for the upgraded Plan 1B UI Adherence Engine.
 *
 * Exports:
 * - `evaluateDesign`
 * - `designBaselineFrom` (plus `makeDesignBaseline`, `compareDesignBaseline`)
 * - `uiFindingsFrom`
 * - `recordUiHelpers`
 * - `uiNoteHelpers`
 * - All pure sub-module APIs from `colors.mjs`, `contract.mjs`, `measure.mjs`, `lint.mjs`, `infer.mjs`
 *
 * Zero circular imports (depends only on leaf modules `../hashing.mjs`, `../signals.mjs`, and `./*.mjs`).
 * Zero external dependencies; Node 24 built-ins only.
 */

import fs from 'node:fs';
import path from 'node:path';
import { sha256, sha256File } from '../hashing.mjs';
import { SIGNAL_KINDS } from '../signals.mjs';

import * as colors from './colors.mjs';
import * as contract from './contract.mjs';
import * as measure from './measure.mjs';
import * as lint from './lint.mjs';
import * as infer from './infer.mjs';

export * from './colors.mjs';
export * from './contract.mjs';
export * from './measure.mjs';
export * from './lint.mjs';
export * from './infer.mjs';

const { shownValue } = colors;
const { PROPERTIES, buildDesign, toleranceFor, designQuestions } = contract;
const { checkMeasurement, isDuplicateMeasurement, evaluateMeasurement } = measure;
const { collectSourceFiles, lintSource, prioritizeLeads, formatLeadLine, renderLintListing } = lint;
const { inferRules, PROPERTY_WORDS } = infer;

const fingerprint = (parts) => sha256(parts.join('|')).slice(0, 12);
const isFile = (p) => fs.existsSync(p) && fs.statSync(p).isFile();
const hashOrNull = (p) => (isFile(p) ? sha256File(p) : null);

const HIGH_SIGNALS = new Set(['crash', 'hang']);
const BROKEN_UI = new Set(['deviates']);
const LOOK_LATER_UI = new Set(['unmeasured', 'no-match', 'not-shown']);
const WORKS_UI = new Set(['conforms']);

const PAIR_RANK = {
  deviates: 4,
  unmeasured: 3,
  conforms: 2,
  'no-match': 1,
  'not-shown': 0,
};

const HOW_WORDS = {
  style: 'read from computed style',
  ax: 'read from the accessibility tree',
  debug: "read from the app's debug switch",
  pixels: 'read from pixels',
  frame: 'worked out from element frames',
};

const SOURCE_WORDS = {
  'token-file': 'the token file',
  'written-rule': 'a written design rule',
  'mock-up': 'a mock-up',
  platform: 'platform guidelines',
  owner: 'your rule',
  'rest-of-app': 'only what the rest of the app does',
  preset: 'the design preset',
};

function ensureBuiltDesign(rawDesign) {
  if (!rawDesign) return null;
  if (Array.isArray(rawDesign.rules) && Array.isArray(rawDesign.screens) && rawDesign.tolerances && rawDesign.tolerances.colour !== undefined) {
    return rawDesign;
  }
  const problems = [];
  const built = buildDesign(rawDesign, problems);
  return problems.length === 0 ? built : null;
}

/**
 * Compute latest ruling per rule key (fixing historical-ruling bug B2).
 */
export function latestRuleRulings(rulings) {
  const map = new Map();
  for (const g of Array.isArray(rulings) ? rulings : []) {
    if (g && typeof g.rule === 'string' && g.rule !== '') {
      map.set(g.rule, g);
    }
  }
  return map;
}

/** Determine rule class (`judged` | `inferred` | `spot-check`) from the latest owner ruling. */
export function ruleClass(rule, rulings = []) {
  const latest = latestRuleRulings(rulings).get(rule.id);
  if (latest && latest.ruling === 'spot-check-only') return 'spot-check';
  if (rule.source !== 'rest-of-app' || (latest && latest.ruling === 'confirmed')) return 'judged';
  return 'inferred';
}

/** Human-readable expected clause for a deviation. */
export function expectedWords(design, rule, deviation) {
  if (rule.type && rule.type !== 'property') {
    return String(deviation.expected);
  }
  const propInfo = PROPERTIES[rule.property];
  const kind = propInfo?.kind || 'text';
  if (rule.expect && ('min' in rule.expect || 'max' in rule.expect || 'min_token' in rule.expect || 'max_token' in rule.expect)) {
    return deviation.expected_token
      ? `${deviation.expected} (${deviation.expected_token})`
      : String(deviation.expected);
  }
  if (rule.expect && 'group' in rule.expect) {
    const valStr = shownValue(kind, deviation.expected);
    return deviation.expected_token
      ? `one of ${rule.expect.group} (nearest ${deviation.expected_token} ${valStr})`
      : `one of ${rule.expect.group}`;
  }
  const valStr = shownValue(kind, deviation.expected);
  return deviation.expected_token ? `${valStr} (${deviation.expected_token})` : valStr;
}

/** Human-readable actual clause for a deviation (including alpha mismatch note when applicable). */
export function actualWords(design, rule, deviation) {
  const propInfo = PROPERTIES[deviation.property] || PROPERTIES[rule.property];
  const kind = propInfo?.kind;
  const valStr = kind && (typeof deviation.actual === 'number' || typeof deviation.actual === 'boolean' || kind === 'colour' || kind === 'text')
    ? shownValue(kind, deviation.actual)
    : String(deviation.actual);
  const parts = [valStr];
  if (deviation.alpha_difference !== null && deviation.alpha_difference !== undefined && deviation.alpha_difference > 0.02) {
    parts.push(`(alpha differs by ${Number(deviation.alpha_difference).toFixed(2)})`);
  }
  if (deviation.how === 'pixels') {
    parts.push('(read from pixels)');
  }
  return parts.join(' ');
}

/** Full single-line deviation summary (`<element> <property> expected <expected>, got <actual>`). */
export function deviationWords(design, rule, deviation) {
  return `${deviation.element} ${deviation.property} expected ${expectedWords(design, rule, deviation)}, got ${actualWords(design, rule, deviation)}`;
}

/** Human-readable subject description of a rule (`Every button`, `Every panel`, etc.). */
export function ruleSubject(rule) {
  const sel = rule.select || {};
  const parts = [];
  if (sel.component) parts.push(sel.component.join(' / '));
  if (sel.role) parts.push(sel.role.join(' / '));
  if (sel.id) parts.push(`#${sel.id.join(', #')}`);
  if (parts.length === 0) return 'Every element';
  return `Every ${parts.join(' ')}`;
}

function attachNoteConfirmations(noteEntries, pairs) {
  return (noteEntries || []).map((e) => {
    const d = e.data;
    let confirmed_by = null;
    if (d.element) {
      const hit = pairs.find(
        (p) => p.screen === d.screen
          && p.variant === d.variant
          && p.status === 'deviates'
          && p.deviations.some((dev) => dev.element === d.element),
      );
      if (hit) confirmed_by = hit.key;
    }
    return {
      seq: e.seq,
      screen: d.screen,
      variant: d.variant,
      element: d.element ?? null,
      note: d.note,
      evidence: d.evidence,
      context: d.context,
      confirmed_by,
    };
  });
}

/**
 * Evaluate the UI design pillar from `(project, entries)`.
 * Pure function ready to wire directly into `evaluateCheck` in Wave 3.
 *
 * Returns `{ ui: UiEvaluation | null, fail: string[], incomplete: string[], integrity: string[], counts: object | null }`.
 */
export function evaluateDesign(project, entries = [], opts = {}) {
  const design = ensureBuiltDesign(project?.design);
  if (!design || design.rules.length === 0) {
    return { ui: null, fail: [], incomplete: [], integrity: [], counts: null };
  }

  const initEntry = entries.find((e) => e.type === 'init');
  const expectedBuildId = opts.build_id ?? initEntry?.data?.build_id ?? null;
  const rulings = project?.decisions?.rulings || [];

  const uiEntries = entries.filter((e) => e.type === 'ui' || e.type === 'ui-measurement');
  const lintEntries = entries.filter((e) => e.type === 'ui-lint');
  const noteEntries = entries.filter((e) => e.type === 'ui-note');

  const fail = [];
  const incomplete = [];
  const integrity = [];

  // 1. Check build-id consistency and always-on signals across all `ui` entries
  const wrongBuildCells = new Set();
  const signalFailures = [];
  for (const e of uiEntries) {
    const cellId = `${e.data.screen}::${e.data.variant}`;
    if (expectedBuildId && e.data.build_id_at_record && e.data.build_id_at_record !== expectedBuildId && !wrongBuildCells.has(cellId)) {
      wrongBuildCells.add(cellId);
      const line = `${e.data.screen} / ${e.data.variant}: measured on a different build`;
      fail.push(line);
      integrity.push(line);
    }
    for (const sigLine of e.data.signal_problems || []) {
      const line = `${e.data.screen} / ${e.data.variant}: ${sigLine}`;
      fail.push(line);
      signalFailures.push({
        cell: cellId,
        screen: e.data.screen,
        variant: e.data.variant,
        line: sigLine,
        context: e.data.context,
      });
    }
  }

  // 2. Cells in contract screen/variant order
  const cells = [];
  for (const screen of design.screens) {
    for (const variant of screen.variants) {
      const cellEntries = uiEntries.filter((e) => e.data.screen === screen.id && e.data.variant === variant);
      const nonBlocked = cellEntries.filter((e) => !e.data.blocked);
      const blocked = cellEntries.filter((e) => e.data.blocked);
      if (nonBlocked.length > 0) {
        cells.push({ screen: screen.id, variant, status: 'measured', reason: null });
      } else if (blocked.length > 0) {
        cells.push({ screen: screen.id, variant, status: 'blocked', reason: blocked.at(-1).data.blocked });
      } else {
        cells.push({ screen: screen.id, variant, status: 'not-measured', reason: null });
      }
    }
  }

  // 3. Pairs (rule x applicable screen/variant cell), worst-wins across all non-blocked entries
  const pairs = [];
  const rulesOut = [];

  for (const rule of design.rules) {
    const cls = ruleClass(rule, rulings);
    const rulePairs = [];

    for (const cell of cells) {
      if (rule.select?.screen && !rule.select.screen.includes(cell.screen)) continue;
      if (rule.select?.variant && !rule.select.variant.includes(cell.variant)) continue;

      const cellEntries = uiEntries.filter(
        (e) => e.data.screen === cell.screen && e.data.variant === cell.variant && !e.data.blocked,
      );

      let status = 'not-shown';
      let matched = 0;
      let measured = 0;
      const deviations = [];
      const devSeen = new Set();
      const devContexts = [];
      const devEvidence = [];
      const allContexts = [];
      const allEvidence = [];

      for (const e of cellEntries) {
        const rr = (e.data.result?.rules || []).find((r) => r.rule === rule.id);
        if (!rr) continue;
        let entryStatus;
        if (rr.deviations && rr.deviations.length > 0) entryStatus = 'deviates';
        else if (rr.matched > 0 && rr.measured < rr.matched) entryStatus = 'unmeasured';
        else if (rr.matched > 0 && rr.measured === rr.matched) entryStatus = 'conforms';
        else entryStatus = 'no-match';

        if (PAIR_RANK[entryStatus] > PAIR_RANK[status]) {
          status = entryStatus;
          matched = rr.matched;
          measured = rr.measured;
        }

        const evPaths = (e.data.evidence || []).filter((x) => x.exists).map((x) => x.path);
        if (e.data.context && !allContexts.includes(e.data.context)) allContexts.push(e.data.context);
        for (const p of evPaths) if (!allEvidence.includes(p)) allEvidence.push(p);

        if (rr.deviations && rr.deviations.length > 0) {
          if (e.data.context && !devContexts.includes(e.data.context)) devContexts.push(e.data.context);
          for (const p of evPaths) if (!devEvidence.includes(p)) devEvidence.push(p);
          for (const dev of rr.deviations) {
            const dk = `${dev.element}\0${dev.property}\0${JSON.stringify(dev.actual)}`;
            if (!devSeen.has(dk)) {
              devSeen.add(dk);
              deviations.push(dev);
            }
          }
        }
      }

      const key = `${rule.id}@${cell.screen}::${cell.variant}`;
      const pair = {
        key,
        rule: rule.id,
        screen: cell.screen,
        variant: cell.variant,
        status,
        matched,
        measured,
        deviations,
        contexts: deviations.length > 0 ? devContexts : allContexts,
        evidence: deviations.length > 0 ? devEvidence : allEvidence,
      };
      pairs.push(pair);
      rulePairs.push(pair);
    }

    let ruleStatus = 'not-shown';
    for (const p of rulePairs) {
      if (PAIR_RANK[p.status] > PAIR_RANK[ruleStatus]) ruleStatus = p.status;
    }
    const conforming = rulePairs.filter((p) => p.status === 'conforms').length;
    rulesOut.push({
      id: rule.id,
      class: cls,
      status: ruleStatus,
      pairs: rulePairs.length,
      conforming,
    });
  }

  // 4. Build fail & incomplete lines in deterministic order
  for (const cell of cells) {
    if (cell.status === 'not-measured') {
      incomplete.push(`${cell.screen} / ${cell.variant}: not measured`);
    } else if (cell.status === 'blocked') {
      incomplete.push(`${cell.screen} / ${cell.variant}: blocked (${cell.reason})`);
    }
  }

  for (const rOut of rulesOut) {
    const rule = design.rules.find((r) => r.id === rOut.id);
    const rulePairs = pairs.filter((p) => p.rule === rOut.id);
    for (const p of rulePairs) {
      if (p.status === 'deviates') {
        const first = p.deviations[0];
        const more = p.deviations.length > 1 ? `, and ${p.deviations.length - 1} more` : '';
        const baseLine = `${rule.id} on ${p.screen} / ${p.variant}: ${deviationWords(design, rule, first)}${more}`;
        if (rOut.class === 'inferred') {
          incomplete.push(`${baseLine}. Inferred from the rest of the app. Needs your ruling.`);
        } else {
          fail.push(baseLine);
        }
      } else if (p.status === 'unmeasured' && rOut.class !== 'spot-check') {
        incomplete.push(
          `${rule.id} on ${p.screen} / ${p.variant}: ${p.matched - p.measured} of ${p.matched} matching element(s) expose no ${rule.property}`,
        );
      }
    }
    if (rOut.status === 'no-match') {
      incomplete.push(`${rule.id}: no measured element matches it`);
    }
  }

  const latestLint = lintEntries.length ? lintEntries.at(-1).data : null;
  if (design.source_lint && !latestLint) {
    incomplete.push('The source lint was not run.');
  }

  const spot_checks = rulesOut.filter((r) => r.class === 'spot-check' && r.status === 'unmeasured');
  const notes = attachNoteConfirmations(noteEntries, pairs);

  const counts = {
    rules: {
      total: rulesOut.length,
      conforming: rulesOut.filter((r) => r.status === 'conforms').length,
      deviating: rulesOut.filter((r) => r.status === 'deviates').length,
      unmeasured: rulesOut.filter((r) => r.status === 'unmeasured' && r.class !== 'spot-check').length,
      not_shown: rulesOut.filter((r) => r.status === 'no-match' || r.status === 'not-shown').length,
      look_yourself: spot_checks.length,
      inferred: rulesOut.filter((r) => r.class === 'inferred').length,
    },
    cells: {
      total: cells.length,
      measured: cells.filter((c) => c.status === 'measured').length,
      blocked: cells.filter((c) => c.status === 'blocked').length,
      not_measured: cells.filter((c) => c.status === 'not-measured').length,
    },
  };

  return {
    ui: {
      rules: rulesOut,
      pairs,
      cells,
      spot_checks,
      lint: latestLint,
      notes,
      signal_failures: signalFailures,
    },
    fail,
    incomplete,
    integrity,
    counts,
  };
}

/** Build the UI section of a baseline entry from either `res` or `uiEval`. */
export function makeDesignBaseline(resOrUi) {
  const ui = resOrUi?.ui !== undefined ? resOrUi.ui : resOrUi;
  if (!ui || !Array.isArray(ui.pairs)) return null;
  const classByRule = new Map((ui.rules || []).map((r) => [r.id, r.class]));
  const list = ui.pairs.map((p) => ({
    key: p.key,
    status: p.status,
    class: classByRule.get(p.rule) || 'judged',
  }));
  const protectedKeys = list.filter((p) => WORKS_UI.has(p.status)).map((p) => p.key);
  return { ui: list, protected: protectedKeys };
}

/**
 * Compare current UI evaluation against a baseline, respecting the LATEST `removed`
 * ruling for either `<rule>` or `<screen>::<variant>` (fixes historical-removed bug B2).
 */
export function compareDesignBaseline(baseline, resOrUi, rulings = []) {
  const ui = resOrUi?.ui !== undefined ? resOrUi.ui : resOrUi;
  const baseList = Array.isArray(baseline?.ui) ? baseline.ui : [];
  const protectedIds = Array.isArray(baseline?.protected?.ui)
    ? baseline.protected.ui
    : Array.isArray(baseline?.protected)
      ? baseline.protected
      : [];

  const then = new Map(baseList.map((p) => [p.key, p.status]));
  const isProtected = new Set(protectedIds);
  const currentPairs = ui && Array.isArray(ui.pairs) ? ui.pairs : [];
  const classByRule = new Map((ui?.rules || []).map((r) => [r.id, r.class]));

  // Only LATEST ruling counts as removed!
  const latestMap = latestRuleRulings(rulings);
  const isRuledRemoved = (pairKey) => {
    const [ruleId, cellKey] = pairKey.split('@');
    const ruleLatest = latestMap.get(ruleId);
    if (ruleLatest && ruleLatest.ruling === 'removed') return true;
    const cellLatest = latestMap.get(cellKey);
    if (cellLatest && cellLatest.ruling === 'removed') return true;
    const pairLatest = latestMap.get(pairKey);
    if (pairLatest && pairLatest.ruling === 'removed') return true;
    return false;
  };

  const wasBroken = (key) => BROKEN_UI.has(then.get(key));
  const currentKeys = new Set(currentPairs.map((p) => p.key));

  return {
    newly_broken: currentPairs
      .filter((p) => isProtected.has(p.key) && BROKEN_UI.has(p.status))
      .map((p) => p.key),
    not_reshown: currentPairs
      .filter((p) => isProtected.has(p.key) && LOOK_LATER_UI.has(p.status) && classByRule.get(p.rule) !== 'spot-check')
      .map((p) => p.key),
    newly_visible: currentPairs
      .filter((p) => !isProtected.has(p.key) && !wasBroken(p.key) && BROKEN_UI.has(p.status))
      .map((p) => p.key),
    fixed: currentPairs
      .filter((p) => wasBroken(p.key) && WORKS_UI.has(p.status))
      .map((p) => p.key),
    missing: protectedIds.filter((key) => !currentKeys.has(key) && !isRuledRemoved(key)),
  };
}

/**
 * Unified baseline helper: callable as `designBaselineFrom(res)` (returns baseline data)
 * AND exposes `.make(...)` and `.compare(baseline, res, rulings)`.
 */
export function designBaselineFrom(resOrUi) {
  return makeDesignBaseline(resOrUi);
}
designBaselineFrom.make = makeDesignBaseline;
designBaselineFrom.compare = compareDesignBaseline;

/**
 * Produce rank-3 / rank-4 (or rank-2 regression) UI findings from `evaluateDesign` output.
 * Also emits rank-1 / rank-2 signal findings when always-on signals fail during UI measurement.
 */
export function uiFindingsFrom(project, entries = [], resOrUi, comparison = null) {
  const ui = resOrUi?.ui !== undefined ? resOrUi.ui : resOrUi;
  const design = ensureBuiltDesign(project?.design);
  if (!ui || !design) return [];

  const cmp = comparison || resOrUi?.comparison || null;
  const broken = new Set((cmp && cmp.newly_broken) || []);
  const classByRule = new Map((ui.rules || []).map((r) => [r.id, r.class]));
  const found = new Map();

  const add = (finding, contexts) => {
    const rank = broken.has(finding.ref) ? Math.min(finding.rank, 2) : finding.rank;
    const have = found.get(finding.fingerprint);
    if (!have) found.set(finding.fingerprint, { ...finding, rank, contexts: [...new Set(contexts)] });
    else for (const c of contexts) if (!have.contexts.includes(c)) have.contexts.push(c);
  };

  for (const pair of ui.pairs || []) {
    if (pair.status !== 'deviates' || !pair.deviations.length) continue;
    const rule = design.rules.find((r) => r.id === pair.rule);
    if (!rule) continue;
    const cls = classByRule.get(pair.rule) || 'judged';
    const first = pair.deviations[0];
    const more = pair.deviations.length > 1 ? `, and ${pair.deviations.length - 1} more` : '';
    add({
      fingerprint: fingerprint(['ui', pair.rule, pair.screen, pair.variant]),
      kind: 'ui',
      ref: pair.key,
      summary: `${pair.rule} on ${pair.screen} / ${pair.variant}: ${deviationWords(design, rule, first)}${more}`,
      expected: expectedWords(design, rule, first),
      actual: actualWords(design, rule, first),
      rank: cls === 'inferred' ? 4 : 3,
      contexts: [],
      deviations: pair.deviations,
    }, pair.contexts || []);
  }

  for (const sf of ui.signal_failures || []) {
    const sigKind = String(sf.line).split(':')[0];
    add({
      fingerprint: fingerprint(['ui-signal', sf.cell, sigKind]),
      kind: 'signal',
      ref: sf.cell,
      summary: `${sf.screen} / ${sf.variant}: ${sf.line}`,
      expected: null,
      actual: null,
      rank: HIGH_SIGNALS.has(sigKind) ? 1 : 2,
      contexts: [],
    }, sf.context ? [sf.context] : []);
  }

  return [...found.values()];
}

/**
 * Helpers for `record-ui`, `ui-lint`, `ui-infer`, and `decide --rule` CLI integration in Wave 3.
 */
export const recordUiHelpers = {
  loadAndValidateMeasurement(design, filePath, displayPath = filePath) {
    if (!design) throw new Error('this project has no design contract (design-contract.json)');
    const abs = path.resolve(filePath);
    let rawText;
    try {
      rawText = fs.readFileSync(abs, 'utf8');
    } catch {
      throw new Error(`measurement ${displayPath}: cannot be read`);
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error(`measurement ${displayPath}: is not valid JSON`);
    }
    checkMeasurement(design, parsed, displayPath);
    return { absPath: abs, sha256: sha256File(abs), measurement: parsed };
  },

  resolveEvidence(measurementAbsPath, evidenceList) {
    const base = path.dirname(measurementAbsPath);
    return (Array.isArray(evidenceList) ? evidenceList : []).map((rel) => {
      const p = path.resolve(base, rel);
      const sha = hashOrNull(p);
      return { path: p, exists: sha !== null, sha256: sha };
    });
  },

  isDuplicateMeasurement,

  prepareUiRecord(design, entries, { measurementFile, displayPath = measurementFile, context, buildIdAtRecord }) {
    const { absPath, sha256: measurement_sha256, measurement: m } = recordUiHelpers.loadAndValidateMeasurement(
      design,
      measurementFile,
      displayPath,
    );
    const evidence = recordUiHelpers.resolveEvidence(absPath, m.evidence);
    if (!m.blocked && !evidence.some((ev) => ev.exists)) {
      throw new Error(`measurement ${displayPath}: no evidence file exists. Give a screenshot of the screen as it was measured.`);
    }

    const dup = isDuplicateMeasurement(entries, { measurement_sha256, evidence, context: String(context) });
    if (dup.duplicate) throw new Error(dup.reason);

    const evalRes = m.blocked ? null : evaluateMeasurement(design, m);
    const entryData = {
      screen: m.screen,
      variant: m.variant,
      context: String(context),
      build_id_at_record: buildIdAtRecord,
      measurement_file: absPath,
      measurement_sha256,
      evidence,
      blocked: m.blocked ?? null,
      result: evalRes ? { rules: evalRes.rules } : null,
      signal_problems: evalRes ? evalRes.signal_problems : [],
    };

    const summaryLines = [];
    if (m.blocked) {
      summaryLines.push(`[mqa] ${m.screen} / ${m.variant}: blocked (${m.blocked})`);
    } else {
      const measuredCount = evalRes.rules.filter((r) => r.measured > 0).length;
      const devCount = evalRes.rules.reduce((sum, r) => sum + r.deviations.length, 0);
      summaryLines.push(`[mqa] ${m.screen} / ${m.variant}: ${measuredCount} rule(s) measured, ${devCount} deviation(s)`);
      if (devCount > 0 || evalRes.signal_problems.length > 0) {
        summaryLines.push('[mqa] this measurement now counts against the build. Fix the app, or ask the owner whether the rule is right. Measuring again does not clear it.');
      }
    }

    return { entryData, summaryLines };
  },

  prepareUiLintRecord(root, runDir, design, nextSeq) {
    if (!design) throw new Error('this project has no design contract (design-contract.json)');
    if (!design.source_lint) throw new Error('the design contract has no source_lint, so there is nothing to scan');
    const { files, skipped } = collectSourceFiles(root, design);
    const scan = lintSource(design, files);
    const prioritized = prioritizeLeads(scan.leads, 50);
    const listingPath = path.join(path.resolve(runDir), `ui-lint-${nextSeq}.md`);
    const listingContent = renderLintListing({
      filesCount: files.length,
      counts: scan.counts,
      unused_tokens: scan.unused_tokens,
      leads: scan.leads,
      skipped,
    });
    const total = scan.counts.token_exists + scan.counts.near_token + scan.counts.no_token;

    const entryData = {
      sets: design.source_lint.sets,
      files: files.length,
      skipped,
      counts: scan.counts,
      unused_tokens: scan.unused_tokens,
      leads: prioritized,
      listing: listingPath,
      listing_sha256: sha256(listingContent),
    };

    const summaryLines = [
      `[mqa] source lint: ${files.length} file(s) scanned, ${total} hard-coded value(s): ${scan.counts.token_exists} where a token exists, ${scan.counts.near_token} near a token, ${scan.counts.no_token} that match no token`,
      `[mqa] listing written to ${listingPath}`,
    ];
    if (scan.unused_tokens.length > 0) {
      summaryLines.push(`[mqa] tokens the source never names: ${scan.unused_tokens.join(', ')}`);
    }
    if (skipped.length > 0) {
      summaryLines.push(`[mqa] ${skipped.length} file(s) not read: ${skipped.join(', ')}`);
    }

    return { entryData, listingPath, listingContent, summaryLines };
  },

  prepareUiInfer(design, entries, rulings = []) {
    if (!design) throw new Error('this project has no design contract (design-contract.json)');
    const latestByCell = new Map();
    for (const e of entries || []) {
      if ((e.type !== 'ui' && e.type !== 'ui-measurement') || !e.data || e.data.blocked) continue;
      latestByCell.set(`${e.data.screen}::${e.data.variant}`, e);
    }
    if (latestByCell.size === 0) throw new Error('no measurement is recorded in this run');

    const measurements = [];
    for (const e of latestByCell.values()) {
      const f = e.data.measurement_file;
      if (!isFile(f)) throw new Error(`measurement ${f}: cannot be read`);
      if (sha256File(f) !== e.data.measurement_sha256) {
        throw new Error(`measurement ${f} changed after it was recorded`);
      }
      measurements.push(JSON.parse(fs.readFileSync(f, 'utf8')));
    }

    const { proposals, unresolved, suppressed } = inferRules(design, measurements, rulings);
    const summaryLines = [
      `[mqa] ${measurements.length} measurement(s) read, ${proposals.length} proposal(s)`,
    ];
    for (const p of proposals) {
      const kind = PROPERTIES[p.rule.property]?.kind || 'text';
      const expStr = p.rule.expect.token
        ? `${shownValue(kind, design.tokens.find((t) => t.id === p.rule.expect.token)?.value)} (${p.rule.expect.token})`
        : shownValue(kind, p.rule.expect.value);
      const oddStr = p.odd.length
        ? `; not: ${p.odd.map((o) => `${o.screen} / ${o.variant}: ${o.element} (${shownValue(kind, o.value)})`).join(', ')}`
        : '';
      summaryLines.push(`[mqa] ${p.rule.id}: ${p.agreeing} of ${p.total} agree on ${expStr}${oddStr}`);
    }
    for (const u of unresolved) {
      const vals = Object.entries(u.values).map(([k, v]) => `${k} ${v}`).join(', ');
      summaryLines.push(`[mqa] ${u.name} ${u.property}: ${u.agreeing} of ${u.total} agree within each variant, but the value differs between variants (${vals}) and no token holds it. Add a token with a value for each variant, then a rule.`);
    }
    for (const s of suppressed) {
      summaryLines.push(`[mqa] ${s.rule_id}: not proposed, you removed it on ${s.date} (${s.reason})`);
    }

    return { proposals, unresolved, suppressed, measurementCount: measurements.length, summaryLines };
  },

  validateRuleDecision(design, { rule, ruling }) {
    if (!design) throw new Error('this project has no design contract (design-contract.json)');
    const hasRule = design.rules.some((r) => r.id === rule);
    const hasScreenCell = (() => {
      if (!String(rule).includes('::')) return false;
      const [screenId, variantId] = String(rule).split('::');
      const sc = design.screens.find((s) => s.id === screenId);
      return Boolean(sc && sc.variants.includes(variantId));
    })();

    if (ruling === 'confirmed' || ruling === 'spot-check-only') {
      if (!hasRule) throw new Error(`rule ${rule} is not in the design contract`);
      return;
    }
    if (ruling === 'removed') {
      if (hasRule) {
        throw new Error(`rule ${rule} is still in the design contract. Take it out of design-contract.json first, then record that it was removed`);
      }
      if (hasScreenCell) {
        throw new Error(`screen ${rule} is still in the design contract. Take it out of design-contract.json first, then record that it was removed`);
      }
    }
  },
};

/**
 * Helpers for `ui-note`, UI report rendering, and UI review page rendering in Wave 3.
 */
export const uiNoteHelpers = {
  validateUiNote(design, { screen, variant, note, evidencePath }) {
    if (!design) throw new Error('this project has no design contract (design-contract.json)');
    if (!design.rules || design.rules.length === 0) {
      throw new Error('the design contract has no rules, so there is no design part for a note to stand in');
    }
    const sc = design.screens.find((s) => s.id === screen);
    if (!sc) throw new Error(`unknown screen "${screen}"`);
    if (!sc.variants.includes(variant)) throw new Error(`screen ${screen} has no variant "${variant}"`);
    if (typeof note !== 'string' || note.trim() === '') throw new Error('--note must not be empty');
    const absEv = path.resolve(evidencePath);
    if (!isFile(absEv)) throw new Error(`evidence file ${evidencePath} does not exist`);
    return { absEv, evidence_sha256: sha256File(absEv) };
  },

  prepareUiNoteRecord(design, { screen, variant, element = null, note, evidencePath, context }) {
    const { absEv, evidence_sha256 } = uiNoteHelpers.validateUiNote(design, { screen, variant, note, evidencePath });
    const entryData = {
      screen,
      variant,
      element: element ? String(element) : null,
      note: String(note),
      evidence: absEv,
      evidence_sha256,
      context: String(context),
    };
    const summaryLine = `[mqa] note recorded for ${screen} / ${variant}. It is listed for the owner and changes no result.`;
    return { entryData, summaryLine };
  },

  attachNoteConfirmations,

  renderUiReportParts(project, res) {
    const ui = res?.ui;
    const design = ensureBuiltDesign(project?.design);
    if (!ui || !design) return null;

    const c = res?.counts?.design || {
      rules: {
        total: ui.rules.length,
        conforming: ui.rules.filter((r) => r.status === 'conforms').length,
        deviating: ui.rules.filter((r) => r.status === 'deviates').length,
        unmeasured: ui.rules.filter((r) => r.status === 'unmeasured' && r.class !== 'spot-check').length,
        not_shown: ui.rules.filter((r) => r.status === 'no-match' || r.status === 'not-shown').length,
        look_yourself: ui.spot_checks.length,
        inferred: ui.rules.filter((r) => r.class === 'inferred').length,
      },
      cells: {
        total: ui.cells.length,
        measured: ui.cells.filter((x) => x.status === 'measured').length,
        blocked: ui.cells.filter((x) => x.status === 'blocked').length,
        not_measured: ui.cells.filter((x) => x.status === 'not-measured').length,
      },
    };

    const countLines = [
      '| Design rules | Conforming | Deviating | Not measurable | Not shown | Look yourself |',
      '|---|---|---|---|---|---|',
      `| ${c.rules.total} | ${c.rules.conforming} | ${c.rules.deviating} | ${c.rules.unmeasured} | ${c.rules.not_shown} | ${c.rules.look_yourself} |`,
      '',
      `Screens: ${c.cells.total} listed (each variant counts), ${c.cells.measured} measured, ${c.cells.blocked} blocked, ${c.cells.not_measured} not measured.`,
    ];
    if (c.rules.inferred > 0) {
      countLines.push(
        '',
        `Of the ${c.rules.total} design rules, ${c.rules.inferred} ${c.rules.inferred === 1 ? 'is' : 'are'} inferred from the rest of the app and not confirmed.`,
      );
    }

    const latestMap = latestRuleRulings(project?.decisions?.rulings || []);
    const spot_checks = (ui.spot_checks || []).map((rOut) => {
      const rule = design.rules.find((r) => r.id === rOut.id);
      const ruling = latestMap.get(rOut.id);
      const propLabel = PROPERTY_WORDS[rule?.property] || rule?.property || '';
      return `- **${rOut.id}** ${ruleSubject(rule)}, ${propLabel}: ${ruling ? ruling.reason : ''}`;
    });

    const devLines = [];
    for (const p of ui.pairs || []) {
      if (p.status !== 'deviates') continue;
      const rule = design.rules.find((r) => r.id === p.rule);
      const variantObj = design.variants.find((v) => v.id === p.variant);
      const variantMeta = variantObj?.theme ? ` (theme ${variantObj.theme})` : '';
      const srcBase = SOURCE_WORDS[rule.source] || rule.source;
      const srcStr = rule.source_ref ? `${srcBase}, ${rule.source_ref}` : srcBase;
      const ctxCount = p.contexts.length || 1;
      devLines.push(`- **${rule.id}** on ${p.screen} / ${p.variant}${variantMeta} · rule from ${srcStr} · seen by ${ctxCount} context${ctxCount === 1 ? '' : 's'}`);
      for (const dev of p.deviations) {
        const tolClause = dev.tolerance !== null && dev.tolerance !== undefined
          ? (PROPERTIES[dev.property]?.kind === 'colour' ? ` within a colour difference of ${dev.tolerance}` : ` within ${dev.tolerance}`)
          : '';
        const diffClause = dev.alpha_difference > 0.02 && (dev.difference === 0 || (dev.tolerance !== null && dev.difference <= dev.tolerance))
          ? ` (alpha differs by ${Number(dev.alpha_difference).toFixed(2)})`
          : dev.difference !== null && dev.difference !== undefined
            ? ` (difference ${dev.difference})`
            : '';
        const howClause = HOW_WORDS[dev.how] || dev.how;
        devLines.push(`  - ${dev.element} ${dev.property}: expected ${expectedWords(design, rule, dev)}${tolClause}, got ${actualWords(design, rule, dev)}${diffClause}, ${howClause}`);
      }
      const confirmingNotes = (ui.notes || []).filter((n) => n.confirmed_by === p.key);
      for (const n of confirmingNotes) {
        devLines.push(`  - A reader also noted (context ${n.context}): ${n.note}`);
      }
      if (p.evidence.length) {
        devLines.push(`  - Evidence: ${p.evidence.map((ev) => `\`${ev}\``).join(', ')}`);
      }
    }

    const unconfirmedNotes = (ui.notes || []).filter((n) => !n.confirmed_by);
    const needs_eye = unconfirmedNotes
      .map((n) => `- **${n.screen} / ${n.variant}**${n.element ? ` ${n.element}` : ''}: ${n.note} (context ${n.context}) · evidence \`${n.evidence}\``)
      .join('\n');

    const inferredList = ui.rules.filter((r) => r.class === 'inferred').map((r) => r.id).join(', ');

    let leads = '';
    if (ui.lint) {
      const totalLeads = ui.lint.counts.token_exists + ui.lint.counts.near_token + ui.lint.counts.no_token;
      const lines = [
        `The source scan read ${ui.lint.files} file(s) and found ${totalLeads} hard-coded value(s): ${ui.lint.counts.token_exists} where a token exists, ${ui.lint.counts.near_token} near a token, ${ui.lint.counts.no_token} that match no token. They are leads for whoever fixes the app. They change no result.`,
      ];
      const shown = (ui.lint.leads || []).slice(0, 10);
      if (shown.length) {
        lines.push('', ...shown.map(formatLeadLine));
        if (totalLeads > shown.length) {
          lines.push(`- and ${totalLeads - shown.length} more in \`${ui.lint.listing}\``);
        }
      }
      if ((ui.lint.unused_tokens || []).length > 0) {
        lines.push('', `Tokens the source never names: ${ui.lint.unused_tokens.join(', ')}`);
      }
      if ((ui.lint.skipped || []).length > 0) {
        lines.push('', `Files not read: ${ui.lint.skipped.length}. The listing names them.`);
      }
      leads = lines.join('\n');
    }

    const everyCheckLines = [
      '| Design rule | Class | Result | Screens conforming |',
      '|---|---|---|---|',
      ...ui.rules.map((r) => `| ${r.id} | ${r.class} | ${r.status} | ${r.conforming} of ${r.pairs} |`),
    ];

    return {
      counts: countLines.join('\n'),
      spot_checks,
      deviations: devLines.join('\n'),
      needs_eye,
      inferred: inferredList,
      leads,
      every_check: everyCheckLines.join('\n'),
    };
  },

  renderUiReviewParts(project, res = null) {
    const design = ensureBuiltDesign(project?.design);
    if (!design || design.rules.length === 0) return null;

    const rulings = project?.decisions?.rulings || [];
    const latestMap = latestRuleRulings(rulings);

    const rules = design.rules.map((r) => {
      const propLabel = PROPERTY_WORDS[r.property] || r.property;
      const srcBase = SOURCE_WORDS[r.source] || r.source;
      const latest = latestMap.get(r.id);
      const ruledSuffix = latest && latest.ruling === 'confirmed' ? `, confirmed by you on ${latest.date}` : '';
      const srcText = r.source_ref ? `${srcBase}, ${r.source_ref}${ruledSuffix}` : `${srcBase}${ruledSuffix}`;
      const tol = toleranceFor(design, r, 'style');
      const tolText = tol !== null && tol !== undefined
        ? (PROPERTIES[r.property]?.kind === 'colour' ? `, within a colour difference of ${tol}` : `, within ${tol}`)
        : '';
      return `- **${r.id}** ${ruleSubject(r)}: ${propLabel}${tolText}. *(Source: ${srcText})*`;
    });

    const screens = design.screens.map((s) => `- **${s.id}** (${s.open}): ${s.variants.join(', ')}`);

    const questions = designQuestions(design, rulings, { includeInferred: true }).map((q) => (
      q.rule ? `- **${q.rule}** ${q.text}` : `- ${q.text}`
    ));

    const not_shown = [];
    const not_followed = [];
    if (res?.ui) {
      for (const cell of res.ui.cells) {
        if (cell.status === 'not-measured') not_shown.push(`- **${cell.screen} / ${cell.variant}** not measured`);
        else if (cell.status === 'blocked') not_shown.push(`- **${cell.screen} / ${cell.variant}** blocked: ${cell.reason}`);
      }
      for (const rOut of res.ui.rules) {
        const rule = design.rules.find((r) => r.id === rOut.id);
        if (rOut.status === 'no-match') not_shown.push(`- **${rule.id}** no measured element matches it`);
        for (const p of res.ui.pairs.filter((x) => x.rule === rOut.id)) {
          if (p.status === 'unmeasured' && rOut.class !== 'spot-check') {
            not_shown.push(`- **${rule.id} on ${p.screen} / ${p.variant}** ${p.matched - p.measured} of ${p.matched} matching element(s) expose no ${rule.property}`);
          }
          if (p.status === 'deviates' && rOut.class === 'inferred' && p.deviations.length) {
            not_followed.push(`- **${rule.id} on ${p.screen} / ${p.variant}** ${deviationWords(design, rule, p.deviations[0])}`);
          }
        }
      }
    }

    const decide = 'For a design rule, name it with `--rule` in place of `--row`: `decide --project . --rule <id> --ruling confirmed|spot-check-only|removed --reason "<why>"`. A value you say is not a rule is taken out of the design contract first; `removed` then records why.';

    return { rules, screens, questions, not_shown, not_followed, decide };
  },
};
