/**
 * Design contract loader, validator, W3C DTCG 2025.10 token importer,
 * preset merger (e.g. midnight-frosted-ui), bounds resolver, and plain-English
 * owner question generator.
 *
 * Zero external dependencies; Node 24 built-ins only.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  KINDS,
  KIND_WORDS,
  isValue,
  canonicalValue,
  shownValue,
  compareValues,
  parseColor,
} from './colors.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PRESETS_DIR = path.resolve(THIS_DIR, '../../../templates/presets');

export const ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
export const ID_RULE = 'may hold only letters, digits, ".", "_" and "-", and must start and end with a letter or digit';

export const DESIGN_SOURCES = [
  'token-file',
  'written-rule',
  'mock-up',
  'platform',
  'owner',
  'rest-of-app',
  'preset',
];

export const LINT_SET_NAMES = ['swift', 'xaml', 'css', 'tailwind', 'web'];

export const DEFAULT_TOLERANCES = {
  colour: 2,
  near_colour: 5,
  colour_oklab: 0.035,
  alpha: 0.02,
  length: 1,
  font_size: 0.5,
  opacity: 0.02,
  symmetry: 2,
  concentric: 1,
  uniform_height: 2,
  row_height: 4,
  grid: 0.5,
};

const TOLERANCE_ALIASES = {
  colour_de2000: 'colour',
  colour_de2000_pixels: 'near_colour',
};

const ALLOWED_TOLERANCE_KEYS = new Set([
  ...Object.keys(DEFAULT_TOLERANCES),
  ...Object.keys(TOLERANCE_ALIASES),
]);

/** Fixed registry of supported measured and gate-derived element properties. */
export const PROPERTIES = {
  // Colour (measured)
  text_colour: { kind: 'colour', derived: false },
  fill: { kind: 'colour', derived: false },
  border_colour: { kind: 'colour', derived: false },
  shadow_colour: { kind: 'colour', derived: false },

  // Length (measured)
  font_size: { kind: 'length', derived: false },
  line_height: { kind: 'length', derived: false },
  letter_spacing: { kind: 'length', derived: false },
  corner_radius: { kind: 'length', derived: false },
  corner_radius_tl: { kind: 'length', derived: false },
  corner_radius_tr: { kind: 'length', derived: false },
  corner_radius_br: { kind: 'length', derived: false },
  corner_radius_bl: { kind: 'length', derived: false },
  border_width: { kind: 'length', derived: false },
  padding_left: { kind: 'length', derived: false },
  padding_right: { kind: 'length', derived: false },
  padding_top: { kind: 'length', derived: false },
  padding_bottom: { kind: 'length', derived: false },
  backdrop_blur: { kind: 'length', derived: false },

  // Length (derived from frames/props by gate)
  width: { kind: 'length', derived: true },
  height: { kind: 'length', derived: true },
  inset_left: { kind: 'length', derived: true },
  inset_right: { kind: 'length', derived: true },
  inset_top: { kind: 'length', derived: true },
  inset_bottom: { kind: 'length', derived: true },
  gap_right: { kind: 'length', derived: true },
  gap_below: { kind: 'length', derived: true },
  horizontal_symmetry_diff: { kind: 'length', derived: true },
  vertical_symmetry_diff: { kind: 'length', derived: true },
  padding_symmetry_diff: { kind: 'length', derived: true },
  parent_overflow: { kind: 'length', derived: true },

  // Number (measured & derived)
  font_weight: { kind: 'number', derived: false, exactOnly: true },
  opacity: { kind: 'number', derived: false, exactOnly: false },
  contrast_ratio: { kind: 'number', derived: false, exactOnly: false },
  computed_contrast_ratio: { kind: 'number', derived: true, exactOnly: false },
  line_count: { kind: 'number', derived: false, exactOnly: false },
  scroll_width: { kind: 'number', derived: false, exactOnly: false },
  client_width: { kind: 'number', derived: false, exactOnly: false },
  scroll_height: { kind: 'number', derived: false, exactOnly: false },
  client_height: { kind: 'number', derived: false, exactOnly: false },
  text_center_y: { kind: 'number', derived: false, exactOnly: false },
  content_left_gap: { kind: 'number', derived: false, exactOnly: false },
  content_right_gap: { kind: 'number', derived: false, exactOnly: false },
  max_internal_void: { kind: 'number', derived: false, exactOnly: false },
  sibling_overlap: { kind: 'number', derived: true, exactOnly: false },

  // Text (measured)
  font_family: { kind: 'text', derived: false, exactOnly: true },
  rendered_font_family: { kind: 'text', derived: false, exactOnly: true },
  shadow: { kind: 'text', derived: false, exactOnly: true },
  corner_curve: { kind: 'text', derived: false, exactOnly: true },
  overflow: { kind: 'text', derived: false, exactOnly: true },

  // Boolean (measured)
  is_clipped: { kind: 'boolean', derived: false, exactOnly: true },
  is_flush_clipped: { kind: 'boolean', derived: false, exactOnly: true },
  is_painted: { kind: 'boolean', derived: false, exactOnly: true },
  is_capsule: { kind: 'boolean', derived: false, exactOnly: true },
};

/** Canonical names for the 9 generalized structural craft rules. */
export const CRAFT_RULE_TYPES = [
  'no_square_corners',
  'concentric_radius',
  'bilateral_padding_symmetry',
  'uniform_sibling_heights',
  'centered_single_line_pill',
  'no_overflow_clipping',
  'min_touch_target',
  'forbidden_colours',
  'grid_spacing_rhythm',
];

const CRAFT_TYPE_ALIASES = {
  bilateral_symmetry: 'bilateral_padding_symmetry',
  axis_centered: 'bilateral_padding_symmetry',
  equal_sibling_heights: 'uniform_sibling_heights',
  equal_row_heights: 'uniform_sibling_heights',
  uniform_group: 'uniform_sibling_heights',
  single_line_pill: 'centered_single_line_pill',
  no_overflow: 'no_overflow_clipping',
  forbidden_colors: 'forbidden_colours',
  grid_multiple: 'grid_spacing_rhythm',
};

export function normalizeRuleType(type) {
  if (!type || type === 'property') return 'property';
  if (CRAFT_RULE_TYPES.includes(type)) return type;
  if (type in CRAFT_TYPE_ALIASES) return CRAFT_TYPE_ALIASES[type];
  return null;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonNegNumber = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);

export function isPathInsideProject(p) {
  if (typeof p !== 'string' || p === '') return false;
  if (path.isAbsolute(p) || path.win32.isAbsolute(p) || p.startsWith('~')) return false;
  const parts = path.normalize(p).split(/[\\/]/);
  return !parts.includes('..');
}

