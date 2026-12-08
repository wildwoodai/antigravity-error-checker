import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

export function sha256File(p) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(p, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  try { for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) h.update(buf.subarray(0, n)); }
  finally { fs.closeSync(fd); }
  return h.digest('hex');
}

const SKIPPED_FOLDER = '__pycache__';
const SKIPPED_FILE = '.DS_Store';

/**
 * Every entry under a folder, sorted: each file and each symbolic link. A link is one entry, whatever it points to:
 * it is never followed into a folder. Finder's .DS_Store and Python's __pycache__ never count.
 */
export function listFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== SKIPPED_FOLDER) out.push(...listFiles(p)); }
    else if ((e.isFile() || e.isSymbolicLink()) && e.name !== SKIPPED_FILE && e.name !== SKIPPED_FOLDER) out.push(p);
  }
  return out.sort();
}

/**
 * The hash of one entry of a folder: a file by its bytes; a link by the text `link:<its target as stored>`, a
 * separator, and the sha256 of the file it resolves to, or `folder`, or `missing`.
 */
export function entryHash(p) {
  if (!fs.lstatSync(p).isSymbolicLink()) return sha256File(p);
  let resolved;
  try {
    const st = fs.statSync(p);
    resolved = st.isFile() ? sha256File(p) : st.isDirectory() ? 'folder' : 'missing';
  } catch { resolved = 'missing'; }
  return sha256(`link:${fs.readlinkSync(p)}\0${resolved}`);
}

/** Hash of a file, a folder (sorted relative paths and entry hashes) or null when missing. A path given is followed. */
export function hashPath(absPath) {
  if (!fs.existsSync(absPath)) return null;
  if (fs.statSync(absPath).isFile()) return sha256File(absPath);
  const lines = listFiles(absPath).map((f) => `${path.relative(absPath, f).split(path.sep).join('/')}\t${entryHash(f)}`);
  return sha256(lines.join('\n'));
}
