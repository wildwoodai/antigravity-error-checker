import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** Start git with `args` and `env`. Its stderr is captured for messages and never reaches the terminal. */
function spawnGit(args, env) {
  return spawnSync('git', args, {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  });
}

/** A copy of process.env, read now, with every GIT_ variable removed: git answers for the folder, not for them. */
function gitEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
}

const lines = (text) => (text ?? '').split('\n').filter(Boolean);
const out = (r) => String(r.stdout ?? '');
const ok = (r) => !r.error && r.status === 0;

/** Why a git call gave no answer the caller can use. */
function why(r) {
  if (r.error) return `git could not be started (${r.error.code ?? r.error.message})`;
  if (r.status !== 0) {
    const first = String(r.stderr ?? '').split('\n').find((l) => l.trim() !== '') ?? '';
    return `git exited ${r.status ?? r.signal}: ${first.trim().slice(0, 200)}`;
  }
  return `git answered "${out(r).trim()}"`;
}

/** The real folder of `root` (links resolved); `root` resolved as typed when it does not exist. */
function realFolder(root) {
  try { return fs.realpathSync(root); } catch { return path.resolve(root); }
}

/** The folder that holds a `.git` entry (a file or a folder), `root`'s real folder or one above it; null when there is none. */
function gitEntryAbove(root) {
  for (let dir = realFolder(root); ; dir = path.dirname(dir)) {
    try {
      fs.lstatSync(path.join(dir, '.git'));
      return dir;
    } catch { /* no entry here */ }
    if (path.dirname(dir) === dir) return null;
  }
}

/**
 * A GitAdapter that starts git with `run(args, env)`, which returns { error, status, stdout, stderr } as spawnSync
 * does. A git that cannot be started, or that fails in a way that is not one of the answers named here, is an
 * error: it is never read as "there is no repository" or as "nothing changed". Read-only: nothing here writes to a
 * repository.
 */
