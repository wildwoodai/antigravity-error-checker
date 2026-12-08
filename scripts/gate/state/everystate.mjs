import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256, sha256File } from '../hashing.mjs';

export const STATE_TOOLS = ['everystate', 'ephyra', 'hypothesis', 'fast-check', 'swift-pbt', 'proptest', 'conform'];
export const STATE_VERDICTS = ['pass', 'fail', 'blocked', 'inconclusive', 'untested'];
export const VIOLATION_EXIT_CODES = new Set([10, 11, 12, 13]);
export const MISMATCH_EXIT_CODES = new Set([12, 13, 20]);

export const DEFAULT_RUBRIC_THRESHOLDS = Object.freeze({
  minTotal: 12,
  minPerAxis: 3,
  maxPerAxis: 5,
});

export const DEFAULT_VACUITY_THRESHOLDS = Object.freeze({
  minExamples: 50,
  minObservations: 2,
  maxDiscardRate: 0.30,
  minTransitions: 1,
});

/**
 * Default exec wrapper returning `{ exitCode, stdout, stderr, error }` without throwing on non-zero exit.
 */
function defaultExec(bin, args, opts = {}) {
  try {
    const stdout = execFileSync(bin, args, {
      cwd: opts.cwd,
      env: opts.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: opts.timeoutMs ?? 60_000,
    });
    return { exitCode: 0, stdout: stdout || '', stderr: '', error: null };
  } catch (err) {
    if (err && typeof err.status === 'number') {
      return {
        exitCode: err.status,
        stdout: String(err.stdout || ''),
        stderr: String(err.stderr || ''),
        error: null,
      };
    }
    return {
      exitCode: -1,
      stdout: String(err?.stdout || ''),
      stderr: String(err?.stderr || ''),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Parse the last valid JSON object line emitted by `everystate -json` or `everystate conform -json`.
 */
export function parseEverystateJson(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    const whole = JSON.parse(text);
    if (whole && typeof whole === 'object' && !Array.isArray(whole)) return whole;
  } catch { /* fall through to line-by-line parse */ }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch { /* keep scanning */ }
    }
  }
  return null;
}

/**
 * Locate the `everystate` binary without hardcoded personal paths.
 */
export function findEverystate(opts = {}) {
  const exec = opts.exec || defaultExec;
  const candidates = [];
  if (opts.bin) candidates.push(opts.bin);
  if (process.env.MQA_EVERYSTATE) candidates.push(process.env.MQA_EVERYSTATE);
  candidates.push('everystate');

  const home = os.homedir();
  const extraDirs = [
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  for (const dir of extraDirs) {
    const full = path.join(dir, process.platform === 'win32' ? 'everystate.exe' : 'everystate');
    if (fs.existsSync(full) && !candidates.includes(full)) candidates.push(full);
  }

  for (const candidate of candidates) {
    const res = exec(candidate, ['--version'], { timeoutMs: 5_000 });
    if (res.exitCode === 0) {
      const versionLine = (res.stdout || res.stderr).trim().split('\n')[0] || 'unknown';
      return { available: true, bin: candidate, version: versionLine };
    }
  }
  return { available: false, bin: null, version: null };
}

/**
 * Extract top-level action names from `Next == A \/ B \/ \E x \in S : C(x)` in a TLA+ spec.
 */
export function extractNextActionsFromTla(specText) {
  let clean = String(specText || '');
  clean = clean.replace(/\(\*[\s\S]*?\*\)/g, '');
  clean = clean.replace(/\\\*[^\n]*/g, '');
  const match = clean.match(/^\s*Next\s*==\s*([\s\S]+?)(?=\n\s*[A-Za-z_][A-Za-z0-9_]*(?:\s*\([^)]*\))?\s*==|\n====|(?![\s\S]))/m);
  if (!match) return [];
  const body = match[1];
  const actions = [];
  for (const rawPart of body.split('\\/')) {
    let part = rawPart.trim();
    if (!part) continue;
    // Strip leading existential quantifier prefix e.g. `\E x \in S : Action(x)`
    const colonIdx = part.indexOf(':');
    if (colonIdx !== -1 && /^\\E\b/.test(part)) {
      part = part.slice(colonIdx + 1).trim();
    }
    const nameMatch = part.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
    if (nameMatch && !actions.includes(nameMatch[1])) {
      actions.push(nameMatch[1]);
    }
  }
  return actions;
}

/**
 * Read observed action names and count observations from a JSONL or JSON array trace file/text.
 */
export function collectTraceActions(tracePathOrContent, { isPath = true } = {}) {
  let raw = '';
  if (isPath) {
    if (!tracePathOrContent || !fs.existsSync(tracePathOrContent)) {
      return { actions: [], observations: 0, error: `trace not found: ${tracePathOrContent}` };
    }
    raw = fs.readFileSync(tracePathOrContent, 'utf8').trim();
  } else {
    raw = String(tracePathOrContent || '').trim();
  }
  if (!raw) return { actions: [], observations: 0, error: null };

  const actions = new Set();
  let observations = 0;

  if (raw.startsWith('[')) {
    try {
      const items = JSON.parse(raw);
      if (Array.isArray(items)) {
        for (const item of items) {
          if (item && typeof item === 'object') {
            observations++;
            if (typeof item.action === 'string' && item.action.trim()) actions.add(item.action.trim());
          }
        }
        return { actions: [...actions], observations, error: null };
      }
    } catch (err) {
      return { actions: [], observations: 0, error: `invalid JSON trace array: ${err.message}` };
    }
  }

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        observations++;
        if (typeof obj.action === 'string' && obj.action.trim()) actions.add(obj.action.trim());
      }
    } catch (err) {
      return { actions: [...actions], observations, error: `invalid JSONL trace line: ${err.message}` };
    }
  }
  return { actions: [...actions], observations, error: null };
}

