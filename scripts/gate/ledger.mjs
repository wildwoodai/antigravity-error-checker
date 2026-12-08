import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from './hashing.mjs';

const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QA_DIR = '.qa/master-qa-loop';
const FOLD_CASE = ['darwin', 'win32'].includes(process.platform);
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

export const CORE_ENTRY_TYPES = [
  'init', 'feature', 'reading', 'run', 'run-reading', 'dispute', 'verifier', 'baseline', 'triage',
];

export const ADDITIVE_NON_RESULT_TYPES = [
  'phase', 'fix-plan', 'fix-attempt', 'fix-parked', 'state-check', 'fixture-check',
  'loop-exit', 'f2p-proof', 'ui-measurement', 'ui-lint', 'ui-note', 'ui-ruling',
];

export const KNOWN_ENTRY_TYPES = [...CORE_ENTRY_TYPES, ...ADDITIVE_NON_RESULT_TYPES];

export const isAdditiveNonResultType = (type) => ADDITIVE_NON_RESULT_TYPES.includes(type);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function sleepSyncMs(ms) {
  if (ms > 0) Atomics.wait(SLEEP_ARR, 0, 0, Math.ceil(ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e && e.code === 'EPERM'; }
}

function tryBreakStaleLock(lockPath, staleMs) {
  let st;
  try { st = fs.statSync(lockPath); } catch { return false; }
  const ageMs = Date.now() - st.mtimeMs;
  let stale = ageMs >= staleMs;
  if (!stale) {
    try {
      const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (info && Number.isInteger(info.pid) && !isPidAlive(info.pid)) stale = true;
    } catch {
      // Half-written lockfile: wait briefly before declaring stale unless older than staleMs.
      if (ageMs >= Math.min(staleMs, 2000)) stale = true;
    }
  }
  if (!stale) return false;
  try {
    const st2 = fs.statSync(lockPath);
    if (st2.ino === st.ino && st2.mtimeMs === st.mtimeMs) {
      fs.unlinkSync(lockPath);
      return true;
    }
  } catch { /* another worker already cleared or replaced it */ }
  return false;
}

/**
 * Atomic cross-process file lock using O_CREAT | O_EXCL (`wx`) with dead-PID/stale-age recovery and jittered backoff.
 * Guarantees concurrent swarm workers never corrupt or interleave `ledger.jsonl` or `owner-decisions.json`.
 */
export function withFileLock(lockPath, fn, { timeoutMs = 10_000, staleMs = 30_000 } = {}) {
  const absLock = path.resolve(lockPath);
  fs.mkdirSync(path.dirname(absLock), { recursive: true });
  const nonce = crypto.randomBytes(8).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, ts: Date.now(), nonce }) + '\n';
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  let attempt = 0;

  while (!acquired) {
    try {
      const fd = fs.openSync(absLock, 'wx');
      try { fs.writeFileSync(fd, payload); }
      finally { fs.closeSync(fd); }
      acquired = true;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      if (tryBreakStaleLock(absLock, staleMs)) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`could not acquire lock ${absLock} within ${timeoutMs}ms`);
      }
      attempt += 1;
      const base = Math.min(50, 5 * attempt);
      const jitter = Math.floor(Math.random() * 12);
      sleepSyncMs(Math.min(remaining, base + jitter));
    }
  }

  try {
    return fn();
  } finally {
    try {
      const current = fs.readFileSync(absLock, 'utf8');
      if (current.includes(nonce)) fs.unlinkSync(absLock);
    } catch { /* already gone */ }
  }
}

export function readLedger(p) {
  if (!p || !fs.existsSync(p)) throw new Error(`ledger not found: ${p}`);
  const entries = [];
  fs.readFileSync(p, 'utf8').split('\n').forEach((rawLine, i) => {
    const line = rawLine.replace(/\r$/, '');
    if (!line) return;
    const broken = () => new Error(`ledger line ${i + 1} is not valid JSON`);
    let e;
    try { e = JSON.parse(line); }
    catch { throw broken(); }
    // A line that parses but is not an object (null, 5, "x", []) is not an entry either.
    if (e === null || typeof e !== 'object' || Array.isArray(e)) throw broken();
    entries.push(e);
  });
  return entries;
}

function entryHash(e) {
  return sha256(JSON.stringify({ seq: e.seq, ts: e.ts, type: e.type, data: e.data, prev: e.prev }));
}

export function appendEntry(p, type, data, now = new Date()) {
  const abs = path.resolve(p);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  return withFileLock(`${abs}.lock`, () => {
    const entries = fs.existsSync(abs) ? readLedger(abs) : [];
    const e = { seq: entries.length + 1, ts: now.toISOString(), type, data, prev: entries.length ? entries.at(-1).hash : null };
    e.hash = entryHash(e);
    fs.appendFileSync(abs, JSON.stringify(e) + '\n');
    return e;
  });
}