export function makeGit(run = spawnGit) {
  const call = (root, args) => run(['-C', root, ...args], gitEnv());
  const failed = (root, sub, r) => new Error(`git ${sub} failed in ${root}: ${why(r)}`);
  /** The output of a command that must succeed. */
  const must = (root, sub, args) => {
    const r = call(root, args);
    if (!ok(r)) throw failed(root, sub, r);
    return out(r);
  };
  /** `rev-parse --verify -q <name>`: the object id, or null when git says there is no such object (exit 1, no output). */
  const verify = (root, name) => {
    const r = call(root, ['rev-parse', '--verify', '-q', name]);
    if (ok(r) && out(r).trim()) return out(r).trim();
    if (!r.error && r.status === 1 && out(r).trim() === '') return null;
    throw failed(root, 'rev-parse', r);
  };
  const headSha = (root) => verify(root, 'HEAD^{commit}');

  /**
   * Expand any directory pathspec in `relPaths` into every tracked file under it at `rev` so a newer signed commit
   * touching one sibling file inside a directory cannot mask an older unsigned commit touching another file.
   * Falls back to `[p]` when `ls-tree` returns nothing (e.g. a deleted path or a minimal mock adapter).
   */
  const expandPaths = (root, relPaths, rev = 'HEAD') => {
    const expanded = [];
    const seen = new Set();
    for (const p of relPaths) {
      const raw = must(root, 'ls-tree', ['ls-tree', '-r', '--name-only', '-z', rev, '--', p]);
      const listed = raw.includes('\0')
        ? raw.split('\0').filter(Boolean)
        : lines(raw);
      const items = listed.length > 0 ? listed : [p];
      for (const item of items) {
        if (!seen.has(item)) {
          seen.add(item);
          expanded.push(item);
        }
      }
    }
    return expanded;
  };

  return {
    insideRepo(root) {
      const dir = gitEntryAbove(root);
      if (dir === null) return false;
      const r = call(root, ['rev-parse', '--is-inside-work-tree']);
      if (ok(r) && out(r).trim() === 'true') return true;
      throw new Error(`git could not answer for ${root}: ${why(r)}. A .git entry is at ${dir}, so the gate will not treat this folder as outside a repository.`);
    },

    headSha,

    /** The file's text at `rev`; null when that commit does not hold the file, or when there is no commit yet. */
    show(root, rev, relPath) {
      if (verify(root, `${rev}^{commit}`) === null) {
        if (headSha(root) === null) return null;
        throw failed(root, 'show', { status: 0, stdout: `${rev} is not a commit` });
      }
      if (verify(root, `${rev}:./${relPath}`) === null) return null;
      return must(root, 'show', ['show', `${rev}:./${relPath}`]);
    },

    changedPaths(root, relPaths, baseRev = 'HEAD') {
      if (!relPaths.length) return [];
      if (headSha(root) === null) {
        // No commit yet: every file git holds or could add under the paths differs from the last commit.
        return [...new Set(lines(must(root, 'ls-files', ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...relPaths])))];
      }
      const rev = baseRev || 'HEAD';
      if (rev !== 'HEAD' && verify(root, `${rev}^{commit}`) === null) {
        throw failed(root, 'diff', { status: 128, stderr: `${rev} is not a commit` });
      }
      const changed = lines(must(root, 'diff', ['diff', '--name-only', '--relative', rev, '--', ...relPaths]));
      const untracked = lines(must(root, 'ls-files', ['ls-files', '--others', '--exclude-standard', '--', ...relPaths]));
      // Tracked files git was told not to look at (assume-unchanged, skip-worktree): `diff` calls them unchanged.
      const hidden = lines(must(root, 'ls-files', ['ls-files', '-v', '--', ...relPaths]))
        .filter((l) => /^[Sa-z] /.test(l))
        .map((l) => l.slice(2))
        .filter((f) => {
          if (!fs.existsSync(path.join(root, f))) return true;
          const onDisk = must(root, 'hash-object', ['hash-object', '--', f]).trim();
          return onDisk !== verify(root, `${rev}:./${f}`);
        });
      return [...new Set([...changed, ...untracked, ...hidden])];
    },

    /** Whether this machine signs every commit; the setting not being set is false. */
    signingRequired(root) {
      const r = call(root, ['config', '--type=bool', '--get', 'commit.gpgsign']);
      if (!r.error && r.status === 1 && out(r).trim() === '') return false;
      if (ok(r) && ['true', 'false'].includes(out(r).trim())) return out(r).trim() === 'true';
      throw failed(root, 'config', r);
    },

    /**
     * Per-path signature audit: expands directory pathspecs into individual tracked files via `ls-tree` and inspects
     * the latest commit touching EACH individual file separately so a newer signed commit on one file cannot mask an
     * older unsigned commit on another file (even inside the same directory).
     */
    lastChangeSignedPerPath(root, relPaths) {
      if (headSha(root) === null || !relPaths || !relPaths.length) return [];
      const targets = expandPaths(root, relPaths);
      return targets.map((p) => {
        const answer = must(root, 'log', ['log', '-1', '--no-show-signature', '--format=%H %G?', '--', p]).trim();
        if (!answer) return { path: p, commit: null, sig: null, ok: null };
        const [commit, sig] = answer.split(' ');
        return { path: p, commit, sig: sig ?? '', ok: sig === 'G' };
      });
    },

    /** true only when every committed file's own latest commit has a good signature (%G? is G); null when no commit changed any path. */
    lastChangeSigned(root, relPaths) {
      if (headSha(root) === null || !relPaths || !relPaths.length) return null;
      const targets = expandPaths(root, relPaths);
      let seen = false;
      for (const p of targets) {
        const answer = must(root, 'log', ['log', '-1', '--no-show-signature', '--format=%H %G?', '--', p]).trim();
        if (!answer) continue;
        seen = true;
        if (answer.split(' ')[1] !== 'G') return false;
      }
      return seen ? true : null;
    },
  };
}

/** The real GitAdapter. */
export const realGit = makeGit();
