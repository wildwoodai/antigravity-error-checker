import path from 'node:path';
import { sha256 } from './hashing.mjs';
import { buildDesign } from './ui/contract.mjs';

export const QA_DIR = '.qa/master-qa-loop';
export const LOCKED_FILES = ['profile.json', 'feature-map.json', 'design-contract.json', 'real-world.json'];
export const OPTIONAL_LOCKED_FILES = ['diff-rules.json', 'VERIFICATION.md'];
export const INIT_TEMPLATES = [
  'profile.json', 'feature-map.json', 'design-contract.json', 'real-world.json',
  'owner-decisions.json', 'diff-rules.json', 'verification-contract.md', 'local.example.json', 'gitignore',
];
export const DECISIONS = 'owner-decisions.json';
export const SOURCES = ['owner', 'spec', 'docs', 'design-rule', 'platform', 'previous-release', 'code'];
export const PLATFORMS = ['macos', 'windows', 'ios', 'web', 'backend'];
export const RISKS = ['standard', 'state'];
export const OPS = ['equals', 'not_equals', 'contains', 'matches', 'gte', 'lte', 'exists', 'absent', 'changed', 'increased'];
export const CHANNELS = ['tree', 'data', 'measure', 'frames', 'log'];
export const DEFAULT_AUDIT = { min_fps: 50, min_duration_sec: 20, min_sentinel_hz: 20, trials: 1 };

const NO_VALUE_OPS = ['exists', 'absent', 'changed', 'increased'];

/** Everything except `code` comes from somewhere other than the app's own behaviour. */
export const isIndependent = (source) => source !== 'code';

function parse(read, name) {
  const text = read(name);
  if (text === null || text === undefined) return { text: null, json: null };
  try {
    return { text, json: JSON.parse(text) };
  } catch (e) {
    throw new Error(`${name} is not valid JSON: ${e.message}`);
  }
}

function checkProfile(profile) {
  if (profile.schema_version !== 1) throw new Error('profile.json must have schema_version 1');
  if (!profile.app) throw new Error('profile.json is missing "app"');
  if (!PLATFORMS.includes(profile.platform)) {
    throw new Error(`profile.json "platform" must be one of ${PLATFORMS.join(', ')}`);
  }
  if (!profile.artifact) throw new Error('profile.json is missing "artifact"');
}

/** Lint of profile.json locked_paths: a list of paths inside the project folder. */
export function lockedPathsProblems(profile) {
  const list = profile ? profile.locked_paths : undefined;
  if (list === undefined) return [];
  if (!Array.isArray(list)) return ['profile.json locked_paths must be a list of paths'];
  const inside = (p) => typeof p === 'string' && p !== '' && !path.isAbsolute(p) && !path.win32.isAbsolute(p)
    && !p.startsWith('~') && !path.normalize(p).split(/[\\/]/).includes('..');
  return list.filter((p) => !inside(p)).map((p) => `profile.json locked_paths: "${p}" is not a path inside the project folder`);
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const ID_RULE = 'may hold only letters, digits, ".", "_" and "-", and must start and end with a letter or digit';
const isWhole = (v) => Number.isInteger(v) && v >= 1;
const hasId = (x) => x.id !== undefined && x.id !== null && x.id !== '';
const isAboveZero = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** The id rule: a problem line for an id of `kind` that breaks it, or null. */
function idProblem(kind, id) {
  return typeof id === 'string' && ID_PATTERN.test(id) ? null : `${kind} id "${id}" ${ID_RULE}`;
}

/** A row with its defaults. A row names its source: a missing one stays missing, and lint says so. */
function buildRow(r) {
  const assert = Array.isArray(r.assert) ? r.assert : [];
  return {
    area: '', start: '', seen_in: '', source_ref: '',
    risk: 'standard', destructive: false, allow_shortcut: false, final_only: false,
    ...r,
    around: { screens: [], files: [], ...(isObject(r.around) ? r.around : {}) },
    assert,
    needs_reading: r.needs_reading !== undefined ? r.needs_reading : assert.length === 0,
  };
}

/** The rows of feature-map.json: a list of objects. Anything else is a problem and is left out. */
function readRows(file, problems) {
  const list = isObject(file) ? file.rows : undefined;
  if (list === undefined) return [];
  if (!Array.isArray(list)) {
    problems.push('feature-map.json rows must be a list');
    return [];
  }
  const rows = [];
  list.forEach((r, i) => {
    if (!isObject(r)) problems.push(`feature-map.json row #${i + 1} is not an object`);
    else rows.push({ raw: r, row: buildRow(r) });
  });
  return rows;
}

function lintRows(rows, profile, problems) {
  const seen = new Set();
  rows.forEach(({ raw, row: r }, i) => {
    const name = r.id ? `row ${r.id}` : `row #${i + 1}`;
    if (!r.id) problems.push(`${name} has no id`);
    else {
      const bad = idProblem('row', r.id);
      if (bad) problems.push(bad);
      if (seen.has(r.id)) problems.push(`duplicate row id ${r.id}`);
      else seen.add(r.id);
    }
    if (!r.trigger) problems.push(`${name} has no trigger`);
    if (!r.expected) problems.push(`${name} has no expected`);
    if (r.source === undefined || r.source === null || r.source === '') problems.push(`${name} has no source`);
    else if (!SOURCES.includes(r.source)) problems.push(`${name} has unknown source "${r.source}"`);
    if (!RISKS.includes(r.risk)) problems.push(`${name} has unknown risk "${r.risk}"`);
    if (r.destructive && !profile.test_data) {
      problems.push(`${name} is destructive but profile.json has no test_data`);
    }
    if (raw.assert !== undefined && !Array.isArray(raw.assert)) problems.push(`${name}: assert must be a list`);
    r.assert.forEach((a, j) => {
      const at = `${name} assertion ${j + 1}`;
      if (!isObject(a)) {
        problems.push(`${at} is not an object`);
        return;
      }
      if (!CHANNELS.includes(a.channel)) problems.push(`${at} has unknown channel "${a.channel}"`);
      if (!OPS.includes(a.op)) problems.push(`${at} has unknown op "${a.op}"`);
      else if (!NO_VALUE_OPS.includes(a.op) && a.value === undefined) {
        problems.push(`${at} uses op "${a.op}" with no value`);
      }
      if (a.channel === 'log') {
        if (a.op === 'exists' || a.op === 'absent') problems.push(`${at} uses op "${a.op}" on the log channel, where it cannot fail`);
      } else {
        if (a.target === undefined || a.target === null || a.target === '') problems.push(`${at} has no target`);
        if (a.property === undefined || a.property === null || a.property === '') problems.push(`${at} has no property`);
      }
    });
  });
  return seen;
}

/** A list from real-world.json: a list of objects. Anything else is a problem, and what is not an object is left out. */
function objectList(f, key, problems) {
  const list = f[key];
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) {
    problems.push(`real-world.json ${key} must be a list`);
    return [];
  }
  return list.filter((x, i) => {
    if (isObject(x)) return true;
    problems.push(`real-world.json ${key} #${i + 1} is not an object`);
    return false;
  });
}