export function idProblem(kind, id) {
  return typeof id === 'string' && ID_PATTERN.test(id) ? null : `${kind} id "${id}" ${ID_RULE}`;
}

function asStringList(val) {
  if (typeof val === 'string' && val.trim() !== '') return [val];
  if (Array.isArray(val) && val.every((x) => typeof x === 'string' && x.trim() !== '')) return [...val];
  return null;
}

/**
 * Parse a W3C Design Tokens Community Group (DTCG 2025.10) token tree into gate Token entries.
 * Supports inherited `$type`, `{alias.path}` resolution with cycle detection,
 * color objects (`srgb`, `display-p3`, `oklch`), dimensions (`px`/`rem`), font families,
 * weights, numbers, and shadows.
 */
export function importDtcgTokens(dtcgJson, opts = {}) {
  const problems = [];
  const rawTokens = new Map();
  const baseFontSize = opts.baseFontSize ?? 16;
  const definedIn = opts.definedIn ?? null;
  const variant = opts.variant ?? null;

  if (!isObject(dtcgJson)) {
    problems.push('DTCG token file must be a JSON object');
    return { tokens: [], problems };
  }

  function walk(node, pathParts, inheritedType) {
    const groupType = typeof node.$type === 'string' ? node.$type : inheritedType;
    for (const [key, val] of Object.entries(node)) {
      if (key.startsWith('$')) continue;
      if (!isObject(val)) continue;
      const nextPath = [...pathParts, key];
      if ('$value' in val) {
        const id = nextPath.join('.');
        const type = typeof val.$type === 'string' ? val.$type : groupType;
        const group = pathParts.length ? pathParts.join('.') : null;
        const ext = isObject(val.$extensions) ? val.$extensions : {};
        const code = Array.isArray(ext.code)
          ? ext.code.filter((x) => typeof x === 'string')
          : isObject(ext.masterQaLoop) && Array.isArray(ext.masterQaLoop.code)
            ? ext.masterQaLoop.code.filter((x) => typeof x === 'string')
            : [];
        rawTokens.set(id, { id, type, rawValue: val.$value, group, code });
      } else {
        walk(val, nextPath, groupType);
      }
    }
  }

  walk(dtcgJson, [], null);

  function resolveValue(id, stack = new Set()) {
    const entry = rawTokens.get(id);
    if (!entry) return { error: `unresolved DTCG token alias "{${id}}"` };
    if (stack.has(id)) return { error: `circular DTCG token alias involving "{${id}}"` };
    const v = entry.rawValue;
    if (typeof v === 'string') {
      const m = v.trim().match(/^\{([A-Za-z0-9._-]+)\}$/);
      if (m) {
        const nextStack = new Set(stack);
        nextStack.add(id);
        const resolved = resolveValue(m[1], nextStack);
        if (resolved.error) return resolved;
        return { value: resolved.value, type: entry.type || resolved.type };
      }
    }
    return { value: v, type: entry.type };
  }

  function parseDimension(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (isObject(v) && typeof v.value === 'number' && Number.isFinite(v.value)) {
      if (v.unit === 'rem' || v.unit === 'em') return v.value * baseFontSize;
      if (!v.unit || v.unit === 'px' || v.unit === 'pt' || v.unit === 'dp' || v.unit === 'epx') return v.value;
      return null;
    }
    if (typeof v === 'string') {
      const m = v.trim().match(/^(-?\d+(?:\.\d+)?)(px|pt|rem|em|dp|epx)?$/i);
      if (!m) return null;
      const n = Number(m[1]);
      const unit = (m[2] || 'px').toLowerCase();
      return unit === 'rem' || unit === 'em' ? n * baseFontSize : n;
    }
    return null;
  }

  function mapDtcgEntry(entry, resolved) {
    const t = (resolved.type || '').toLowerCase();
    const val = resolved.value;

    if (t === 'color' || t === 'colour') {
      const c = canonicalValue('colour', val);
      if (!c) {
        problems.push(`DTCG token ${entry.id} has invalid color value`);
        return null;
      }
      return { kind: 'colour', value: c };
    }
    if (['dimension', 'fontsize', 'spacing', 'borderradius', 'borderwidth', 'length'].includes(t)) {
      const n = parseDimension(val);
      if (n === null) {
        problems.push(`DTCG token ${entry.id} has invalid dimension value`);
        return null;
      }
      return { kind: 'length', value: n };
    }
    if (['number', 'fontweight', 'opacity', 'lineheight'].includes(t)) {
      if (typeof val === 'number' && Number.isFinite(val)) return { kind: 'number', value: val };
      const dim = parseDimension(val);
      if (t === 'lineheight' && dim !== null) return { kind: 'length', value: dim };
      problems.push(`DTCG token ${entry.id} has invalid number value`);
      return null;
    }
    if (t === 'fontfamily') {
      const fam = Array.isArray(val) ? val[0] : val;
      if (typeof fam !== 'string' || fam.trim() === '') {
        problems.push(`DTCG token ${entry.id} has invalid fontFamily value`);
        return null;
      }
      return { kind: 'text', value: fam.trim() };
    }
    if (t === 'shadow') {
      if (typeof val === 'string' && val.trim() !== '') return { kind: 'text', value: val.trim() };
      if (isObject(val)) {
        const ox = parseDimension(val.offsetX) ?? 0;
        const oy = parseDimension(val.offsetY) ?? 0;
        const blur = parseDimension(val.blur) ?? 0;
        const spread = parseDimension(val.spread) ?? 0;
        const col = canonicalValue('colour', val.color) ?? 'none';
        return { kind: 'text', value: `${ox}px ${oy}px ${blur}px ${spread}px ${col}` };
      }
      problems.push(`DTCG token ${entry.id} has invalid shadow value`);
      return null;
    }

    // Fallback inference when $type is omitted
    if (parseColor(val) !== null) return { kind: 'colour', value: canonicalValue('colour', val) };
    if (typeof val === 'number' && Number.isFinite(val)) return { kind: 'number', value: val };
    const dim = parseDimension(val);
    if (dim !== null) return { kind: 'length', value: dim };
    if (typeof val === 'string' && val.trim() !== '') return { kind: 'text', value: val.trim() };
    problems.push(`DTCG token ${entry.id} has unsupported type "${resolved.type || 'unknown'}"`);
    return null;
  }

  const tokens = [];
  for (const entry of rawTokens.values()) {
    const resolved = resolveValue(entry.id);
    if (resolved.error) {
      problems.push(`DTCG token ${entry.id}: ${resolved.error}`);
      continue;
    }
    const mapped = mapDtcgEntry(entry, resolved);
    if (!mapped) continue;
    const tok = {
      id: entry.id,
      kind: mapped.kind,
      value: mapped.value,
      values: variant ? { [variant]: mapped.value } : {},
      group: entry.group,
      code: entry.code,
      defined_in: definedIn,
    };
    tokens.push(tok);
  }

  return { tokens, problems };
}

