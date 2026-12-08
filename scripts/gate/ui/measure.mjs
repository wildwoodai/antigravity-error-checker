/**
 * Deterministic UI measurement validator, geometry/contrast deriver,
 * duplicate-measurement identity guard, and full rule + 9-craft-rule evaluator.
 *
 * Zero external dependencies; Node 24 built-ins only.
 */

import { SIGNAL_KINDS, signalProblems } from '../signals.mjs';
import {
  KIND_WORDS,
  isValue,
  canonicalValue,
  shownValue,
  compareValues,
  compareColors,
  colorCandidateScore,
  compositeOver,
  contrastRatio,
  parseColor,
} from './colors.mjs';
import {
  PROPERTIES,
  candidatesOf,
  boundsOf,
  toleranceFor,
  DEFAULT_TOLERANCES,
} from './contract.mjs';

export const HOWS = ['style', 'ax', 'debug', 'pixels'];

const FP_EPS = 1e-9;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);

function round2(n) {
  const v = Math.round((n + Number.EPSILON) * 100) / 100;
  return Object.is(v, -0) ? 0 : v;
}

const MEASUREMENT_FIELDS = new Set([
  'screen',
  'variant',
  'blocked',
  'elements',
  'evidence',
  'signals',
  'captured_at',
  'color_space',
  'viewport',
  'device_scale',
  'driver',
]);

const ELEMENT_FIELDS = new Set([
  'id',
  'role',
  'component',
  'label',
  'parent',
  'frame',
  'props',
  'text',
  'tag',
  'interactive',
  'z_index',
  'crop',
]);

const PROP_FIELDS = new Set(['value', 'how', 'color_space', 'background']);

/**
 * Validate a Measurement JSON object against the design contract.
 * Refuses malformed fields, unknown/verdict fields, derived properties, and invalid values.
 * Allows optional `signals`, `captured_at`, `color_space`, `viewport`, `device_scale`, `driver`.
 */
export function checkMeasurement(design, m, file = '<measurement>') {
  const refuse = (what) => {
    throw new Error(`measurement ${file}: ${what}`);
  };
  if (!isObject(m)) refuse('must be a JSON object');

  for (const key of Object.keys(m)) {
    if (!MEASUREMENT_FIELDS.has(key)) refuse(`unknown field "${key}"`);
  }

  const screen = design.screens.find((s) => s.id === m.screen);
  if (!screen) refuse(`unknown screen "${m.screen}"`);
  if (!screen.variants.includes(m.variant)) refuse(`screen ${screen.id} has no variant "${m.variant}"`);

  if ('captured_at' in m && m.captured_at !== undefined) {
    if (typeof m.captured_at !== 'string' || m.captured_at.trim() === '') {
      refuse('"captured_at" must be a non-empty string');
    }
  }

  if ('signals' in m && m.signals !== undefined) {
    if (!isObject(m.signals)) refuse('"signals" must be an object');
    for (const [kind, list] of Object.entries(m.signals)) {
      if (!SIGNAL_KINDS.includes(kind)) refuse(`signals has unknown kind "${kind}"`);
      if (!Array.isArray(list) || !list.every((x) => typeof x === 'string')) {
        refuse(`signals.${kind} must be a list of strings`);
      }
    }
  }

  if (!Array.isArray(m.evidence) || !m.evidence.every((x) => typeof x === 'string')) {
    refuse('"evidence" must be a list of strings');
  }

  const hasBlocked = 'blocked' in m && m.blocked !== undefined && m.blocked !== null;
  if (hasBlocked) {
    if (typeof m.blocked !== 'string' || m.blocked.trim() === '') {
      refuse('"blocked" must be a non-empty string');
    }
    if ('elements' in m && m.elements !== undefined) {
      if (!Array.isArray(m.elements)) refuse('"elements" must be a list');
      if (m.elements.length > 0) {
        refuse('"blocked" is given with elements. Give the reason or what was measured, not both');
      }
    }
    return;
  }

  if (!Array.isArray(m.elements)) refuse('"elements" must be a list');
  if (m.elements.length === 0) refuse('no elements, and no "blocked" reason');

  const ids = new Set();
  const byId = new Map();

  m.elements.forEach((el, idx) => {
    if (!isObject(el)) refuse(`element #${idx + 1} is not an object`);
    if (typeof el.id !== 'string' || el.id.trim() === '') refuse(`element #${idx + 1} has no id`);
    if (ids.has(el.id)) refuse(`element id "${el.id}" is listed twice`);
    ids.add(el.id);
    byId.set(el.id, el);

    if (typeof el.role !== 'string' || el.role.trim() === '') refuse(`element ${el.id} has no role`);
    for (const k of Object.keys(el)) {
      if (!ELEMENT_FIELDS.has(k)) refuse(`element ${el.id} has unknown field "${k}"`);
    }
    for (const tf of ['component', 'label', 'text', 'tag', 'crop']) {
      if (tf in el && el[tf] !== undefined && el[tf] !== null && typeof el[tf] !== 'string') {
        refuse(`element ${el.id} ${tf} must be text`);
      }
    }
    if ('interactive' in el && el.interactive !== undefined && typeof el.interactive !== 'boolean') {
      refuse(`element ${el.id} interactive must be a boolean`);
    }
    if ('z_index' in el && el.z_index !== undefined && !isFiniteNum(el.z_index)) {
      refuse(`element ${el.id} z_index must be a number`);
    }
    if (
      !isObject(el.frame)
      || !isFiniteNum(el.frame.x)
      || !isFiniteNum(el.frame.y)
      || !isFiniteNum(el.frame.w)
      || !isFiniteNum(el.frame.h)
      || el.frame.w < 0
      || el.frame.h < 0
    ) {
      refuse(`element ${el.id} frame must have numbers x, y, w and h`);
    }

    if ('props' in el && el.props !== undefined) {
      if (!isObject(el.props)) refuse(`element ${el.id} props must be an object`);
      for (const [propName, propVal] of Object.entries(el.props)) {
        const info = PROPERTIES[propName];
        if (!info) refuse(`element ${el.id} has unknown property "${propName}"`);
        if (info.derived) refuse(`element ${el.id} gives ${propName}, which the gate works out from frames`);
        if (!isObject(propVal) || !('value' in propVal) || !('how' in propVal)) {
          refuse(`element ${el.id} ${propName} must be { value, how }`);
        }
        for (const pk of Object.keys(propVal)) {
          if (!PROP_FIELDS.has(pk)) refuse(`element ${el.id} ${propName} has unknown field "${pk}"`);
        }
        if (!HOWS.includes(propVal.how)) {
          refuse(`element ${el.id} ${propName} has unknown how "${propVal.how}"`);
        }
        if (!isValue(info.kind, propVal.value)) {
          refuse(`element ${el.id} ${propName} value ${JSON.stringify(propVal.value)} is not ${KIND_WORDS[info.kind]}`);
        }
        if ('background' in propVal && propVal.background !== undefined && !isValue('colour', propVal.background)) {
          refuse(`element ${el.id} ${propName} background "${propVal.background}" is not a colour`);
        }
      }
    }
  });

  // Verify parent references and detect cycles
  for (const el of m.elements) {
    if (el.parent === undefined || el.parent === null) continue;
    if (el.parent === el.id) refuse(`element ${el.id} names itself as its parent`);
    if (!ids.has(el.parent)) refuse(`element ${el.id} names unknown parent "${el.parent}"`);
    const seen = new Set([el.id]);
    let cur = el.parent;
    while (cur !== undefined && cur !== null) {
      if (seen.has(cur)) refuse(`element ${el.id} has a parent cycle`);
      seen.add(cur);
      cur = byId.get(cur)?.parent;
    }
  }
}