function buildRealWorld(file, problems) {
  const f = isObject(file) ? file : {};
  if (f.audit !== undefined && !isObject(f.audit)) problems.push('real-world.json audit must be an object');
  const given = isObject(f.audit) ? f.audit : {};
  const audit = { ...DEFAULT_AUDIT, ...given };
  if (!isWhole(audit.trials)) problems.push('real-world.json audit.trials must be a whole number, 1 or more');
  for (const key of ['min_fps', 'min_duration_sec', 'min_sentinel_hz']) {
    if (!isAboveZero(audit[key])) problems.push(`real-world.json audit.${key} must be a number above 0`);
  }

  const media = objectList(f, 'media', problems).map(({ path: _ignored, ...m }) => m);
  const mediaIds = new Set();
  media.forEach((m, i) => {
    if (!hasId(m)) { problems.push(`media #${i + 1} has no id`); return; }
    const bad = idProblem('media', m.id);
    if (bad) problems.push(bad);
    if (mediaIds.has(m.id)) problems.push(`duplicate media id ${m.id}`);
    mediaIds.add(m.id);
  });

  const rawCases = objectList(f, 'cases', problems);
  const caseName = (c, i) => (hasId(c) ? `case ${c.id}` : `case #${i + 1}`);
  const cases = rawCases.map((c, i) => {
    let expectations = c.expectations ?? [];
    if (!Array.isArray(expectations)) {
      problems.push(`${caseName(c, i)} expectations must be a list`);
      expectations = [];
    }
    return {
      motion: false,
      min_duration_sec: audit.min_duration_sec,
      trials: audit.trials,
      required_gesture_types: [],
      ...c,
      expectations: expectations.map((e, j) => (typeof e === 'string' ? { id: `E${j + 1}`, text: e } : e)),
    };
  });
  const caseIds = new Set();
  cases.forEach((c, i) => {
    const raw = rawCases[i];
    const name = caseName(c, i);
    if (!hasId(c)) problems.push(`case #${i + 1} has no id`);
    else {
      const bad = idProblem('case', c.id);
      if (bad) problems.push(bad);
      if (caseIds.has(c.id)) problems.push(`duplicate case id ${c.id}`);
      caseIds.add(c.id);
    }
    c.expectations.forEach((e, j) => {
      if (!isObject(e) || !hasId(e)) {
        problems.push(`${name} expectation #${j + 1} has no id`);
        return;
      }
      const bad = idProblem(`${name} expectation`, e.id);
      if (bad) problems.push(bad);
    });
    if ('trials' in raw && !isWhole(raw.trials)) problems.push(`${name} trials must be a whole number, 1 or more`);
    if ('min_duration_sec' in raw && !isAboveZero(raw.min_duration_sec)) problems.push(`${name} min_duration_sec must be a number above 0`);
    if (!Array.isArray(c.required_gesture_types)) {
      problems.push(`${name} required_gesture_types must be a list`);
      c.required_gesture_types = [];
    }
    const every = c.media === '*' || c.media === undefined;
    if ((every && media.length === 0) || (Array.isArray(c.media) && c.media.length === 0)) problems.push(`${name} lists no clips`);
    if (every) return;
    for (const m of [].concat(c.media)) {
      if (!mediaIds.has(m)) problems.push(`${name} names unknown media "${m}"`);
    }
  });

  const fixtures = (key) => {
    const list = objectList(f, key, problems);
    list.forEach((x, i) => {
      if (!hasId(x)) problems.push(`${key} #${i + 1} has no id`);
      else {
        const bad = idProblem(key, x.id);
        if (bad) problems.push(bad);
      }
      if (key === 'known_bad' && 'expect_types' in x && !Array.isArray(x.expect_types)) {
        problems.push(`${key} ${hasId(x) ? x.id : `#${i + 1}`} expect_types must be a list`);
      }
    });
    return list;
  };
  return { audit, media, cases, known_bad: fixtures('known_bad'), known_good: fixtures('known_good') };
}

/** The owner's decisions: two lists of objects. A key that is not one is a problem and is read as empty. */
function readDecisions(d, problems) {
  const out = {};
  for (const key of ['rulings', 'waivers']) {
    const list = d[key];
    if (list === undefined || list === null) out[key] = [];
    else if (Array.isArray(list) && list.every(isObject)) out[key] = list;
    else {
      problems.push(`owner-decisions.json ${key} must be a list of objects`);
      out[key] = [];
    }
  }
  return out;
}

/**
 * Load a project's QA files. `read(name)` returns the text of a locked file or of
 * the decisions file, or null. `local` is the parsed local.json, or null.
 */
export function loadProject(read, local) {
  const problems = [];
  const hashes = {};
  const files = {};
  for (const name of LOCKED_FILES) {
    const { text, json } = parse(read, name);
    if (text === null) continue;
    hashes[name] = sha256(text);
    files[name] = json;
  }
  if (!files['profile.json']) throw new Error('profile.json is missing');
  const profile = files['profile.json'];
  checkProfile(profile);
  problems.push(...lockedPathsProblems(profile));

  const built = readRows(files['feature-map.json'], problems);
  const rows = built.map((b) => b.row);
  const rowIds = lintRows(built, profile, problems);
  const realWorld = buildRealWorld(files['real-world.json'], problems);

  // Build and lint optional design-contract.json (Plan 1B+) when present.
  const design = files['design-contract.json'] ? buildDesign(files['design-contract.json'], problems) : null;
  const designRuleIds = new Set((design?.rules || []).map((r) => r.id));

  // Optional diff-rules.json (Stage 2 Memory Loop) and VERIFICATION.md (Pillar 3 state contract).
  const { text: diffRulesText, json: diffRulesJson } = parse(read, 'diff-rules.json');
  if (diffRulesText !== null) {
    hashes['diff-rules.json'] = sha256(diffRulesText);
    if (!isObject(diffRulesJson) || (diffRulesJson.rules !== undefined && !Array.isArray(diffRulesJson.rules))) {
      problems.push('diff-rules.json must be an object with a rules list');
    }
  }
  const verificationText = read('VERIFICATION.md');

  const d = parse(read, DECISIONS).json;
  const decisions = readDecisions(isObject(d) ? d : {}, problems);
  // Only the latest ruling for each row/rule/property is linted: a later `removed` ends a stale one.
  const latestRows = new Map();
  const latestRules = new Map();
  for (const g of decisions.rulings) {
    if (typeof g.row === 'string' && g.row !== '') latestRows.set(g.row, g);
    else if (typeof g.rule === 'string' && g.rule !== '') latestRules.set(g.rule, g);
    else if (typeof g.property === 'string' && g.property !== '') continue;
    else latestRows.set(g.row, g);
  }
  for (const g of latestRows.values()) {
    if ((g.ruling === 'confirmed' || g.ruling === 'spot-check-only') && !rowIds.has(g.row)) {
      problems.push(`ruling "${g.ruling}" names row ${g.row}, which is not in the feature map`);
    }
  }
  for (const g of latestRules.values()) {
    if ((g.ruling === 'confirmed' || g.ruling === 'spot-check-only') && design && !designRuleIds.has(g.rule)) {
      problems.push(`ruling "${g.ruling}" names rule ${g.rule}, which is not in the design contract`);
    }
  }

  const l = local || {};
  const loaded = {
    profile, rows, realWorld,
    design,
    decisions,
    local: { ...l, media: l.media || {}, fixtures: l.fixtures || {} },
    hashes, problems,
  };
  if (diffRulesJson !== null) loaded.diffRules = diffRulesJson;
  if (verificationText !== null && verificationText !== undefined) loaded.verificationContract = verificationText;
  if (Array.isArray(profile.state_specs)) loaded.stateSpecs = profile.state_specs;
  return loaded;
}