function parseActionCall(rawAction, explicitParams) {
  const text = String(rawAction || '').trim();
  const sanitize = (s) => s.replace(/[^A-Za-z0-9_]/g, '_') || 'UnknownAction';
  if (explicitParams !== undefined && explicitParams !== null) {
    const base = sanitize(text.split('(')[0]);
    if (Array.isArray(explicitParams)) return { action: base, params: explicitParams.map(String) };
    if (typeof explicitParams === 'object') {
      return { action: base, params: Object.entries(explicitParams).map(([k, v]) => `${k}=${v}`) };
    }
    return { action: base, params: [String(explicitParams)] };
  }
  const openIdx = text.indexOf('(');
  if (openIdx === -1 || !text.endsWith(')')) return { action: sanitize(text), params: [] };
  const base = sanitize(text.slice(0, openIdx));
  const inner = text.slice(openIdx + 1, -1).trim();
  if (!inner) return { action: base, params: [] };

  const params = [];
  let buf = '';
  let depth = 0;
  let quote = null;
  for (const ch of inner) {
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
    } else if ('([{<'.includes(ch)) {
      depth++;
      buf += ch;
    } else if (')]}>'.includes(ch)) {
      depth = Math.max(0, depth - 1);
      buf += ch;
    } else if (ch === ',' && depth === 0) {
      params.push(buf.trim().replace(/^"(.*)"$/, '$1'));
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) params.push(buf.trim().replace(/^"(.*)"$/, '$1'));
  return { action: base, params };
}

/**
 * Convert an `everystate -json` or `everystate conform -json` failure payload into a canonical
 * `schemaVersion: 1` replay script consumable by macOS/Web/iOS/Windows drivers and Ephyra SeedPools.
 */
export function traceToReplayScript(parsed, opts = {}) {
  const data = parsed && typeof parsed === 'object' ? parsed : {};
  const rawSteps = Array.isArray(data.trace) ? data.trace : Array.isArray(data.behavior) ? data.behavior : [];
  const steps = [];
  const deltaTimeline = [];
  let prevState = {};

  rawSteps.forEach((step, idx) => {
    const state = step && typeof step.state === 'object' && step.state !== null ? step.state : {};
    const label = step && step.action != null ? String(step.action) : '<Initial>';
    const deltas = [];
    for (const k of Object.keys(state).sort()) {
      const cur = JSON.stringify(state[k]);
      const prev = JSON.stringify(prevState[k]);
      if (idx === 0) deltas.push(`${k}=${cur}`);
      else if (cur !== prev) deltas.push(`${k}: ${prev ?? '<unset>'} -> ${cur}`);
    }
    deltaTimeline.push(`Step ${idx + 1} [${label}]: ${deltas.length ? deltas.join(', ') : '(stutter)'}`);
    prevState = { ...state };

    if (step && step.action != null) {
      const { action, params } = parseActionCall(step.action, step.params);
      steps.push({ step: steps.length + 1, action, params, raw: String(step.action) });
    }
  });

  if (steps.length === 0 && data.status === 'mismatch' && data.failed?.observation?.action) {
    const obs = data.failed.observation;
    const { action, params } = parseActionCall(obs.action, obs.params);
    steps.push({ step: 1, action, params, raw: String(obs.action) });
  }

  return {
    schemaVersion: 1,
    spec: opts.specName || '',
    status: data.status || 'unknown',
    violated: data.name || null,
    loopTo: data.loopTo ?? null,
    steps,
    deltaTimeline,
  };
}

/**
 * Run `everystate` model check (`everystate [-workers ...] [-config ...] -json SPEC.tla`).
 */