const ADDITIVE_REQUIRED = {
  phase: ['phase'],
  'fix-plan': ['cause', 'steps'],
  'fix-attempt': ['cause', 'attempt', 'status'],
  'fix-parked': ['cause', 'reason_code'],
  'state-check': ['spec_id', 'verdict'],
  'fixture-check': ['fixtures'],
  'loop-exit': ['exit'],
  'f2p-proof': ['pre_fix_build_id', 'pre_fix_verdict'],
  'ui-measurement': ['screen', 'variant'],
  'ui-lint': ['counts'],
  'ui-note': ['screen', 'variant', 'note'],
  'ui-ruling': ['rule', 'ruling'],
};

/** Lightweight structural check for additive Stage 2 / Pillar 3 / UI ledger entries. */
export function validateAdditiveEntry(type, data) {
  if (!KNOWN_ENTRY_TYPES.includes(type)) throw new Error(`unknown ledger entry type "${type}"`);
  if (!isObject(data)) throw new Error(`ledger entry "${type}" data must be an object`);
  const req = ADDITIVE_REQUIRED[type];
  if (req) {
    for (const k of req) {
      if (data[k] === undefined || data[k] === null || data[k] === '') {
        throw new Error(`ledger entry "${type}" is missing required field "${k}"`);
      }
    }
  }
}

/** Validate and append a typed entry through the locked hash-chained ledger. */
export function appendTypedEntry(p, type, data, now = new Date()) {
  validateAdditiveEntry(type, data);
  return appendEntry(p, type, data, now);
}

export function chainProblems(entries) {
  const problems = [];
  entries.forEach((e, i) => {
    if (e.seq !== i + 1) problems.push(`entry ${i + 1} has seq ${e.seq}`);
    if (e.prev !== (i ? entries[i - 1].hash : null)) problems.push(`entry ${e.seq} does not link to the entry before it`);
    if (e.hash !== entryHash(e)) problems.push(`entry ${e.seq} was modified after it was written`);
  });
  return problems;
}

/**
 * Record an out-of-worktree monotonic anchor `(seq, hash, init_hash)` for a ledger.
 * Defeats whole-ledger rewrites and truncation attacks where an agent recomputes all hashes.
 */
