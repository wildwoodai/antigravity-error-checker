/**
 * Majority-pattern design rule inference engine (`ui-infer`).
 *
 * Scans measured UI elements across screens/variants and proposes candidate rules
 * when >= 5 elements in a variant show >= 80% agreement. Respects the latest
 * `removed` / `rejected` owner ruling (by rule id or selector+property) so
 * dismissed proposals are never re-proposed.
 *
 * The gate never writes design-contract.json automatically: proposals are emitted
 * with `source: 'rest-of-app'` and a plain-English owner question.
 *
 * Zero external dependencies; Node 24 built-ins only.
 */

import {
  canonicalValue,
  shownValue,
  compareValues,
} from './colors.mjs';
import {
  PROPERTIES,
  tokenValue,
  DEFAULT_TOLERANCES,
} from './contract.mjs';
import { withGeometry } from './measure.mjs';

export const INFER_MIN = 5;
export const INFER_SHARE = 0.8;
export const INFER_MAX_SPACING = 64;

export const PROPERTY_WORDS = {
  text_colour: 'text colour',
  fill: 'fill colour',
  border_colour: 'border colour',
  shadow_colour: 'shadow colour',
  font_size: 'font size',
  line_height: 'line height',
  letter_spacing: 'letter spacing',
  corner_radius: 'corner radius',
  corner_radius_tl: 'top-left corner radius',
  corner_radius_tr: 'top-right corner radius',
  corner_radius_br: 'bottom-right corner radius',
  corner_radius_bl: 'bottom-left corner radius',
  border_width: 'border width',
  padding_left: 'left padding',
  padding_right: 'right padding',
  padding_top: 'top padding',
  padding_bottom: 'bottom padding',
  backdrop_blur: 'backdrop blur',
  width: 'width',
  height: 'height',
  inset_left: 'left inset',
  inset_right: 'right inset',
  inset_top: 'top inset',
  inset_bottom: 'bottom inset',
  gap_right: 'gap to the next element on the right',
  gap_below: 'gap to the next element below',
  font_weight: 'font weight',
  opacity: 'opacity',
  contrast_ratio: 'contrast ratio',
  font_family: 'font family',
  rendered_font_family: 'rendered font family',
  shadow: 'shadow',
  corner_curve: 'corner curve',
};

const INFERABLE_PROPERTIES = new Set([
  'text_colour',
  'fill',
  'border_colour',
  'shadow_colour',
  'font_size',
  'line_height',
  'letter_spacing',
  'corner_radius',
  'border_width',
  'padding_left',
  'padding_right',
  'padding_top',
  'padding_bottom',
  'backdrop_blur',
  'inset_left',
  'inset_right',
  'inset_top',
  'inset_bottom',
  'gap_right',
  'gap_below',
  'font_weight',
  'opacity',
  'font_family',
  'rendered_font_family',
  'shadow',
  'corner_curve',
]);

const SPACING_BOUNDED_PROPS = new Set([
  'inset_left', 'inset_right', 'inset_top', 'inset_bottom',
  'gap_right', 'gap_below',
]);

const DISMISSED_RULINGS = new Set(['removed', 'rejected']);

function inferToleranceFor(design, property) {
  const info = PROPERTIES[property];
  if (!info || info.exactOnly) return null;
  const t = design.tolerances || DEFAULT_TOLERANCES;
  if (info.kind === 'colour') return t.colour ?? DEFAULT_TOLERANCES.colour;
  if (info.kind === 'length') return property === 'font_size' ? (t.font_size ?? DEFAULT_TOLERANCES.font_size) : (t.length ?? DEFAULT_TOLERANCES.length);
  if (info.kind === 'number' && property === 'opacity') return t.opacity ?? DEFAULT_TOLERANCES.opacity;
  return null;
}

function sanitizeIdPart(name) {
  const cleaned = String(name).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'element';
}

