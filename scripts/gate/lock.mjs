import fs from 'node:fs';
import path from 'node:path';
import { sha256, hashPath } from './hashing.mjs';
import { QA_DIR, LOCKED_FILES, OPTIONAL_LOCKED_FILES, DECISIONS } from './project.mjs';
import { skillHashes } from './build.mjs';

export { realGit } from './git-adapter.mjs';

const FREEZE_FILES = [...LOCKED_FILES, ...OPTIONAL_LOCKED_FILES];

/**
 * Judging paths relative to the project root: the four core files, optional diff-rules / verification contracts,
 * the escapes folder, and the profile's own locked_paths.
 */
export function lockedPaths(profile) {
  const tail = [`${QA_DIR}/escapes`, ...(profile?.locked_paths ?? [])];
  const optional = [...OPTIONAL_LOCKED_FILES.map((n) => `${QA_DIR}/${n}`), 'VERIFICATION.md']
    .filter((p) => !tail.includes(p));
  return [...LOCKED_FILES.map((n) => `${QA_DIR}/${n}`), ...optional, ...tail];
}

const NO_COMMIT = 'No commit that changed the checks was found, so nothing shows who put them there.';

export function resolveLock(root, git, paths) {
  if (!git.insideRepo(root)) {
    return { mode: 'snapshot', head: null, signing_required: false, draft: false, draft_reason: null };
  }
  const head = git.headSha(root);
  const signing_required = git.signingRequired(root);
  const draft = (reason) => ({ mode: 'snapshot', head, signing_required, draft: true, draft_reason: reason });
  if (head === null
    || git.show(root, 'HEAD', `${QA_DIR}/profile.json`) === null
    || git.changedPaths(root, paths).length > 0) {
    return draft(`The checks in ${QA_DIR} are not committed.`);
  }
  if (signing_required) {
    const signed = git.lastChangeSigned(root, paths);
    if (signed === null) return draft(NO_COMMIT);
    if (signed === false) {
      return draft('The last commit that changed the checks has no signature this machine can verify, and this machine signs every commit.');
    }
  }
  return { mode: 'commit', head, signing_required, draft: false, draft_reason: null };
}

/** Copy each existing locked file into <runDir>/locked/ (committed text in commit mode, working copy in snapshot mode). */
export function freeze(root, runDir, lock, git) {
  const dir = path.join(runDir, 'locked');
  fs.mkdirSync(dir, { recursive: true });
  const hashes = {};
  for (const name of FREEZE_FILES) {
    const rel = `${QA_DIR}/${name}`;
    const text = lock.mode === 'commit'
      ? git.show(root, lock.head, rel)
      : workingReader(root)(name);
    if (text === null) { fs.rmSync(path.join(dir, name), { force: true }); continue; }
    fs.writeFileSync(path.join(dir, name), text);
    hashes[name] = sha256(text);
  }
  return hashes;
}

const readOrNull = (p) => (fs.existsSync(p) && fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : null);

export const lockedReader = (runDir) => (name) => readOrNull(path.join(runDir, 'locked', name));
export const workingReader = (root) => (name) => readOrNull(path.join(root, QA_DIR, name));

/**
 * The owner's rulings as they stand now: the last commit inside a repository, the working copy outside one. For a
 * project read with no run (and at init); a run locked to a commit reads them with `committedDecisions`.
 */
export function liveDecisions(root, git) {
  return git.insideRepo(root)
    ? git.show(root, 'HEAD', `${QA_DIR}/${DECISIONS}`)
    : workingReader(root)(DECISIONS);
}

/** The decisions of a run whose init.lock.head is set: the last commit's, or none once the folder has left its repository. */
export function committedDecisions(root, git) {
  return git.insideRepo(root) ? git.show(root, 'HEAD', `${QA_DIR}/${DECISIONS}`) : null;
}