/**
 * Determine whether a measurement submission is a duplicate of an earlier `ui` entry.
 *
 * Fixes Plan 1B's deterministic-JSON duplicate bug:
 * - Same `measurement_sha256` from the SAME `context` -> duplicate (blocked).
 * - Same `measurement_sha256` AND identical resolved evidence SHA-256 set from ANOTHER context
 *   -> duplicate (re-submitting the first agent's exact file+screenshot as a fake second reading).
 * - Same `measurement_sha256` from a DIFFERENT context with its OWN fresh evidence screenshot
 *   (different evidence SHA-256) -> ALLOWED (genuine independent verification of an unchanged screen!).
 */
export function isDuplicateMeasurement(existingUiEntries, { measurement_sha256, evidence = [], context }) {
  const fp = (evList) => (Array.isArray(evList) ? evList : [])
    .filter((e) => e && e.sha256)
    .map((e) => e.sha256)
    .sort()
    .join(',');

  const newEvFp = fp(evidence);

  for (const entry of existingUiEntries || []) {
    if (!entry || (entry.type !== 'ui' && entry.type !== 'ui-measurement') || !entry.data) continue;
    if (entry.data.measurement_sha256 !== measurement_sha256) continue;
    if (entry.data.context === context) {
      return {
        duplicate: true,
        seq: entry.seq,
        reason: `this measurement is already entry #${entry.seq} of this ledger. A second reading needs a measurement of its own.`,
      };
    }
    const oldEvFp = fp(entry.data.evidence);
    if (newEvFp !== '' && oldEvFp === newEvFp) {
      return {
        duplicate: true,
        seq: entry.seq,
        reason: `this measurement is already entry #${entry.seq} of this ledger. A second reading needs a measurement of its own.`,
      };
    }
  }

  return { duplicate: false, seq: null, reason: null };
}

function resolveEffectiveBackground(el, byId, variantBackground) {
  // Collect ancestor fills from outermost down to el (excluding el itself if transparent unless el has fill)
  const chain = [];
  let cur = el;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.props && cur.props.fill) {
      chain.unshift(cur.props.fill.value);
    }
    cur = cur.parent ? byId.get(cur.parent) : null;
  }
  let bg = variantBackground ? parseColor(variantBackground) : null;
  for (const colVal of chain) {
    const parsed = parseColor(colVal);
    if (!parsed) continue;
    if (!bg || parsed.a >= 1 - 1e-4) bg = parsed;
    else bg = compositeOver(parsed, bg);
  }
  return bg;
}

function parseOverflowAxes(overflowVal) {
  const raw = String(overflowVal || '').trim().toLowerCase();
  if (!raw) return { x: '', y: '' };
  const parts = raw.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return { x: parts[0], y: parts[0] };
  return { x: parts[0], y: parts[1] };
}

function isVerticalScrollContainer(el) {
  if (!el) return false;
  const { y } = parseOverflowAxes(el.props?.overflow?.value);
  if (y === 'auto' || y === 'scroll') return true;
  const tag = (el.tag || '').toLowerCase();
  const isRootScroller =
    el.id === 'window'
    || el.role === 'window'
    || tag === 'body'
    || tag === 'html'
    || ((el.id === 'app' || el.id === 'root' || el.id === '__next') && (!el.parent || el.parent === 'window'));
  return isRootScroller && y !== 'hidden' && y !== 'clip';
}

function isSidebarOrAsidePane(el) {
  if (!el) return false;
  const tag = (el.tag || '').toLowerCase();
  const role = (el.role || '').toLowerCase();
  if (tag === 'aside' || tag === 'nav') return true;
  if (role === 'complementary' || role === 'navigation') return true;
  const id = String(el.id || '');
  const atIdx = id.lastIndexOf('@');
  if (atIdx !== -1) {
    const domPath = id.slice(atIdx + 1);
    if (/(?:^|\/)(?:aside|nav)(?:\[\d+\])?(?:~\d+)?$/i.test(domPath)) return true;
  } else if (/(?:^|[-_])(?:sidebar|aside)(?:$|[-_\d])/i.test(id)) {
    return true;
  }
  return false;
}

function hasHorizontalSiblingInBand(el, siblings) {
  if (!el || !Array.isArray(siblings) || siblings.length < 2) return false;
  const f = el.frame;
  for (const other of siblings) {
    if (other.id === el.id) continue;
    const of = other.frame;
    const vOverlap = Math.min(f.y + f.h, of.y + of.h) - Math.max(f.y, of.y);
    if (vOverlap <= 1) continue;
    if (of.x >= f.x + f.w - 1 || f.x >= of.x + of.w - 1) return true;
  }
  return false;
}

function hasVerticalSiblingInColumn(el, siblings) {
  if (!el || !Array.isArray(siblings) || siblings.length < 2) return false;
  const f = el.frame;
  for (const other of siblings) {
    if (other.id === el.id) continue;
    const of = other.frame;
    const hOverlap = Math.min(f.x + f.w, of.x + of.w) - Math.max(f.x, of.x);
    if (hOverlap <= 1) continue;
    if (of.y >= f.y + f.h - 1 || f.y >= of.y + of.h - 1) return true;
  }
  return false;
}

