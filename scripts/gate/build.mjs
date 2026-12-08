import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sha256File, listFiles, entryHash } from './hashing.mjs';

const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SMALL_FILE_BYTES = 4096;
const MAX_CACHE_ENTRIES = 256;
const buildIdCache = new Map();

export const isUrlArtifact = (artifact) => /^https?:\/\//.test(String(artifact));

/** Clear the in-process `computeBuildId` stat cache (primarily for tests or forced re-verification). */
export function clearBuildIdCache() {
  buildIdCache.clear();
}

function statTokenForFile(p, st) {
  if (st.size <= BigInt(SMALL_FILE_BYTES)) return `b:${sha256File(p)}`;
  return `s:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

function entryStatToken(p) {
  const lst = fs.lstatSync(p, { bigint: true });
  if (!lst.isSymbolicLink()) return statTokenForFile(p, lst);
  const target = fs.readlinkSync(p);
  let resolved;
  try {
    const st = fs.statSync(p, { bigint: true });
    resolved = st.isFile() ? statTokenForFile(p, st) : st.isDirectory() ? 'folder' : 'missing';
  } catch { resolved = 'missing'; }
  return `link:${target}\0${resolved}`;
}

/**
 * Fast stat/mtime+size fingerprint of a file or bundle directory. Files <= 4 KiB hash their bytes so same-size,
 * same-tick overwrites in tiny fixtures cannot collide; large binaries/resources use nanosecond lstat metadata.
 */
export function statFingerprint(artifactPath) {
  if (!fs.existsSync(artifactPath)) throw new Error(`artifact not found: ${artifactPath}`);
  const st = fs.statSync(artifactPath, { bigint: true });
  if (st.isFile()) return statTokenForFile(artifactPath, st);
  const h = crypto.createHash('sha256');
  for (const f of listFiles(artifactPath)) {
    h.update(path.relative(artifactPath, f).split(path.sep).join('/') + '\0' + entryStatToken(f) + '\n');
  }
  return h.digest('hex');
}

/**
 * Identity of the thing under test, computed from its bytes: a file by its hash, a folder by every entry in it (a link
 * by its target, not followed into a folder). The path given is followed. Total: an empty folder has an id too.
 * Uses a stat/mtime+size cache keyed on resolved path to avoid re-hashing unchanged large bundles on repeated CLI/SSE calls.
 */
export function computeBuildId(artifactPath, { bypassCache = false } = {}) {
  if (!fs.existsSync(artifactPath)) throw new Error(`artifact not found: ${artifactPath}`);
  const key = fs.realpathSync(artifactPath);
  const statSig = bypassCache ? null : statFingerprint(artifactPath);
  if (!bypassCache) {
    const cached = buildIdCache.get(key);
    if (cached && cached.statSig === statSig) return cached.buildId;
  }

  let buildId;
  if (fs.statSync(artifactPath).isFile()) {
    buildId = sha256File(artifactPath);
  } else {
    const h = crypto.createHash('sha256');
    for (const f of listFiles(artifactPath)) h.update(path.relative(artifactPath, f).split(path.sep).join('/') + '\0' + entryHash(f) + '\n');
    buildId = h.digest('hex');
  }

  if (statSig !== null) {
    if (buildIdCache.size >= MAX_CACHE_ENTRIES) buildIdCache.delete(buildIdCache.keys().next().value);
    buildIdCache.set(key, { statSig, buildId });
  }
  return buildId;
}

/** The macOS code-signature check; every other platform or a URL is not checked. */
export function signatureCheck(platform, artifactPath) {
  if (platform !== 'macos' || isUrlArtifact(artifactPath)) return { checked: false, ok: null, detail: 'not a macOS app bundle' };
  const r = spawnSync('codesign', ['--verify', '--deep', '--strict', artifactPath], { encoding: 'utf8' });
  const detail = r.error ? String(r.error.message || r.error.code || 'codesign failed to start') : (r.stderr || '').trim().slice(0, 300);
  return { checked: true, ok: !r.error && r.status === 0, detail };
}

/** Hash of every entry under the scripts folder, keyed by its path inside it. */
export function skillHashes(dir = SCRIPTS_DIR) {
  const out = {};
  for (const f of listFiles(dir)) out[path.relative(dir, f).split(path.sep).join('/')] = entryHash(f);
  return out;
}
