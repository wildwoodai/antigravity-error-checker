#!/usr/bin/env node
/**
 * Layer 2 Deterministic SAST / Secret / SCA Guardrail Scanner.
 *
 * Strictly read-only, symlink-safe (canonical containment inside `--project` root),
 * zero external npm dependencies (Node 24 built-ins only).
 *
 * Exit codes:
 *   0 — Clean (zero critical or high findings; medium advisories do NOT fail exit code)
 *   2 — One or more critical or high security findings detected
 *   1 — Usage or runtime error
 *
 * Usage:
 *   node scripts/sast-sca-scan.mjs --project <dir> [--files <csv>] [--sca] [--json]
 *   node scripts/sast-sca-scan.mjs --self-test [--json]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF_REALPATH = fs.realpathSync(fileURLToPath(import.meta.url));

const MAX_FILE_BYTES = 1024 * 1024; // 1 MB

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.qa',
  '.next',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  'coverage',
  'vendor',
]);

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.icns', '.tiff',
  '.pdf', '.zip', '.gz', '.tgz', '.tar', '.bz2', '.xz', '.7z', '.rar',
  '.mov', '.mp4', '.webm', '.avi', '.mkv', '.mp3', '.wav', '.flac', '.ogg',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.dmg', '.pkg', '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a',
  '.pyc', '.pyo', '.class', '.jar', '.wasm', '.sqlite', '.sqlite3', '.db',
]);

const CODE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.py', '.html', '.htm', '.svelte', '.vue', '.astro',
  '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd',
  '.rb', '.php', '.go', '.rs', '.swift', '.cs', '.java', '.kt',
]);

const JS_TS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
const PY_EXTENSIONS = new Set(['.py']);
const MARKUP_OR_JS_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.html', '.htm', '.svelte', '.vue', '.astro', '.php',
]);

// ---------------------------------------------------------------------------
// Canonical Symlink-Safe Path Containment
// ---------------------------------------------------------------------------

function resolveCanonical(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return null;
  }
}

export function isInsideCanonicalRoot(realTarget, realRoot) {
  if (!realTarget || !realRoot) return false;
  const rel = path.relative(realRoot, realTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Pattern Definitions (constructed carefully to prevent false positives)
// ---------------------------------------------------------------------------

const PLACEHOLDER_VALUE_RE = /(?:YOUR_[A-Z_]*|EXAMPLE|DUMMY|PLACEHOLDER|REDACTED|FAKE|SAMPLE|XXXX|00000000|12345678|TEST_KEY|TEST_TOKEN|AKIAIOSFODNN7EXAMPLE)/i;

const REGEX_DECL_LINE_RE = /(?:\bnew\s+RegExp\s*\(|\bre\.compile\s*\(|(?:^|[:=,(]\s*)\/(?:\\.|[^/\n])+\/[gimsuy]*)/;

const SECRET_RULES = [
  {
    id: 'secret_private_key',
    severity: 'critical',
    category: 'secret',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    message: 'Hardcoded private key block detected',
  },
  {
    id: 'secret_aws_access_key',
    severity: 'critical',
    category: 'secret',
    re: /\bAKIA[0-9A-Z]{16}\b/,
    message: 'Potential AWS Access Key ID detected',
  },
  {
    id: 'secret_github_pat_classic',
    severity: 'critical',
    category: 'secret',
    re: /\bghp_[A-Za-z0-9]{36}\b/,
    message: 'Potential GitHub Personal Access Token (ghp_) detected',
  },
  {
    id: 'secret_github_pat_fine',
    severity: 'critical',
    category: 'secret',
    re: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/,
    message: 'Potential fine-grained GitHub Personal Access Token detected',
  },
  {
    id: 'secret_anthropic_key',
    severity: 'critical',
    category: 'secret',
    re: /\bsk-ant-api[0-9A-Za-z_-]{20,}\b/,
    message: 'Potential Anthropic live API key detected',
  },
  {
    id: 'secret_stripe_live_key',
    severity: 'critical',
    category: 'secret',
    re: /\bsk_live_[A-Za-z0-9]{20,}\b/,
    message: 'Potential Stripe live secret key detected',
  },
  {
    id: 'secret_slack_token',
    severity: 'critical',
    category: 'secret',
    re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
    message: 'Potential Slack API token detected',
  },
];

function redactSnippet(line, matchText) {
  const trimmed = String(line || '').trim();
  if (!matchText || matchText.length < 10) return trimmed.slice(0, 140);
  const redacted = `${matchText.slice(0, 5)}****${matchText.slice(-4)}`;
  return trimmed.replace(matchText, redacted).slice(0, 140);
}

function isCommentLine(line, ext) {
  const t = line.trim();
  if (!t) return true;
  if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) return true;
  if ((ext === '.py' || ext === '.sh' || ext === '.bash' || ext === '.zsh' || ext === '.rb') && t.startsWith('#')) {
    return true;
  }
  return false;
}

function isRegexOrPatternDefinitionLine(line) {
  if (REGEX_DECL_LINE_RE.test(line)) return true;
  // Pattern tables defining regex strings like `re: '...'` or `pattern: "..."`
  if (/(?:pattern|regex|re)\s*[:=]\s*['"`][^'"`]*(\\[bdsw]|[[\]{}+*?^$])/.test(line)) return true;
  return false;
}

/**
 * Scan one file's text contents and append findings.
 */
