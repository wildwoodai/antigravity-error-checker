#!/usr/bin/env node
/**
 * "Lock & Learn" Systemic Closure Generator for Error Checker & Optimizer.
 *
 * Reads verified fixes from Error Checker `ledger.jsonl` (`--run`) and/or
 * verified wins & dead ends from Optimizer `win_docs.json` + `LESSONS.md`
 * (`--campaign-dir`), cross-checks existing `.qa/master-qa-loop/diff-rules.json`,
 * and emits a structured Closure Package:
 *   - `suggestedDiffRules` (deduplicated candidate diff-rules.json entries)
 *   - `regressionTestAudit` (flags any fix/win lacking a locked regression test)
 *   - `agentsMdSnippet` (concise Markdown rules for AGENTS.md / `/learn`)
 *
 * Strictly read-only unless `--write-rules` is explicitly passed.
 * Zero external npm dependencies — Node 24 built-ins only.
 *
 * Usage:
 *   node scripts/lock-and-learn.mjs --project <dir> [--run <roundDir>] [--campaign-dir <dir>] [--write-rules] [--json]
 *   node scripts/lock-and-learn.mjs --self-test [--json]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { withFileLock } from './gate/ledger.mjs';
import { QA_DIR } from './gate/project.mjs';

const SELF_REALPATH = fs.realpathSync(fileURLToPath(import.meta.url));

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFile = (p) => {
  try { return fs.existsSync(p) && fs.statSync(p).isFile(); }
  catch { return false; }
};
const isDir = (p) => {
  try { return fs.existsSync(p) && fs.statSync(p).isDirectory(); }
  catch { return false; }
};

const TEST_FILE_PATTERNS = [
  /(^|\/)(tests?|__tests__|specs?|e2e|integration)\//i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /(^|\/)test_[^/]+\.py$/i,
  /_test\.(py|go|rs)$/i,
  /Tests?\.(swift|cs|kt|java)$/i,
  /\.(tla|cfg)$/i,
];

export function isRegressionTestFile(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return false;
  return TEST_FILE_PATTERNS.some((re) => re.test(norm));
}

function escapeRegexLiteral(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function slugId(str) {
  return String(str || 'rule')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 44) || 'rule';
}

function readJsonSafe(filePath, fallback = null) {
  if (!isFile(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function readJsonlSafe(filePath) {
  if (!isFile(filePath)) return [];
  const entries = [];
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (isObject(parsed)) entries.push(parsed);
    } catch {
      // tolerate partial/non-JSON lines
    }
  }
  return entries;
}

function normalizeFileList(val) {
  if (!val) return [];
  if (typeof val === 'string') {
    return val.split(',').map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean);
  }
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === 'string' ? item : item?.path || item?.file || ''))
      .map((s) => String(s).trim().replace(/\\/g, '/'))
      .filter(Boolean);
  }
  return [];
}

function inferFilePattern(files) {
  const nonTests = files.filter((f) => !isRegressionTestFile(f));
  const pool = nonTests.length > 0 ? nonTests : files;
  if (pool.length === 0) return '.*';
  const basenames = [...new Set(pool.map((f) => path.posix.basename(f)).filter(Boolean))].slice(0, 5);
  if (basenames.length === 0) return '.*';
  if (basenames.length === 1) return `${escapeRegexLiteral(basenames[0])}$`;
  return `(${basenames.map(escapeRegexLiteral).join('|')})$`;
}

function inferLinePattern(text) {
  const raw = String(text || '');
  // Extract code-like identifiers in backticks (e.g. `optCampaignMatchesProject`, `startsWith`)
  const backticks = [...raw.matchAll(/`([A-Za-z_][A-Za-z0-9_.-]{2,40})`/g)]
    .map((m) => m[1])
    .filter((tok) => !/^(true|false|null|json|pass|fail|working)$/i.test(tok));
  const unique = [...new Set(backticks)].slice(0, 4);
  if (unique.length === 0) return null;
  return `(${unique.map(escapeRegexLiteral).join('|')})`;
}

// ---------------------------------------------------------------------------
// Error Checker Run / Ledger Extraction
// ---------------------------------------------------------------------------

const VERIFIED_FIX_STATUSES = new Set([
  'verified', 'passed', 'pass', 'fixed', 'landed', 'applied', 'resolved', 'clean', 'merged', 'working',
]);

function collectRunLedgers(runDir) {
  const abs = path.resolve(runDir);
  if (isFile(path.join(abs, 'ledger.jsonl'))) {
    return [abs];
  }
  if (!isDir(abs)) return [];
  const dirs = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const child = path.join(abs, entry.name);
    if (isFile(path.join(child, 'ledger.jsonl'))) dirs.push(child);
  }
  dirs.sort();
  return dirs;
}

function extractErrorCheckerRecords(runDir) {
  const roundDirs = collectRunLedgers(runDir);
  if (roundDirs.length === 0) {
    return { fixedCauses: [], parkedCauses: [], roundsRead: 0 };
  }

  const causesById = new Map();
  const parkedCauses = [];

  const ensureCause = (causeId) => {
    const key = String(causeId || '').trim();
    if (!key) return null;
    if (!causesById.has(key)) {
      causesById.set(key, {
        id: key,
        title: key,
        summary: '',
        files_changed: new Set(),
        checks: new Set(),
        verified: false,
        statuses: new Set(),
      });
    }
    return causesById.get(key);
  };

  for (const rDir of roundDirs) {
    // Read issues.json if present to enrich human-readable titles
    const issuesDoc = readJsonSafe(path.join(rDir, 'issues.json'), null);
    const issueList = Array.isArray(issuesDoc) ? issuesDoc : (Array.isArray(issuesDoc?.issues) ? issuesDoc.issues : []);
    for (const iss of issueList) {
      if (!isObject(iss) || !iss.cause) continue;
      const c = ensureCause(iss.cause);
      if (iss.title && c.title === c.id) c.title = String(iss.title);
    }

    const entries = readJsonlSafe(path.join(rDir, 'ledger.jsonl'));
    for (const entry of entries) {
      const type = entry.type;
      const data = isObject(entry.data) ? entry.data : {};

      if (type === 'triage' && data.cause) {
        const c = ensureCause(data.cause);
        if (data.title) c.title = String(data.title);
        if (data.summary || data.note) c.summary = c.summary || String(data.summary || data.note);
        for (const f of normalizeFileList(data.files || data.files_changed)) c.files_changed.add(f);
      } else if (type === 'fix-plan' && data.cause) {
        const c = ensureCause(data.cause);
        if (data.title && c.title === c.id) c.title = String(data.title);
        if (data.summary || data.hypothesis) c.summary = c.summary || String(data.summary || data.hypothesis);
        for (const f of normalizeFileList(data.files || data.target_files || data.files_changed)) {
          c.files_changed.add(f);
        }
      } else if (type === 'fix-attempt' && data.cause) {
        const c = ensureCause(data.cause);
        const status = String(data.status || '').toLowerCase();
        if (status) c.statuses.add(status);
        if (VERIFIED_FIX_STATUSES.has(status) || data.verified === true) {
          c.verified = true;
        }
        if (data.title && c.title === c.id) c.title = String(data.title);
        if (data.summary || data.description || data.notes) {
          c.summary = String(data.summary || data.description || data.notes);
        }
        for (const f of normalizeFileList(
          data.files_changed || data.changed_files || data.files || data.touched_files,
        )) {
          c.files_changed.add(f);
        }
        if (data.check_id) c.checks.add(String(data.check_id));
      } else if (type === 'f2p-proof' && data.cause) {
        const c = ensureCause(data.cause);
        if (data.check_id) c.checks.add(String(data.check_id));
        if (data.notes && !c.summary) c.summary = String(data.notes);
        const postVerdict = String(data.post_fix_verdict || '').toLowerCase();
        if (['working', 'passed', 'conforms', 'pass'].includes(postVerdict)) {
          c.verified = true;
        }
        for (const f of normalizeFileList(data.files_changed || data.files)) {
          c.files_changed.add(f);
        }
      } else if (type === 'fix-parked' && data.cause) {
        parkedCauses.push({
          cause: String(data.cause),
          reason_code: String(data.reason_code || 'parked'),
          notes: String(data.notes || data.reason || ''),
        });
      }
    }
  }

  const fixedCauses = [...causesById.values()]
    .filter((c) => c.verified || c.files_changed.size > 0)
    .map((c) => ({
      id: c.id,
      title: c.title,
      summary: c.summary,
      files_changed: [...c.files_changed].sort(),
      checks: [...c.checks].sort(),
      verified: c.verified,
    }));

  return { fixedCauses, parkedCauses, roundsRead: roundDirs.length };
}

// ---------------------------------------------------------------------------
// Optimizer Campaign Extraction (`win_docs.json` + `LESSONS.md`)
// ---------------------------------------------------------------------------

function parseLessonsMd(lessonsPath) {
  if (!isFile(lessonsPath)) return { lessons: [], deadEnds: [] };
  const text = fs.readFileSync(lessonsPath, 'utf8');
  const lines = text.split(/\r?\n/);
  const lessons = [];
  const deadEnds = [];
  let currentHeading = '';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const hMatch = line.match(/^#{1,4}\s+(.+)$/);
    if (hMatch) {
      currentHeading = hMatch[1].trim();
      continue;
    }
    const bulletMatch = line.match(/^[-*+]\s+(.+)$/) || line.match(/^\d+\.\s+(.+)$/);
    if (!bulletMatch) continue;
    const item = bulletMatch[1].trim();
    if (!item || item.length < 8) continue;

    const isDeadEnd =
      /\b(?:dead[- ]?end|falsified|discard(?:ed)?|do not|don't|avoid|regressed|reverted|failed|worse|never)\b/i.test(
        `${currentHeading} ${item}`,
      );
    const entry = { section: currentHeading || 'Lessons', text: item };
    if (isDeadEnd) deadEnds.push(entry);
    else lessons.push(entry);
  }
  return { lessons, deadEnds };
}

function extractOptimizerRecords(campaignDir) {
  const abs = path.resolve(campaignDir);
  if (!isDir(abs)) {
    return { wins: [], lessons: [], deadEnds: [], found: false };
  }
  const winDocsRaw = readJsonSafe(path.join(abs, 'win_docs.json'), []);
  const winList = Array.isArray(winDocsRaw)
    ? winDocsRaw
    : (Array.isArray(winDocsRaw?.wins) ? winDocsRaw.wins : []);

  const wins = winList
    .filter((w) => isObject(w))
    .map((w, idx) => ({
      id: String(w.target_id || w.snapshot_hash || `win-${idx + 1}`),
      snapshot_hash: w.snapshot_hash ? String(w.snapshot_hash) : null,
      title: String(w.title || w.target_id || `Optimization #${idx + 1}`),
      what_changed: String(w.what_changed || ''),
      why_it_worked: String(w.why_it_worked || ''),
      before_value: w.before_value ?? null,
      after_value: w.after_value ?? null,
      unit: String(w.unit || ''),
      files_changed: normalizeFileList(w.files_changed),
      repaired_regression: Boolean(w.repaired_regression),
    }));

  const { lessons, deadEnds } = parseLessonsMd(path.join(abs, 'LESSONS.md'));
  return { wins, lessons, deadEnds, found: true };
}

// ---------------------------------------------------------------------------
// Existing Diff Rules Loading & Deduplication
// ---------------------------------------------------------------------------

function loadExistingDiffRules(projectDir) {
  const diffRulesPath = path.join(projectDir, QA_DIR, 'diff-rules.json');
  const doc = readJsonSafe(diffRulesPath, null);
  const rules = Array.isArray(doc)
    ? doc
    : (Array.isArray(doc?.rules) ? doc.rules : []);
  return {
    diffRulesPath,
    exists: isFile(diffRulesPath),
    doc: isObject(doc) && Array.isArray(doc.rules) ? doc : { schema_version: 1, rules },
    rules: rules.filter((r) => isObject(r)),
  };
}

function ruleSignature(rule) {
  const fp = String(rule.file_pattern || '.*').trim().toLowerCase();
  const lp = String(rule.line_pattern || '').trim().toLowerCase();
  return `${fp}||${lp}`;
}

function normalizeCheckText(str) {
  return String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function isDuplicateRule(candidate, existingRules) {
  const candId = String(candidate.id || '').toLowerCase();
  const candCause = String(candidate.origin_cause || '').toLowerCase();
  const candSig = ruleSignature(candidate);
  const candCheck = normalizeCheckText(candidate.check);

  for (const ex of existingRules) {
    if (ex.id && String(ex.id).toLowerCase() === candId) return true;
    if (candCause && ex.origin_cause && String(ex.origin_cause).toLowerCase() === candCause) return true;
    if (candCause && ex.origin_escape_id && String(ex.origin_escape_id).toLowerCase() === candCause) return true;
    if (candSig !== '.*||' && ruleSignature(ex) === candSig) return true;
    if (candCheck && normalizeCheckText(ex.check) === candCheck) return true;
  }
  return false;
}

function writeDiffRulesAtomic(diffRulesPath, rulesToAdd) {
  fs.mkdirSync(path.dirname(diffRulesPath), { recursive: true });
  return withFileLock(`${diffRulesPath}.lock`, () => {
    let doc = { schema_version: 1, rules: [] };
    if (isFile(diffRulesPath)) {
      const parsed = JSON.parse(fs.readFileSync(diffRulesPath, 'utf8'));
      if (isObject(parsed) && Array.isArray(parsed.rules)) doc = parsed;
      else if (Array.isArray(parsed)) doc = { schema_version: 1, rules: parsed };
    }
    const merged = [...doc.rules];
    let added = 0;
    for (const rule of rulesToAdd) {
      if (!isDuplicateRule(rule, merged)) {
        merged.push(rule);
        added++;
      }
    }
    const tmp = `${diffRulesPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...doc, schema_version: doc.schema_version || 1, rules: merged }, null, 2) + '\n', {
      encoding: 'utf8',
      flag: 'wx',
    });
    fs.renameSync(tmp, diffRulesPath);
    return { diffRulesPath, added, totalRules: merged.length };
  });
}

// ---------------------------------------------------------------------------
// Closure Package Builder
// ---------------------------------------------------------------------------

/**
 * Build the "Lock & Learn" Closure Package for Error Checker and/or Optimizer.
 */