export function runEverystateCheck(opts = {}) {
  const exec = opts.exec || defaultExec;
  const binInfo = opts.bin ? { available: true, bin: opts.bin, version: null } : findEverystate({ exec });
  if (!binInfo.available) {
    return {
      ok: false,
      status: 'unavailable',
      exitCode: -1,
      parsed: null,
      detail: 'everystate CLI not found on PATH',
      stdout: '',
      stderr: '',
    };
  }
  const args = [];
  if (opts.workers !== undefined && opts.workers !== null) args.push('-workers', String(opts.workers));
  if (opts.configPath) args.push('-config', String(opts.configPath));
  if (opts.deadlock === false) args.push('-deadlock');
  if (opts.simulate) args.push('-simulate', typeof opts.simulate === 'string' ? opts.simulate : 'num=1000');
  if (opts.depth !== undefined) args.push('-depth', String(opts.depth));
  if (opts.seed !== undefined) args.push('-seed', String(opts.seed));
  args.push('-json', String(opts.specPath));

  const res = exec(binInfo.bin, args, { cwd: opts.cwd, timeoutMs: opts.timeoutMs });
  const parsed = parseEverystateJson(res.stdout);

  if (res.error) {
    return { ok: false, status: 'error', exitCode: res.exitCode, parsed, detail: res.error, stdout: res.stdout, stderr: res.stderr };
  }
  if (res.exitCode === 0 && (!parsed || parsed.status === 'ok')) {
    return {
      ok: true,
      status: 'ok',
      exitCode: 0,
      parsed,
      states_explored: parsed?.distinct ?? null,
      depth: parsed?.depth ?? null,
      detail: parsed ? `status=ok distinct=${parsed.distinct ?? '?'} depth=${parsed.depth ?? '?'}` : 'status=ok',
      stdout: res.stdout,
      stderr: res.stderr,
    };
  }
  if (VIOLATION_EXIT_CODES.has(res.exitCode)) {
    return {
      ok: false,
      status: 'violation',
      exitCode: res.exitCode,
      parsed,
      invariant_violated: parsed?.name || parsed?.status || `exit_${res.exitCode}`,
      states_explored: parsed?.distinct ?? null,
      depth: parsed?.depth ?? null,
      replay_script: parsed ? traceToReplayScript(parsed, { specName: path.basename(String(opts.specPath || '')) }) : null,
      detail: parsed ? `${parsed.status}: ${parsed.name || 'unnamed'}` : `violation exit ${res.exitCode}`,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  }
  return {
    ok: false,
    status: 'error',
    exitCode: res.exitCode,
    parsed,
    detail: (res.stderr || res.stdout || `exit ${res.exitCode}`).trim().split('\n').at(-1),
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

/**
 * Run `everystate conform -json -trace <tracePath> <specPath>`.
 */
export function runEverystateConform(opts = {}) {
  const exec = opts.exec || defaultExec;
  const binInfo = opts.bin ? { available: true, bin: opts.bin, version: null } : findEverystate({ exec });
  if (!binInfo.available) {
    return { ok: false, status: 'unavailable', exitCode: -1, parsed: null, detail: 'everystate CLI not found on PATH', stdout: '', stderr: '' };
  }
  const args = ['conform', '-json'];
  if (opts.configPath) args.push('-config', String(opts.configPath));
  if (opts.limit !== undefined) args.push('-limit', String(opts.limit));
  if (opts.hidden && opts.hidden > 0) args.push('-hidden', String(opts.hidden));
  if (opts.stutter) args.push('-stutter');
  if (opts.noconstraints) args.push('-noconstraints');
  args.push('-trace', String(opts.tracePath), String(opts.specPath));

  const res = exec(binInfo.bin, args, { cwd: opts.cwd, timeoutMs: opts.timeoutMs });
  const parsed = parseEverystateJson(res.stdout);
  if (res.error) {
    return { ok: false, status: 'error', exitCode: res.exitCode, parsed, detail: res.error, stdout: res.stdout, stderr: res.stderr };
  }

  const minObs = opts.minObservations ?? DEFAULT_VACUITY_THRESHOLDS.minObservations;
  const matched = parsed?.matched ?? 0;
  const observations = parsed?.observations ?? 0;
  const notes = Array.isArray(parsed?.notes) ? parsed.notes : [];
  const baseOk = res.exitCode === 0 && (!parsed || parsed.status === 'conforms');
  const vacuityFailures = [];

  if (baseOk && minObs > 0 && matched < minObs) {
    vacuityFailures.push(`matched ${matched} < minObservations ${minObs} (vacuous trace)`);
  }
  if (baseOk && opts.failOnNotes && notes.length > 0) {
    const actionable = notes.filter((n) => !/temporal|liveness/i.test(String(n)));
    if (actionable.length > 0) {
      vacuityFailures.push(`conform emitted ambiguity notes: ${actionable.join('; ')}`);
    }
  }

  if (baseOk && vacuityFailures.length === 0) {
    return {
      ok: true,
      status: 'conforms',
      exitCode: 0,
      parsed,
      matched,
      observations,
      notes,
      detail: `conforms matched=${matched}/${observations}`,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  }
  if (baseOk && vacuityFailures.length > 0) {
    return {
      ok: false,
      status: 'vacuous',
      exitCode: 0,
      parsed,
      matched,
      observations,
      notes,
      detail: vacuityFailures.join('; '),
      stdout: res.stdout,
      stderr: res.stderr,
    };
  }
  if (MISMATCH_EXIT_CODES.has(res.exitCode)) {
    return {
      ok: false,
      status: 'mismatch',
      exitCode: res.exitCode,
      parsed,
      matched,
      observations,
      detail: parsed?.message || `trace mismatch (exit ${res.exitCode})`,
      replay_script: parsed ? traceToReplayScript(parsed, { specName: path.basename(String(opts.specPath || '')) }) : null,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  }
  return {
    ok: false,
    status: 'error',
    exitCode: res.exitCode,
    parsed,
    detail: (res.stderr || res.stdout || `exit ${res.exitCode}`).trim().split('\n').at(-1),
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

/**
 * Run `everystate pcal --check <specPath>` (or translate when `checkOnly: false`).
 */
export function runEverystatePcal(opts = {}) {
  const exec = opts.exec || defaultExec;
  const binInfo = opts.bin ? { available: true, bin: opts.bin, version: null } : findEverystate({ exec });
  if (!binInfo.available) {
    return { ok: false, status: 'unavailable', exitCode: -1, detail: 'everystate CLI not found on PATH', stdout: '', stderr: '' };
  }
  const args = ['pcal'];
  if (opts.checkOnly !== false) args.push('--check');
  args.push(String(opts.specPath));
  const res = exec(binInfo.bin, args, { cwd: opts.cwd, timeoutMs: opts.timeoutMs });
  if (res.error) {
    return { ok: false, status: 'error', exitCode: res.exitCode, detail: res.error, stdout: res.stdout, stderr: res.stderr };
  }
  return {
    ok: res.exitCode === 0,
    status: res.exitCode === 0 ? 'in-sync' : 'drift',
    exitCode: res.exitCode,
    detail: res.exitCode === 0 ? 'PlusCal translation in sync' : 'PlusCal drift detected (re-run everystate pcal)',
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

// ============================================================================
// THE 4 MANDATORY STATE VERIFICATION GUARDS
// ============================================================================

function realpathNative(p) {
  return typeof fs.realpathSync.native === 'function'
    ? fs.realpathSync.native(p)
    : fs.realpathSync(p);
}

function lstatOrNull(p) {
  if (!p) return null;
  try { return fs.lstatSync(p); }
  catch { return null; }
}

function findSymlinkSegment(rootDir, relPosix) {
  if (!rootDir || !relPosix) return null;
  const parts = String(relPosix).split('/').filter(Boolean);
  let cur = rootDir;
  const walked = [];
  for (const part of parts) {
    cur = path.join(cur, part);
    walked.push(part);
    const st = lstatOrNull(cur);
    if (st === null) break;
    if (st.isSymbolicLink()) return walked.join('/');
  }
  return null;
}

function resolveOwnerDecisionsRulings(projectDir, realProject, explicitDecisions) {
  if (explicitDecisions !== undefined && explicitDecisions !== null) {
    if (Array.isArray(explicitDecisions)) return { rulings: explicitDecisions, error: null };
    if (typeof explicitDecisions === 'object' && Array.isArray(explicitDecisions.rulings)) {
      return { rulings: explicitDecisions.rulings, error: null };
    }
    return { rulings: [], error: null };
  }
  if (!projectDir) return { rulings: [], error: null };
  const decisionsRel = '.qa/master-qa-loop/owner-decisions.json';
  const decisionsPath = path.resolve(projectDir, '.qa', 'master-qa-loop', 'owner-decisions.json');
  const symlinkSeg = findSymlinkSegment(projectDir, decisionsRel);
  if (symlinkSeg) {
    return { rulings: [], error: `owner-decisions.json must not be a symlink (symlink at ${symlinkSeg})` };
  }
  if (lstatOrNull(decisionsPath) === null) {
    return { rulings: [], error: null };
  }
  let realDecisions = null;
  try {
    realDecisions = realpathNative(decisionsPath);
  } catch {
    return { rulings: [], error: 'owner-decisions.json symlink could not be resolved safely' };
  }
  if (realProject) {
    const rel = path.relative(realProject, realDecisions);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return { rulings: [], error: 'owner-decisions.json symlink escapes project root' };
    }
  }
  if (!fs.statSync(realDecisions).isFile()) {
    return { rulings: [], error: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(realDecisions, 'utf8'));
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.rulings)) {
      return { rulings: parsed.rulings, error: null };
    }
    return { rulings: [], error: null };
  } catch (err) {
    return { rulings: [], error: `owner-decisions.json is not valid JSON: ${err.message}` };
  }
}

/**
 * Guard A: Owner approval & VERIFICATION.md lock check.
 */
export function validateVerificationContract({
  projectDir,
  contractPath = 'VERIFICATION.md',
  lockedPaths = [],
  ownerApproved: _ignoredOwnerApproved = false,
  specId = null,
  propertyId = null,
  contractId = null,
  decisions = null,
}) {
  const reasons = [];
  const norm = (p) => {
    const raw = String(p || '').trim().replace(/\\/g, '/');
    if (!raw) return '';
    const n = path.posix.normalize(raw);
    return n === '.' || n === './' ? '' : n.replace(/^\.\//, '');
  };
  const targetNorm = norm(contractPath);
  const resolvedProject = projectDir ? path.resolve(projectDir) : null;
  let realProject = null;
  if (resolvedProject) {
    try {
      realProject = realpathNative(resolvedProject);
    } catch {
      realProject = resolvedProject;
    }
  }

  let effectiveNorm = targetNorm;
  let effectiveLabel = String(contractPath || 'VERIFICATION.md');
  let absContract = resolvedProject && effectiveNorm ? path.resolve(resolvedProject, effectiveNorm) : null;
  const relContract = resolvedProject && absContract ? path.relative(resolvedProject, absContract) : null;
  let contractEscapes = Boolean(
    !effectiveNorm
    || effectiveNorm === '..'
    || effectiveNorm.startsWith('../')
    || effectiveNorm.startsWith('/')
    || (relContract !== null && (relContract === '..' || relContract.startsWith(`..${path.sep}`) || path.isAbsolute(relContract)))
  );

  // B-8a: When contractPath defaults to 'VERIFICATION.md' and <projectDir>/VERIFICATION.md does not exist,
  // automatically check <projectDir>/.qa/master-qa-loop/VERIFICATION.md before reporting contract missing.
  if (!contractEscapes && resolvedProject && effectiveNorm === 'VERIFICATION.md' && lstatOrNull(absContract) === null) {
    const fallbackNorm = '.qa/master-qa-loop/VERIFICATION.md';
    const fallbackAbs = path.resolve(resolvedProject, fallbackNorm);
    if (lstatOrNull(fallbackAbs) !== null || findSymlinkSegment(resolvedProject, fallbackNorm) !== null) {
      effectiveNorm = fallbackNorm;
      effectiveLabel = fallbackNorm;
      absContract = fallbackAbs;
    }
  }

  let contractExists = false;
  let contractSha256 = null;
  let hasPromises = false;
  let hasTiers = false;
  let contractIsSymlink = false;
  let relRealNorm = null;

  const symlinkSeg = !contractEscapes && resolvedProject ? findSymlinkSegment(resolvedProject, effectiveNorm) : null;
  const absStat = !contractEscapes ? lstatOrNull(absContract) : null;

  if (contractEscapes) {
    reasons.push(`verification contract path escapes project root: ${effectiveLabel}`);
  } else if (absContract && (absStat !== null || symlinkSeg !== null)) {
    // Reject symlinked VERIFICATION.md and any symlinked ancestor segment inside project root,
    // AND verify canonical realpath containment before reading.
    let realContract = null;
    let symlinkEscapes = false;
    try {
      realContract = realpathNative(absContract);
      if (realProject) {
        const relReal = path.relative(realProject, realContract);
        if (
          !relReal
          || relReal === '..'
          || relReal.startsWith(`..${path.sep}`)
          || path.isAbsolute(relReal)
        ) {
          symlinkEscapes = true;
        } else {
          relRealNorm = norm(relReal);
        }
      } else {
        relRealNorm = effectiveNorm;
      }
    } catch {
      symlinkEscapes = true;
    }

    if (symlinkEscapes) {
      contractEscapes = true;
      contractIsSymlink = Boolean(symlinkSeg || absStat?.isSymbolicLink());
      reasons.push(`verification contract symlink escapes project root: ${effectiveLabel}`);
    } else if (symlinkSeg !== null || absStat?.isSymbolicLink()) {
      contractIsSymlink = true;
      reasons.push(`verification contract must not be a symlink (symlink at ${symlinkSeg || effectiveLabel}): ${effectiveLabel}`);
    } else if (realContract && fs.statSync(realContract).isFile()) {
      contractExists = true;
      contractSha256 = sha256File(realContract);
      const body = fs.readFileSync(realContract, 'utf8');
      hasPromises = /catastrophic|invariant|promise|never ship/i.test(body);
      hasTiers = /risk[- ]tier|quick|standard|deep/i.test(body);
      if (!hasPromises) reasons.push(`${effectiveLabel} does not declare catastrophic failure promises or invariants`);
      if (!hasTiers) reasons.push(`${effectiveLabel} does not define risk tiers (Quick/Standard/Deep)`);
    } else {
      reasons.push(`verification contract missing: ${effectiveLabel}`);
    }
  } else {
    reasons.push(`verification contract missing: ${effectiveLabel}`);
  }

  const matchesLockedPath = (candidate) => {
    const lower = norm(candidate).toLowerCase();
    if (!lower || !Array.isArray(lockedPaths)) return false;
    return lockedPaths.some((lp) => {
      const n = norm(lp).replace(/\/+$/, '').toLowerCase();
      return Boolean(n) && (n === lower || lower.startsWith(`${n}/`));
    });
  };
  const effectiveLocked = matchesLockedPath(effectiveNorm);
  const canonicalLocked = relRealNorm ? matchesLockedPath(relRealNorm) : effectiveLocked;
  const isLocked = !contractEscapes && !contractIsSymlink && effectiveLocked && canonicalLocked;
  if (!isLocked) {
    if (relRealNorm && effectiveLocked && !canonicalLocked) {
      reasons.push(`canonical verification contract path ${relRealNorm} is not listed in profile.locked_paths`);
    } else if (!contractEscapes && !contractIsSymlink) {
      reasons.push(`${effectiveLabel} is not listed in profile.locked_paths`);
    }
  }

  // Bind owner approval strictly to authoritative owner-decisions.json rulings (committed HEAD in git repos).
  // Self-attested `owner_approved: true` is NEVER accepted without a matching "confirmed" ruling.
  let effectiveOwnerApproved = false;
  let ownerDecision = null;
  const primaryKeys = [];
  const addKey = (list, val) => {
    if (typeof val === 'string' && val.trim() && !list.includes(val.trim())) {
      list.push(val.trim());
    }
  };
  addKey(primaryKeys, specId);
  if (typeof propertyId === 'string') addKey(primaryKeys, propertyId);
  if (Array.isArray(propertyId)) {
    for (const p of propertyId) addKey(primaryKeys, p);
  }
  addKey(primaryKeys, contractId);

  const candidateKeys = [...primaryKeys];
  if (!contractEscapes && !contractIsSymlink && effectiveNorm) {
    addKey(candidateKeys, effectiveNorm);
    if (effectiveNorm === '.qa/master-qa-loop/VERIFICATION.md') {
      addKey(candidateKeys, 'VERIFICATION.md');
    }
  }

  const { rulings, error: decisionsError } = resolveOwnerDecisionsRulings(resolvedProject, realProject, decisions);
  if (decisionsError) {
    reasons.push(decisionsError);
  } else if (candidateKeys.length > 0 && rulings.length > 0) {
    const latestByKey = new Map();
    for (const g of rulings) {
      if (!g || typeof g !== 'object') continue;
      const rVal = typeof g.ruling === 'string' ? g.ruling.trim().toLowerCase() : '';
      const normalizedRuling = rVal || '(missing)';
      for (const field of ['spec_id', 'spec', 'property', 'state', 'id', 'contract', 'contract_id']) {
        if (typeof g[field] === 'string' && g[field].trim()) {
          latestByKey.set(g[field].trim(), { ruling: normalizedRuling, reason: g.reason || null, key: g[field].trim() });
        }
      }
    }
    const matches = candidateKeys.map((k) => latestByKey.get(k)).filter(Boolean);
    // Reject any ruling other than "confirmed" (including "removed", "spot-check-only", "rejected").
    const nonConfirmedMatch = matches.find((m) => m.ruling !== 'confirmed');
    const confirmedMatch = matches.find((m) => m.ruling === 'confirmed');
    if (nonConfirmedMatch) {
      ownerDecision = nonConfirmedMatch.ruling;
      effectiveOwnerApproved = false;
      reasons.push(
        `owner-decisions.json ruling for ${nonConfirmedMatch.key} is "${nonConfirmedMatch.ruling}" (only "confirmed" satisfies Guard A)${nonConfirmedMatch.reason ? `: ${nonConfirmedMatch.reason}` : ''}`
      );
    } else if (confirmedMatch) {
      ownerDecision = 'confirmed';
      effectiveOwnerApproved = true;
    }
  }

  if (!decisionsError && !effectiveOwnerApproved && ownerDecision === null) {
    const keyDesc = primaryKeys.length > 0 ? primaryKeys.join(', ') : effectiveLabel;
    reasons.push(
      `property/spec (${keyDesc}) lacks a matching "confirmed" ruling in owner-decisions.json (self-attested owner_approved is not accepted)`
    );
  }

  return {
    ok: reasons.length === 0,
    contract_path: effectiveNorm || null,
    contract_exists: contractExists,
    contract_sha256: contractSha256,
    contract_locked: isLocked,
    owner_approved: effectiveOwnerApproved,
    owner_decision: ownerDecision,
    reasons,
  };
}

/**
 * Guard B: Anthropic 3-axis 15-point PBT legitimacy rubric validator.
 * Accepts `{ property_fidelity, input_realism, bug_severity }` (0..5 each) or
 * aliases `{ obviousness, input_realism, maintainer_defensibility }`.
 */
export function validatePbtLegitimacyRubric(rubric, thresholds = DEFAULT_RUBRIC_THRESHOLDS) {
  const minTotal = thresholds.minTotal ?? DEFAULT_RUBRIC_THRESHOLDS.minTotal;
  const minPerAxis = thresholds.minPerAxis ?? DEFAULT_RUBRIC_THRESHOLDS.minPerAxis;
  const maxPerAxis = thresholds.maxPerAxis ?? DEFAULT_RUBRIC_THRESHOLDS.maxPerAxis;

  if (!rubric || typeof rubric !== 'object') {
    return {
      ok: false,
      total: 0,
      max: maxPerAxis * 3,
      scores: null,
      failures: ['missing 3-axis PBT legitimacy rubric'],
      recommendation: 'needs_intent_ruling',
    };
  }

  const propertyFidelity = rubric.property_fidelity ?? rubric.obviousness;
  const inputRealism = rubric.input_realism;
  const bugSeverity = rubric.bug_severity ?? rubric.maintainer_defensibility;

  const scores = {
    property_fidelity: propertyFidelity,
    input_realism: inputRealism,
    bug_severity: bugSeverity,
  };

  const failures = [];
  for (const [axis, val] of Object.entries(scores)) {
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > maxPerAxis) {
      failures.push(`${axis} must be an integer between 0 and ${maxPerAxis} (got ${JSON.stringify(val)})`);
    } else if (val < minPerAxis) {
      failures.push(`${axis} score ${val} is below per-axis floor ${minPerAxis}`);
    }
  }

  const numericTotal = Object.values(scores).every((v) => typeof v === 'number' && Number.isInteger(v))
    ? propertyFidelity + inputRealism + bugSeverity
    : 0;

  if (failures.length === 0 && numericTotal < minTotal) {
    failures.push(`total legitimacy score ${numericTotal}/${maxPerAxis * 3} is below threshold ${minTotal}`);
  }

  return {
    ok: failures.length === 0,
    total: numericTotal,
    max: maxPerAxis * 3,
    scores,
    failures,
    recommendation: failures.length === 0 ? 'admit' : 'needs_intent_ruling',
  };
}

/**
 * Guard C: Vacuity & `assume()` discard-rate guard.
 * Catches empty runs, over-filtered `assume()` generators (>30% discard), zero meaningful transitions,
 * swallowed exceptions in test harnesses, and unobserved required TLA+ Next actions.
 */
export function validateVacuityGuard(stats, thresholds = DEFAULT_VACUITY_THRESHOLDS) {
  const reasons = [];
  if (!stats || typeof stats !== 'object') {
    return { ok: false, discard_rate: null, reasons: ['missing execution / vacuity statistics'] };
  }

  const kind = stats.kind || 'pbt'; // 'pbt' | 'model' | 'conform'
  const maxDiscard = thresholds.maxDiscardRate ?? DEFAULT_VACUITY_THRESHOLDS.maxDiscardRate;
  const minExamples = thresholds.minExamples ?? DEFAULT_VACUITY_THRESHOLDS.minExamples;
  const minTransitions = thresholds.minTransitions ?? DEFAULT_VACUITY_THRESHOLDS.minTransitions;
  const minObservations = thresholds.minObservations ?? DEFAULT_VACUITY_THRESHOLDS.minObservations;

  let discardRate = null;

  if (kind === 'pbt') {
    const executed = Number(stats.examples_executed ?? 0);
    const discarded = Number(stats.examples_discarded ?? stats.assume_discarded ?? 0);
    if (!Number.isFinite(executed) || executed < minExamples) {
      reasons.push(`examples_executed (${executed}) < minExamples (${minExamples}) — vacuous PBT run`);
    }
    const totalAttempts = executed + Math.max(0, discarded);
    discardRate = totalAttempts > 0 ? discarded / totalAttempts : 1;
    if (discardRate > maxDiscard) {
      reasons.push(
        `assume() discard rate ${(discardRate * 100).toFixed(1)}% exceeds ${(maxDiscard * 100).toFixed(0)}% ceiling (${discarded}/${totalAttempts})`
      );
    }
    if (stats.transitions_exercised !== undefined && Number(stats.transitions_exercised) < minTransitions) {
      reasons.push(`transitions_exercised (${stats.transitions_exercised}) < ${minTransitions} — zero meaningful transitions`);
    }
  } else if (kind === 'model') {
    const distinct = Number(stats.states_explored ?? stats.distinct ?? 0);
    if (!Number.isFinite(distinct) || distinct < 2) {
      reasons.push(`states_explored (${distinct}) < 2 — trivial or deadlocked initial model`);
    }
  } else if (kind === 'conform') {
    const matched = Number(stats.matched_observations ?? stats.matched ?? 0);
    if (!Number.isFinite(matched) || matched < minObservations) {
      reasons.push(`matched_observations (${matched}) < minObservations (${minObservations}) — vacuous trace`);
    }
  }

  if (Number(stats.swallowed_exceptions ?? 0) > 0) {
    reasons.push(`property harness swallowed ${stats.swallowed_exceptions} exception(s) — potential vacuous pass`);
  }

  if (Array.isArray(stats.required_actions) && stats.required_actions.length > 0) {
    const observed = new Set(Array.isArray(stats.observed_actions) ? stats.observed_actions : []);
    const missing = stats.required_actions.filter((a) => !observed.has(a));
    if (missing.length > 0) {
      reasons.push(`unobserved required spec actions: ${missing.join(', ')}`);
    }
  }

  return {
    ok: reasons.length === 0,
    discard_rate: discardRate === null ? null : Math.round(discardRate * 10000) / 10000,
    reasons,
  };
}

/**
 * Guard D: Two-way proof guard.
 * - A property / PBT pass counts only if shown to fail on a planted fault / mutation.
 * - A spec / conform pass counts only if real recorded run(s) conform AND a deliberately corrupted
 *   `bad_trace` (and any archived incident traces) are rejected.
 */
export function validateTwoWayProof(proof, { requireTraceChecks = false } = {}) {
  const reasons = [];
  if (!proof || typeof proof !== 'object') {
    return { ok: false, reasons: ['missing two-way proof record (planted fault / bad trace never verified)'] };
  }

  if (proof.verified === false) {
    reasons.push('two-way proof explicitly marked verified: false');
  }

  const brokenCfgExit = proof.broken_cfg?.exitCode;
  const brokenExit = proof.broken_exit;
  const plantedFaultFailed = proof.verified !== false && Boolean(
    proof.planted_fault_failed === true ||
    (typeof brokenCfgExit === 'number' && Number.isFinite(brokenCfgExit) && brokenCfgExit !== 0) ||
    (typeof brokenExit === 'number' && Number.isFinite(brokenExit) && brokenExit !== 0)
  );
  if (!plantedFaultFailed) {
    reasons.push('property/spec has never been shown to fail on a planted fault or broken .cfg mutation');
  }

  const cleanPassed = proof.clean_passed !== false;
  if (!cleanPassed) {
    reasons.push('clean reference run did not pass');
  }

  if (requireTraceChecks || proof.good_trace_conforms !== undefined || proof.bad_trace_rejected !== undefined) {
    const goodOk = Boolean(proof.good_trace_conforms);
    const badRejected = Boolean(
      proof.bad_trace_rejected ||
      (proof.bad_trace && MISMATCH_EXIT_CODES.has(proof.bad_trace.exitCode))
    );
    if (!goodOk) {
      reasons.push('spec was not validated against a recorded real run (good_trace_conforms is false)');
    }
    if (!badRejected) {
      reasons.push('spec did not reject a deliberately corrupted trace (bad_trace_rejected is false)');
    }
  }

  if (Array.isArray(proof.incident_results) && proof.incident_results.length > 0) {
    const leaked = proof.incident_results.filter((inc) => !inc.rejected);
    if (leaked.length > 0) {
      reasons.push(
        `incident corpus leak: ${leaked.length} archived incident trace(s) were not rejected (${leaked.map((i) => i.id || i.path).join(', ')})`
      );
    }
  }

  return {
    ok: reasons.length === 0,
    planted_fault_failed: plantedFaultFailed,
    reasons,
  };
}

// ============================================================================
// UNIFIED GATE EVALUATION & FINDINGS INTEGRATION
// ============================================================================

/**
 * Validate and build an authoritative `state-check` ledger entry payload.
 * The gate — never the calling agent — decides the final verdict from raw outcome + 4 guards.
 */
export function buildStateCheckEntry(input, opts = {}) {
  if (!input || typeof input !== 'object') throw new Error('state-check input must be an object');
  const specId = String(input.spec_id || '').trim();
  if (!specId) throw new Error('state-check requires non-empty spec_id');
  const tool = String(input.tool || '').trim();
  if (!STATE_TOOLS.includes(tool)) {
    throw new Error(`state-check has unknown tool "${tool}" (expected one of: ${STATE_TOOLS.join(', ')})`);
  }
  const tier = Number(input.tier ?? 1);
  if (![1, 2, 2.5].includes(tier)) throw new Error(`state-check tier must be 1, 2, or 2.5 (got ${input.tier})`);

  const rawStatus = String(input.raw_status || input.status || input.verdict || '').trim().toLowerCase();
  const inputKind = String(input.kind || '').trim().toLowerCase();
  const isPbt = inputKind === 'pbt' || ['ephyra', 'hypothesis', 'fast-check', 'swift-pbt', 'proptest'].includes(tool);
  const isModelOrConform = tool === 'everystate' || tool === 'conform';

  const propertyIds = [];
  if (typeof input.id === 'string' && input.id.trim()) propertyIds.push(input.id.trim());
  if (typeof input.property === 'string' && input.property.trim()) propertyIds.push(input.property.trim());
  if (typeof input.property_id === 'string' && input.property_id.trim()) propertyIds.push(input.property_id.trim());
  if (Array.isArray(input.properties)) {
    for (const p of input.properties) {
      if (typeof p === 'string' && p.trim()) propertyIds.push(p.trim());
    }
  }

  // Run the 4 guards (NEVER trust caller-supplied `input.contract_check` or `input.locked_paths`)
  const guardContract = opts.verifiedContractCheck || validateVerificationContract({
    projectDir: opts.projectDir,
    contractPath: input.contract_path || 'VERIFICATION.md',
    lockedPaths: Array.isArray(opts.lockedPaths) ? opts.lockedPaths : [],
    ownerApproved: Boolean(input.owner_approved),
    specId,
    propertyId: propertyIds.length > 0 ? propertyIds : null,
    contractId: typeof input.contract_id === 'string' && input.contract_id.trim() ? input.contract_id.trim() : null,
    decisions: opts.decisions ?? null,
  });

  const guardRubric = (isPbt || input.legitimacy_rubric)
    ? validatePbtLegitimacyRubric(input.legitimacy_rubric, opts.rubricThresholds)
    : { ok: true, total: null, max: 15, scores: null, failures: [], recommendation: 'admit' };

  const vacuityStats = input.vacuity_stats || (isPbt ? {
    kind: 'pbt',
    examples_executed: input.examples_executed,
    examples_discarded: input.examples_discarded ?? input.assume_discarded ?? 0,
    transitions_exercised: input.transitions_exercised,
    swallowed_exceptions: input.swallowed_exceptions ?? 0,
    required_actions: input.required_actions,
    observed_actions: input.observed_actions,
  } : {
    kind: (tool === 'conform' || inputKind === 'conform') ? 'conform' : 'model',
    states_explored: input.states_explored ?? input.distinct,
    matched_observations: input.matched_observations ?? input.matched,
    swallowed_exceptions: input.swallowed_exceptions ?? 0,
    required_actions: input.required_actions,
    observed_actions: input.observed_actions,
  });
  const guardVacuity = validateVacuityGuard(vacuityStats, opts.vacuityThresholds);

  const guardTwoWay = validateTwoWayProof(input.two_way_proof, {
    requireTraceChecks: tool === 'conform' || inputKind === 'conform' || Boolean(input.require_trace_checks),
  });

  const guardNotes = [];
  let verdict = 'inconclusive';

  if (rawStatus === 'unavailable' || rawStatus === 'blocked') {
    verdict = 'blocked';
    guardNotes.push(input.blocked_reason || `${tool} unavailable or precondition blocked`);
  } else if (rawStatus === 'fail' || rawStatus === 'violation' || rawStatus === 'mismatch') {
    verdict = 'fail';
    if (isPbt && !guardRubric.ok) {
      guardNotes.push(`low PBT legitimacy (${guardRubric.total}/${guardRubric.max}): ${guardRubric.failures.join('; ')}`);
    }
  } else if (rawStatus === 'pass' || rawStatus === 'ok' || rawStatus === 'conforms') {
    // A pass counts ONLY when all applicable guards (A, B, C, D) pass!
    if (!guardContract.ok) guardNotes.push(...guardContract.reasons);
    if (!guardRubric.ok) {
      guardNotes.push(`PBT legitimacy rubric failed (${guardRubric.total}/${guardRubric.max}): ${guardRubric.failures.join('; ')}`);
    }
    if (!guardVacuity.ok) guardNotes.push(...guardVacuity.reasons);
    if (!guardTwoWay.ok) guardNotes.push(...guardTwoWay.reasons);
    verdict = guardNotes.length === 0 ? 'pass' : 'inconclusive';
  } else {
    verdict = 'inconclusive';
    guardNotes.push(`unrecognized raw_status "${rawStatus}"`);
  }

  const replayCaseId = input.replay_case_id || input.replay_row || null;
  const evidence = Array.isArray(input.evidence)
    ? input.evidence.map((ev) => {
      if (typeof ev === 'string') {
        const exists = fs.existsSync(ev);
        return { path: ev, exists, sha256: exists && fs.statSync(ev).isFile() ? sha256File(ev) : null };
      }
      return ev;
    })
    : [];

  return {
    spec_id: specId,
    tool,
    tier,
    verdict,
    raw_status: rawStatus || null,
    invariant_violated: input.invariant_violated || null,
    states_explored: input.states_explored ?? input.distinct ?? null,
    counterexample_trace: input.counterexample_trace || null,
    trace_steps: input.trace_steps ?? null,
    seed: input.seed ?? null,
    replay_case_id: replayCaseId,
    replay_row: replayCaseId,
    replay_script: input.replay_script || null,
    context: String(input.context || 'unknown'),
    build_id_at_record: input.build_id_at_record || null,
    evidence,
    guards: {
      contract: guardContract,
      legitimacy: guardRubric,
      vacuity: guardVacuity,
      two_way_proof: guardTwoWay,
    },
    notes: guardNotes,
    is_model_or_conform: isModelOrConform,
  };
}

/**
 * Evaluate all `state-check` ledger entries into per-spec statuses, flakiness, replay link checks,
 * and PASS / FAIL / INCOMPLETE roll-up for Wave 3 integration into `evaluate.mjs`.
 */
export function evaluateState(project, entries, opts = {}) {
  const allEntries = Array.isArray(entries) ? entries : [];
  const initEntry = allEntries.find((e) => e && e.type === 'init');
  const expectedBuildId = opts.build_id ?? opts.expectedBuildId ?? initEntry?.data?.build_id ?? null;

  const stateEntries = allEntries.filter((e) => e && e.type === 'state-check');
  const expectedSpecs = new Set(
    (project?.stateSpecs || project?.rows?.filter((r) => r.risk === 'state').map((r) => r.id) || [])
  );
  for (const e of stateEntries) {
    if (e.data?.spec_id) expectedSpecs.add(e.data.spec_id);
  }

  const knownRows = new Set((project?.rows || []).map((r) => r.id));
  const knownCases = new Set((project?.realWorld?.cases || []).map((c) => c.id));

  const specs = [];
  const fail = [];
  const incomplete = [];
  const integrity = [];
  const replayLinks = [];

  for (const specId of expectedSpecs) {
    const mine = stateEntries.filter((e) => e.data?.spec_id === specId);
    if (mine.length === 0) {
      specs.push({ spec_id: specId, verdict: 'untested', flaky: false, build_mismatch: false, runs: 0, contexts: [], notes: ['not run'], replay_case_id: null });
      incomplete.push(`State check ${specId}: untested`);
      continue;
    }

    const verdicts = mine.map((e) => e.data.verdict);
    const contexts = [...new Set(mine.map((e) => e.data.context).filter(Boolean))];
    const hasFail = verdicts.includes('fail');
    const hasPass = verdicts.includes('pass');
    const flaky = hasFail && hasPass;
    const latest = mine.at(-1).data;
    const hasBuildMismatch = expectedBuildId !== null
      && mine.some((e) => e.data?.build_id_at_record !== expectedBuildId);

    let verdict;
    if (hasFail || hasBuildMismatch) verdict = 'fail';
    else if (hasPass && verdicts.every((v) => v === 'pass')) verdict = 'pass';
    else if (verdicts.includes('blocked')) verdict = 'blocked';
    else verdict = 'inconclusive';

    const notes = [...new Set(mine.flatMap((e) => e.data.notes || []))];
    if (hasBuildMismatch) {
      const mismatchLine = `State check ${specId}: recorded against a different build`;
      notes.push(mismatchLine);
      fail.push(mismatchLine);
      integrity.push(mismatchLine);
    }

    const replayId = latest.replay_case_id || latest.replay_row || null;
    let replayValid = null;
    if (replayId) {
      replayValid = knownRows.has(replayId) || knownCases.has(replayId);
      replayLinks.push({ spec_id: specId, replay_case_id: replayId, linked: replayValid });
      if (!replayValid && (knownRows.size > 0 || knownCases.size > 0)) {
        notes.push(`replay_case_id "${replayId}" does not match any feature row or real-world case`);
      }
    }

    const rec = {
      spec_id: specId,
      tool: latest.tool,
      tier: latest.tier,
      verdict,
      flaky,
      build_mismatch: hasBuildMismatch,
      runs: mine.length,
      contexts,
      invariant_violated: mine.find((e) => e.data.invariant_violated)?.data.invariant_violated || null,
      counterexample_trace: mine.find((e) => e.data.counterexample_trace)?.data.counterexample_trace || null,
      replay_case_id: replayId,
      replay_linked: replayValid,
      legitimacy: latest.guards?.legitimacy || null,
      notes,
    };
    specs.push(rec);

    if (verdict === 'fail') {
      if (hasFail) {
        const inv = rec.invariant_violated ? ` (${rec.invariant_violated})` : '';
        const legitLow = rec.legitimacy && rec.legitimacy.ok === false;
        if (legitLow) {
          incomplete.push(`State check ${specId}${inv}: failed PBT legitimacy gate (${rec.legitimacy.total}/15) — needs intent ruling`);
        } else {
          fail.push(`State check ${specId}${inv}: ${flaky ? 'flaky (passes and fails on same build)' : 'failed'}`);
        }
      }
    } else if (verdict !== 'pass') {
      incomplete.push(`State check ${specId}: ${verdict}${notes.length ? ` (${notes[0]})` : ''}`);
    }
  }

  const counts = {
    total: specs.length,
    pass: specs.filter((s) => s.verdict === 'pass').length,
    fail: specs.filter((s) => s.verdict === 'fail').length,
    blocked: specs.filter((s) => s.verdict === 'blocked').length,
    inconclusive: specs.filter((s) => s.verdict === 'inconclusive').length,
    untested: specs.filter((s) => s.verdict === 'untested').length,
  };

  const status = fail.length > 0 ? 'FAIL' : incomplete.length > 0 ? 'INCOMPLETE' : specs.length > 0 ? 'PASS' : 'NONE';
  return { status, specs, fail, incomplete, integrity, counts, replay_links: replayLinks };
}

/**
 * Convert failed/flaky state checks into unified gate findings compatible with `issues.mjs`.
 */
export function stateFindingsFrom(stateEval, baselineBrokenIds = []) {
  const brokenSet = new Set(baselineBrokenIds);
  const findings = [];
  for (const s of stateEval?.specs || []) {
    if (s.verdict !== 'fail') continue;
    const isLowLegit = s.legitimacy && s.legitimacy.ok === false;
    const isSafetyInvariant = Boolean(s.invariant_violated) && (s.tool === 'everystate' || s.tool === 'conform');
    let rank = isLowLegit ? 4 : isSafetyInvariant ? 1 : 2;
    if (brokenSet.has(s.spec_id)) rank = Math.min(rank, 2);

    const fp = sha256(['state', s.spec_id, s.invariant_violated || (s.flaky ? 'flaky' : 'fail')].join('|')).slice(0, 12);
    findings.push({
      fingerprint: fp,
      kind: 'state',
      pillar: 'state',
      ref: s.spec_id,
      summary: `State ${s.spec_id}: ${s.invariant_violated || (s.flaky ? 'flaky pass/fail' : 'property/conformance failure')}`,
      expected: s.invariant_violated ? `Invariant ${s.invariant_violated} holds across all transitions` : 'All state invariants and traces conform',
      actual: s.counterexample_trace ? `Violated (counterexample: ${s.counterexample_trace})` : (s.notes[0] || 'State check failed'),
      rank,
      replay_case_id: s.replay_case_id,
      needs_intent_ruling: Boolean(isLowLegit),
      contexts: [...s.contexts],
    });
  }
  return findings;
}

/**
 * Extract protected passing state spec IDs for baseline snapshots.
 */
export function stateBaselineFrom(stateEval) {
  return (stateEval?.specs || [])
    .filter((s) => s.verdict === 'pass')
    .map((s) => s.spec_id);
}