/**
 * Load a named built-in preset (e.g. `midnight-frosted-ui`) or a relative preset JSON file.
 */
export function loadPreset(nameOrPath, opts = {}) {
  if (typeof nameOrPath !== 'string' || nameOrPath.trim() === '') {
    return { preset: null, error: 'preset name must be non-empty text' };
  }
  const clean = nameOrPath.trim();
  const presetsDir = opts.presetsDir || PRESETS_DIR;
  let candidate;
  if (/^[A-Za-z0-9._-]+$/.test(clean) && !clean.endsWith('.json')) {
    candidate = path.join(presetsDir, `${clean}.json`);
  } else if (/^[A-Za-z0-9._-]+\.json$/.test(clean) && fs.existsSync(path.join(presetsDir, clean))) {
    candidate = path.join(presetsDir, clean);
  } else if (opts.projectRoot && isPathInsideProject(clean)) {
    candidate = path.resolve(opts.projectRoot, clean);
  } else {
    return { preset: null, error: `unknown or invalid design preset "${clean}"` };
  }

  if (!fs.existsSync(candidate)) {
    return { preset: null, error: `design preset "${clean}" not found` };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
    if (!isObject(parsed)) return { preset: null, error: `design preset "${clean}" must be a JSON object` };
    return { preset: parsed, error: null };
  } catch (e) {
    return { preset: null, error: `design preset "${clean}" is not valid JSON: ${e.message}` };
  }
}

function mergeById(baseList, overrideList, disabledIds = new Set()) {
  const byId = new Map();
  const order = [];
  for (const item of Array.isArray(baseList) ? baseList : []) {
    if (isObject(item) && typeof item.id === 'string') {
      if (disabledIds.has(item.id)) continue;
      byId.set(item.id, item);
      order.push(item.id);
    }
  }
  for (const item of Array.isArray(overrideList) ? overrideList : []) {
    if (isObject(item) && typeof item.id === 'string') {
      if (!byId.has(item.id)) order.push(item.id);
      byId.set(item.id, item);
    } else {
      // Preserve malformed items so buildDesign reports their exact lint errors
      order.push(Symbol('malformed'));
      byId.set(order.at(-1), item);
    }
  }
  return order.map((k) => byId.get(k));
}

function mergePresetIntoContract(preset, raw) {
  const disabled = new Set(Array.isArray(raw.disabled_rules) ? raw.disabled_rules : []);
  const merged = {
    schema_version: raw.schema_version ?? preset.schema_version ?? 2,
    tolerances: {
      ...(isObject(preset.tolerances) ? preset.tolerances : {}),
      ...(isObject(raw.tolerances) ? raw.tolerances : {}),
    },
    variants: mergeById(preset.variants, raw.variants),
    screens: mergeById(preset.screens, raw.screens),
    tokens: mergeById(preset.tokens, raw.tokens),
    rules: mergeById(preset.rules, raw.rules, disabled),
  };
  if (raw.craft_rules !== undefined || preset.craft_rules !== undefined) {
    merged.craft_rules = mergeById(preset.craft_rules, raw.craft_rules, disabled);
  }
  if (raw.source_lint !== undefined) merged.source_lint = raw.source_lint;
  else if (preset.source_lint !== undefined) merged.source_lint = preset.source_lint;
  if (raw.imports !== undefined) merged.imports = raw.imports;
  if (raw.forbidden_colours !== undefined) merged.forbidden_colours = raw.forbidden_colours;
  else if (preset.forbidden_colours !== undefined) merged.forbidden_colours = preset.forbidden_colours;
  return merged;
}

const TOP_LEVEL_FIELDS = new Set([
  'schema_version',
  'name',
  'description',
  'extends',
  'imports',
  'disabled_rules',
  'tolerances',
  'variants',
  'screens',
  'tokens',
  'rules',
  'craft_rules',
  'forbidden_colours',
  'source_lint',
]);

const VARIANT_FIELDS = new Set(['id', 'theme', 'window', 'state', 'background', 'touch', 'viewport']);
const SCREEN_FIELDS = new Set(['id', 'open', 'variants']);
const TOKEN_FIELDS = new Set(['id', 'kind', 'value', 'values', 'group', 'code', 'bindings', 'defined_in']);
const RULE_FIELDS = new Set([
  'id',
  'type',
  'select',
  'property',
  'expect',
  'tolerance',
  'color_metric',
  'background',
  'severity',
  'source',
  'source_ref',
  'question',
  'params',
  'axis',
  'category',
]);
const SELECT_FIELDS = new Set(['role', 'component', 'id', 'screen', 'variant', 'parent_component', 'parent_role', 'tag']);
const SOURCE_LINT_FIELDS = new Set(['paths', 'sets', 'ignore']);

/**
 * Load and validate a design contract object (schema_version 1 or 2).
 * Returns `null` when `json` is undefined/null; appends every lint error to `problems`.
 */