export function buildLockAndLearn({
  projectDir,
  runDir = null,
  campaignDir = null,
  writeRules = false,
} = {}) {
  if (!projectDir || typeof projectDir !== 'string') {
    throw new Error('buildLockAndLearn requires projectDir');
  }
  const absProject = path.resolve(projectDir);
  if (!isDir(absProject)) {
    throw new Error(`project directory not found: ${projectDir}`);
  }

  const existing = loadExistingDiffRules(absProject);
  const ecData = runDir ? extractErrorCheckerRecords(runDir) : { fixedCauses: [], parkedCauses: [], roundsRead: 0 };
  const optData = campaignDir ? extractOptimizerRecords(campaignDir) : { wins: [], lessons: [], deadEnds: [], found: false };

  const rawCandidates = [];
  const auditItems = [];

  // 1. Error Checker fixed causes
  for (const cause of ecData.fixedCauses) {
    const testFiles = cause.files_changed.filter((f) => isRegressionTestFile(f));
    const hasRegressionTest = testFiles.length > 0;
    auditItems.push({
      source: 'error-checker',
      id: cause.id,
      title: cause.title,
      files_changed: cause.files_changed,
      test_files: testFiles,
      has_regression_test: hasRegressionTest,
      recommendation: hasRegressionTest
        ? `Locked by ${testFiles.length} test file(s): ${testFiles.join(', ')}`
        : `Add a permanent automated regression test (*.test.*, *.spec.*, test_*.py, or *Tests.swift) covering cause "${cause.id}" so this bug class cannot recur.`,
    });

    const checkText = cause.summary
      ? `Prevent recurrence of ${cause.id} (${cause.title}): ${cause.summary}`
      : `Prevent recurrence of ${cause.id} (${cause.title}) — verify regression test and live check pass.`;

    rawCandidates.push({
      id: `DR-LL-EC-${slugId(cause.id)}`,
      file_pattern: inferFilePattern(cause.files_changed),
      line_pattern: inferLinePattern(`${cause.title} ${cause.summary}`),
      severity: 'warn',
      check: checkText,
      origin_escape_id: null,
      origin_cause: cause.id,
      source: 'error-checker',
      last_hit_date: null,
    });
  }

  // 2. Optimizer verified wins
  for (const win of optData.wins) {
    const testFiles = win.files_changed.filter((f) => isRegressionTestFile(f));
    const hasRegressionTest = testFiles.length > 0;
    const metricNote =
      win.before_value !== null && win.after_value !== null
        ? ` (${win.before_value} -> ${win.after_value}${win.unit ? ` ${win.unit}` : ''})`
        : '';

    auditItems.push({
      source: 'optimizer',
      id: win.id,
      title: win.title,
      files_changed: win.files_changed,
      test_files: testFiles,
      has_regression_test: hasRegressionTest,
      recommendation: hasRegressionTest
        ? `Locked by ${testFiles.length} test/benchmark file(s): ${testFiles.join(', ')}`
        : `Add a regression/benchmark guard test covering optimization "${win.id}"${metricNote} so future edits do not undo the gain.`,
    });

    const checkText = `Preserve verified optimization "${win.title}"${metricNote}: ${win.why_it_worked || win.what_changed || 'verify performance & parity benchmark remains green.'}`;
    rawCandidates.push({
      id: `DR-LL-OPT-${slugId(win.id)}`,
      file_pattern: inferFilePattern(win.files_changed),
      line_pattern: inferLinePattern(`${win.title} ${win.what_changed} ${win.why_it_worked}`),
      severity: 'warn',
      check: checkText,
      origin_escape_id: null,
      origin_cause: win.id,
      source: 'optimizer',
      last_hit_date: null,
    });
  }

  // 3. Deduplicate suggested diff rules against existing rules & each other
  const suggestedDiffRules = [];
  const skippedDuplicates = [];
  for (const cand of rawCandidates) {
    if (isDuplicateRule(cand, existing.rules) || isDuplicateRule(cand, suggestedDiffRules)) {
      skippedDuplicates.push({ id: cand.id, origin_cause: cand.origin_cause, reason: 'already covered by existing diff rule' });
    } else {
      suggestedDiffRules.push(cand);
    }
  }

  // 4. Regression test audit summary
  const lockedCount = auditItems.filter((a) => a.has_regression_test).length;
  const missingCount = auditItems.length - lockedCount;
  const regressionTestAudit = {
    total_fixes: auditItems.length,
    locked_with_tests: lockedCount,
    missing_regression_tests: missingCount,
    all_locked: missingCount === 0,
    items: auditItems,
  };

  // 5. Concise ready-to-paste `AGENTS.md` / `/learn` snippet
  const snippetLines = ['## Learned Guardrails (Lock & Learn)', ''];
  let bulletCount = 0;

  for (const cause of ecData.fixedCauses) {
    const filesHint = cause.files_changed.length ? ` (${cause.files_changed.slice(0, 3).join(', ')})` : '';
    const detail = cause.summary ? ` — ${cause.summary}` : '';
    snippetLines.push(`- **Do not reintroduce \`${cause.id}\` (${cause.title})${filesHint}:**${detail || ' keep verified root-cause fix and check intact.'}`);
    bulletCount++;
  }

  for (const win of optData.wins) {
    const metricNote =
      win.before_value !== null && win.after_value !== null
        ? ` (${win.before_value} → ${win.after_value}${win.unit ? ` ${win.unit}` : ''})`
        : '';
    const why = win.why_it_worked || win.what_changed || 'keep verified optimization intact';
    snippetLines.push(`- **Preserve optimization \`${win.id}\` — ${win.title}${metricNote}:** ${why}.`);
    bulletCount++;
  }

  for (const de of optData.deadEnds) {
    snippetLines.push(`- **Avoid dead end (${de.section}):** ${de.text}`);
    bulletCount++;
  }

  for (const parked of ecData.parkedCauses) {
    snippetLines.push(`- **Parked / owner-gated cause \`${parked.cause}\` (${parked.reason_code}):** ${parked.notes || 'do not retry same approach without owner direction.'}`);
    bulletCount++;
  }

  for (const lesson of optData.lessons.slice(0, 6)) {
    snippetLines.push(`- **Optimizer lesson (${lesson.section}):** ${lesson.text}`);
    bulletCount++;
  }

  if (missingCount > 0) {
    const missingIds = auditItems.filter((a) => !a.has_regression_test).map((a) => `\`${a.id}\``).join(', ');
    snippetLines.push(`- **Lock missing regression tests:** Add permanent automated tests for ${missingIds} before shipping.`);
    bulletCount++;
  }

  if (bulletCount === 0) {
    snippetLines.push('- No new verified fixes, wins, or dead ends were found in the supplied run/campaign paths.');
  }

  const agentsMdSnippet = snippetLines.join('\n') + '\n';

  // 6. Optional explicit write to `.qa/master-qa-loop/diff-rules.json`
  let writeResult = null;
  if (writeRules && suggestedDiffRules.length > 0) {
    writeResult = writeDiffRulesAtomic(existing.diffRulesPath, suggestedDiffRules);
  }

  return {
    ok: true,
    project: absProject,
    inputs: {
      run_dir: runDir ? path.resolve(runDir) : null,
      rounds_read: ecData.roundsRead,
      campaign_dir: campaignDir ? path.resolve(campaignDir) : null,
      existing_diff_rules_path: existing.diffRulesPath,
      existing_rule_count: existing.rules.length,
    },
    suggestedDiffRules,
    skippedDuplicates,
    regressionTestAudit,
    agentsMdSnippet,
    written: writeResult
      ? { path: writeResult.diffRulesPath, rules_added: writeResult.added, total_rules: writeResult.totalRules }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Self-Test
// ---------------------------------------------------------------------------

export function runSelfTest() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-lock-learn-'));
  const assertions = [];
  const assert = (cond, label) => {
    assertions.push({ label, ok: Boolean(cond) });
    if (!cond) throw new Error(`Self-test assertion failed: ${label}`);
  };

  try {
    const projDir = path.join(tmpDir, 'demo-proj');
    const qaDir = path.join(projDir, QA_DIR);
    const runDir = path.join(qaDir, 'runs', 'round-1');
    const campDir = path.join(projDir, '.duodiscover', 'camp-1');
    fs.mkdirSync(runDir, { recursive: true });
    fs.mkdirSync(campDir, { recursive: true });

    // Existing diff-rules.json with 1 rule covering cause-dup
    const diffRulesPath = path.join(qaDir, 'diff-rules.json');
    const initialRulesDoc = {
      schema_version: 1,
      rules: [
        {
          id: 'DR-LL-EC-cause-dup',
          file_pattern: 'existing\\.mjs$',
          line_pattern: null,
          severity: 'warn',
          check: 'Existing guard for cause-dup',
          origin_escape_id: null,
          origin_cause: 'cause-dup',
          last_hit_date: null,
        },
      ],
    };
    fs.writeFileSync(diffRulesPath, JSON.stringify(initialRulesDoc, null, 2) + '\n', 'utf8');
    const beforeRulesRaw = fs.readFileSync(diffRulesPath, 'utf8');

    // Mock Error Checker ledger with 3 fixed causes:
    //  - cause-dup (duplicate of existing rule, has test)
    //  - cause-iso (new rule, HAS regression test `suite-state.test.mjs`)
    //  - cause-race (new rule, MISSING regression test!)
    const ledgerLines = [
      { seq: 1, type: 'triage', data: { cause: 'cause-dup', title: 'Duplicate bug' } },
      { seq: 2, type: 'fix-attempt', data: { cause: 'cause-dup', attempt: 1, status: 'verified', files_changed: ['src/existing.mjs', 'tests/existing.test.mjs'] } },
      { seq: 3, type: 'triage', data: { cause: 'cause-iso', title: 'Cross-project leak in `optCampaignMatchesProject`' } },
      { seq: 4, type: 'fix-attempt', data: { cause: 'cause-iso', attempt: 1, status: 'verified', summary: 'Enforced canonical `isInsideRoot` check', files_changed: ['src/suite-state.mjs', 'src/suite-state.test.mjs'] } },
      { seq: 5, type: 'triage', data: { cause: 'cause-race', title: 'Double-click submit race' } },
      { seq: 6, type: 'fix-attempt', data: { cause: 'cause-race', attempt: 1, status: 'verified', summary: 'Guarded submit with in-flight lock', files_changed: ['src/client.ts'] } },
    ];
    fs.writeFileSync(
      path.join(runDir, 'ledger.jsonl'),
      ledgerLines.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8',
    );

    // Mock Optimizer win_docs.json + LESSONS.md
    fs.writeFileSync(
      path.join(campDir, 'win_docs.json'),
      JSON.stringify([
        {
          target_id: 'cache-lookup',
          snapshot_hash: 'abc123',
          title: 'Memoize canonical path cache',
          what_changed: 'Added bounded LRU cache around `canonicalPath`',
          why_it_worked: 'Eliminated repeated realpath syscalls on hot poll loop',
          before_value: 42.5,
          after_value: 8.1,
          unit: 'ms',
          files_changed: ['src/paths.py', 'tests/test_paths.py'],
        },
      ], null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(campDir, 'LESSONS.md'),
      [
        '# Campaign Lessons',
        '## Dead Ends',
        '- Disabling fsync increased corruption risk without measurable p95 speedup; do not repeat.',
        '## Verified Insights',
        '- Batching metadata reads reduced IPC overhead by 3x.',
      ].join('\n') + '\n',
      'utf8',
    );

    // 1. Read-only mode must NOT modify diff-rules.json
    const pkg = buildLockAndLearn({ projectDir: projDir, runDir, campaignDir: campDir, writeRules: false });
    assert(pkg.ok === true, 'buildLockAndLearn ok === true');
    assert(fs.readFileSync(diffRulesPath, 'utf8') === beforeRulesRaw, 'read-only mode left diff-rules.json untouched');
    assert(pkg.written === null, 'read-only mode written === null');

    // 2. Deduplication check: cause-dup skipped, 3 new rules suggested (cause-iso, cause-race, cache-lookup)
    assert(pkg.skippedDuplicates.length === 1, `skipped 1 duplicate rule (got ${pkg.skippedDuplicates.length})`);
    assert(pkg.suggestedDiffRules.length === 3, `suggested 3 new diff rules (got ${pkg.suggestedDiffRules.length})`);

    // 3. Regression test audit: 4 total fixes (3 EC + 1 Opt), 3 locked with tests, 1 missing (cause-race)
    assert(pkg.regressionTestAudit.total_fixes === 4, `total_fixes === 4 (got ${pkg.regressionTestAudit.total_fixes})`);
    assert(pkg.regressionTestAudit.locked_with_tests === 3, `locked_with_tests === 3 (got ${pkg.regressionTestAudit.locked_with_tests})`);
    assert(pkg.regressionTestAudit.missing_regression_tests === 1, 'missing_regression_tests === 1');
    const missingItem = pkg.regressionTestAudit.items.find((i) => !i.has_regression_test);
    assert(missingItem && missingItem.id === 'cause-race', 'flagged exact fix lacking regression test (cause-race)');

    // 4. AGENTS.md snippet includes bug class, optimizer win, dead end, and missing test alert
    assert(pkg.agentsMdSnippet.includes('cause-iso'), 'snippet mentions fixed cause');
    assert(pkg.agentsMdSnippet.includes('cache-lookup'), 'snippet mentions verified win');
    assert(pkg.agentsMdSnippet.includes('Disabling fsync'), 'snippet mentions dead end from LESSONS.md');
    assert(pkg.agentsMdSnippet.includes('cause-race'), 'snippet flags missing regression test');

    // 5. Explicit `--write-rules` mode appends deduplicated rules atomically
    const wrote = buildLockAndLearn({ projectDir: projDir, runDir, campaignDir: campDir, writeRules: true });
    assert(wrote.written && wrote.written.rules_added === 3, 'writeRules added 3 rules');
    assert(wrote.written.total_rules === 4, 'total_rules === 4 after merge');
    const updatedDoc = JSON.parse(fs.readFileSync(diffRulesPath, 'utf8'));
    assert(updatedDoc.rules.length === 4, 'persisted diff-rules.json has 4 rules');

    // 6. Second run after write yields 0 new rules (idempotent deduplication)
    const afterPkg = buildLockAndLearn({ projectDir: projDir, runDir, campaignDir: campDir, writeRules: false });
    assert(afterPkg.suggestedDiffRules.length === 0, 'idempotent second run suggests 0 duplicate rules');

    return {
      ok: true,
      status: 'SELF-TEST PASS',
      checks: assertions.length,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  const opts = {
    project: null,
    run: null,
    campaignDir: null,
    writeRules: false,
    json: false,
    selfTest: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--help' || tok === '-h') opts.help = true;
    else if (tok === '--json') opts.json = true;
    else if (tok === '--write-rules') opts.writeRules = true;
    else if (tok === '--self-test') opts.selfTest = true;
    else if (tok === '--project') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('--project requires a directory path');
      opts.project = next;
    } else if (tok === '--run') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('--run requires a round or session directory path');
      opts.run = next;
    } else if (tok === '--campaign-dir') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('--campaign-dir requires an optimizer campaign directory path');
      opts.campaignDir = next;
    } else {
      throw new Error(`unknown argument ${tok}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log([
    'Usage: node scripts/lock-and-learn.mjs --project <dir> [options]',
    '',
    'Lock & Learn Closure Generator — turns verified fixes & optimization wins into durable diff rules, regression test audits, and AGENTS.md guardrails.',
    '',
    'Options:',
    '  --project <dir>        Project root directory (required)',
    '  --run <roundDir>       Error Checker round (or session) directory containing ledger.jsonl',
    '  --campaign-dir <dir>   Optimizer campaign directory containing win_docs.json / LESSONS.md',
    '  --write-rules          Write deduplicated suggestedDiffRules into .qa/master-qa-loop/diff-rules.json (read-only if omitted)',
    '  --json                 Emit machine-readable JSON output',
    '  --self-test            Run built-in self-tests in a temporary workspace',
    '  --help, -h             Show this help message',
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
      else console.log(`[lock-and-learn] ${st.status} (${st.checks} assertions passed)`);
      return 0;
    }
    if (!opts.project) {
      throw new Error('missing required option --project <dir> (or run --self-test)');
    }

    const res = buildLockAndLearn({
      projectDir: opts.project,
      runDir: opts.run,
      campaignDir: opts.campaignDir,
      writeRules: opts.writeRules,
    });

    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `[lock-and-learn] ${res.suggestedDiffRules.length} new diff rule(s) suggested (${res.skippedDuplicates.length} duplicate(s) skipped), regression tests: ${res.regressionTestAudit.locked_with_tests}/${res.regressionTestAudit.total_fixes} locked`,
      );
      if (res.regressionTestAudit.missing_regression_tests > 0) {
        console.log('[lock-and-learn] Fixes missing a locked regression test:');
        for (const item of res.regressionTestAudit.items.filter((i) => !i.has_regression_test)) {
          console.log(`  - [${item.source}] ${item.id}: ${item.recommendation}`);
        }
      }
      if (res.written) {
        console.log(`[lock-and-learn] Wrote ${res.written.rules_added} rule(s) to ${res.written.path} (total ${res.written.total_rules})`);
      }
      console.log('\n' + res.agentsMdSnippet.trimEnd());
    }
    return 0;
  } catch (err) {
    console.error(`[lock-and-learn] ERROR: ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === SELF_REALPATH) {
  process.exitCode = main(process.argv.slice(2));
}