function hasExistingRule(design, groupKind, name, property) {
  for (const r of design.rules || []) {
    if (r.type && r.type !== 'property') continue;
    if (r.property !== property) continue;
    const sel = r.select || {};
    const hasSubjectFilter = Boolean(sel.role || sel.component || sel.id || sel.tag || sel.parent_component || sel.parent_role);
    if (!hasSubjectFilter) return true;
    if (groupKind === 'component' && Array.isArray(sel.component) && sel.component.includes(name)) return true;
    if (groupKind === 'role' && Array.isArray(sel.role) && sel.role.includes(name)) return true;
  }
  return false;
}

function latestRulingsIndex(rulings) {
  const byId = new Map();
  const bySignature = new Map();
  for (const g of Array.isArray(rulings) ? rulings : []) {
    if (!g || typeof g !== 'object') continue;
    if (typeof g.rule === 'string' && g.rule !== '') {
      byId.set(g.rule, g);
    }
    if (g.select && typeof g.property === 'string') {
      const sig = selectorPropertySignature(g.select, g.property);
      if (sig) bySignature.set(sig, g);
    }
  }
  return { byId, bySignature };
}

function selectorPropertySignature(select, property) {
  if (!select || typeof select !== 'object' || !property) return null;
  const parts = [];
  for (const k of ['component', 'role']) {
    if (select[k]) {
      const arr = Array.isArray(select[k]) ? [...select[k]].sort() : [String(select[k])];
      parts.push(`${k}=${arr.join(',')}`);
    }
  }
  if (parts.length === 0) return null;
  return `${parts.join('&')}|${property}`;
}

/**
 * Infer majority-pattern candidate rules from a list of validated measurements.
 *
 * @param {object} design - Built design contract
 * @param {object[]} measurements - Non-blocked Measurement objects
 * @param {object[]} [rulings=[]] - Owner rulings (`owner-decisions.json` rulings)
 * @returns {{ proposals: object[], unresolved: object[], suppressed: object[] }}
 */