export function buildDesign(json, problems = [], opts = {}) {
  if (json === undefined || json === null) return null;
  if (!isObject(json)) {
    problems.push('design-contract.json must be an object');
    return null;
  }

  for (const key of Object.keys(json)) {
    if (!TOP_LEVEL_FIELDS.has(key)) {
      problems.push(`design-contract.json has unknown field "${key}"`);
    }
  }

  if (json.schema_version !== 1 && json.schema_version !== 2) {
    problems.push('design-contract.json must have schema_version 1');
  }

  // Handle preset extension (`extends`)
  let working = json;
  if ('extends' in json && json.extends !== undefined && json.extends !== null) {
    const { preset, error } = loadPreset(json.extends, opts);
    if (error) {
      problems.push(`design-contract.json extends: ${error}`);
    } else {
      working = mergePresetIntoContract(preset, json);
    }
  }

  // Handle tolerances
  const tolerances = { ...DEFAULT_TOLERANCES };
  if ('tolerances' in working && working.tolerances !== undefined) {
    if (!isObject(working.tolerances)) {
      problems.push('design-contract.json tolerances must be an object');
    } else {
      for (const [k, v] of Object.entries(working.tolerances)) {
        if (!ALLOWED_TOLERANCE_KEYS.has(k)) {
          problems.push(`design-contract.json tolerances has unknown field "${k}"`);
          continue;
        }
        if (!isNonNegNumber(v)) {
          problems.push(`design-contract.json tolerances.${k} must be a number, 0 or more`);
          continue;
        }
        const canonicalKey = TOLERANCE_ALIASES[k] || k;
        tolerances[canonicalKey] = v;
      }
    }
  }

  // Helper to validate an object list
  function readList(key, required = false) {
    if (!(key in working) || working[key] === undefined) {
      return required ? [] : [];
    }
    if (!Array.isArray(working[key])) {
      problems.push(`design-contract.json ${key} must be a list`);
      return [];
    }
    const out = [];
    working[key].forEach((entry, idx) => {
      if (!isObject(entry)) {
        problems.push(`design-contract.json ${key} #${idx + 1} is not an object`);
      } else {
        out.push({ entry, idx });
      }
    });
    return out;
  }

  // 1. Variants
  const variants = [];
  const variantIds = new Set();
  for (const { entry, idx } of readList('variants')) {
    const hasId = typeof entry.id === 'string' && entry.id !== '';
    const label = hasId ? `variant ${entry.id}` : `variant #${idx + 1}`;
    let ok = true;
    if (!hasId) {
      problems.push(`${label} has no id`);
      ok = false;
    } else {
      const badId = idProblem('variant', entry.id);
      if (badId) { problems.push(badId); ok = false; }
      else if (variantIds.has(entry.id)) { problems.push(`duplicate variant id ${entry.id}`); ok = false; }
    }
    for (const k of Object.keys(entry)) {
      if (!VARIANT_FIELDS.has(k)) {
        problems.push(`${label} has unknown field "${k}"`);
        ok = false;
      }
    }
    for (const textField of ['theme', 'window', 'state']) {
      if (textField in entry && entry[textField] !== undefined && typeof entry[textField] !== 'string') {
        problems.push(`${label} ${textField} must be text`);
        ok = false;
      }
    }
    if ('background' in entry && entry.background !== undefined && !isValue('colour', entry.background)) {
      problems.push(`${label} background "${entry.background}" is not a colour`);
      ok = false;
    }
    if ('touch' in entry && entry.touch !== undefined && typeof entry.touch !== 'boolean') {
      problems.push(`${label} touch must be a boolean`);
      ok = false;
    }
    if (ok) {
      variantIds.add(entry.id);
      const v = { id: entry.id };
      if (entry.theme !== undefined) v.theme = entry.theme;
      if (entry.window !== undefined) v.window = entry.window;
      if (entry.state !== undefined) v.state = entry.state;
      if (entry.background !== undefined) v.background = canonicalValue('colour', entry.background);
      if (entry.touch !== undefined) v.touch = entry.touch;
      if (entry.viewport !== undefined) v.viewport = entry.viewport;
      variants.push(v);
    }
  }

  // 2. Screens
  const screens = [];
  const screenIds = new Set();
  const allVariantIds = variants.map((v) => v.id);
  for (const { entry, idx } of readList('screens')) {
    const hasId = typeof entry.id === 'string' && entry.id !== '';
    const label = hasId ? `screen ${entry.id}` : `screen #${idx + 1}`;
    let ok = true;
    if (!hasId) {
      problems.push(`${label} has no id`);
      ok = false;
    } else {
      const badId = idProblem('screen', entry.id);
      if (badId) { problems.push(badId); ok = false; }
      else if (screenIds.has(entry.id)) { problems.push(`duplicate screen id ${entry.id}`); ok = false; }
    }
    for (const k of Object.keys(entry)) {
      if (!SCREEN_FIELDS.has(k)) {
        problems.push(`${label} has unknown field "${k}"`);
        ok = false;
      }
    }
    if (typeof entry.open !== 'string' || entry.open.trim() === '') {
      problems.push(`${label} has no open (how to get to it)`);
      ok = false;
    }
    let screenVariants;
    if (!('variants' in entry) || entry.variants === undefined) {
      screenVariants = [...allVariantIds];
    } else if (!Array.isArray(entry.variants) || !entry.variants.every((x) => typeof x === 'string')) {
      problems.push(`${label} variants must be a list of text`);
      ok = false;
    } else if (entry.variants.length === 0) {
      problems.push(`${label} lists no variants`);
      ok = false;
    } else {
      screenVariants = [];
      for (const vid of entry.variants) {
        if (!variantIds.has(vid)) {
          problems.push(`${label} names unknown variant "${vid}"`);
          ok = false;
        } else {
          screenVariants.push(vid);
        }
      }
    }
    if (ok) {
      screenIds.add(entry.id);
      screens.push({ id: entry.id, open: entry.open, variants: screenVariants });
    }
  }

  // 3. Optional W3C DTCG 2025.10 token imports
  const importedTokens = [];
  if ('imports' in working && working.imports !== undefined) {
    if (!Array.isArray(working.imports)) {
      problems.push('design-contract.json imports must be a list');
    } else {
      for (let i = 0; i < working.imports.length; i++) {
        const imp = working.imports[i];
        if (!isObject(imp)) {
          problems.push(`design-contract.json imports #${i + 1} is not an object`);
          continue;
        }
        const fmt = String(imp.format || '').toLowerCase();
        if (fmt !== 'dtcg-2025.10' && fmt !== 'dtcg') {
          problems.push(`design-contract.json imports #${i + 1} has unknown format "${imp.format}"`);
          continue;
        }
        let dtcgData = imp.tokens ?? null;
        if (!dtcgData) {
          if (!isPathInsideProject(imp.path)) {
            problems.push(`design-contract.json imports #${i + 1} path "${imp.path}" is not a path inside the project folder`);
            continue;
          }
          let rawText = null;
          if (typeof opts.readFile === 'function') {
            rawText = opts.readFile(imp.path);
          } else if (opts.projectRoot) {
            const abs = path.resolve(opts.projectRoot, imp.path);
            if (fs.existsSync(abs)) rawText = fs.readFileSync(abs, 'utf8');
          }
          if (rawText === null || rawText === undefined) {
            problems.push(`design-contract.json imports #${i + 1} file "${imp.path}" could not be read`);
            continue;
          }
          try {
            dtcgData = JSON.parse(rawText);
          } catch (e) {
            problems.push(`design-contract.json imports #${i + 1} file "${imp.path}" is not valid JSON: ${e.message}`);
            continue;
          }
        }
        const res = importDtcgTokens(dtcgData, {
          definedIn: typeof imp.path === 'string' ? imp.path : null,
          variant: typeof imp.variant === 'string' ? imp.variant : null,
        });
        problems.push(...res.problems);
        importedTokens.push(...res.tokens);
      }
    }
  }

  // 4. Tokens (imported first, then contract tokens; contract tokens override imported tokens of same id)
  const tokens = [];
  const tokenMap = new Map();
  for (const t of importedTokens) {
    if (tokenMap.has(t.id)) {
      // Merge variant values when importing multiple variant DTCG files
      const existing = tokenMap.get(t.id);
      Object.assign(existing.values, t.values);
    } else {
      tokenMap.set(t.id, t);
      tokens.push(t);
    }
  }

  const contractTokenIds = new Set();
  for (const { entry, idx } of readList('tokens')) {
    const hasId = typeof entry.id === 'string' && entry.id !== '';
    const label = hasId ? `token ${entry.id}` : `token #${idx + 1}`;
    let ok = true;
    if (!hasId) {
      problems.push(`${label} has no id`);
      ok = false;
    } else {
      const badId = idProblem('token', entry.id);
      if (badId) { problems.push(badId); ok = false; }
      else if (contractTokenIds.has(entry.id)) { problems.push(`duplicate token id ${entry.id}`); ok = false; }
    }
    for (const k of Object.keys(entry)) {
      if (!TOKEN_FIELDS.has(k)) {
        problems.push(`${label} has unknown field "${k}"`);
        ok = false;
      }
    }
    if (!KINDS.includes(entry.kind)) {
      problems.push(`${label} has unknown kind "${entry.kind}"`);
      ok = false;
    } else {
      if (!isValue(entry.kind, entry.value)) {
        problems.push(`${label} value ${JSON.stringify(entry.value)} is not ${KIND_WORDS[entry.kind]}`);
        ok = false;
      }
    }
    const values = {};
    if ('values' in entry && entry.values !== undefined) {
      if (!isObject(entry.values)) {
        problems.push(`${label} values must be an object`);
        ok = false;
      } else {
        for (const [vid, val] of Object.entries(entry.values)) {
          if (!variantIds.has(vid)) {
            problems.push(`${label} values names unknown variant "${vid}"`);
            ok = false;
          } else if (KINDS.includes(entry.kind)) {
            if (!isValue(entry.kind, val)) {
              problems.push(`${label} values.${vid} ${JSON.stringify(val)} is not ${KIND_WORDS[entry.kind]}`);
              ok = false;
            } else {
              values[vid] = canonicalValue(entry.kind, val);
            }
          }
        }
      }
    }
    if ('group' in entry && entry.group !== undefined && entry.group !== null) {
      const badGroup = idProblem(`${label} group`, entry.group);
      if (badGroup) { problems.push(badGroup); ok = false; }
    }
    let code = [];
    if ('code' in entry && entry.code !== undefined) {
      if (!Array.isArray(entry.code) || !entry.code.every((x) => typeof x === 'string')) {
        problems.push(`${label} code must be a list of text`);
        ok = false;
      } else {
        code = [...entry.code];
      }
    }
    if ('bindings' in entry && entry.bindings !== undefined) {
      if (!isObject(entry.bindings) || !Object.values(entry.bindings).every((x) => typeof x === 'string')) {
        problems.push(`${label} bindings must be an object of text values`);
        ok = false;
      } else {
        for (const sym of Object.values(entry.bindings)) {
          if (!code.includes(sym)) code.push(sym);
        }
      }
    }
    let definedIn = null;
    if ('defined_in' in entry && entry.defined_in !== undefined && entry.defined_in !== null) {
      if (!isPathInsideProject(entry.defined_in)) {
        problems.push(`${label} defined_in "${entry.defined_in}" is not a path inside the project folder`);
        ok = false;
      } else {
        definedIn = entry.defined_in;
      }
    }

    if (ok) {
      contractTokenIds.add(entry.id);
      const tok = {
        id: entry.id,
        kind: entry.kind,
        value: canonicalValue(entry.kind, entry.value),
        values,
        group: entry.group ?? null,
        code,
        bindings: isObject(entry.bindings) ? { ...entry.bindings } : null,
        defined_in: definedIn,
      };
      if (tokenMap.has(tok.id)) {
        const idxExisting = tokens.findIndex((t) => t.id === tok.id);
        tokens[idxExisting] = tok;
      } else {
        tokens.push(tok);
      }
      tokenMap.set(tok.id, tok);
    }
  }

  // 5. Rules (combining `rules`, optional `craft_rules`, and optional top-level `forbidden_colours`)
  const combinedRawRules = [
    ...readList('rules').map((x) => ({ ...x, listName: 'rules' })),
    ...readList('craft_rules').map((x) => ({ ...x, listName: 'craft_rules' })),
  ];

  if ('forbidden_colours' in working && working.forbidden_colours !== undefined) {
    if (!Array.isArray(working.forbidden_colours) || !working.forbidden_colours.every((c) => isValue('colour', c))) {
      problems.push('design-contract.json forbidden_colours must be a list of valid colours');
    } else if (working.forbidden_colours.length > 0) {
      const alreadyHas = combinedRawRules.some(
        (x) => normalizeRuleType(x.entry.type) === 'forbidden_colours' && x.entry.id === 'R-forbidden-colours',
      );
      if (!alreadyHas) {
        combinedRawRules.push({
          entry: {
            id: 'R-forbidden-colours',
            type: 'forbidden_colours',
            select: {},
            params: { colours: working.forbidden_colours },
            source: 'written-rule',
          },
          idx: combinedRawRules.length,
          listName: 'forbidden_colours',
        });
      }
    }
  }

  const rules = [];
  const ruleIds = new Set();

  for (const { entry, idx } of combinedRawRules) {
    const hasId = typeof entry.id === 'string' && entry.id !== '';
    const label = hasId ? `design rule ${entry.id}` : `design rule #${idx + 1}`;
    let ok = true;

    if (!hasId) {
      problems.push(`${label} has no id`);
      ok = false;
    } else {
      const badId = idProblem('design rule', entry.id);
      if (badId) { problems.push(badId); ok = false; }
      else if (ruleIds.has(entry.id)) { problems.push(`duplicate design rule id ${entry.id}`); ok = false; }
    }

    for (const k of Object.keys(entry)) {
      if (!RULE_FIELDS.has(k)) {
        problems.push(`${label} has unknown field "${k}"`);
        ok = false;
      }
    }

    const ruleType = normalizeRuleType(entry.type);
    if (!ruleType) {
      problems.push(`${label} has unknown type "${entry.type}"`);
      ok = false;
    }

    if (entry.source === undefined || entry.source === null || entry.source === '') {
      problems.push(`${label} has no source`);
      ok = false;
    } else if (!DESIGN_SOURCES.includes(entry.source)) {
      problems.push(`${label} has unknown source "${entry.source}"`);
      ok = false;
    }

    if ('severity' in entry && entry.severity !== undefined && entry.severity !== 'error' && entry.severity !== 'warning') {
      problems.push(`${label} severity must be "error" or "warning"`);
      ok = false;
    }

    if ('color_metric' in entry && entry.color_metric !== undefined && entry.color_metric !== 'ciede2000' && entry.color_metric !== 'oklab') {
      problems.push(`${label} color_metric must be "ciede2000" or "oklab"`);
      ok = false;
    }

    if ('background' in entry && entry.background !== undefined && !isValue('colour', entry.background)) {
      problems.push(`${label} background "${entry.background}" is not a colour`);
      ok = false;
    }

    // Validate `select`
    const select = {};
    if ('select' in entry && entry.select !== undefined) {
      if (!isObject(entry.select)) {
        problems.push(`${label} select must be an object`);
        ok = false;
      } else {
        for (const [sk, sv] of Object.entries(entry.select)) {
          if (!SELECT_FIELDS.has(sk)) {
            problems.push(`${label} select has unknown field "${sk}"`);
            ok = false;
            continue;
          }
          const list = asStringList(sv);
          if (!list) {
            problems.push(`${label} select.${sk} must be text or a list of text`);
            ok = false;
            continue;
          }
          if (sk === 'screen') {
            for (const sid of list) {
              if (!screenIds.has(sid)) {
                problems.push(`${label} select.screen names unknown screen "${sid}"`);
                ok = false;
              }
            }
          }
          if (sk === 'variant') {
            for (const vid of list) {
              if (!variantIds.has(vid)) {
                problems.push(`${label} select.variant names unknown variant "${vid}"`);
                ok = false;
              }
            }
          }
          select[sk] = list;
        }
      }
    }

    let property = null;
    let expect = null;
    let tolerance = null;
    let params = isObject(entry.params) ? { ...entry.params } : {};
    if (entry.axis !== undefined && params.axis === undefined) params.axis = entry.axis;

    if ('tolerance' in entry && entry.tolerance !== undefined && entry.tolerance !== null) {
      if (!isNonNegNumber(entry.tolerance)) {
        problems.push(`${label} tolerance must be a number, 0 or more`);
        ok = false;
      } else {
        tolerance = entry.tolerance;
      }
    }

    if (ruleType === 'property') {
      const propInfo = typeof entry.property === 'string' ? PROPERTIES[entry.property] : null;
      if (!propInfo) {
        problems.push(`${label} has unknown property "${entry.property}"`);
        ok = false;
      } else {
        property = entry.property;
        if (tolerance !== null && propInfo.exactOnly) {
          problems.push(`${label} gives a tolerance, but ${property} is compared exactly`);
          ok = false;
        }

        // Validate `expect`: either exact ({ token } | { group } | { value }) OR bounds ({ min?, max?, min_token?, max_token? })
        if (!isObject(entry.expect)) {
          problems.push(`${label} expect must have exactly one of token, group, value`);
          ok = false;
        } else {
          const expKeys = Object.keys(entry.expect);
          const exactKeys = expKeys.filter((k) => ['token', 'group', 'value'].includes(k));
          const boundKeys = expKeys.filter((k) => ['min', 'max', 'min_token', 'max_token'].includes(k));
          const unknownExp = expKeys.filter((k) => !['token', 'group', 'value', 'min', 'max', 'min_token', 'max_token'].includes(k));

          if (unknownExp.length > 0) {
            problems.push(`${label} expect has unknown field "${unknownExp[0]}"`);
            ok = false;
          } else if (exactKeys.length > 0 && boundKeys.length > 0) {
            problems.push(`${label} expect cannot mix exact (token/group/value) with bounds (min/max)`);
            ok = false;
          } else if (boundKeys.length > 0) {
            if (propInfo.kind !== 'length' && propInfo.kind !== 'number') {
              problems.push(`${label} expect bounds (min/max) can only be used on length or number properties`);
              ok = false;
            } else {
              const b = {};
              if ('min' in entry.expect && 'min_token' in entry.expect) {
                problems.push(`${label} expect cannot give both min and min_token`);
                ok = false;
              }
              if ('max' in entry.expect && 'max_token' in entry.expect) {
                problems.push(`${label} expect cannot give both max and max_token`);
                ok = false;
              }
              if ('min' in entry.expect) {
                if (!isFiniteNum(entry.expect.min)) {
                  problems.push(`${label} expect.min must be a finite number`);
                  ok = false;
                } else {
                  b.min = entry.expect.min;
                }
              }
              if ('max' in entry.expect) {
                if (!isFiniteNum(entry.expect.max)) {
                  problems.push(`${label} expect.max must be a finite number`);
                  ok = false;
                } else {
                  b.max = entry.expect.max;
                }
              }
              for (const tk of ['min_token', 'max_token']) {
                if (tk in entry.expect) {
                  const tok = tokenMap.get(entry.expect[tk]);
                  if (!tok) {
                    problems.push(`${label} expects unknown token "${entry.expect[tk]}"`);
                    ok = false;
                  } else if (tok.kind !== propInfo.kind && !(propInfo.kind === 'number' && tok.kind === 'length')) {
                    problems.push(`${label} expects token ${tok.id}, ${KIND_WORDS[tok.kind]}, for ${property}, ${KIND_WORDS[propInfo.kind]}`);
                    ok = false;
                  } else {
                    b[tk] = tok.id;
                  }
                }
              }
              if (ok && b.min !== undefined && b.max !== undefined && b.min > b.max) {
                problems.push(`${label} expect min (${b.min}) must not exceed max (${b.max})`);
                ok = false;
              }
              if (ok) expect = b;
            }
          } else if (exactKeys.length !== 1) {
            problems.push(`${label} expect must have exactly one of token, group, value`);
            ok = false;
          } else if ('token' in entry.expect) {
            const tok = tokenMap.get(entry.expect.token);
            if (!tok) {
              problems.push(`${label} expects unknown token "${entry.expect.token}"`);
              ok = false;
            } else if (tok.kind !== propInfo.kind) {
              problems.push(`${label} expects token ${tok.id}, ${KIND_WORDS[tok.kind]}, for ${property}, ${KIND_WORDS[propInfo.kind]}`);
              ok = false;
            } else {
              expect = { token: tok.id };
            }
          } else if ('group' in entry.expect) {
            const groupName = entry.expect.group;
            const matching = tokens.filter((t) => t.group === groupName && t.kind === propInfo.kind);
            if (matching.length === 0) {
              problems.push(`${label} expects group "${groupName}", which no ${propInfo.kind} token has`);
              ok = false;
            } else {
              expect = { group: groupName };
            }
          } else if ('value' in entry.expect) {
            if (!isValue(propInfo.kind, entry.expect.value)) {
              problems.push(`${label} expects value ${JSON.stringify(entry.expect.value)}, which is not ${KIND_WORDS[propInfo.kind]}`);
              ok = false;
            } else {
              expect = { value: canonicalValue(propInfo.kind, entry.expect.value) };
            }
          }
        }
      }
    } else if (ruleType) {
      // Craft rule validation
      property = entry.property || ruleType;
      if (ruleType === 'forbidden_colours') {
        const list = params.colours ?? params.colors ?? [];
        if (!Array.isArray(list) || list.length === 0) {
          if (!params.allowed_groups && !params.require_palette) {
            problems.push(`${label} forbidden_colours requires params.colours or params.require_palette`);
            ok = false;
          }
        } else {
          const canonicalList = [];
          for (const c of list) {
            if (!isValue('colour', c)) {
              problems.push(`${label} forbidden_colours has invalid colour "${c}"`);
              ok = false;
            } else {
              canonicalList.push(canonicalValue('colour', c));
            }
          }
          params = { ...params, colours: canonicalList };
        }
      }
      if (ruleType === 'grid_spacing_rhythm') {
        const g = params.grid ?? 4;
        if (!isFiniteNum(g) || g <= 0) {
          problems.push(`${label} grid_spacing_rhythm params.grid must be a number above 0`);
          ok = false;
        }
      }
      if (ruleType === 'min_touch_target') {
        const mw = params.min_width ?? 44;
        const mh = params.min_height ?? 44;
        if (!isFiniteNum(mw) || mw <= 0 || !isFiniteNum(mh) || mh <= 0) {
          problems.push(`${label} min_touch_target min_width/min_height must be numbers above 0`);
          ok = false;
        }
      }
    }

    if (ok) {
      ruleIds.add(entry.id);
      rules.push({
        id: entry.id,
        type: ruleType,
        category: entry.category || (ruleType === 'property' ? 'token' : 'craft'),
        select,
        property,
        expect,
        tolerance,
        color_metric: entry.color_metric ?? 'ciede2000',
        background: entry.background ? canonicalValue('colour', entry.background) : null,
        severity: entry.severity || 'error',
        source: entry.source,
        source_ref: typeof entry.source_ref === 'string' ? entry.source_ref : null,
        question: typeof entry.question === 'string' ? entry.question : null,
        params,
      });
    }
  }

  if (rules.length > 0 && screens.length === 0) {
    problems.push('design-contract.json has rules but lists no screens');
  }

  // 6. source_lint
  let source_lint = null;
  if ('source_lint' in working && working.source_lint !== undefined && working.source_lint !== null) {
    const sl = working.source_lint;
    if (!isObject(sl)) {
      problems.push('design-contract.json source_lint must be an object');
    } else {
      let ok = true;
      for (const k of Object.keys(sl)) {
        if (!SOURCE_LINT_FIELDS.has(k)) {
          problems.push(`design-contract.json source_lint has unknown field "${k}"`);
          ok = false;
        }
      }
      if (!Array.isArray(sl.paths) || sl.paths.length === 0 || !sl.paths.every((p) => typeof p === 'string')) {
        problems.push('design-contract.json source_lint.paths must be a list of paths, at least one');
        ok = false;
      } else {
        for (const p of sl.paths) {
          if (!isPathInsideProject(p)) {
            problems.push(`design-contract.json source_lint.paths: "${p}" is not a path inside the project folder`);
            ok = false;
          }
        }
      }
      if (!Array.isArray(sl.sets) || sl.sets.length === 0 || !sl.sets.every((s) => typeof s === 'string')) {
        problems.push('design-contract.json source_lint.sets must be a list of set names');
        ok = false;
      } else {
        for (const s of sl.sets) {
          if (!LINT_SET_NAMES.includes(s)) {
            problems.push(`design-contract.json source_lint.sets names unknown set "${s}"`);
            ok = false;
          }
        }
      }
      let ignore = [];
      if ('ignore' in sl && sl.ignore !== undefined) {
        if (!Array.isArray(sl.ignore) || !sl.ignore.every((p) => typeof p === 'string')) {
          problems.push('design-contract.json source_lint.ignore must be a list of paths');
          ok = false;
        } else {
          for (const p of sl.ignore) {
            if (!isPathInsideProject(p)) {
              problems.push(`design-contract.json source_lint.ignore: "${p}" is not a path inside the project folder`);
              ok = false;
            }
          }
          ignore = [...sl.ignore];
        }
      }
      if (ok) {
        source_lint = { paths: [...sl.paths], sets: [...sl.sets], ignore };
      }
    }
  }

  return {
    schema_version: working.schema_version === 2 ? 2 : 1,
    tolerances,
    variants,
    screens,
    tokens,
    rules,
    source_lint,
  };
}