function scanFileContent(relPath, ext, content, findings) {
  const lines = content.split(/\r?\n/);
  const isCode = CODE_EXTENSIONS.has(ext);
  const isJsTs = JS_TS_EXTENSIONS.has(ext);
  const isPy = PY_EXTENSIONS.has(ext);
  const isMarkupOrJs = MARKUP_OR_JS_EXTENSIONS.has(ext);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;

    // 1. Critical Secret Patterns (all text files, with regex/placeholder protection)
    if (!isRegexOrPatternDefinitionLine(line)) {
      for (const rule of SECRET_RULES) {
        const m = rule.re.exec(line);
        if (!m) continue;
        const matched = m[0];
        if (PLACEHOLDER_VALUE_RE.test(matched) || PLACEHOLDER_VALUE_RE.test(line)) continue;
        // Skip template/pattern strings that look like documentation examples (e.g. `AKIA...` or `-----BEGIN PRIVATE KEY-----` inside markdown backticks without key body)
        if (rule.id === 'secret_private_key' && (ext === '.md' || ext === '.txt')) {
          const nextLine = lines[i + 1] || '';
          if (!/^[A-Za-z0-9+/=]{24,}$/.test(nextLine.trim())) continue;
        }
        findings.push({
          id: rule.id,
          severity: rule.severity,
          category: rule.category,
          file: relPath,
          line: lineNo,
          message: rule.message,
          snippet: redactSnippet(line, matched),
        });
      }
    }

    if (!isCode || isCommentLine(line, ext) || isRegexOrPatternDefinitionLine(line)) {
      continue;
    }

    // 2. High-Risk SAST Patterns

    // 2a. Windows `cmd /c start` shell injection
    if (
      /\bcmd(?:\.exe)?\s+\/c\s+start\b/i.test(line) ||
      /['"]cmd(?:\.exe)?['"]\s*,\s*\[\s*['"]\/c['"]\s*,\s*['"]start['"]/i.test(line)
    ) {
      findings.push({
        id: 'sast_win_cmd_start',
        severity: 'high',
        category: 'sast',
        file: relPath,
        line: lineNo,
        message: 'Windows `cmd /c start` command injection risk (spawn target executable directly without cmd shell)',
        snippet: line.trim().slice(0, 140),
      });
    }

    // 2b. Node spawn/execFile with `shell: true` (same-line or multi-line options within 5 lines)
    if (isJsTs && /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(/.test(line)) {
      const windowText = lines.slice(i, Math.min(lines.length, i + 6)).join(' ');
      if (/\bshell\s*:\s*true\b/.test(windowText)) {
        findings.push({
          id: 'sast_node_shell_true',
          severity: 'high',
          category: 'sast',
          file: relPath,
          line: lineNo,
          message: 'Node child_process spawn/execFile invoked with `shell: true` (command injection risk)',
          snippet: line.trim().slice(0, 140),
        });
      }
    }

    // 2c. Python `subprocess.*(..., shell=True)` or `os.system(...)`
    if (isPy) {
      if (/\bsubprocess\.\w+\s*\(/.test(line)) {
        const windowText = lines.slice(i, Math.min(lines.length, i + 6)).join(' ');
        if (/\bshell\s*=\s*True\b/.test(windowText)) {
          findings.push({
            id: 'sast_python_shell_true',
            severity: 'high',
            category: 'sast',
            file: relPath,
            line: lineNo,
            message: 'Python subprocess called with `shell=True` (command injection risk)',
            snippet: line.trim().slice(0, 140),
          });
        }
      }
      if (/\bos\.system\s*\(/.test(line)) {
        findings.push({
          id: 'sast_python_os_system',
          severity: 'high',
          category: 'sast',
          file: relPath,
          line: lineNo,
          message: 'Python `os.system()` executes via shell (use `subprocess.run([...], shell=False)` instead)',
          snippet: line.trim().slice(0, 140),
        });
      }
    }

    // 2d. Unvalidated `href="javascript:..."` or direct `eval(...)`
    if (isMarkupOrJs && /\bhref\s*=\s*\\?["']\s*javascript:/i.test(line)) {
      findings.push({
        id: 'sast_javascript_href',
        severity: 'high',
        category: 'sast',
        file: relPath,
        line: lineNo,
        message: 'Unvalidated `javascript:` URI in href attribute (XSS risk)',
        snippet: line.trim().slice(0, 140),
      });
    }

    if ((isJsTs || isPy) && /(?<![.\w$])eval\s*\(/.test(line)) {
      // Exclude Python `ast.literal_eval(` (already excluded by negative lookbehind `.`!)
      // Exclude `eval` appearing solely inside a plain string literal description
      const strippedStrings = line.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
      if (/(?<![.\w$])eval\s*\(/.test(strippedStrings)) {
        findings.push({
          id: 'sast_dynamic_eval',
          severity: 'high',
          category: 'sast',
          file: relPath,
          line: lineNo,
          message: 'Dynamic `eval()` execution detected (code injection risk)',
          snippet: line.trim().slice(0, 140),
        });
      }
    }

    // 2e. `process.env` secret dumps
    if (isJsTs && /\bprocess\.env\b/.test(line)) {
      const dumpsWholeEnv =
        /\b(?:console\.(?:log|info|warn|debug|error|dir)|JSON\.stringify|res\.(?:json|send))\s*\([^)]*\bprocess\.env\b(?!\s*(?:\.|\[))/.test(
          line,
        );
      const logsSecretEnv =
        /\bconsole\.(?:log|info|warn|debug|error|dir)\s*\([^)]*\bprocess\.env(?:\.[A-Z0-9_]*(?:SECRET|TOKEN|KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH)[A-Z0-9_]*|\[\s*['"][^'"]*(?:SECRET|TOKEN|KEY|PASSWORD|CREDENTIAL)[^'"]*['"]\s*\])/i.test(
          line,
        );
      if (dumpsWholeEnv || logsSecretEnv) {
        findings.push({
          id: 'sast_env_secret_dump',
          severity: 'high',
          category: 'sast',
          file: relPath,
          line: lineNo,
          message: 'Potential `process.env` secret dump to stdout/response',
          snippet: line.trim().slice(0, 140),
        });
      }
    }

    // 3. Medium Path/Write Hygiene Advisories (advisory only — does NOT fail exit code!)
    if (isJsTs) {
      const mPathStart =
        /\b([A-Za-z_$][A-Za-z0-9_$]*(?:Path|Dir|Root|File|Folder|Target|Dest|Real|Abs|Base|Resolved)[A-Za-z0-9_$]*)\s*\.startsWith\s*\(\s*([^)]+)\)/.exec(
          line,
        );
      if (mPathStart) {
        const argExpr = mPathStart[2].trim();
        // Exclude safe literal prefix checks like `.startsWith('/')`, `.startsWith('..')`, `.startsWith('.')`, `.startsWith('http')`
        const isLiteralPrefix = /^['"`]/.test(argExpr) && !argExpr.includes('${');
        // Exclude expressions that already append path.sep or a slash boundary
        const hasBoundaryGuard =
          /\b(?:path\.)?(?:posix\.|win32\.)?sep\b/.test(argExpr) ||
          /\+\s*['"`][\\/]/.test(argExpr) ||
          /['"`][\\/]['"`]/.test(argExpr) ||
          /\$\{[^}]+\}\//.test(argExpr) ||
          /path\.sep/.test(line);
        if (!isLiteralPrefix && !hasBoundaryGuard) {
          findings.push({
            id: 'hygiene_unguarded_path_startswith',
            severity: 'medium',
            category: 'hygiene',
            file: relPath,
            line: lineNo,
            message:
              'Unguarded `.startsWith()` on path variable without `path.sep` boundary (prefer `path.relative()` canonical containment)',
            snippet: line.trim().slice(0, 140),
          });
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Directory Walk & Target Collection
// ---------------------------------------------------------------------------

function collectFiles(canonicalRoot, explicitFiles) {
  const filesToScan = [];
  const skippedSymlinks = [];
  let skippedFiles = 0;

  const tryAddFile = (candidatePath) => {
    let lst;
    try {
      lst = fs.lstatSync(candidatePath);
    } catch {
      skippedFiles++;
      return;
    }
    const real = resolveCanonical(candidatePath);
    if (!real || !isInsideCanonicalRoot(real, canonicalRoot)) {
      skippedSymlinks.push(path.relative(canonicalRoot, candidatePath) || candidatePath);
      return;
    }
    let st;
    try {
      st = lst.isSymbolicLink() ? fs.statSync(real) : lst;
    } catch {
      skippedFiles++;
      return;
    }
    if (!st.isFile()) return;
    if (
      real === SELF_REALPATH ||
      (path.basename(real) === 'sast-sca-scan.mjs' && real.replace(/\\/g, '/').endsWith('/scripts/sast-sca-scan.mjs'))
    ) {
      skippedFiles++;
      return;
    }
    if (st.size > MAX_FILE_BYTES) {
      skippedFiles++;
      return;
    }
    const ext = path.extname(real).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) {
      skippedFiles++;
      return;
    }
    const rel = path.relative(canonicalRoot, real).replace(/\\/g, '/');
    filesToScan.push({ real, rel, ext });
  };

  if (Array.isArray(explicitFiles) && explicitFiles.length > 0) {
    const seen = new Set();
    for (const raw of explicitFiles) {
      const candidate = path.isAbsolute(raw) ? raw : path.join(canonicalRoot, raw);
      const real = resolveCanonical(candidate);
      if (!real || !isInsideCanonicalRoot(real, canonicalRoot)) {
        skippedSymlinks.push(String(raw));
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      tryAddFile(candidate);
    }
    return { filesToScan, skippedFiles, skippedSymlinks };
  }

  const visitedDirs = new Set([canonicalRoot]);
  const stack = [canonicalRoot];

  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const real = resolveCanonical(full);
        if (!real || !isInsideCanonicalRoot(real, canonicalRoot)) {
          skippedSymlinks.push(path.relative(canonicalRoot, full).replace(/\\/g, '/'));
          continue;
        }
        let st;
        try {
          st = fs.statSync(real);
        } catch {
          skippedFiles++;
          continue;
        }
        if (st.isDirectory()) {
          if (!SKIP_DIRS.has(path.basename(real)) && !visitedDirs.has(real)) {
            visitedDirs.add(real);
            stack.push(real);
          }
        } else if (st.isFile()) {
          tryAddFile(full);
        }
      } else if (entry.isDirectory()) {
        const realDir = resolveCanonical(full);
        if (realDir && isInsideCanonicalRoot(realDir, canonicalRoot) && !visitedDirs.has(realDir)) {
          visitedDirs.add(realDir);
          stack.push(realDir);
        }
      } else if (entry.isFile()) {
        tryAddFile(full);
      }
    }
  }

  filesToScan.sort((a, b) => a.rel.localeCompare(b.rel));
  return { filesToScan, skippedFiles, skippedSymlinks };
}

// ---------------------------------------------------------------------------
// Read-Only SCA (`npm audit --omit=dev --json`)
// ---------------------------------------------------------------------------

function discoverLockfileDirs(canonicalRoot) {
  const dirs = [];
  const rootLock = path.join(canonicalRoot, 'package-lock.json');
  if (fs.existsSync(rootLock) && isInsideCanonicalRoot(resolveCanonical(rootLock), canonicalRoot)) {
    dirs.push(canonicalRoot);
  }
  // Also check 1-level workspace subdirectories (e.g. apps/web/package-lock.json)
  try {
    for (const entry of fs.readdirSync(canonicalRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      const subDir = path.join(canonicalRoot, entry.name);
      const realSub = resolveCanonical(subDir);
      if (!realSub || !isInsideCanonicalRoot(realSub, canonicalRoot)) continue;
      const subLock = path.join(realSub, 'package-lock.json');
      if (fs.existsSync(subLock) && isInsideCanonicalRoot(resolveCanonical(subLock), canonicalRoot)) {
        dirs.push(realSub);
      }
    }
  } catch {
    // ignore
  }
  return dirs;
}

function runNpmAuditSca(canonicalRoot, findings) {
  const lockDirs = discoverLockfileDirs(canonicalRoot);
  if (lockDirs.length === 0) {
    return {
      enabled: true,
      status: 'skipped_no_lockfile',
      lockfiles_checked: [],
      vulnerabilities: { critical: 0, high: 0, moderate: 0, low: 0, total: 0 },
      advisories: [],
      note: 'No package-lock.json found; SCA skipped.',
    };
  }

  const totals = { critical: 0, high: 0, moderate: 0, low: 0, total: 0 };
  const advisories = [];
  const checked = [];
  let offlineSkipped = 0;

  for (const dir of lockDirs) {
    const relLock = path.relative(canonicalRoot, path.join(dir, 'package-lock.json')).replace(/\\/g, '/');
    let stdout = '';
    let stderr = '';
    try {
      stdout = execFileSync('npm', ['audit', '--omit=dev', '--json'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 15_000,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      stdout = typeof err.stdout === 'string' ? err.stdout : '';
      stderr = typeof err.stderr === 'string' ? err.stderr : String(err.message || '');
      if (err.code === 'ENOENT' || err.code === 'ETIMEDOUT') {
        offlineSkipped++;
        continue;
      }
    }

    let parsed = null;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|audit endpoint|network/i.test(`${stdout}\n${stderr}`)) {
        offlineSkipped++;
        continue;
      }
      offlineSkipped++;
      continue;
    }

    if (parsed?.error) {
      offlineSkipped++;
      continue;
    }

    checked.push(relLock);
    const meta = parsed?.metadata?.vulnerabilities || {};
    totals.critical += Number(meta.critical || 0);
    totals.high += Number(meta.high || 0);
    totals.moderate += Number(meta.moderate || 0);
    totals.low += Number(meta.low || 0);
    totals.total += Number(meta.total || 0);

    const vulns = parsed?.vulnerabilities && typeof parsed.vulnerabilities === 'object' ? parsed.vulnerabilities : {};
    for (const [pkg, info] of Object.entries(vulns)) {
      const sev = String(info?.severity || 'low').toLowerCase();
      if (sev === 'critical' || sev === 'high') {
        const adv = {
          package: pkg,
          severity: sev,
          file: relLock,
          range: info?.range || '*',
          fixAvailable: Boolean(info?.fixAvailable),
        };
        advisories.push(adv);
        findings.push({
          id: `sca_npm_${sev}`,
          severity: sev,
          category: 'sca',
          file: relLock,
          line: 1,
          message: `Production dependency "${pkg}" has ${sev} npm audit vulnerability (${adv.range})`,
          snippet: `${pkg} (${sev})`,
        });
      }
    }
  }

  if (checked.length === 0 && offlineSkipped > 0) {
    return {
      enabled: true,
      status: 'skipped_offline',
      lockfiles_checked: [],
      vulnerabilities: totals,
      advisories: [],
      note: 'npm audit skipped gracefully (offline, timed out, or npm unavailable).',
    };
  }

  return {
    enabled: true,
    status: totals.critical > 0 || totals.high > 0 ? 'vulnerabilities_found' : 'clean',
    lockfiles_checked: checked,
    vulnerabilities: totals,
    advisories,
    note: `Audited ${checked.length} lockfile(s) (--omit=dev).`,
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Run deterministic Layer 2 SAST + secret + optional SCA scan on `projectDir`.
 */
export function runSastScaScan({ projectDir, files = null, runSca = false } = {}) {
  if (!projectDir || typeof projectDir !== 'string') {
    throw new Error('runSastScaScan requires projectDir');
  }
  const canonicalRoot = resolveCanonical(projectDir);
  if (!canonicalRoot || !fs.statSync(canonicalRoot).isDirectory()) {
    throw new Error(`project directory not found: ${projectDir}`);
  }

  const { filesToScan, skippedFiles, skippedSymlinks } = collectFiles(canonicalRoot, files);
  const findings = [];
  let scannedCount = 0;
  let binarySkipped = 0;

  for (const item of filesToScan) {
    let buf;
    try {
      buf = fs.readFileSync(item.real);
    } catch {
      binarySkipped++;
      continue;
    }
    if (isBinaryBuffer(buf)) {
      binarySkipped++;
      continue;
    }
    scannedCount++;
    scanFileContent(item.rel, item.ext, buf.toString('utf8'), findings);
  }

  const sca = runSca
    ? runNpmAuditSca(canonicalRoot, findings)
    : {
        enabled: false,
        status: 'disabled',
        lockfiles_checked: [],
        vulnerabilities: { critical: 0, high: 0, moderate: 0, low: 0, total: 0 },
        advisories: [],
        note: 'Pass --sca to also run read-only npm audit --omit=dev --json.',
      };

  const critical = findings.filter((f) => f.severity === 'critical').length;
  const high = findings.filter((f) => f.severity === 'high').length;
  const medium = findings.filter((f) => f.severity === 'medium').length;
  const ok = critical === 0 && high === 0;

  return {
    ok,
    exitCode: ok ? 0 : 2,
    project: canonicalRoot,
    scanned_files: scannedCount,
    skipped_files: skippedFiles + binarySkipped,
    skipped_symlinks: skippedSymlinks,
    counts: {
      critical,
      high,
      medium,
      total: findings.length,
    },
    findings,
    sca,
  };
}

// ---------------------------------------------------------------------------
// Self-Test
// ---------------------------------------------------------------------------

export function runSelfTest() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-sast-selftest-'));
  const assertions = [];
  const assert = (cond, label) => {
    assertions.push({ label, ok: Boolean(cond) });
    if (!cond) throw new Error(`Self-test assertion failed: ${label}`);
  };

  try {
    // 1. Clean project (with a medium advisory only -> exit 0)
    const cleanDir = path.join(tmpDir, 'clean-proj');
    fs.mkdirSync(path.join(cleanDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(cleanDir, 'src', 'app.mjs'),
      [
        'import path from "node:path";',
        'export function safeOpen(rootDir, targetPath) {',
        '  const rel = path.relative(rootDir, targetPath);',
        '  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));',
        '}',
        '// Placeholder example key should NOT trigger: YOUR_API_KEY_HERE AKIAIOSFODNN7EXAMPLE',
      ].join('\n') + '\n',
      'utf8',
    );
    const cleanRes = runSastScaScan({ projectDir: cleanDir });
    assert(cleanRes.ok === true, 'clean project ok === true');
    assert(cleanRes.exitCode === 0, `clean project exitCode === 0 (got ${cleanRes.exitCode})`);
    assert(cleanRes.counts.total === 0, `clean project total === 0 (got ${cleanRes.counts.total})`);

    // 2. Medium-only advisory project must still exit 0
    const medDir = path.join(tmpDir, 'medium-proj');
    fs.mkdirSync(path.join(medDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(medDir, 'src', 'paths.mjs'),
      'export const inside = (targetPath, rootDir) => targetPath.startsWith(rootDir);\n',
      'utf8',
    );
    const medRes = runSastScaScan({ projectDir: medDir });
    assert(medRes.ok === true, 'medium-only project ok === true');
    assert(medRes.exitCode === 0, 'medium-only project exitCode === 0');
    assert(medRes.counts.medium === 1, `medium advisory detected (got ${medRes.counts.medium})`);

    // 3. Vulnerable project (fake secret + cmd /c start + shell: true + escaping symlink)
    const vulnDir = path.join(tmpDir, 'vuln-proj');
    const outsideFile = path.join(tmpDir, 'outside-secret.txt');
    const fakeAws = ['AKIA', 'Q9X2M7K4P8R5T3V6'].join('');
    fs.writeFileSync(outsideFile, `SECRET=${fakeAws}\n`, 'utf8');

    fs.mkdirSync(path.join(vulnDir, 'src'), { recursive: true });
    fs.symlinkSync(outsideFile, path.join(vulnDir, 'src', 'escaped-link.txt'));
    fs.writeFileSync(
      path.join(vulnDir, 'src', 'bad.mjs'),
      [
        'import { spawn } from "node:child_process";',
        `const awsKey = "${fakeAws}";`,
        'export function openWin(url) { return spawn("cmd", ["/c", "start", url], { shell: true }); }',
        'export function badEval(x) { return eval(x); }',
        'export const badLink = "<a href=\\"javascript:alert(1)\\">x</a>";',
        'export function leakEnv() { console.log(process.env); }',
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(vulnDir, 'src', 'bad.py'),
      'import subprocess, os\nsubprocess.run("ls", shell=True)\nos.system("id")\n',
      'utf8',
    );

    const vulnRes = runSastScaScan({ projectDir: vulnDir });
    assert(vulnRes.ok === false, 'vulnerable project ok === false');
    assert(vulnRes.exitCode === 2, `vulnerable project exitCode === 2 (got ${vulnRes.exitCode})`);
    const hitIds = new Set(vulnRes.findings.map((f) => f.id));
    assert(hitIds.has('secret_aws_access_key'), 'caught fake AWS secret');
    assert(hitIds.has('sast_win_cmd_start'), 'caught cmd /c start');
    assert(hitIds.has('sast_node_shell_true'), 'caught Node shell: true');
    assert(hitIds.has('sast_dynamic_eval'), 'caught dynamic eval()');
    assert(hitIds.has('sast_javascript_href'), 'caught javascript: href');
    assert(hitIds.has('sast_env_secret_dump'), 'caught process.env dump');
    assert(hitIds.has('sast_python_shell_true'), 'caught Python subprocess shell=True');
    assert(hitIds.has('sast_python_os_system'), 'caught Python os.system()');
    assert(
      vulnRes.skipped_symlinks.some((s) => s.includes('escaped-link.txt')),
      'blocked escaping symlink outside project root',
    );
    assert(
      !JSON.stringify(vulnRes.findings).includes(fakeAws),
      'redacted raw secret value from finding snippets',
    );

    return {
      ok: true,
      status: 'SELF-TEST PASS',
      checks: assertions.length,
      detected_rule_ids: [...hitIds].sort(),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  const opts = { project: null, files: null, sca: false, json: false, selfTest: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--help' || tok === '-h') opts.help = true;
    else if (tok === '--json') opts.json = true;
    else if (tok === '--sca') opts.sca = true;
    else if (tok === '--self-test') opts.selfTest = true;
    else if (tok === '--project') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('--project requires a directory path');
      opts.project = next;
    } else if (tok === '--files') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('--files requires a comma-separated file list');
      opts.files = next.split(',').map((s) => s.trim()).filter(Boolean);
    } else {
      throw new Error(`unknown argument ${tok}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log([
    'Usage: node scripts/sast-sca-scan.mjs --project <dir> [options]',
    '',
    'Layer 2 Deterministic SAST, Secret & SCA Guardrail (read-only, symlink-safe).',
    '',
    'Options:',
    '  --project <dir>  Project root directory to scan (required)',
    '  --files <csv>    Comma-separated list of changed files to scope the scan',
    '  --sca            Also run read-only `npm audit --omit=dev --json` when package-lock.json exists',
    '  --json           Emit machine-readable JSON output',
    '  --self-test      Run synthetic vulnerable + clean project self-tests',
    '  --help, -h       Show this help message',
  ].join('\n'));
}

export function main(argv = process.argv.slice(2)) {
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) {
      printHelp();
      return 0;
    }
    if (opts.selfTest) {
      const st = runSelfTest();
      if (opts.json) console.log(JSON.stringify(st, null, 2));
      else console.log(`[sast-sca] ${st.status} (${st.checks} assertions, ${st.detected_rule_ids.length} rules verified)`);
      return 0;
    }
    if (!opts.project) {
      throw new Error('missing required option --project <dir> (or run --self-test)');
    }

    const res = runSastScaScan({
      projectDir: opts.project,
      files: opts.files,
      runSca: opts.sca,
    });

    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      const status = res.ok ? 'PASS' : 'FAIL';
      console.log(
        `[sast-sca] ${status}: scanned ${res.scanned_files} file(s) — ${res.counts.critical} critical, ${res.counts.high} high, ${res.counts.medium} medium advisory`,
      );
      for (const f of res.findings) {
        console.log(`  [${f.severity.toUpperCase()}] ${f.id} (${f.file}:${f.line}): ${f.message}`);
      }
      if (res.sca.enabled) {
        console.log(`[sast-sca] SCA (${res.sca.status}): ${res.sca.note}`);
      }
    }
    return res.exitCode;
  } catch (err) {
    console.error(`[sast-sca] ERROR: ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === SELF_REALPATH) {
  process.exitCode = main(process.argv.slice(2));
}