export function writeLedgerAnchor(anchorPath, entries, { runDir = null, allowReset = false, now = new Date() } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('cannot anchor an empty ledger');
  const problems = chainProblems(entries);
  if (problems.length) throw new Error(`cannot anchor a broken ledger: ${problems[0]}`);
  const abs = path.resolve(anchorPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  return withFileLock(`${abs}.lock`, () => {
    const last = entries.at(-1);
    const initHash = entries[0].hash;
    if (!allowReset && fs.existsSync(abs)) {
      const prev = readLedgerAnchor(abs);
      if (prev.init_hash && prev.init_hash !== initHash) {
        throw new Error(`ledger anchor mismatch: ledger init hash changed (expected ${prev.init_hash.slice(0, 12)}, got ${initHash.slice(0, 12)})`);
      }
      if (last.seq < prev.seq) {
        throw new Error(`ledger anchor regression: ledger truncated from seq #${prev.seq} to #${last.seq}`);
      }
      if (entries[prev.seq - 1]?.hash !== prev.hash) {
        throw new Error(`ledger anchor mismatch: entry #${prev.seq} was rewritten`);
      }
    }
    const anchor = {
      schema_version: 1,
      run_dir: runDir ? path.resolve(runDir) : null,
      init_hash: initHash,
      seq: last.seq,
      hash: last.hash,
      updated_at: now.toISOString(),
    };
    const tmp = `${abs}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(anchor, null, 2) + '\n');
    fs.renameSync(tmp, abs);
    return anchor;
  });
}

export function readLedgerAnchor(anchorPath) {
  const abs = path.resolve(anchorPath);
  if (!fs.existsSync(abs)) throw new Error(`ledger anchor not found: ${abs}`);
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(abs, 'utf8')); }
  catch { throw new Error(`ledger anchor is not valid JSON: ${abs}`); }
  if (!isObject(parsed) || !Number.isInteger(parsed.seq) || typeof parsed.hash !== 'string') {
    throw new Error(`ledger anchor is malformed: ${abs}`);
  }
  return parsed;
}

/** Verify a ledger's entries against an out-of-worktree anchor `(seq, hash, init_hash)`. */
export function verifyLedgerAnchor(anchorPath, entries) {
  const problems = [];
  let anchor;
  try { anchor = readLedgerAnchor(anchorPath); }
  catch (e) { return { ok: false, anchor: null, problems: [e.message] }; }
  if (!Array.isArray(entries) || entries.length === 0) {
    problems.push(`Ledger anchor expects at least ${anchor.seq} entry(s), but the ledger is empty.`);
    return { ok: false, anchor, problems };
  }
  if (anchor.init_hash && entries[0].hash !== anchor.init_hash) {
    problems.push(`Ledger was replaced: entry #1 hash does not match anchored init hash ${anchor.init_hash.slice(0, 12)}.`);
  }
  if (entries.length < anchor.seq) {
    problems.push(`Ledger was truncated: has ${entries.length} entry(s), anchor requires at least #${anchor.seq}.`);
  } else if (entries[anchor.seq - 1].hash !== anchor.hash) {
    problems.push(`Ledger was rewritten: entry #${anchor.seq} hash does not match anchored hash ${anchor.hash.slice(0, 12)}.`);
  }
  return { ok: problems.length === 0, anchor, problems };
}

/** Extract all file paths cited by entries of a ledger (evidence, observations, notes, videos, measurements, patches). */
export function ledgerCitedFiles(entries) {
  const out = new Set();
  const add = (p) => { if (typeof p === 'string' && p.trim() !== '') out.add(path.resolve(p)); };
  for (const e of Array.isArray(entries) ? entries : []) {
    const d = e && e.data;
    if (!isObject(d)) continue;
    add(d.observation_file);
    add(d.notes_file);
    add(d.video);
    add(d.media_path);
    add(d.measurement_file);
    add(d.listing);
    add(d.patch_file);
    add(d.counterexample_trace);
    if (typeof d.evidence === 'string') add(d.evidence);
    if (Array.isArray(d.evidence)) {
      for (const item of d.evidence) {
        if (typeof item === 'string') add(item);
        else if (isObject(item)) add(item.path);
      }
    }
    if (Array.isArray(d.results)) {
      for (const item of d.results) if (isObject(item)) add(item.evidence);
    }
    if (isObject(d.audit)) {
      add(d.audit.audit_json);
      add(d.audit.anomalies_contact_sheet);
    }
  }
  return [...out];
}

function onDisk(p) {
  let head = path.resolve(p);
  const rest = [];
  while (!fs.existsSync(head) && path.dirname(head) !== head) {
    rest.unshift(path.basename(head));
    head = path.dirname(head);
  }
  return path.join(fs.existsSync(head) ? fs.realpathSync(head) : head, ...rest);
}

const canonical = (p) => {
  const full = onDisk(p);
  return FOLD_CASE ? full.toLowerCase() : full;
};

const sameName = (a, b) => (FOLD_CASE ? a.toLowerCase() === b.toLowerCase() : a === b);
const isRunFolder = (dir) => fs.existsSync(path.join(dir, 'ledger.jsonl'));
const within = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

function inAnyRunFolder(file) {
  const real = onDisk(file);
  if (['ledger.jsonl', 'baseline.json', 'issues.json'].some((n) => sameName(path.basename(real), n)) && isRunFolder(path.dirname(real))) {
    return true;
  }
  for (let dir = real; path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    if (sameName(path.basename(dir), 'locked') && isRunFolder(path.dirname(dir))) return true;
  }
  return false;
}

function sameInode(a, b) {
  try {
    if (!fs.existsSync(a) || !fs.existsSync(b)) return false;
    const sa = fs.lstatSync(a);
    const sb = fs.lstatSync(b);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch { return false; }
}

/**
 * Strengthened output-path guard: refuses writing over `.qa/master-qa-loop/*`, `escapes/**`, `locked_paths/**`,
 * any run folder's records, anything under `scripts/`, any evidence/observation/notes/video file cited in the ledger,
 * and hard links pointing to any protected existing file.
 */
export function refuseGateFile(option, file, { root, lockedPaths = [], runDir = null, scriptsDir = SCRIPTS_DIR, entries = null, ledgerPath = null } = {}) {
  const target = canonical(file);
  const qa = root ? canonical(path.join(root, QA_DIR)) : null;
  let allEntries = Array.isArray(entries) ? entries : null;
  if (!allEntries && ledgerPath && fs.existsSync(ledgerPath)) {
    try { allEntries = readLedger(ledgerPath); } catch { allEntries = []; }
  }
  const cited = ledgerCitedFiles(allEntries);
  const protectedFiles = [...cited];
  if (runDir !== null) {
    for (const n of ['ledger.jsonl', 'baseline.json', 'issues.json']) protectedFiles.push(path.join(runDir, n));
  }
  if (root) protectedFiles.push(path.join(root, QA_DIR, 'owner-decisions.json'));

  const read = (qa !== null && (path.dirname(target) === qa || within(target, canonical(path.join(qa, 'escapes')))))
    || (root && lockedPaths.some((p) => within(target, canonical(path.join(root, p)))))
    || (scriptsDir && within(target, canonical(scriptsDir)))
    || (runDir !== null && (['ledger.jsonl', 'baseline.json', 'issues.json'].some((n) => target === canonical(path.join(runDir, n)))
      || within(target, canonical(path.join(runDir, 'locked')))))
    || inAnyRunFolder(file)
    || cited.some((c) => target === canonical(c))
    || protectedFiles.some((pf) => sameInode(file, pf));

  if (read) throw new Error(`${option} cannot write to ${path.resolve(file)}: the gate reads that file`);
}

/** Validate that a `--finding` fingerprint passed to `triage` matches an actual finding of the run. */
export function validateTriageFinding(findingId, findings) {
  const id = String(findingId);
  const list = Array.isArray(findings) ? findings : [];
  const match = list.find((f) => f && f.fingerprint === id);
  if (!match) throw new Error(`finding ${id} is not a finding of this run`);
  return match;
}