/**
 * Load a design contract from either a file path or a parsed JSON object.
 */
export function loadDesignContract(pathOrJson, opts = {}) {
  const problems = [];
  let raw = pathOrJson;
  let projectRoot = opts.projectRoot;
  if (typeof pathOrJson === 'string') {
    const abs = path.resolve(pathOrJson);
    if (!fs.existsSync(abs)) {
      return { design: null, problems: [`design contract not found: ${pathOrJson}`], questions: [] };
    }
    try {
      raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (e) {
      return { design: null, problems: [`design-contract.json is not valid JSON: ${e.message}`], questions: [] };
    }
    if (!projectRoot) projectRoot = path.dirname(abs);
  }
  const design = buildDesign(raw, problems, { ...opts, projectRoot });
  const questions = design ? designQuestions(design, opts.rulings || []) : [];
  return { design, problems, questions };
}

/** Return the token's value for a variant (falling back to default `value`). */
export function tokenValue(design, tokenId, variantId) {
  const tok = design.tokens.find((t) => t.id === tokenId);
  if (!tok) return undefined;
  if (variantId && tok.values && variantId in tok.values) return tok.values[variantId];
  return tok.value;
}

/** Return candidate `{ token, value }` entries for an exact property rule on a variant. */
export function candidatesOf(design, rule, variantId) {
  if (!rule.expect) return [];
  if ('token' in rule.expect) {
    return [{ token: rule.expect.token, value: tokenValue(design, rule.expect.token, variantId) }];
  }
  if ('value' in rule.expect) {
    return [{ token: null, value: rule.expect.value }];
  }
  if ('group' in rule.expect) {
    const kind = PROPERTIES[rule.property]?.kind;
    return design.tokens
      .filter((t) => t.group === rule.expect.group && t.kind === kind)
      .map((t) => ({ token: t.id, value: tokenValue(design, t.id, variantId) }));
  }
  return [];
}

/** Resolve `{ min, max, min_token, max_token }` bounds for a range rule on a variant. */
export function boundsOf(design, rule, variantId) {
  if (!rule.expect) return null;
  const hasMin = 'min' in rule.expect || 'min_token' in rule.expect;
  const hasMax = 'max' in rule.expect || 'max_token' in rule.expect;
  if (!hasMin && !hasMax) return null;
  const min = 'min' in rule.expect
    ? rule.expect.min
    : 'min_token' in rule.expect
      ? tokenValue(design, rule.expect.min_token, variantId)
      : null;
  const max = 'max' in rule.expect
    ? rule.expect.max
    : 'max_token' in rule.expect
      ? tokenValue(design, rule.expect.max_token, variantId)
      : null;
  return {
    min,
    max,
    min_token: rule.expect.min_token ?? null,
    max_token: rule.expect.max_token ?? null,
  };
}

/** Effective tolerance for a rule given its property/type and measurement `how`. */
export function toleranceFor(design, rule, how) {
  if (rule.tolerance !== null && rule.tolerance !== undefined) return rule.tolerance;
  const t = design.tolerances || DEFAULT_TOLERANCES;
  if (rule.type && rule.type !== 'property') {
    if (rule.type === 'bilateral_padding_symmetry') return t.symmetry ?? DEFAULT_TOLERANCES.symmetry;
    if (rule.type === 'concentric_radius') return t.concentric ?? DEFAULT_TOLERANCES.concentric;
    if (rule.type === 'uniform_sibling_heights') return t.uniform_height ?? DEFAULT_TOLERANCES.uniform_height;
    if (rule.type === 'grid_spacing_rhythm') return t.grid ?? DEFAULT_TOLERANCES.grid;
    if (rule.type === 'forbidden_colours') return how === 'pixels' ? t.near_colour : t.colour;
    return 1;
  }
  const propInfo = PROPERTIES[rule.property];
  if (!propInfo) return null;
  if (propInfo.exactOnly) return null;
  if (propInfo.kind === 'colour') {
    if (rule.color_metric === 'oklab') return how === 'pixels' ? 0.075 : (t.colour_oklab ?? DEFAULT_TOLERANCES.colour_oklab);
    return how === 'pixels' ? t.near_colour : t.colour;
  }
  if (propInfo.kind === 'length') {
    return rule.property === 'font_size' ? t.font_size : t.length;
  }
  if (propInfo.kind === 'number') {
    if (rule.property === 'opacity') return t.opacity ?? DEFAULT_TOLERANCES.opacity;
    if (rule.property === 'contrast_ratio' || rule.property === 'computed_contrast_ratio') return 0;
    return null;
  }
  return null;
}

/**
 * Generate plain-English owner questions about the contract:
 * 1. Duplicate tokens in the same kind & group (across every variant)
 * 2. Near-duplicate colour tokens in the same group (across every variant)
 * 3. Tokens no rule references
 * 4. Unconfirmed inferred (`source: 'rest-of-app'`) rules (when `includeInferred` is enabled)
 */
export function designQuestions(design, rulings = [], opts = {}) {
  if (!design) return [];
  const questions = [];
  const variantIds = design.variants.length ? design.variants.map((v) => v.id) : [null];
  const tokens = design.tokens || [];
  const t = design.tolerances || DEFAULT_TOLERANCES;

  // 1 & 2: Duplicate & near-duplicate token pairs
  for (let i = 0; i < tokens.length; i++) {
    for (let j = i + 1; j < tokens.length; j++) {
      const a = tokens[i];
      const b = tokens[j];
      if (a.kind !== b.kind) continue;
      if ((a.group ?? null) !== (b.group ?? null)) continue;

      if (a.kind === 'colour') {
        let allDup = true;
        let allNear = true;
        let maxDiff = 0;
        for (const vid of variantIds) {
          const va = tokenValue(design, a.id, vid);
          const vb = tokenValue(design, b.id, vid);
          const cmpDup = compareValues('colour', va, vb, t.colour);
          const cmpNear = compareValues('colour', va, vb, t.near_colour);
          if (!cmpDup.ok) allDup = false;
          if (!cmpNear.ok) allNear = false;
          if (typeof cmpDup.difference === 'number' && cmpDup.difference > maxDiff) {
            maxDiff = cmpDup.difference;
          }
        }
        if (allDup) {
          questions.push({
            kind: 'duplicate',
            tokens: [a.id, b.id],
            text: `${a.id} (${shownValue('colour', a.value)}) and ${b.id} (${shownValue('colour', b.value)}) are the same colour to the eye (difference ${maxDiff}). Is one of them a duplicate?`,
          });
        } else if (allNear) {
          questions.push({
            kind: 'near-duplicate',
            tokens: [a.id, b.id],
            text: `${a.id} (${shownValue('colour', a.value)}) and ${b.id} (${shownValue('colour', b.value)}) are nearly the same colour (difference ${maxDiff}). Are they meant to differ?`,
          });
        }
      } else {
        const allEqual = variantIds.every((vid) => {
          const va = tokenValue(design, a.id, vid);
          const vb = tokenValue(design, b.id, vid);
          return compareValues(a.kind, va, vb, 0).ok;
        });
        if (allEqual) {
          questions.push({
            kind: 'duplicate',
            tokens: [a.id, b.id],
            text: `${a.id} and ${b.id} have the same value (${shownValue(a.kind, a.value)}). Is one of them a duplicate?`,
          });
        }
      }
    }
  }

  // 3: Unused tokens
  const usedTokenIds = new Set();
  const usedGroupsByKind = new Set();
  for (const r of design.rules || []) {
    if (r.expect) {
      if (r.expect.token) usedTokenIds.add(r.expect.token);
      if (r.expect.min_token) usedTokenIds.add(r.expect.min_token);
      if (r.expect.max_token) usedTokenIds.add(r.expect.max_token);
      if (r.expect.group) {
        const kind = PROPERTIES[r.property]?.kind;
        if (kind) usedGroupsByKind.add(`${kind}:${r.expect.group}`);
      }
    }
    if (r.params && Array.isArray(r.params.allowed_groups)) {
      for (const g of r.params.allowed_groups) usedGroupsByKind.add(`colour:${g}`);
    }
  }
  for (const tok of tokens) {
    const used = usedTokenIds.has(tok.id) || (tok.group && usedGroupsByKind.has(`${tok.kind}:${tok.group}`));
    if (!used) {
      questions.push({
        kind: 'unused',
        tokens: [tok.id],
        text: `No rule uses the token ${tok.id}, so nothing checks it.`,
      });
    }
  }

  // 4: Optional unconfirmed inferred rules
  if (opts.includeInferred) {
    const latestRuling = new Map();
    for (const g of Array.isArray(rulings) ? rulings : []) {
      if (g && g.rule) latestRuling.set(g.rule, g);
    }
    for (const r of design.rules || []) {
      if (r.source !== 'rest-of-app') continue;
      const g = latestRuling.get(r.id);
      if (g && (g.ruling === 'confirmed' || g.ruling === 'spot-check-only' || g.ruling === 'removed')) continue;
      questions.push({
        kind: 'inferred',
        rule: r.id,
        tokens: [],
        text: r.question || `${r.id}: Most of the app does this. Should all of it?`,
      });
    }
  }

  return questions;
}