/**
 * Derive geometric and contrast properties from element frames and props.
 * Adds `width`, `height`, `inset_*`, `horizontal_symmetry_diff`, `vertical_symmetry_diff`,
 * `padding_symmetry_diff`, `parent_overflow`, `gap_right`, `gap_below`, `sibling_overlap`,
 * and `computed_contrast_ratio` (all tagged `how: 'frame'`).
 *
 * Fixes Plan 1B's parentless-sibling gap bug: elements without a `parent` are NEVER paired
 * as siblings for `gap_right`, `gap_below`, or `sibling_overlap`.
 */
export function withGeometry(elements, opts = {}) {
  const byId = new Map();
  const out = elements.map((el) => {
    const cloned = {
      ...el,
      frame: { ...el.frame },
      props: el.props ? Object.fromEntries(Object.entries(el.props).map(([k, v]) => [k, { ...v }])) : {},
    };
    byId.set(cloned.id, cloned);
    return cloned;
  });

  // Group strictly by actual parent id (exclude parentless top-level elements!)
  const byParent = new Map();
  for (const el of out) {
    if (el.parent !== undefined && el.parent !== null) {
      if (!byParent.has(el.parent)) byParent.set(el.parent, []);
      byParent.get(el.parent).push(el);
    }
  }

  for (const el of out) {
    const f = el.frame;
    el.props.width = { value: round2(f.w), how: 'frame' };
    el.props.height = { value: round2(f.h), how: 'frame' };

    if (el.parent !== undefined && el.parent !== null && byId.has(el.parent)) {
      const parentEl = byId.get(el.parent);
      const pf = parentEl.frame;
      const insetLeft = round2(f.x - pf.x);
      const insetTop = round2(f.y - pf.y);
      const insetRight = round2((pf.x + pf.w) - (f.x + f.w));
      const insetBottom = round2((pf.y + pf.h) - (f.y + f.h));
      el.props.inset_left = { value: insetLeft, how: 'frame' };
      el.props.inset_top = { value: insetTop, how: 'frame' };
      el.props.inset_right = { value: insetRight, how: 'frame' };
      el.props.inset_bottom = { value: insetBottom, how: 'frame' };

      const siblings = byParent.get(el.parent) || [];
      if (!isSidebarOrAsidePane(el) && !hasHorizontalSiblingInBand(el, siblings)) {
        el.props.horizontal_symmetry_diff = { value: round2(Math.abs(insetLeft - insetRight)), how: 'frame' };
      }
      if (!hasVerticalSiblingInColumn(el, siblings)) {
        el.props.vertical_symmetry_diff = { value: round2(Math.abs(insetTop - insetBottom)), how: 'frame' };
      }

      const { y: parentOvY } = parseOverflowAxes(parentEl.props?.overflow?.value);
      const parentExplicitVertScroll = parentOvY === 'auto' || parentOvY === 'scroll';
      const parentVertScroll = isVerticalScrollContainer(parentEl);
      const horizOverflow = Math.max(0, -insetLeft, -insetRight);
      const vertOverflow = parentExplicitVertScroll
        ? 0
        : parentVertScroll
          ? Math.max(0, -insetTop)
          : Math.max(0, -insetTop, -insetBottom);
      el.props.parent_overflow = {
        value: round2(Math.max(horizOverflow, vertOverflow)),
        how: 'frame',
      };

      let minGapRight = Infinity;
      let minGapBelow = Infinity;
      let overlapCount = 0;

      for (const other of siblings) {
        if (other.id === el.id) continue;
        const of = other.frame;
        const vOverlap = Math.min(f.y + f.h, of.y + of.h) - Math.max(f.y, of.y);
        const hOverlap = Math.min(f.x + f.w, of.x + of.w) - Math.max(f.x, of.x);

        if (vOverlap > 1 && of.x >= f.x + f.w - 1e-6) {
          const gap = Math.max(0, of.x - (f.x + f.w));
          if (gap < minGapRight) minGapRight = gap;
        }
        if (hOverlap > 1 && of.y >= f.y + f.h - 1e-6) {
          const gap = Math.max(0, of.y - (f.y + f.h));
          if (gap < minGapBelow) minGapBelow = gap;
        }
        if ((el.z_index ?? 0) === (other.z_index ?? 0) && hOverlap > 1 && vOverlap > 1) {
          overlapCount++;
        }
      }

      if (Number.isFinite(minGapRight)) {
        el.props.gap_right = { value: round2(minGapRight), how: 'frame' };
      }
      if (Number.isFinite(minGapBelow)) {
        el.props.gap_below = { value: round2(minGapBelow), how: 'frame' };
      }
      el.props.sibling_overlap = { value: overlapCount, how: 'frame' };
    }

    if (el.props.padding_left && el.props.padding_right) {
      el.props.padding_symmetry_diff = {
        value: round2(Math.abs(el.props.padding_left.value - el.props.padding_right.value)),
        how: 'frame',
      };
    }

    if (el.props.text_colour) {
      const explicitBg = el.props.text_colour.background
        ? parseColor(el.props.text_colour.background)
        : resolveEffectiveBackground(el, byId, opts.variantBackground ?? null);
      if (explicitBg) {
        const ratio = contrastRatio(el.props.text_colour.value, explicitBg);
        if (Number.isFinite(ratio)) {
          el.props.computed_contrast_ratio = { value: round2(ratio), rawValue: ratio, how: 'frame' };
        }
      }
    }
  }

  return out;
}

function makeDeviation(m, rule, el, fields) {
  const difference = fields.difference ?? null;
  const actual = fields.actual;
  const how = fields.how || 'frame';
  return {
    // Canonical structured fields
    elementId: el.id,
    screen: m.screen,
    variant: m.variant,
    property: fields.property,
    expected: fields.expected,
    measured: actual,
    delta: difference,
    tolerance: fields.tolerance ?? null,
    severity: rule.severity || 'error',
    category: rule.category || (rule.type === 'property' ? 'token' : 'craft'),
    // Plan 1B compatibility + rich diagnostics
    element: el.id,
    role: el.role,
    component: el.component ?? null,
    expected_token: fields.expected_token ?? null,
    actual,
    difference,
    alpha_difference: fields.alpha_difference ?? null,
    delta_oklab: fields.delta_oklab ?? null,
    how,
    sure: how === 'pixels' ? 'approximate' : 'exact',
    rule_type: rule.type || 'property',
    detail: fields.detail ?? null,
  };
}