export function inferRules(design, measurements, rulings = []) {
  const propOrder = Object.keys(PROPERTIES);
  const groups = new Map(); // key: `${name}\0${kind}\0${property}` -> { name, kind, property, byVariant: Map<variant, item[]> }

  for (const m of measurements || []) {
    if (!m || m.blocked) continue;
    const variantObj = (design.variants || []).find((v) => v.id === m.variant) || null;
    const els = withGeometry(m.elements || [], { variantBackground: variantObj?.background ?? null });
    for (const el of els) {
      const hasComp = typeof el.component === 'string' && el.component.trim() !== '';
      const kind = hasComp ? 'component' : 'role';
      const name = hasComp ? el.component.trim() : el.role;
      for (const [propName, propVal] of Object.entries(el.props || {})) {
        if (!INFERABLE_PROPERTIES.has(propName)) continue;
        const gKey = `${name}\0${kind}\0${propName}`;
        if (!groups.has(gKey)) {
          groups.set(gKey, { name, kind, property: propName, byVariant: new Map() });
        }
        const g = groups.get(gKey);
        if (!g.byVariant.has(m.variant)) g.byVariant.set(m.variant, []);
        g.byVariant.get(m.variant).push({
          screen: m.screen,
          variant: m.variant,
          element: el.id,
          value: canonicalValue(PROPERTIES[propName].kind, propVal.value),
        });
      }
    }
  }

  // Deterministic order: name lex, component before role, PROPERTIES order
  const sortedGroups = [...groups.values()].sort((a, b) => {
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    if (a.kind !== b.kind) return a.kind === 'component' ? -1 : 1;
    return propOrder.indexOf(a.property) - propOrder.indexOf(b.property);
  });

  const { byId: latestById, bySignature: latestBySig } = latestRulingsIndex(rulings);
  const proposals = [];
  const unresolved = [];
  const suppressed = [];

  for (const g of sortedGroups) {
    if (hasExistingRule(design, g.kind, g.name, g.property)) continue;
    const propInfo = PROPERTIES[g.property];
    const tol = inferToleranceFor(design, g.property);
    const alphaTol = design.tolerances?.alpha ?? DEFAULT_TOLERANCES.alpha;

    const activeVariants = [];
    let failedShare = false;
    let exceedsMaxSpacing = false;

    for (const [variantId, items] of g.byVariant.entries()) {
      if (items.length < INFER_MIN) continue;

      let bestVal = null;
      let bestCount = -1;
      for (const cand of items) {
        let count = 0;
        for (const other of items) {
          if (compareValues(propInfo.kind, cand.value, other.value, tol, { alphaTolerance: alphaTol }).ok) {
            count++;
          }
        }
        if (count > bestCount) {
          bestCount = count;
          bestVal = cand.value;
        }
      }

      if (bestCount / items.length + 1e-9 < INFER_SHARE) {
        failedShare = true;
        break;
      }

      if (SPACING_BOUNDED_PROPS.has(g.property) && typeof bestVal === 'number' && bestVal > INFER_MAX_SPACING) {
        exceedsMaxSpacing = true;
        break;
      }

      const oddItems = items.filter(
        (item) => !compareValues(propInfo.kind, bestVal, item.value, tol, { alphaTolerance: alphaTol }).ok,
      );

      activeVariants.push({
        variantId,
        agreed: bestVal,
        agreeing: bestCount,
        total: items.length,
        odd: oddItems,
      });
    }

    if (activeVariants.length === 0 || failedShare || exceedsMaxSpacing) continue;

    const totalAgreeing = activeVariants.reduce((sum, v) => sum + v.agreeing, 0);
    const totalCount = activeVariants.reduce((sum, v) => sum + v.total, 0);
    const allOdd = activeVariants.flatMap((v) => v.odd);

    // Match against existing contract tokens first
    let expect = null;
    let matchedToken = null;
    for (const tok of design.tokens || []) {
      if (tok.kind !== propInfo.kind) continue;
      const matchesAllVariants = activeVariants.every((av) => {
        const tv = tokenValue(design, tok.id, av.variantId);
        return compareValues(propInfo.kind, tv, av.agreed, tol, { alphaTolerance: alphaTol }).ok;
      });
      if (matchesAllVariants) {
        expect = { token: tok.id };
        matchedToken = tok;
        break;
      }
    }

    if (!expect) {
      const firstAgreed = activeVariants[0].agreed;
      const allAgreeAcrossVariants = activeVariants.every((av) => (
        compareValues(propInfo.kind, firstAgreed, av.agreed, tol, { alphaTolerance: alphaTol }).ok
      ));
      if (allAgreeAcrossVariants) {
        expect = { value: canonicalValue(propInfo.kind, firstAgreed) };
      } else {
        const valuesByVariant = Object.fromEntries(activeVariants.map((av) => [av.variantId, av.agreed]));
        unresolved.push({
          name: g.name,
          property: g.property,
          values: valuesByVariant,
          agreeing: totalAgreeing,
          total: totalCount,
        });
        continue;
      }
    }

    const ruleId = `R-inferred-${sanitizeIdPart(g.name)}-${g.property}`;
    const select = { [g.kind]: [g.name] };

    // Respect LATEST removed / rejected owner ruling (by rule id OR selector+property signature)
    const sig = selectorPropertySignature(select, g.property);
    const ruling = latestById.get(ruleId) || (sig ? latestBySig.get(sig) : null);
    if (ruling && DISMISSED_RULINGS.has(ruling.ruling)) {
      suppressed.push({
        rule_id: ruleId,
        ruling: ruling.ruling,
        date: ruling.date ?? null,
        reason: ruling.reason ?? '',
      });
      continue;
    }

    const propWords = PROPERTY_WORDS[g.property] || g.property;
    const expectedText = matchedToken
      ? `${shownValue(propInfo.kind, matchedToken.value)} (${matchedToken.id})`
      : shownValue(propInfo.kind, expect.value);
    const question = totalAgreeing === totalCount
      ? `Every one of the ${totalCount} ${g.name} elements measured has ${propWords} ${expectedText}. Is that the rule?`
      : `${totalAgreeing} of ${totalCount} ${g.name} elements have ${propWords} ${expectedText}. Should all of them?`;

    proposals.push({
      rule: {
        id: ruleId,
        select,
        property: g.property,
        expect,
        source: 'rest-of-app',
        question,
      },
      agreeing: totalAgreeing,
      total: totalCount,
      odd: allOdd,
    });
  }

  return { proposals, unresolved, suppressed };
}