export function lockProblems({ root, runDir, lock, git, init, paths }) {
  const problems = [];
  const locked = lockedReader(runDir);
  const recorded = init.file_hashes ?? {};
  for (const name of FREEZE_FILES) {
    const text = locked(name);
    const bad = name in recorded ? text === null || sha256(text) !== recorded[name] : text !== null;
    if (bad) problems.push(`${name}: the run's locked copy was modified.`);
  }
  if (lock.mode !== 'commit') {
    for (const [p, hash] of Object.entries(init.snapshot ?? {})) {
      if (hashPath(path.join(root, p)) !== hash) problems.push(`${p} changed after this run started.`);
    }
  }
  if (!lock.head) return problems;
  // A run locked to a commit whose folder is no longer inside a repository: no other git-based check is made.
  if (!git.insideRepo(root)) {
    problems.push(`This run was locked to commit ${String(lock.head).slice(0, 7)}, but the project folder is no longer inside a repository. Judging files count only as committed.`);
    return problems;
  }
  if (lock.mode === 'commit') {
    // Diff against the pinned `lock.head` rather than drifting `HEAD` so mid-run commits touching locked paths
    // are detected, while mid-run commits touching only `owner-decisions.json` remain allowed.
    for (const p of git.changedPaths(root, paths, lock.head)) {
      problems.push(`${p} differs from the last commit. Judging files count only as committed.`);
    }
    if (lock.signing_required) {
      const signed = git.lastChangeSigned(root, paths);
      if (signed === null) problems.push(NO_COMMIT);
      if (signed === false) problems.push("The checks were last committed without a signature this machine can verify, so they do not count as the owner's.");
    }
  }
  // owner-decisions.json may never have been committed: null is no problem there.
  if (lock.signing_required && git.lastChangeSigned(root, [`${QA_DIR}/${DECISIONS}`]) === false) {
    problems.push(`${DECISIONS} was last committed without a signature this machine can verify, so it does not count as the owner's.`);
  }
  return problems;
}

const MANIFEST_LINE = /^([0-9a-f]{64})  (.+)$/;

/** Produce deterministic `MANIFEST.sha256` content for all gate/detector scripts under `scriptsDir`. */
export function generateSkillManifest(scriptsDir) {
  const hashes = skillHashes(scriptsDir);
  return Object.keys(hashes)
    .filter((k) => k !== 'MANIFEST.sha256')
    .sort()
    .map((rel) => `${hashes[rel]}  ${rel}`)
    .join('\n') + '\n';
}

/**
 * Verify gate/detector scripts under `scriptsDir` against a pinned `MANIFEST.sha256` file.
 * Catches pre-`init` edits, deletions, and unexpected script additions (closing Plan 1A gap I10).
 */
export function verifySkillManifest(scriptsDir, manifestPath) {
  const resolvedManifest = path.resolve(manifestPath);
  if (!fs.existsSync(resolvedManifest) || !fs.statSync(resolvedManifest).isFile()) {
    return {
      ok: false,
      manifest_present: false,
      problems: [`Skill manifest not found: ${resolvedManifest}`],
      expected_count: 0,
      actual_count: 0,
    };
  }
  const raw = fs.readFileSync(resolvedManifest, 'utf8');
  const expected = new Map();
  const problems = [];
  raw.split('\n').forEach((rawLine, idx) => {
    const line = rawLine.replace(/\r$/, '');
    if (!line || line.startsWith('#')) return;
    const m = MANIFEST_LINE.exec(line);
    if (!m) {
      problems.push(`MANIFEST.sha256 line ${idx + 1} is malformed.`);
      return;
    }
    const [, hash, rel] = m;
    if (expected.has(rel)) {
      problems.push(`MANIFEST.sha256 lists ${rel} more than once.`);
      return;
    }
    expected.set(rel, hash);
  });

  const current = skillHashes(scriptsDir);
  delete current['MANIFEST.sha256'];
  for (const [rel, hash] of expected) {
    if (!(rel in current)) problems.push(`Gate script ${rel} is missing (pinned in MANIFEST.sha256).`);
    else if (current[rel] !== hash) problems.push(`Gate script ${rel} does not match MANIFEST.sha256.`);
  }
  for (const rel of Object.keys(current).sort()) {
    if (!expected.has(rel)) problems.push(`Gate script ${rel} is not listed in MANIFEST.sha256.`);
  }
  return {
    ok: problems.length === 0,
    manifest_present: true,
    problems,
    expected_count: expected.size,
    actual_count: Object.keys(current).length,
  };
}