function elementMatchesSelect(el, select, byId) {
  if (!select) return true;
  if (select.role && !select.role.includes(el.role)) return false;
  if (select.component && (!el.component || !select.component.includes(el.component))) return false;
  if (select.id && !select.id.includes(el.id)) return false;
  if (select.tag && (!el.tag || !select.tag.includes(el.tag))) return false;
  if (select.parent_component) {
    const parent = el.parent ? byId.get(el.parent) : null;
    if (!parent || !parent.component || !select.parent_component.includes(parent.component)) return false;
  }
  if (select.parent_role) {
    const parent = el.parent ? byId.get(el.parent) : null;
    if (!parent || !select.parent_role.includes(parent.role)) return false;
  }
  return true;
}

function isCapsuleRadius(r, frame, isCapsuleProp) {
  if (isCapsuleProp === true) return true;
  if (typeof r !== 'number' || !Number.isFinite(r)) return false;
  if (r >= 999) return true;
  const minDim = Math.min(frame.w, frame.h);
  return minDim > 0 && r >= minDim / 2 - 1.5;
}

function evaluatePropertyRule(design, m, rule, elements, byId, variantBg) {
  const matchedEls = elements.filter((el) => elementMatchesSelect(el, rule.select, byId));
  let measured = 0;
  const deviations = [];
  const propInfo = PROPERTIES[rule.property];
  const bounds = boundsOf(design, rule, m.variant);
  const candidates = bounds ? [] : candidatesOf(design, rule, m.variant);

  for (const el of matchedEls) {
    let prop = el.props[rule.property];
    // For contrast_ratio rules, seamlessly fall back to gate-derived computed_contrast_ratio!
    if (!prop && rule.property === 'contrast_ratio' && el.props.computed_contrast_ratio) {
      prop = el.props.computed_contrast_ratio;
    }
    if (!prop) continue;
    measured++;

    const tol = toleranceFor(design, rule, prop.how);

    if (bounds) {
      // Exact raw value for contrast so 4.49 never rounds up to 4.5
      const rawVal = prop.rawValue ?? prop.value;
      const effTol = tol ?? 0;
      const minFail = bounds.min !== null && rawVal + effTol + FP_EPS < bounds.min;
      const maxFail = bounds.max !== null && rawVal - effTol - FP_EPS > bounds.max;
      if (minFail || maxFail) {
        const expectedStr = bounds.min !== null && bounds.max !== null
          ? `${bounds.min}..${bounds.max}`
          : bounds.min !== null
            ? `>= ${bounds.min}`
            : `<= ${bounds.max}`;
        const delta = minFail ? round2(bounds.min - rawVal) : round2(rawVal - bounds.max);
        const tokenRef = minFail ? bounds.min_token : bounds.max_token;
        deviations.push(makeDeviation(m, rule, el, {
          property: rule.property,
          expected: expectedStr,
          expected_token: tokenRef,
          tolerance: tol,
          actual: round2(rawVal),
          difference: delta,
          how: prop.how,
          detail: minFail
            ? `${rule.property} ${round2(rawVal)} is below minimum ${bounds.min}`
            : `${rule.property} ${round2(rawVal)} exceeds maximum ${bounds.max}`,
        }));
      }
      continue;
    }

    // Exact / tolerance token / group / value comparison
    const bg = prop.background ?? rule.background ?? (prop.how === 'pixels' ? variantBg : null);
    const compareOpts = {
      metric: rule.color_metric || 'ciede2000',
      alphaTolerance: design.tolerances?.alpha ?? DEFAULT_TOLERANCES.alpha,
      background: bg,
    };

    let conformed = false;
    let bestCandidate = null;
    let bestScore = Infinity;
    let bestCmp = null;

    for (const cand of candidates) {
      const cmp = compareValues(propInfo.kind, cand.value, prop.value, tol, compareOpts);
      if (cmp.ok) {
        conformed = true;
        break;
      }
      let score;
      if (propInfo.kind === 'colour') {
        score = colorCandidateScore(cand.value, prop.value, compareOpts);
      } else if (typeof cmp.difference === 'number') {
        score = cmp.difference;
      } else {
        score = bestCandidate === null ? 0 : Infinity;
      }
      if (score < bestScore) {
        bestScore = score;
        bestCandidate = cand;
        bestCmp = cmp;
      }
    }

    if (!conformed && bestCandidate) {
      deviations.push(makeDeviation(m, rule, el, {
        property: rule.property,
        expected: canonicalValue(propInfo.kind, bestCandidate.value),
        expected_token: bestCandidate.token,
        tolerance: tol,
        actual: canonicalValue(propInfo.kind, prop.value),
        difference: bestCmp.difference ?? null,
        alpha_difference: bestCmp.alphaMismatch ? bestCmp.alphaDifference : null,
        delta_oklab: bestCmp.deltaEOK ?? null,
        how: prop.how,
        detail: bestCmp.reason ?? null,
      }));
    }
  }

  return { rule: rule.id, matched: matchedEls.length, measured, deviations };
}

/**
 * Evaluate each of the 9 generalized structural craft rules deterministically.
 */
