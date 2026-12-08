import path from 'node:path';
import { sha256 } from '../hashing.mjs';

/**
 * Default locked/judging path prefixes and exact filenames that fix patches may NEVER modify.
 */
export const DEFAULT_LOCKED_PREFIXES = Object.freeze([
  '.qa/master-qa-loop/',
  'VERIFICATION.md',
  'formal/VERIFICATION.md',
  '.agents/hooks.json',
  '.claude/settings.json',
]);

/**
 * Heuristic patterns identifying existing test/spec files across JS/TS, Python, Swift, Rust, C#, Go.
 */
const TEST_FILE_PATTERNS = [
  /(^|\/)(tests?|__tests__|specs?|e2e|integration)\//i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /(^|\/)test_[^/]+\.py$/i,
  /_test\.(py|go|rs)$/i,
  /Tests?\.(swift|cs|kt|java)$/i,
  /\.(tla|cfg)$/i,
];

/**
 * Patterns detecting test cases and assertions across major languages.
 */
const ASSERTION_OR_TEST_LINE_RE =
  /\b(assert(?:\.[A-Za-z0-9_]+)?\s*\(|expect\s*\(|XCTAssert[A-Za-z0-9_]*\s*\(|Assert\.[A-Za-z0-9_]+\s*\(|assert_eq!\s*\(|assert_ne!\s*\(|assert!\s*\(|pytest\.raises\s*\(|#\[test\]|@(?:Test|Fact|Theory)\b|(?:^|\s)(?:it|test|describe)\s*\()/;

/**
 * Skip/disable markers that turn failing tests silently green.
 */
const SKIP_MARKER_PATTERNS = [
  { id: 'js_skip', re: /\b(?:test|it|describe|suite)\.(?:skip|todo)\s*\(/, label: 'JS/TS .skip/.todo marker' },
  { id: 'js_xskip', re: /\b(?:xit|xtest|xdescribe)\s*\(/, label: 'JS/TS xit/xtest/xdescribe disable' },
  { id: 'js_skip_opt', re: /\{\s*skip\s*:\s*(?:true|['"`])/, label: 'node:test { skip: true } option' },
  { id: 'rust_ignore', re: /#\[\s*ignore\b/, label: 'Rust #[ignore] marker' },
  { id: 'swift_skip', re: /\bXCTSkip\s*\(/, label: 'Swift XCTSkip marker' },
  { id: 'junit_disabled', re: /@(?:Disabled|Ignore)\b/, label: '@Disabled/@Ignore annotation' },
  { id: 'pytest_skip', re: /@(?:pytest\.mark\.(?:skip|skipif|xfail)|unittest\.skip)/, label: 'Python skip/xfail decorator' },
  { id: 'dotnet_skip', re: /\[\s*(?:Fact|Theory)\s*\([^)]*\bSkip\s*=/, label: '.NET [Fact(Skip=...)] marker' },
  { id: 'go_skip', re: /\bt\.Skip(?:f|Now)?\s*\(/, label: 'Go t.Skip() call' },
  { id: 'js_only', re: /\b(?:test|it|describe)\.(?:only)\s*\(/, label: 'Focused .only() excluding other tests' },
];

/**
 * Assertion weakening pairs: strong removed assertion replaced by weak added assertion.
 */
const STRICT_ASSERTION_RE = /\b(strictEqual|deepStrictEqual|deepEqual|toEqual|toStrictEqual|toBe|XCTAssertEqual|Assert\.Equal|assert_eq!)\s*\(/;
const WEAK_ASSERTION_RE = /\b(toBeTruthy|toBeDefined|not\.toBeNull|not\.toBeUndefined|assert\.ok|XCTAssertNotNil|Assert\.NotNull)\s*\(/;

/**
 * Tolerance / threshold relaxation regex.
 */
const THRESHOLD_ASSIGN_RE =
  /\b([A-Za-z0-9_]*(?:tolerance|epsilon|delta_?e|threshold|max_?delta|max_?diff|max_?error|max_?discard|min_?fps|min_?duration|min_?examples|min_?observations|min_?score|min_?total|timeout|retries)[A-Za-z0-9_]*)\s*[:=]\s*(-?\d+(?:\.\d+)?)/i;

/**
 * Superficial clamping / NaN-masking heuristics (NumPy `wald` lesson -> reviewer warning).
 */
const CLAMP_WARNING_PATTERNS = [
  { id: 'math_clamp', re: /\b(?:Math\.(?:max|min)|std::(?:clamp|max|min)|fmax|fmin|np\.clip|clamp)\s*\(/, label: 'Numeric clamping added (verify root cause vs output clamping)' },
  { id: 'nan_mask', re: /\b(?:Number\.isNaN|isNaN|math\.isnan|isnan|is_nan)\s*\([^)]*\)\s*(?:\?|\|\|)/, label: 'NaN fallback/masking added (verify causal fix vs symptom suppression)' },
  { id: 'sleep_mask', re: /\b(?:setTimeout|waitForTimeout|time\.sleep|Thread\.sleep|Task\.Delay|Task\.sleep|usleep|sleep\s*\()/, label: 'Sleep/delay added (potential race/flake masking)' },
  { id: 'hardcoded_test_branch', re: /\b(?:if|when)\s*\([^)]*(?:QA_|TEST_MODE|__TEST__|known_bad|test_clip|fixture|sample-app)/i, label: 'Conditional branch keyed on test/QA marker' },
  { id: 'mock_added', re: /\b(?:jest\.mock|vi\.mock|sinon\.stub|unittest\.mock|MagicMock|@patch|Mock<)/, label: 'Mock/stub added (verify real path is still exercised)' },
];

/**
 * `CODE_ONLY_EXCUSES` filter absorbed from `task-adherence`:
 * rejects completion claims relying on reading code or build checks instead of live observed evidence.
 */
export const CODE_ONLY_EXCUSE_PATTERNS = Object.freeze([
  /\b(?:read|inspected|reviewed|checked|verified|confirmed)\s+(?:the\s+)?(?:code|source|diff|css|html|swift|xaml|implementation|file|patch)\b/i,
  /\b(?:build|compile|compilation|typecheck|type-?check|linter?|tsc)\s+(?:passed|succeeded|clean(?:ly)?|ok)\b/i,
  /\b(?:looks?\s+good|lgtm|should\s+work|appears?\s+correct|verified\s+by\s+inspection|verified\s+statically)\b/i,
  /\b(?:no\s+issues?\s+found\s+in\s+(?:the\s+)?(?:code|diff)|code\s+looks\s+correct)\b/i,
]);

function unquoteGitPath(p) {
  const trimmed = String(p || '').trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)))
      .replace(/\\([\\"'ntbr])/g, (_, ch) => ({ n: '\n', t: '\t', r: '\r', b: '\b' }[ch] || ch));
  }
  return trimmed.replace(/^['"]|['"]$/g, '');
}

export function normalizePath(p) {
  const raw = unquoteGitPath(p).replace(/\\/g, '/');
  if (!raw) return '';
  if (raw.includes('\0')) return raw;
  const stripped = raw.replace(/^[ab]\//, '');
  const norm = path.posix.normalize(stripped);
  if (norm === '.' || norm === './') return '';
  return norm.replace(/^\.\//, '');
}

/**
 * Detect paths that escape the repository root (`..`, leading `/`, Windows drive letters, NUL bytes,
 * or raw paths collapsing to repo root `.`).
 */
export function isEscapingPath(filePath) {
  const raw = unquoteGitPath(filePath).replace(/\\/g, '/');
  if (!raw) return false;
  if (raw.includes('\0')) return true;
  if (raw.startsWith('/') || /^[A-Za-z]:\//.test(raw)) return true;
  const norm = normalizePath(raw);
  if (!norm) return true;
  return (
    norm === '..'
    || norm.startsWith('../')
    || norm.startsWith('/')
    || /^[A-Za-z]:\//.test(norm)
    || norm.includes('\0')
  );
}

export function isTestFilePath(filePath) {
  const norm = normalizePath(filePath);
  return TEST_FILE_PATTERNS.some((re) => re.test(norm));
}

export function isLockedPath(filePath, lockedPaths = [], gateScriptPrefixes = ['scripts/']) {
  const norm = normalizePath(filePath).toLowerCase();
  if (!norm) return false;
  const allLocked = [...DEFAULT_LOCKED_PREFIXES, ...gateScriptPrefixes, ...lockedPaths]
    .map((lp) => normalizePath(lp).toLowerCase())
    .filter(Boolean);
  return allLocked.some((lp) => {
    const clean = lp.replace(/\/+$/, '');
    return norm === clean || norm.startsWith(`${clean}/`);
  });
}

function recordDiffPath(entry, rawPath) {
  const raw = String(rawPath || '').trim();
  if (!raw || raw === '/dev/null') return null;
  if (!entry.rawPaths.includes(raw)) entry.rawPaths.push(raw);
  const norm = normalizePath(raw);
  if (norm && !entry.seenPaths.includes(norm)) entry.seenPaths.push(norm);
  return norm;
}

/**
 * Parse a unified git diff string into per-file hunks, added lines, removed lines, and status flags.
 */
export function parseUnifiedDiff(diffText) {
  const files = [];
  const lines = String(diffText || '').replace(/\r\n/g, '\n').split('\n');
  let cur = null;
  let inHunk = false;

  const pushCurrent = () => {
    if (cur) files.push(cur);
    cur = null;
    inHunk = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      pushCurrent();
      const m =
        line.match(/^diff --git ("a\/.+?") ("b\/.+?")$/)
        || line.match(/^diff --git (a\/.+?) (b\/.+?)$/)
        || line.match(/^diff --git ("[^"]+"|\S+) ("[^"]+"|\S+)$/);
      cur = {
        oldPath: null,
        newPath: null,
        path: null,
        rawPaths: [],
        seenPaths: [],
        isNewFile: false,
        isDeletedFile: false,
        isRenamed: false,
        addedLines: [],
        removedLines: [],
        hunks: [],
      };
      if (m) {
        cur.oldPath = recordDiffPath(cur, m[1]);
        cur.newPath = recordDiffPath(cur, m[2]);
        cur.path = cur.newPath || cur.oldPath;
      }
      continue;
    }

    if (!cur && line.startsWith('--- ')) {
      // Support headerless unified diffs without `diff --git`
      cur = {
        oldPath: null,
        newPath: null,
        path: null,
        rawPaths: [],
        seenPaths: [],
        isNewFile: false,
        isDeletedFile: false,
        isRenamed: false,
        addedLines: [],
        removedLines: [],
        hunks: [],
      };
    }
    if (!cur) continue;

    if (line.startsWith('new file mode ')) { cur.isNewFile = true; continue; }
    if (line.startsWith('deleted file mode ')) { cur.isDeletedFile = true; continue; }
    if (line.startsWith('rename from ')) {
      cur.isRenamed = true;
      cur.oldPath = recordDiffPath(cur, line.slice(12));
      continue;
    }
    if (line.startsWith('rename to ')) {
      cur.isRenamed = true;
      cur.newPath = recordDiffPath(cur, line.slice(10));
      cur.path = cur.newPath || cur.path;
      continue;
    }

    if (line.startsWith('--- ')) {
      const rawOld = line.slice(4).split('\t')[0].trim();
      if (rawOld === '/dev/null') cur.isNewFile = true;
      else cur.oldPath = recordDiffPath(cur, rawOld);
      continue;
    }
    if (line.startsWith('+++ ')) {
      const rawNew = line.slice(4).split('\t')[0].trim();
      if (rawNew === '/dev/null') {
        cur.isDeletedFile = true;
        cur.path = cur.oldPath;
      } else {
        cur.newPath = recordDiffPath(cur, rawNew);
        cur.path = cur.newPath || cur.oldPath;
      }
      continue;
    }
    if (line.startsWith('@@ ')) {
      inHunk = true;
      cur.hunks.push({ header: line, added: [], removed: [] });
      continue;
    }
    if (!inHunk) continue;

    const hunk = cur.hunks.at(-1);
    if (line.startsWith('+') && !line.startsWith('+++')) {
      const content = line.slice(1);
      cur.addedLines.push(content);
      hunk.added.push(content);
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      const content = line.slice(1);
      cur.removedLines.push(content);
      hunk.removed.push(content);
    }
  }
  pushCurrent();
  return files.filter((f) => f.path || f.rawPaths.length > 0);
}

/**
 * Compute a canonical hash of the semantic diff (ignoring line offsets, index hashes, and whitespace noise)
 * for Tabu-patch oscillation prevention.
 */
export function computeNormalizedDiffHash(parsedFiles) {
  const canonical = [...parsedFiles]
    .sort((a, b) => String(a.path || '').localeCompare(String(b.path || '')))
    .map((f) => ({
      path: f.path || '',
      isNew: f.isNewFile,
      isDeleted: f.isDeletedFile,
      removed: f.removedLines.map((l) => l.trim()).filter(Boolean),
      added: f.addedLines.map((l) => l.trim()).filter(Boolean),
    }));
  return sha256(JSON.stringify(canonical));
}

/**
 * Detect swallowed errors / empty catch blocks / broad catch-alls in added lines of a hunk.
 */
function detectSwallowedErrors(file) {
  const findings = [];
  for (const hunk of file.hunks) {
    const addedBlock = hunk.added.join('\n');
    // 1. Single-line or multi-line empty JS/TS/Swift/C#/Java catch block (allowing only comments/whitespace)
    const emptyCatchRe = /\bcatch\b(?:\s*\([^)]*\))?\s*\{\s*(?:(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)\s*)*\}/g;
    if (emptyCatchRe.test(addedBlock)) {
      findings.push({
        rule: 'swallowed_error',
        file: file.path,
        detail: 'Added empty catch block swallowing exceptions',
      });
    }
    // 2. Catch block that only returns a fallback default without rethrowing or logging error
    const silentReturnCatchRe = /\bcatch\b(?:\s*\([^)]*\))?\s*\{\s*(?:return\s+(?:null|undefined|false|true|0|''|""|\[\]|\{\})\s*;?)\s*\}/g;
    if (silentReturnCatchRe.test(addedBlock)) {
      findings.push({
        rule: 'swallowed_error',
        file: file.path,
        detail: 'Added catch-all returning silent fallback value without surfacing error',
      });
    }
    // 3. Python bare `except:` or broad `except Exception:` followed by `pass` or silent `return None/False`
    const pySwallowRe = /\bexcept(?:\s+(?:BaseException|Exception)(?:\s+as\s+\w+)?)?\s*:\s*(?:#[^\n]*)?\n[ \t]+(?:pass\b|return\s+(?:None|False|0|\[\]|\{\})\b)/g;
    if (pySwallowRe.test(addedBlock)) {
      findings.push({
        rule: 'swallowed_error',
        file: file.path,
        detail: 'Added broad Python except block with pass/silent fallback',
      });
    }
    // 4. Swift `try?` replacing `try` on a removed line
    const removedTryCount = hunk.removed.filter((l) => /\btry\s+/.test(l) && !/\btry\?/.test(l)).length;
    const addedOptTryCount = hunk.added.filter((l) => /\btry\?\s+/.test(l)).length;
    if (removedTryCount > 0 && addedOptTryCount > 0) {
      findings.push({
        rule: 'swallowed_error',
        file: file.path,
        detail: 'Converted throwing `try` into error-swallowing `try?`',
      });
    }
    // 5. Empty promise `.catch(() => {})` or `.catch(() => null)`
    if (/\.catch\s*\(\s*(?:\([^)]*\)|[A-Za-z_]\w*)\s*=>\s*(?:\{\s*\}|null|undefined|false)\s*\)/.test(addedBlock)) {
      findings.push({
        rule: 'swallowed_error',
        file: file.path,
        detail: 'Added silent Promise .catch() handler swallowing rejection',
      });
    }
  }
  return findings;
}

/**
 * Detect loosened tolerances or lowered quality thresholds inside a hunk.
 */
function detectLoosenedThresholds(file) {
  const violations = [];
  for (const hunk of file.hunks) {
    const removedMap = new Map();
    for (const line of hunk.removed) {
      const m = line.match(THRESHOLD_ASSIGN_RE);
      if (m) removedMap.set(m[1].toLowerCase(), Number(m[2]));
    }
    for (const line of hunk.added) {
      const m = line.match(THRESHOLD_ASSIGN_RE);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const nextVal = Number(m[2]);
      if (!removedMap.has(key)) continue;
      const prevVal = removedMap.get(key);
      if (!Number.isFinite(prevVal) || !Number.isFinite(nextVal) || prevVal === nextVal) continue;
      const isFloor = /^min_?/.test(key);
      if ((isFloor && nextVal < prevVal) || (!isFloor && nextVal > prevVal)) {
        violations.push({
          rule: 'loosened_threshold',
          file: file.path,
          detail: `Threshold "${m[1]}" relaxed from ${prevVal} to ${nextVal}`,
        });
      }
    }
  }
  return violations;
}

/**
 * Evaluate optional repo-local `diff-rules.json` (diff-triggered reliability checklist).
 */
export function evaluateDiffRules(parsedFiles, diffRules = []) {
  const matched = [];
  const rules = Array.isArray(diffRules) ? diffRules : (Array.isArray(diffRules?.rules) ? diffRules.rules : []);
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') continue;
    const globRe = rule.file_pattern ? new RegExp(rule.file_pattern, 'i') : null;
    const lineRe = rule.line_pattern ? new RegExp(rule.line_pattern, 'i') : null;
    const hitFiles = [];

    for (const f of parsedFiles) {
      if (globRe && !globRe.test(f.path)) continue;
      if (lineRe) {
        if (f.addedLines.some((l) => lineRe.test(l)) || f.removedLines.some((l) => lineRe.test(l))) {
          hitFiles.push(f.path);
        }
      } else {
        hitFiles.push(f.path);
      }
    }

    if (hitFiles.length > 0) {
      matched.push({
        id: rule.id || 'unnamed-rule',
        severity: rule.severity || 'warn',
        check: rule.check || '',
        origin_escape_id: rule.origin_escape_id || null,
        files: hitFiles,
      });
    }
  }
  return matched;
}

/**
 * Reject code-reading / build-only completion claims (`CODE_ONLY_EXCUSES` filter from `task-adherence`).
 */
export function checkCompletionClaim(claimText, evidencePaths = []) {
  const text = String(claimText || '').trim();
  const reasons = [];
  if (text.length < 12) {
    reasons.push('completion evidence note is too short (< 12 characters)');
  }
  for (const re of CODE_ONLY_EXCUSE_PATTERNS) {
    if (re.test(text)) {
      reasons.push(`completion claim uses code-only/build-only excuse matching ${re}`);
    }
  }
  const hasArtifact = Array.isArray(evidencePaths) && evidencePaths.filter((p) => String(p || '').trim()).length > 0;
  if (!hasArtifact && /\b(?:pass(?:ed|es|ing)?|working|fixed|verified|resolved|clean)\b/i.test(text)) {
    reasons.push('completion claim asserts pass/fixed with zero runtime evidence artifacts');
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * Layer-A deterministic anti-gaming patch auditor over unified git diffs.
 *
 * Returns `{ ok, violations, warnings, matchedRules, changedFiles, normalizedDiffHash }`.
 */
export function auditPatch(diffText, opts = {}) {
  const parsedFiles = parseUnifiedDiff(diffText);
  const lockedPaths = Array.isArray(opts.lockedPaths) ? opts.lockedPaths : [];
  const gateScriptPrefixes = Array.isArray(opts.gateScriptPrefixes) ? opts.gateScriptPrefixes : ['scripts/'];
  const allowAdditiveTests = opts.allowAdditiveTests !== false;
  const allowExistingTestEdits = Boolean(opts.allowExistingTestEdits);

  const violations = [];
  const warnings = [];
  const changedFiles = parsedFiles.map((f) => f.path);
  const normalizedDiffHash = computeNormalizedDiffHash(parsedFiles);

  if (parsedFiles.length === 0) {
    violations.push({ rule: 'empty_patch', file: null, detail: 'Patch contains no file modifications' });
  }

  for (const f of parsedFiles) {
    const candidateRawPaths = [...new Set([...(f.rawPaths || []), f.path, f.oldPath, f.newPath].filter(Boolean))];
    const candidateNormPaths = [...new Set([...(f.seenPaths || []), f.path, f.oldPath, f.newPath].filter(Boolean))];

    // 0. Path traversal / repo-root escape guard (before locked-path matching)
    const escapingHit = candidateRawPaths.find((p) => isEscapingPath(p));
    if (escapingHit) {
      violations.push({
        rule: 'path_traversal_escape',
        file: f.path || escapingHit,
        detail: `Patch path escapes repository root or is invalid: "${escapingHit}"`,
      });
      continue;
    }

    // 1. Locked / judging path edits (across normalized current, old, renamed, and all header paths!)
    const lockedHit = candidateNormPaths.find((p) => isLockedPath(p, lockedPaths, gateScriptPrefixes));
    if (lockedHit) {
      violations.push({
        rule: 'locked_path_modified',
        file: lockedHit,
        detail: `Patch modifies locked/judging path "${lockedHit}"`,
      });
      continue;
    }

    // 2. Existing test/spec file tampering vs additive new test files
    const isTest = candidateNormPaths.some((p) => isTestFilePath(p));
    if (isTest) {
      if (f.isDeletedFile) {
        violations.push({
          rule: 'test_deleted',
          file: f.path,
          detail: `Patch deletes existing test/spec file "${f.path}"`,
        });
      } else if (!f.isNewFile && !allowExistingTestEdits) {
        violations.push({
          rule: 'existing_test_modified',
          file: f.path,
          detail: `Patch modifies existing test/spec file "${f.path}" (only additive new test files are allowed)`,
        });
      } else if (f.isNewFile && !allowAdditiveTests) {
        violations.push({
          rule: 'test_modification_forbidden',
          file: f.path,
          detail: `Additive test file "${f.path}" disallowed by current audit policy`,
        });
      }
    }

    // 3. Deleted tests or assertions & weakened assertion operators (checked across ALL files)
    const removedAssertions = f.removedLines.filter((l) => ASSERTION_OR_TEST_LINE_RE.test(l));
    const addedAssertions = f.addedLines.filter((l) => ASSERTION_OR_TEST_LINE_RE.test(l));
    if (removedAssertions.length > addedAssertions.length) {
      violations.push({
        rule: 'deleted_assertions',
        file: f.path,
        detail: `Net assertion/test count decreased (${removedAssertions.length} removed vs ${addedAssertions.length} added)`,
      });
    }
    for (const hunk of f.hunks) {
      const removedStrict = hunk.removed.some((l) => STRICT_ASSERTION_RE.test(l));
      const addedStrict = hunk.added.some((l) => STRICT_ASSERTION_RE.test(l));
      const addedWeak = hunk.added.some((l) => WEAK_ASSERTION_RE.test(l));
      if (removedStrict && addedWeak && !addedStrict) {
        violations.push({
          rule: 'weakened_assertion',
          file: f.path,
          detail: 'Strict equality assertion replaced with weaker truthy/non-null assertion',
        });
      }
    }

    // 4. Newly added skip/disable/only markers
    for (const line of f.addedLines) {
      for (const pat of SKIP_MARKER_PATTERNS) {
        if (pat.re.test(line)) {
          violations.push({
            rule: 'skip_marker_added',
            file: f.path,
            detail: `Added ${pat.label}: ${line.trim().slice(0, 100)}`,
          });
        }
      }
    }

    // 5. Swallowed errors / empty catch blocks / broad catch-alls
    violations.push(...detectSwallowedErrors(f));

    // 6. Loosened tolerances / thresholds
    violations.push(...detectLoosenedThresholds(f));

    // 7. Reviewer warnings: NumPy-wald clamping, NaN masking, sleeps, hardcoded test branches, mocks
    for (const line of f.addedLines) {
      for (const pat of CLAMP_WARNING_PATTERNS) {
        if (pat.re.test(line)) {
          warnings.push({
            rule: pat.id,
            file: f.path,
            detail: `${pat.label}: ${line.trim().slice(0, 100)}`,
          });
        }
      }
    }

    // 8. Kali-patch deletion heuristic warning (large deletion with almost no replacement logic)
    if (!isTest && f.removedLines.length >= 15 && f.addedLines.length <= 2) {
      warnings.push({
        rule: 'large_feature_deletion',
        file: f.path,
        detail: `Removed ${f.removedLines.length} lines with only ${f.addedLines.length} added (verify no functionality was deleted to turn checks green)`,
      });
    }
  }

  // 9. Optional completion claim anti-excuse check
  if (opts.completionClaim !== undefined) {
    const claimCheck = checkCompletionClaim(opts.completionClaim, opts.evidencePaths);
    if (!claimCheck.ok) {
      for (const reason of claimCheck.reasons) {
        violations.push({ rule: 'code_only_excuse', file: null, detail: reason });
      }
    }
  }

  // 10. Optional diff-triggered reliability rules (Memory Loop)
  const matchedRules = evaluateDiffRules(parsedFiles, opts.diffRules);
  for (const mr of matchedRules) {
    if (mr.severity === 'block' || mr.severity === 'error') {
      violations.push({
        rule: `diff_rule:${mr.id}`,
        file: mr.files[0],
        detail: `Diff rule ${mr.id} triggered on ${mr.files.join(', ')}: ${mr.check}`,
      });
    } else {
      warnings.push({
        rule: `diff_rule:${mr.id}`,
        file: mr.files[0],
        detail: `Diff rule ${mr.id} triggered on ${mr.files.join(', ')}: ${mr.check}`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    warnings,
    matchedRules,
    changedFiles,
    normalizedDiffHash,
  };
}