function evaluateCraftRule(design, m, rule, elements, byId) {
  const matchedEls = elements.filter((el) => elementMatchesSelect(el, rule.select, byId));
  const params = rule.params || {};
  const deviations = [];
  let measured = 0;

  switch (rule.type) {
    // (1) Zero square corners on interactive/card surfaces
    case 'no_square_corners': {
      const minRadius = params.min_radius ?? 1;
      const defaultComponents = new Set(['shell', 'card', 'panel', 'modal', 'sheet', 'banner', 'header', 'dock', 'button', 'input', 'pill', 'badge', 'chip']);
      const defaultRoles = new Set(['button', 'textbox', 'combobox', 'dialog', 'tab']);
      const hasExplicitSelect = rule.select && Object.keys(rule.select).some((k) => !['screen', 'variant'].includes(k));

      const targets = hasExplicitSelect
        ? matchedEls
        : matchedEls.filter((el) => (
          defaultRoles.has(el.role)
          || (el.component && defaultComponents.has(el.component))
          || el.interactive === true
          || el.props.is_painted?.value === true
          || Boolean(el.props.fill || (el.props.border_width && el.props.border_width.value > 0))
        ));

      for (const el of targets) {
        if (el.props.is_flush_clipped?.value === true) continue;
        const cornerProps = ['corner_radius', 'corner_radius_tl', 'corner_radius_tr', 'corner_radius_br', 'corner_radius_bl']
          .filter((k) => el.props[k] !== undefined);
        if (cornerProps.length === 0) continue;
        measured++;
        let worstCorner = null;
        let worstVal = Infinity;
        for (const k of cornerProps) {
          const v = el.props[k].value;
          if (v < worstVal) {
            worstVal = v;
            worstCorner = k;
          }
        }
        if (worstVal + FP_EPS < minRadius) {
          deviations.push(makeDeviation(m, rule, el, {
            property: worstCorner,
            expected: `>= ${minRadius}`,
            tolerance: 0,
            actual: round2(worstVal),
            difference: round2(minRadius - worstVal),
            how: el.props[worstCorner].how,
            detail: `square corner detected (${worstCorner} = ${round2(worstVal)}, minimum ${minRadius})`,
          }));
        }
      }
      return { rule: rule.id, matched: targets.length, measured, deviations };
    }

    // (2) Concentric & capsule-in-capsule corner radii
    case 'concentric_radius': {
      const tol = toleranceFor(design, rule, 'frame');
      const mode = params.mode || 'exact';
      const enforceCapsule = params.enforce_capsule_parity !== false;
      const hasExplicitSelect = rule.select && Object.keys(rule.select).some((k) => !['screen', 'variant'].includes(k));
      const withParent = matchedEls.filter((el) => el.parent && byId.has(el.parent));
      const candidates = hasExplicitSelect
        ? withParent
        : withParent.filter((el) => Boolean(el.props.corner_radius && byId.get(el.parent)?.props?.corner_radius));

      for (const el of candidates) {
        const parent = byId.get(el.parent);
        if (!el.props.corner_radius || !parent.props.corner_radius) continue;
        measured++;
        const rInner = el.props.corner_radius.value;
        const rOuter = parent.props.corner_radius.value;
        const parentCapsule = isCapsuleRadius(rOuter, parent.frame, parent.props.is_capsule?.value);
        const childCapsule = isCapsuleRadius(rInner, el.frame, el.props.is_capsule?.value);

        if (parentCapsule) {
          const isControl = el.interactive === true
            || ['button', 'tab', 'textbox'].includes(el.role)
            || ['button', 'pill', 'chip', 'thumb', 'primary-cta'].includes(el.component || '');
          if (enforceCapsule && isControl && !childCapsule) {
            const minCapsuleR = round2(Math.min(el.frame.w, el.frame.h) / 2);
            deviations.push(makeDeviation(m, rule, el, {
              property: 'corner_radius',
              expected: `capsule (>= ${minCapsuleR})`,
              tolerance: tol,
              actual: round2(rInner),
              difference: round2(Math.max(0, minCapsuleR - rInner)),
              how: el.props.corner_radius.how,
              detail: `capsule-in-capsule violation: rectangular control (radius ${rInner}) inside capsule parent ${parent.id}`,
            }));
          }
          continue;
        }

        // Architectural Family A: child radius can never exceed parent radius
        if (rInner > rOuter + tol + FP_EPS && !childCapsule) {
          deviations.push(makeDeviation(m, rule, el, {
            property: 'corner_radius',
            expected: `<= ${round2(rOuter)}`,
            tolerance: tol,
            actual: round2(rInner),
            difference: round2(rInner - rOuter),
            how: el.props.corner_radius.how,
            detail: `child corner radius ${rInner} exceeds parent ${parent.id} radius ${rOuter}`,
          }));
          continue;
        }

        if (mode === 'exact' && rOuter > 0 && !childCapsule) {
          const inset = Math.max(0, Math.min(
            el.props.inset_left?.value ?? Infinity,
            el.props.inset_top?.value ?? Infinity,
            el.props.inset_right?.value ?? Infinity,
            el.props.inset_bottom?.value ?? Infinity,
          ));
          if (Number.isFinite(inset) && inset < rOuter) {
            const expectedR = Math.max(0, round2(rOuter - inset));
            const diff = round2(Math.abs(rInner - expectedR));
            if (diff > tol + FP_EPS) {
              deviations.push(makeDeviation(m, rule, el, {
                property: 'corner_radius',
                expected: expectedR,
                tolerance: tol,
                actual: round2(rInner),
                difference: diff,
                how: el.props.corner_radius.how,
                detail: `non-concentric radius: expected max(0, ${rOuter} - ${round2(inset)}) = ${expectedR}, got ${rInner}`,
              }));
            }
          }
        }
      }
      return { rule: rule.id, matched: candidates.length, measured, deviations };
    }

    // (3) Bilateral horizontal/vertical padding & inset symmetry
    case 'bilateral_padding_symmetry': {
      const tol = toleranceFor(design, rule, 'frame');
      const axis = params.axis || 'horizontal'; // 'horizontal' | 'vertical' | 'both'
      const source = params.source || 'auto';   // 'padding' | 'inset' | 'auto'

      // Index ALL measured siblings by parent so multi-column flex/grid shells (e.g. sidebar + main)
      // are recognized even when rule.select filters to only one component type.
      const allByParent = new Map();
      for (const el of elements) {
        if (el.parent !== undefined && el.parent !== null) {
          if (!allByParent.has(el.parent)) allByParent.set(el.parent, []);
          allByParent.get(el.parent).push(el);
        }
      }

      for (const el of matchedEls) {
        let checked = false;
        const siblings = el.parent ? (allByParent.get(el.parent) || []) : [];

        if (axis === 'horizontal' || axis === 'both') {
          const hasPad = el.props.padding_left && el.props.padding_right;
          const hasInset = el.props.inset_left && el.props.inset_right;
          if ((source === 'padding' || source === 'auto') && hasPad) {
            checked = true;
            const pL = el.props.padding_left.value;
            const pR = el.props.padding_right.value;
            const diff = round2(Math.abs(pL - pR));
            if (diff > tol + FP_EPS) {
              deviations.push(makeDeviation(m, rule, el, {
                property: 'padding_symmetry_diff',
                expected: 0,
                tolerance: tol,
                actual: diff,
                difference: diff,
                how: el.props.padding_left.how,
                detail: `asymmetric horizontal padding: left=${pL}, right=${pR} (diff ${diff})`,
              }));
            }
          } else if (
            (source === 'inset' || (source === 'auto' && !hasPad))
            && hasInset
            && !isSidebarOrAsidePane(el)
            && !hasHorizontalSiblingInBand(el, siblings)
          ) {
            checked = true;
            const iL = el.props.inset_left.value;
            const iR = el.props.inset_right.value;
            const diff = round2(Math.abs(iL - iR));
            if (diff > tol + FP_EPS) {
              deviations.push(makeDeviation(m, rule, el, {
                property: 'horizontal_symmetry_diff',
                expected: 0,
                tolerance: tol,
                actual: diff,
                difference: diff,
                how: 'frame',
                detail: `off-center horizontal alignment: inset_left=${iL}, inset_right=${iR} (diff ${diff})`,
              }));
            }
          }
        }

        if (axis === 'vertical' || axis === 'both') {
          const hasPadV = el.props.padding_top && el.props.padding_bottom;
          const hasInsetV = el.props.inset_top && el.props.inset_bottom;
          if ((source === 'padding' || source === 'auto') && hasPadV) {
            checked = true;
            const pT = el.props.padding_top.value;
            const pB = el.props.padding_bottom.value;
            const diff = round2(Math.abs(pT - pB));
            if (diff > tol + FP_EPS) {
              deviations.push(makeDeviation(m, rule, el, {
                property: 'vertical_padding_symmetry_diff',
                expected: 0,
                tolerance: tol,
                actual: diff,
                difference: diff,
                how: el.props.padding_top.how,
                detail: `asymmetric vertical padding: top=${pT}, bottom=${pB} (diff ${diff})`,
              }));
            }
          } else if (
            (source === 'inset' || (source === 'auto' && !hasPadV))
            && hasInsetV
            && !hasVerticalSiblingInColumn(el, siblings)
          ) {
            checked = true;
            const iT = el.props.inset_top.value;
            const iB = el.props.inset_bottom.value;
            const diff = round2(Math.abs(iT - iB));
            if (diff > tol + FP_EPS) {
              deviations.push(makeDeviation(m, rule, el, {
                property: 'vertical_symmetry_diff',
                expected: 0,
                tolerance: tol,
                actual: diff,
                difference: diff,
                how: 'frame',
                detail: `off-center vertical alignment: inset_top=${iT}, inset_bottom=${iB} (diff ${diff})`,
              }));
            }
          }
        }
        if (checked) measured++;
      }
      return { rule: rule.id, matched: matchedEls.length, measured, deviations };
    }

    // (4) Uniform sibling/row heights & baseline alignment
    case 'uniform_sibling_heights': {
      const tol = toleranceFor(design, rule, 'frame');
      const rowThreshold = params.row_threshold ?? 10;
      const checkBaseline = params.check_baseline !== false;
      const baselineTol = params.baseline_tolerance ?? 2;

      const byParent = new Map();
      for (const el of matchedEls) {
        if (!el.parent) continue;
        if (!byParent.has(el.parent)) byParent.set(el.parent, []);
        byParent.get(el.parent).push(el);
      }

      let comparableMatched = 0;
      for (const siblings of byParent.values()) {
        // Cluster siblings into horizontal rows by frame.y within rowThreshold
        const sorted = [...siblings].sort((a, b) => a.frame.y - b.frame.y || a.frame.x - b.frame.x);
        const rows = [];
        for (const el of sorted) {
          const row = rows.find((r) => Math.abs(r[0].frame.y - el.frame.y) <= rowThreshold);
          if (row) row.push(el);
          else rows.push([el]);
        }

        for (const row of rows) {
          if (row.length < 2) continue;
          comparableMatched += row.length;
          measured += row.length;
          const heights = row.map((e) => e.frame.h).sort((a, b) => a - b);
          const medianH = heights[Math.floor(heights.length / 2)];
          const maxSpreadH = round2(heights.at(-1) - heights[0]);

          if (maxSpreadH > tol + FP_EPS) {
            for (const el of row) {
              const diff = round2(Math.abs(el.frame.h - medianH));
              if (diff > tol + FP_EPS) {
                deviations.push(makeDeviation(m, rule, el, {
                  property: 'height',
                  expected: round2(medianH),
                  tolerance: tol,
                  actual: round2(el.frame.h),
                  difference: diff,
                  how: 'frame',
                  detail: `sibling height mismatch: row median ${round2(medianH)}, element height ${round2(el.frame.h)}`,
                }));
              }
            }
          }

          if (checkBaseline) {
            const centers = row.map((e) => e.frame.y + e.frame.h / 2).sort((a, b) => a - b);
            const medianCy = centers[Math.floor(centers.length / 2)];
            if (centers.at(-1) - centers[0] > baselineTol + FP_EPS) {
              for (const el of row) {
                const cy = el.frame.y + el.frame.h / 2;
                const diff = round2(Math.abs(cy - medianCy));
                if (diff > baselineTol + FP_EPS) {
                  deviations.push(makeDeviation(m, rule, el, {
                    property: 'baseline_center_y',
                    expected: round2(medianCy),
                    tolerance: baselineTol,
                    actual: round2(cy),
                    difference: diff,
                    how: 'frame',
                    detail: `sibling baseline misalignment: row center y=${round2(medianCy)}, element center y=${round2(cy)}`,
                  }));
                }
              }
            }
          }
        }
      }
      return { rule: rule.id, matched: comparableMatched, measured, deviations };
    }

    // (5) Centered pill/badge text & single-line no-wrap check
    case 'centered_single_line_pill': {
      const tol = toleranceFor(design, rule, 'frame');
      const maxLines = params.max_lines ?? 1;
      const verticalTol = params.vertical_tolerance ?? 1.5;

      for (const el of matchedEls) {
        let checked = false;
        if (el.props.line_count) {
          checked = true;
          const lc = el.props.line_count.value;
          if (lc > maxLines) {
            deviations.push(makeDeviation(m, rule, el, {
              property: 'line_count',
              expected: `<= ${maxLines}`,
              tolerance: 0,
              actual: lc,
              difference: round2(lc - maxLines),
              how: el.props.line_count.how,
              detail: `pill/badge wrapped to ${lc} lines (expected single line <= ${maxLines})`,
            }));
          }
        }
        if (el.props.content_left_gap && el.props.content_right_gap) {
          checked = true;
          const gL = el.props.content_left_gap.value;
          const gR = el.props.content_right_gap.value;
          const diff = round2(Math.abs(gL - gR));
          if (diff > tol + FP_EPS) {
            deviations.push(makeDeviation(m, rule, el, {
              property: 'content_centering_diff',
              expected: 0,
              tolerance: tol,
              actual: diff,
              difference: diff,
              how: el.props.content_left_gap.how,
              detail: `pill text not horizontally centered: left gap=${gL}, right gap=${gR} (diff ${diff})`,
            }));
          }
        } else if (el.props.padding_left && el.props.padding_right) {
          checked = true;
          const pL = el.props.padding_left.value;
          const pR = el.props.padding_right.value;
          const diff = round2(Math.abs(pL - pR));
          if (diff > tol + FP_EPS) {
            deviations.push(makeDeviation(m, rule, el, {
              property: 'padding_symmetry_diff',
              expected: 0,
              tolerance: tol,
              actual: diff,
              difference: diff,
              how: el.props.padding_left.how,
              detail: `pill padding not centered: left=${pL}, right=${pR}`,
            }));
          }
        }
        if (el.props.text_center_y) {
          checked = true;
          const containerCy = el.frame.y + el.frame.h / 2;
          const diff = round2(Math.abs(el.props.text_center_y.value - containerCy));
          if (diff > verticalTol + FP_EPS) {
            deviations.push(makeDeviation(m, rule, el, {
              property: 'text_center_y',
              expected: round2(containerCy),
              tolerance: verticalTol,
              actual: round2(el.props.text_center_y.value),
              difference: diff,
              how: el.props.text_center_y.how,
              detail: `pill text vertically off-center by ${diff}`,
            }));
          }
        }
        if (el.props.is_clipped) {
          checked = true;
          if (el.props.is_clipped.value === true) {
            deviations.push(makeDeviation(m, rule, el, {
              property: 'is_clipped',
              expected: false,
              tolerance: 0,
              actual: true,
              difference: 1,
              how: el.props.is_clipped.how,
              detail: 'pill/badge text is clipped',
            }));
          }
        }
        if (checked) measured++;
      }
      return { rule: rule.id, matched: matchedEls.length, measured, deviations };
    }

    // (6) Text/child overflow & clipping detection
    case 'no_overflow_clipping': {
      const tol = toleranceFor(design, rule, 'frame');
      const checkOverlap = params.check_overlap === true;
      const viewportWidth = m.viewport?.width ?? byId.get('window')?.frame?.w ?? null;
      const hasExplicitSelect = rule.select && Object.keys(rule.select).some((k) => !['screen', 'variant'].includes(k));
      const targets = hasExplicitSelect
        ? matchedEls
        : matchedEls.filter((el) => (
          el.props.is_clipped !== undefined
          || (el.props.scroll_width && el.props.client_width)
          || (el.props.scroll_height && el.props.client_height)
          || el.props.parent_overflow !== undefined
          || (viewportWidth > 0 && el.id !== 'window' && el.role !== 'window')
          || (checkOverlap && el.props.sibling_overlap !== undefined)
        ));

      for (const el of targets) {
        const { x: ovX, y: ovY } = parseOverflowAxes(el.props.overflow?.value);
        const isScrollableX = ovX === 'scroll' || ovX === 'auto';
        const isScrollableY = ovY === 'scroll' || ovY === 'auto';

        let checked = false;

        if (el.props.is_clipped !== undefined) {
          checked = true;
          if (el.props.is_clipped.value === true) {
            deviations.push(makeDeviation(m, rule, el, {
              property: 'is_clipped',
              expected: false,
              tolerance: 0,
              actual: true,
              difference: 1,
              how: el.props.is_clipped.how,
              detail: 'text or element content is clipped',
            }));
          }
        }

        if (!isScrollableX && el.props.scroll_width && el.props.client_width) {
          checked = true;
          const overW = round2(el.props.scroll_width.value - el.props.client_width.value);
          if (overW > tol + FP_EPS) {
            deviations.push(makeDeviation(m, rule, el, {
              property: 'scroll_width',
              expected: `<= ${round2(el.props.client_width.value)}`,
              tolerance: tol,
              actual: round2(el.props.scroll_width.value),
              difference: overW,
              how: el.props.scroll_width.how,
              detail: `horizontal text/content overflow by ${overW} (scroll_width ${el.props.scroll_width.value} > client_width ${el.props.client_width.value})`,
            }));
          }
        }

        if (!isScrollableY && el.props.scroll_height && el.props.client_height) {
          checked = true;
          const overH = round2(el.props.scroll_height.value - el.props.client_height.value);
          if (overH > tol + FP_EPS) {
            deviations.push(makeDeviation(m, rule, el, {
              property: 'scroll_height',
              expected: `<= ${round2(el.props.client_height.value)}`,
              tolerance: tol,
              actual: round2(el.props.scroll_height.value),
              difference: overH,
              how: el.props.scroll_height.how,
              detail: `vertical text/content overflow by ${overH}`,
            }));
          }
        }

        // Note: `withGeometry` already exempts vertical overflow inside intentional vertical scroll
        // containers (overflow-y: auto|scroll or root window/app scroller) while retaining strict
        // horizontal overflow and non-scrollable vertical overflow in `parent_overflow`.
        let flaggedParentOverflow = false;
        if (el.props.parent_overflow !== undefined) {
          checked = true;
          const overP = el.props.parent_overflow.value;
          if (overP > tol + FP_EPS) {
            flaggedParentOverflow = true;
            deviations.push(makeDeviation(m, rule, el, {
              property: 'parent_overflow',
              expected: 0,
              tolerance: tol,
              actual: overP,
              difference: overP,
              how: 'frame',
              detail: `child escapes parent ${el.parent} bounds by ${overP}`,
            }));
          }
        }

        if (!flaggedParentOverflow && viewportWidth > 0 && el.id !== 'window' && el.role !== 'window') {
          checked = true;
          const vpOver = round2((el.frame.x + el.frame.w) - viewportWidth);
          if (vpOver > tol + FP_EPS) {
            deviations.push(makeDeviation(m, rule, el, {
              property: 'parent_overflow',
              expected: 0,
              tolerance: tol,
              actual: vpOver,
              difference: vpOver,
              how: 'frame',
              detail: `element extends past viewport width (${viewportWidth}) by ${vpOver}`,
            }));
          }
        }

        if (checkOverlap && el.props.sibling_overlap !== undefined) {
          checked = true;
          if (el.props.sibling_overlap.value > 0) {
            deviations.push(makeDeviation(m, rule, el, {
              property: 'sibling_overlap',
              expected: 0,
              tolerance: 0,
              actual: el.props.sibling_overlap.value,
              difference: el.props.sibling_overlap.value,
              how: 'frame',
              detail: `element overlaps ${el.props.sibling_overlap.value} sibling(s) inside ${el.parent}`,
            }));
          }
        }

        if (checked) measured++;
      }
      return { rule: rule.id, matched: targets.length, measured, deviations };
    }

    // (7) Minimum interactive touch/click target size
    case 'min_touch_target': {
      const minW = params.min_width ?? 44;
      const minH = params.min_height ?? 44;
      const tol = rule.tolerance ?? 0;

      for (const el of matchedEls) {
        measured++;
        const wFail = el.frame.w + tol + FP_EPS < minW;
        const hFail = el.frame.h + tol + FP_EPS < minH;
        if (wFail || hFail) {
          const shortW = wFail ? round2(minW - el.frame.w) : 0;
          const shortH = hFail ? round2(minH - el.frame.h) : 0;
          deviations.push(makeDeviation(m, rule, el, {
            property: wFail && !hFail ? 'width' : hFail && !wFail ? 'height' : 'touch_target',
            expected: `>= ${minW}x${minH}`,
            tolerance: tol,
            actual: `${round2(el.frame.w)}x${round2(el.frame.h)}`,
            difference: Math.max(shortW, shortH),
            how: 'frame',
            detail: `interactive target ${round2(el.frame.w)}x${round2(el.frame.h)} is smaller than minimum ${minW}x${minH}`,
          }));
        }
      }
      return { rule: rule.id, matched: matchedEls.length, measured, deviations };
    }

    // (8) Forbidden / off-palette colours
    case 'forbidden_colours': {
      const forbiddenList = params.colours ?? params.colors ?? [];
      const propsToCheck = params.properties || ['text_colour', 'fill', 'border_colour'];
      const requirePalette = params.require_palette === true;
      const allowedGroups = Array.isArray(params.allowed_groups) ? new Set(params.allowed_groups) : null;
      const paletteColours = requirePalette
        ? design.tokens
          .filter((t) => t.kind === 'colour' && (!allowedGroups || allowedGroups.has(t.group)))
          .map((t) => ({ token: t.id, value: t.values?.[m.variant] ?? t.value }))
        : [];
      const hasExplicitSelect = rule.select && Object.keys(rule.select).some((k) => !['screen', 'variant'].includes(k));
      const targets = hasExplicitSelect
        ? matchedEls
        : matchedEls.filter((el) => propsToCheck.some((p) => el.props[p] !== undefined));

      for (const el of targets) {
        let checked = false;
        for (const propName of propsToCheck) {
          const prop = el.props[propName];
          if (!prop) continue;
          checked = true;
          const tol = toleranceFor(design, rule, prop.how);

          // Check explicit deny-list
          for (const banned of forbiddenList) {
            const cmp = compareColors(banned, prop.value, {
              tolerance: tol,
              alphaTolerance: design.tolerances?.alpha ?? DEFAULT_TOLERANCES.alpha,
            });
            if (cmp.ok) {
              deviations.push(makeDeviation(m, rule, el, {
                property: propName,
                expected: `not ${banned}`,
                tolerance: tol,
                actual: canonicalValue('colour', prop.value),
                difference: cmp.difference,
                delta_oklab: cmp.deltaEOK,
                how: prop.how,
                detail: `forbidden colour ${canonicalValue('colour', prop.value)} matches banned colour ${banned}`,
              }));
              break;
            }
          }

          // Optional off-palette check
          if (requirePalette && paletteColours.length > 0) {
            const inPalette = paletteColours.some((p) => compareColors(p.value, prop.value, {
              tolerance: tol,
              alphaTolerance: design.tolerances?.alpha ?? DEFAULT_TOLERANCES.alpha,
            }).ok);
            if (!inPalette) {
              let nearest = paletteColours[0];
              let bestScore = Infinity;
              for (const p of paletteColours) {
                const s = colorCandidateScore(p.value, prop.value);
                if (s < bestScore) { bestScore = s; nearest = p; }
              }
              const cmp = compareColors(nearest.value, prop.value, { tolerance: tol });
              deviations.push(makeDeviation(m, rule, el, {
                property: propName,
                expected: nearest.value,
                expected_token: nearest.token,
                tolerance: tol,
                actual: canonicalValue('colour', prop.value),
                difference: cmp.difference,
                delta_oklab: cmp.deltaEOK,
                how: prop.how,
                detail: `off-palette colour ${canonicalValue('colour', prop.value)} (nearest approved token ${nearest.token} ${nearest.value})`,
              }));
            }
          }
        }
        if (checked) measured++;
      }
      return { rule: rule.id, matched: targets.length, measured, deviations };
    }

    // (9) 4px / 8px grid spacing rhythm
    case 'grid_spacing_rhythm': {
      const grid = params.grid ?? 4;
      const tol = toleranceFor(design, rule, 'frame');
      const allow = new Set(Array.isArray(params.allow) ? params.allow : [0]);
      const maxVal = params.max_value ?? 64;
      const spacingProps = params.properties || [
        'padding_left', 'padding_right', 'padding_top', 'padding_bottom',
        'inset_left', 'inset_right', 'inset_top', 'inset_bottom',
        'gap_right', 'gap_below',
      ];

      for (const el of matchedEls) {
        let checked = false;
        for (const propName of spacingProps) {
          const prop = el.props[propName];
          if (!prop) continue;
          const v = prop.value;
          // Ignore large layout positioning insets above maxVal
          if (propName.startsWith('inset_') && v > maxVal) continue;
          checked = true;
          if (allow.has(v)) continue;
          const rem = Math.abs(v) % grid;
          const dist = round2(Math.min(rem, grid - rem));
          if (dist > tol + FP_EPS) {
            const nearest = Math.round(v / grid) * grid;
            deviations.push(makeDeviation(m, rule, el, {
              property: propName,
              expected: `${nearest} (${grid}px grid)`,
              tolerance: tol,
              actual: round2(v),
              difference: dist,
              how: prop.how,
              detail: `${propName} ${round2(v)} is off the ${grid}px grid (nearest ${nearest})`,
            }));
          }
        }
        if (checked) measured++;
      }
      return { rule: rule.id, matched: matchedEls.length, measured, deviations };
    }

    default:
      return { rule: rule.id, matched: matchedEls.length, measured: 0, deviations: [] };
  }
}

/**
 * Evaluate a single validated Measurement against all applicable rules in `design`.
 * Returns `{ rules: RuleResult[], signal_problems: string[] }`.
 */
export function evaluateMeasurement(design, m) {
  const variantObj = (design.variants || []).find((v) => v.id === m.variant) || null;
  const variantBg = variantObj?.background ?? null;
  const elements = withGeometry(m.elements || [], { variantBackground: variantBg });
  const byId = new Map(elements.map((e) => [e.id, e]));
  const sig = signalProblems(m.signals);

  const rules = [];
  for (const rule of design.rules || []) {
    if (rule.select?.screen && !rule.select.screen.includes(m.screen)) continue;
    if (rule.select?.variant && !rule.select.variant.includes(m.variant)) continue;

    if (!rule.type || rule.type === 'property') {
      rules.push(evaluatePropertyRule(design, m, rule, elements, byId, variantBg));
    } else {
      rules.push(evaluateCraftRule(design, m, rule, elements, byId));
    }
  }

  return { rules, signal_problems: sig.problems };
}
