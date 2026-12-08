#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, need, needPositiveInt, only } from './gate/args.mjs';
import { sha256File } from './gate/hashing.mjs';
import {
  readLedger, appendEntry, appendTypedEntry, chainProblems, verifyLedgerAnchor, withFileLock,
} from './gate/ledger.mjs';
import { QA_DIR, loadProject } from './gate/project.mjs';
import {
  realGit, workingReader, generateSkillManifest, verifySkillManifest,
} from './gate/lock.mjs';
import { computeBuildId, isUrlArtifact, signatureCheck } from './gate/build.mjs';
import { runFrameAudit } from './gate/detectors.mjs';
import { openRun, requireInit, loadWorkingProject } from './gate/run-context.mjs';
import { readBaseline } from './gate/baseline.mjs';
import { checkerVerdicts } from './gate/evaluate.mjs';
import { findingsFrom, issuesFrom } from './gate/issues.mjs';
import {
  cmdInit, cmdRecordFeature, cmdRecordReading, cmdStatus, cmdRecordRun, cmdRecordRunReading,
  cmdDispute, cmdVerifier, recordF2pProof,
} from './gate/commands-record.mjs';
import {
  computeCheck, cmdCheck, cmdBaseline, cmdFindings, cmdTriage, cmdReview, cmdDecide,
} from './gate/commands-report.mjs';
import {
  checkMeasurement, isDuplicateMeasurement, evaluateMeasurement,
  collectSourceFiles, lintSource, prioritizeLeads,
  recordUiHelpers, uiNoteHelpers,
} from './gate/ui/index.mjs';
import { buildStateCheckEntry } from './gate/state/index.mjs';
import {
  auditPatch, selectImpactedChecks,
  evaluateAttemptPolicy, evaluateLoopExit, analyzeConflictGraph,
  ESCAPE_CLASSES, buildEscapeArtifact, DEFAULT_MAX_ROUNDS, DEFAULT_MAX_HOURS,
} from './gate/loop/index.mjs';
import { runSastScaScan } from './sast-sca-scan.mjs';
import { buildLockAndLearn } from './lock-and-learn.mjs';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPTS_DIR, '..');

const isFile = (p) => {
  try { return fs.existsSync(p) && fs.statSync(p).isFile(); }
  catch { return false; }
};
const isDir = (p) => {
  try { return fs.existsSync(p) && fs.statSync(p).isDirectory(); }
  catch { return false; }
};
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function checkBoolFlag(flags, name) {
  if (name in flags && flags[name] !== true) throw new Error(`--${name} takes no value`);
}

function readJsonFile(filePath, label) {
  const abs = path.resolve(filePath);
  let raw;
  try { raw = fs.readFileSync(abs, 'utf8'); }
  catch { throw new Error(`${label} ${filePath}: cannot be read`); }
  try { return { abs, raw, json: JSON.parse(raw) }; }
  catch (e) { throw new Error(`${label} ${filePath}: is not valid JSON (${e.message})`); }
}

/**
 * Resolve `--project` explicitly, or walk up from `--run` looking for `.qa/master-qa-loop/profile.json`.
 * Returns an updated flags copy with `project` set so `openRun()` always gets both `--project` and `--run`.
 */
function withResolvedProject(flags) {
  if ('project' in flags) {
    need(flags, 'project');
    return flags;
  }
  if ('run' in flags && typeof flags.run === 'string' && flags.run.trim() !== '') {
    let dir = path.resolve(flags.run);
    while (true) {
      if (isFile(path.join(dir, QA_DIR, 'profile.json'))) {
        return { ...flags, project: dir };
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  need(flags, 'project');
  return flags;
}

function currentBuildIdAtRecord(run) {
  if (isUrlArtifact(run.init.artifact)) return run.init.build_id;
  if (!fs.existsSync(run.artifactPath)) throw new Error(`The app at ${run.init.artifact} is missing.`);
  return computeBuildId(run.artifactPath);
}

function readLocalOrNull(root) {
  const txt = workingReader(root)('local.json');
  if (txt === null) return null;
  try { return JSON.parse(txt); }
  catch (e) { throw new Error(`${QA_DIR}/local.json is not valid JSON: ${e.message}`); }
}

function emitResult(deps, flags, jsonPayload, textLines) {
  if (flags.json === true) {
    deps.log(JSON.stringify(jsonPayload, null, 2));
  } else {
    for (const line of [].concat(textLines)) deps.log(line);
  }
}

// ============================================================================
// STANDALONE GATE UTILITIES (`lint`, `verify-ledger`, `manifest`)
// ============================================================================

export function cmdLint(flags, deps) {
  only(flags, 'project', 'json');
  need(flags, 'project');
  checkBoolFlag(flags, 'json');
  const root = path.resolve(flags.project);
  const project = loadProject(workingReader(root), readLocalOrNull(root));
  const ok = project.problems.length === 0;
  const payload = {
    ok,
    project: root,
    problems: project.problems,
    counts: {
      rows: project.rows.length,
      real_world_cases: project.realWorld.cases.length,
      design_rules: project.design?.rules?.length || 0,
      diff_rules: project.diffRules?.rules?.length || 0,
    },
  };
  const lines = ok
    ? [`[mqa] lint clean: 0 problem(s) (${project.rows.length} row(s), ${project.realWorld.cases.length} case(s), ${project.design?.rules?.length || 0} design rule(s))`]
    : [`[mqa] lint found ${project.problems.length} problem(s):`, ...project.problems.map((p) => `  - ${p}`)];
  emitResult(deps, flags, payload, lines);
  return ok ? 0 : 2;
}

export function cmdVerifyLedger(flags, deps) {
  only(flags, 'run', 'anchor', 'json');
  need(flags, 'run');
  if ('anchor' in flags) need(flags, 'anchor');
  checkBoolFlag(flags, 'json');
  const runDir = path.resolve(flags.run);
  const ledgerPath = path.join(runDir, 'ledger.jsonl');
  const entries = readLedger(ledgerPath);
  const problems = chainProblems(entries);
  let anchorResult = null;
  if ('anchor' in flags) {
    anchorResult = verifyLedgerAnchor(path.resolve(flags.anchor), entries);
    problems.push(...anchorResult.problems);
  }
  const ok = problems.length === 0;
  const payload = {
    ok,
    run: runDir,
    entries: entries.length,
    last_hash: entries.length ? entries.at(-1).hash : null,
    problems,
    ...(anchorResult ? { anchor: anchorResult.anchor } : {}),
  };
  const lines = ok
    ? [`[mqa] ledger verified: ${entries.length} entry(s), last hash ${payload.last_hash}`]
    : [`[mqa] ledger integrity failed (${problems.length} problem(s)):`, ...problems.map((p) => `  - ${p}`)];
  emitResult(deps, flags, payload, lines);
  return ok ? 0 : 2;
}

export function cmdManifest(flags, deps) {
  only(flags, 'generate', 'verify', 'out', 'file', 'dir', 'json');
  checkBoolFlag(flags, 'generate');
  checkBoolFlag(flags, 'verify');
  checkBoolFlag(flags, 'json');
  const gen = flags.generate === true;
  const ver = flags.verify === true;
  if (gen === ver) throw new Error('specify exactly one of --generate or --verify');
  if ('out' in flags) need(flags, 'out');
  if ('file' in flags) need(flags, 'file');
  if ('dir' in flags) need(flags, 'dir');

  const scriptsDir = 'dir' in flags ? path.resolve(flags.dir) : SCRIPTS_DIR;
  const manifestPath = path.resolve(flags.out || flags.file || path.join(REPO_ROOT, 'MANIFEST.sha256'));

  if (gen) {
    const content = generateSkillManifest(scriptsDir);
    const count = content.trim() ? content.trim().split('\n').length : 0;
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    const tmp = `${manifestPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, manifestPath);
    emitResult(
      deps,
      flags,
      { ok: true, action: 'generate', manifest: manifestPath, scripts_dir: scriptsDir, file_count: count },
      [`[mqa] manifest written to ${manifestPath} (${count} script file(s) pinned)`],
    );
    return 0;
  }

  const res = verifySkillManifest(scriptsDir, manifestPath);
  const lines = res.ok
    ? [`[mqa] manifest verified: ${res.actual_count} script file(s) match ${manifestPath}`]
    : [`[mqa] manifest verification failed (${res.problems.length} problem(s)):`, ...res.problems.map((p) => `  - ${p}`)];
  emitResult(deps, flags, { ...res, action: 'verify', manifest: manifestPath, scripts_dir: scriptsDir }, lines);
  return res.ok ? 0 : 2;
}

// ============================================================================
// PILLAR 4: UI ADHERENCE COMMANDS (`record-ui`, `ui-lint`, `ui-infer`, `ui-note`)
// ============================================================================

export function cmdRecordUi(flags, deps) {
  only(flags, 'project', 'run', 'measurement', 'screenshot', 'context', 'json');
  need(flags, 'run', 'measurement', 'context');
  if ('screenshot' in flags) need(flags, 'screenshot');
  checkBoolFlag(flags, 'json');
  const resolvedFlags = withResolvedProject(flags);
  const run = requireInit(openRun(resolvedFlags, deps));
  const design = run.project.design;
  if (!design) throw new Error('this project has no design contract (design-contract.json)');

  const { absPath, sha256: measurement_sha256, measurement: m } = recordUiHelpers.loadAndValidateMeasurement(
    design,
    flags.measurement,
    flags.measurement,
  );

  // Merge measurement.evidence and optional --screenshot (deduplicated by resolved path).
  const evidence = recordUiHelpers.resolveEvidence(absPath, m.evidence);
  if ('screenshot' in flags) {
    const shotAbs = path.resolve(flags.screenshot);
    if (!isFile(shotAbs)) throw new Error(`screenshot file not found: ${flags.screenshot}`);
    if (!evidence.some((ev) => ev.path === shotAbs)) {
      evidence.push({ path: shotAbs, exists: true, sha256: sha256File(shotAbs) });
    }
  }
  if (!m.blocked && !evidence.some((ev) => ev.exists)) {
    throw new Error(`measurement ${flags.measurement}: no evidence file exists. Give a screenshot of the screen as it was measured.`);
  }

  const context = String(flags.context);
  const dup = isDuplicateMeasurement(run.entries, { measurement_sha256, evidence, context });
  if (dup.duplicate) throw new Error(dup.reason);

  const build_id_at_record = currentBuildIdAtRecord(run);
  const evalRes = m.blocked ? null : evaluateMeasurement(design, m);
  const entryData = {
    screen: m.screen,
    variant: m.variant,
    context,
    build_id_at_record,
    measurement_file: absPath,
    measurement_sha256,
    evidence,
    blocked: m.blocked ?? null,
    result: evalRes ? { rules: evalRes.rules } : null,
    signal_problems: evalRes ? evalRes.signal_problems : [],
  };

  const entry = appendEntry(run.ledgerPath, 'ui-measurement', entryData, deps.now());
  const measuredCount = evalRes ? evalRes.rules.filter((r) => r.measured > 0).length : 0;
  const devCount = evalRes ? evalRes.rules.reduce((sum, r) => sum + r.deviations.length, 0) : 0;
  const summaryLines = m.blocked
    ? [`[mqa] ${m.screen} / ${m.variant}: blocked (${m.blocked})`]
    : [
      `[mqa] ${m.screen} / ${m.variant}: ${measuredCount} rule(s) measured, ${devCount} deviation(s)`,
      ...(devCount > 0 || entryData.signal_problems.length > 0
        ? ['[mqa] this measurement now counts against the build. Fix the app, or ask the owner whether the rule is right. Measuring again does not clear it.']
        : []),
    ];

  emitResult(
    deps,
    flags,
    {
      ok: true,
      seq: entry.seq,
      type: entry.type,
      screen: m.screen,
      variant: m.variant,
      rules_measured: measuredCount,
      deviations: devCount,
      signal_problems: entryData.signal_problems,
      entry: entryData,
    },
    summaryLines,
  );
  return 0;
}

export function cmdUiLint(flags, deps) {
  only(flags, 'project', 'run', 'json');
  checkBoolFlag(flags, 'json');
  const resolvedFlags = 'run' in flags ? withResolvedProject(flags) : (need(flags, 'project'), flags);
  const root = path.resolve(resolvedFlags.project);

  if ('run' in flags) {
    need(flags, 'run');
    const run = requireInit(openRun(resolvedFlags, deps));
    const prepared = recordUiHelpers.prepareUiLintRecord(root, run.runDir, run.project.design, run.entries.length + 1);
    fs.mkdirSync(path.dirname(prepared.listingPath), { recursive: true });
    fs.writeFileSync(prepared.listingPath, prepared.listingContent, 'utf8');
    const entry = appendEntry(run.ledgerPath, 'ui-lint', prepared.entryData, deps.now());
    emitResult(
      deps,
      flags,
      { ok: true, seq: entry.seq, recorded: true, ...prepared.entryData },
      prepared.summaryLines,
    );
    return 0;
  }

  const project = loadWorkingProject(root);
  const design = project.design;
  if (!design) throw new Error('this project has no design contract (design-contract.json)');
  if (!design.source_lint) throw new Error('the design contract has no source_lint, so there is nothing to scan');
  const { files, skipped } = collectSourceFiles(root, design);
  const scan = lintSource(design, files);
  const leads = prioritizeLeads(scan.leads, 50);
  const total = scan.counts.token_exists + scan.counts.near_token + scan.counts.no_token;
  const lines = [
    `[mqa] source lint: ${files.length} file(s) scanned, ${total} hard-coded value(s): ${scan.counts.token_exists} where a token exists, ${scan.counts.near_token} near a token, ${scan.counts.no_token} that match no token`,
  ];
  if (scan.unused_tokens.length) lines.push(`[mqa] tokens the source never names: ${scan.unused_tokens.join(', ')}`);
  if (skipped.length) lines.push(`[mqa] ${skipped.length} file(s) not read: ${skipped.join(', ')}`);
  emitResult(
    deps,
    flags,
    { ok: true, recorded: false, sets: design.source_lint.sets, files: files.length, skipped, counts: scan.counts, unused_tokens: scan.unused_tokens, leads },
    lines,
  );
  return 0;
}

export function cmdUiInfer(flags, deps) {
  only(flags, 'project', 'run', 'json');
  need(flags, 'run');
  checkBoolFlag(flags, 'json');
  const resolvedFlags = withResolvedProject(flags);
  const run = requireInit(openRun(resolvedFlags, deps));
  const out = recordUiHelpers.prepareUiInfer(run.project.design, run.entries, run.project.decisions.rulings);
  emitResult(
    deps,
    flags,
    {
      ok: true,
      measurement_count: out.measurementCount,
      proposals: out.proposals,
      unresolved: out.unresolved,
      suppressed: out.suppressed,
    },
    out.summaryLines,
  );
  return 0;
}

export function cmdUiNote(flags, deps) {
  only(flags, 'project', 'run', 'screen', 'variant', 'screenshot', 'evidence', 'element', 'note', 'context', 'json');
  need(flags, 'run', 'screen', 'variant', 'note', 'context');
  if ('element' in flags) need(flags, 'element');
  checkBoolFlag(flags, 'json');
  const evidenceFlag = 'screenshot' in flags ? 'screenshot' : 'evidence';
  need(flags, evidenceFlag);

  const resolvedFlags = withResolvedProject(flags);
  const run = requireInit(openRun(resolvedFlags, deps));
  const { entryData, summaryLine } = uiNoteHelpers.prepareUiNoteRecord(run.project.design, {
    screen: String(flags.screen),
    variant: String(flags.variant),
    element: 'element' in flags ? String(flags.element) : null,
    note: String(flags.note),
    evidencePath: String(flags[evidenceFlag]),
    context: String(flags.context),
  });
  const entry = appendEntry(run.ledgerPath, 'ui-note', entryData, deps.now());
  emitResult(deps, flags, { ok: true, seq: entry.seq, type: entry.type, entry: entryData }, [summaryLine]);
  return 0;
}

// ============================================================================
// PILLAR 3: STATE & PBT TESTING (`record-state`)
// ============================================================================

const STATE_KIND_DEFAULT_TOOL = {
  tla: 'everystate',
  conform: 'conform',
  pbt: 'ephyra',
};

export function cmdRecordState(flags, deps) {
  only(flags, 'project', 'run', 'spec', 'kind', 'result', 'context', 'json');
  need(flags, 'run', 'spec', 'kind', 'result', 'context');
  checkBoolFlag(flags, 'json');
  const kind = String(flags.kind).toLowerCase();
  if (!(kind in STATE_KIND_DEFAULT_TOOL)) {
    throw new Error(`--kind must be tla, conform or pbt (got "${flags.kind}")`);
  }
  const resolvedFlags = withResolvedProject(flags);
  const run = requireInit(openRun(resolvedFlags, deps));
  const { abs, json } = readJsonFile(flags.result, 'state result');
  if (!isObject(json)) throw new Error(`state result ${flags.result}: must be a JSON object`);

  const build_id_at_record = currentBuildIdAtRecord(run);
  const baseDir = path.dirname(abs);
  // Strip untrusted caller-supplied contract_check so Guard A is always computed deterministically by the gate.
  const { contract_check: _untrustedContractCheck, ...safeJson } = json;
  const normalizedEvidence = Array.isArray(safeJson.evidence)
    ? safeJson.evidence.map((ev) => (typeof ev === 'string' ? path.resolve(baseDir, ev) : ev))
    : [abs];
  const counterexample = typeof safeJson.counterexample_trace === 'string' && safeJson.counterexample_trace.trim()
    ? path.resolve(baseDir, safeJson.counterexample_trace)
    : safeJson.counterexample_trace ?? null;

  const entryData = buildStateCheckEntry({
    ...safeJson,
    spec_id: String(flags.spec),
    tool: safeJson.tool || STATE_KIND_DEFAULT_TOOL[kind],
    kind,
    context: String(flags.context),
    build_id_at_record,
    evidence: normalizedEvidence,
    counterexample_trace: counterexample,
  }, {
    projectDir: run.root,
    lockedPaths: run.paths,
    decisions: run.project.decisions,
  });

  const entry = appendEntry(run.ledgerPath, 'state-check', entryData, deps.now());
  const noteSuffix = entryData.notes.length ? ` — ${entryData.notes[0]}` : '';
  emitResult(
    deps,
    flags,
    { ok: true, seq: entry.seq, type: entry.type, verdict: entryData.verdict, guards: entryData.guards, notes: entryData.notes, entry: entryData },
    [`[mqa] state-check #${entry.seq} recorded: ${entryData.spec_id} (${entryData.tool}) — ${entryData.verdict}${noteSuffix}`],
  );
  return 0;
}

// ============================================================================
// STAGE 2: FIX LOOP, F2P, PATCH AUDIT, IMPACT MAP, LOOP CONTROL & ESCAPE
// ============================================================================

export function cmdRecordF2pProofCli(flags, deps) {
  only(flags, 'project', 'run', 'cause', 'check', 'pre-build', 'pre-verdict', 'pre-seq', 'post-build', 'post-verdict', 'post-seq', 'evidence', 'notes', 'context', 'json');
  need(flags, 'run', 'cause', 'context');
  if ('evidence' in flags) need(flags, 'evidence');
  if ('check' in flags) need(flags, 'check');
  if ('pre-build' in flags) need(flags, 'pre-build');
  if ('pre-verdict' in flags) need(flags, 'pre-verdict');
  if ('post-build' in flags) need(flags, 'post-build');
  if ('post-verdict' in flags) need(flags, 'post-verdict');
  checkBoolFlag(flags, 'json');

  const resolvedFlags = withResolvedProject(flags);
  const run = requireInit(openRun(resolvedFlags, deps));

  let evMeta = null;
  const evidenceList = [];
  if ('evidence' in flags) {
    const evAbs = path.resolve(flags.evidence);
    if (!isFile(evAbs)) throw new Error(`evidence file not found: ${flags.evidence}`);
    evidenceList.push(evAbs);
    if (evAbs.endsWith('.json')) {
      try {
        const parsed = JSON.parse(fs.readFileSync(evAbs, 'utf8'));
        if (isObject(parsed)) evMeta = parsed;
      } catch { /* non-JSON evidence file is fine */ }
    }
  } else {
    need(flags, 'check', 'pre-build', 'pre-verdict');
  }

  const checkId = String(flags.check ?? evMeta?.check_id ?? evMeta?.check ?? flags.cause);
  const preFixBuildId = String(flags['pre-build'] ?? evMeta?.pre_fix_build_id ?? run.init.build_id);
  const preFixVerdict = String(flags['pre-verdict'] ?? evMeta?.pre_fix_verdict ?? 'not-working');
  const postFixBuildId = 'post-build' in flags ? String(flags['post-build']) : (evMeta?.post_fix_build_id ?? null);
  const postFixVerdict = 'post-verdict' in flags ? String(flags['post-verdict']) : (evMeta?.post_fix_verdict ?? null);
  const preFixEntrySeq = 'pre-seq' in flags ? needPositiveInt(flags, 'pre-seq') : (evMeta?.pre_fix_entry_seq ?? null);
  const postFixEntrySeq = 'post-seq' in flags ? needPositiveInt(flags, 'post-seq') : (evMeta?.post_fix_entry_seq ?? null);
  const notes = 'notes' in flags ? String(flags.notes) : String(evMeta?.notes ?? '');

  const entry = recordF2pProof({
    ledgerPath: run.ledgerPath,
    cause: String(flags.cause),
    checkId,
    preFixBuildId,
    preFixEntrySeq,
    preFixVerdict,
    postFixBuildId,
    postFixEntrySeq,
    postFixVerdict,
    context: String(flags.context),
    evidence: evidenceList,
    notes,
    now: deps.now(),
  });

  emitResult(
    deps,
    flags,
    { ok: true, seq: entry.seq, type: entry.type, entry: entry.data },
    [`[mqa] f2p-proof #${entry.seq} recorded for ${entry.data.cause} (${entry.data.check_id})`],
  );
  return 0;
}

export function cmdPatchAudit(flags, deps) {
  only(flags, 'project', 'patch', 'claim', 'evidence', 'json');
  need(flags, 'project', 'patch');
  if ('claim' in flags) need(flags, 'claim');
  if ('evidence' in flags) need(flags, 'evidence');
  checkBoolFlag(flags, 'json');

  const root = path.resolve(flags.project);
  const patchAbs = path.resolve(flags.patch);
  if (!isFile(patchAbs)) throw new Error(`patch file not found: ${flags.patch}`);
  const diffText = fs.readFileSync(patchAbs, 'utf8');

  let lockedPaths = [];
  let diffRules = [];
  const read = workingReader(root);
  const profileTxt = read('profile.json');
  if (profileTxt !== null) {
    try {
      const prof = JSON.parse(profileTxt);
      if (Array.isArray(prof?.locked_paths)) lockedPaths = prof.locked_paths.filter((x) => typeof x === 'string');
    } catch { /* ignore invalid profile during standalone patch-audit */ }
  }
  const diffRulesTxt = read('diff-rules.json');
  if (diffRulesTxt !== null) {
    try {
      const parsed = JSON.parse(diffRulesTxt);
      diffRules = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.rules) ? parsed.rules : []);
    } catch (e) {
      throw new Error(`${QA_DIR}/diff-rules.json is not valid JSON: ${e.message}`);
    }
  }

  const gateScriptPrefixes = isFile(path.join(root, 'scripts', 'mqa.mjs'))
    ? ['scripts/']
    : ['scripts/gate/', 'scripts/detectors/'];
  const evidencePaths = 'evidence' in flags
    ? String(flags.evidence).split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  const audit = auditPatch(diffText, {
    lockedPaths,
    gateScriptPrefixes,
    diffRules,
    completionClaim: 'claim' in flags ? String(flags.claim) : undefined,
    evidencePaths,
  });

  const lines = audit.ok
    ? [
      `[mqa] patch-audit PASS: ${audit.changedFiles.length} file(s), 0 violation(s), ${audit.warnings.length} warning(s) (hash ${audit.normalizedDiffHash.slice(0, 12)})`,
      ...audit.warnings.map((w) => `  [warn] ${w.rule}${w.file ? ` (${w.file})` : ''}: ${w.detail}`),
    ]
    : [
      `[mqa] patch-audit FAIL: ${audit.violations.length} violation(s), ${audit.warnings.length} warning(s) (hash ${audit.normalizedDiffHash.slice(0, 12)})`,
      ...audit.violations.map((v) => `  [violation] ${v.rule}${v.file ? ` (${v.file})` : ''}: ${v.detail}`),
      ...audit.warnings.map((w) => `  [warn] ${w.rule}${w.file ? ` (${w.file})` : ''}: ${w.detail}`),
    ];

  emitResult(deps, flags, audit, lines);
  return audit.ok ? 0 : 2;
}

export function cmdImpactMap(flags, deps) {
  only(flags, 'project', 'files', 'against', 'json');
  need(flags, 'project', 'files');
  if ('against' in flags) need(flags, 'against');
  checkBoolFlag(flags, 'json');

  const root = path.resolve(flags.project);
  const changedFiles = String(flags.files).split(',').map((s) => s.trim()).filter(Boolean);
  if (changedFiles.length === 0) throw new Error('--files must list at least one file path');

  let project = null;
  if (isFile(path.join(root, QA_DIR, 'profile.json'))) {
    project = loadProject(workingReader(root), readLocalOrNull(root));
  }
  const protectedList = 'against' in flags ? readBaseline(path.resolve(flags.against)).protected : null;

  const result = selectImpactedChecks({
    changedFiles,
    projectDir: root,
    featureMap: project ? { rows: project.rows } : null,
    designContract: project ? project.design : null,
    stateContract: project?.stateSpecs ? project.stateSpecs.map((id) => ({ id })) : null,
    realWorld: project ? project.realWorld : null,
    protectedList,
  });

  const lines = [
    `[mqa] impact-map: ${result.mode} (${result.changedFiles.length} changed, ${result.allAffectedFiles.length} affected)`,
    ...result.escalationReasons.map((r) => `  [escalate] ${r}`),
    `  impacted rows: ${result.impacted.featureRows.join(', ') || 'none'}`,
    `  impacted design rules: ${result.impacted.designRules.join(', ') || 'none'}`,
    `  impacted real-world cases: ${result.impacted.realWorldCases.join(', ') || 'none'}`,
    `  impacted state specs: ${result.impacted.stateSpecs.join(', ') || 'none'}`,
  ];
  emitResult(deps, flags, { ok: true, ...result }, lines);
  return 0;
}

const LOOP_RECORD_KINDS = ['phase', 'fix-plan', 'fix-attempt', 'fix-parked', 'loop-exit', 'fixture-check'];

export function cmdLoopRecord(flags, deps) {
  only(flags, 'project', 'run', 'kind', 'payload', 'context', 'json');
  need(flags, 'run', 'kind', 'payload', 'context');
  checkBoolFlag(flags, 'json');
  const kind = String(flags.kind);
  if (!LOOP_RECORD_KINDS.includes(kind)) {
    throw new Error(`--kind must be one of ${LOOP_RECORD_KINDS.join(', ')}`);
  }
  const resolvedFlags = withResolvedProject(flags);
  const run = requireInit(openRun(resolvedFlags, deps));

  let payload;
  const rawArg = String(flags.payload);
  if (isFile(path.resolve(rawArg))) {
    payload = readJsonFile(rawArg, 'payload').json;
  } else {
    try { payload = JSON.parse(rawArg); }
    catch (e) { throw new Error(`--payload must be a JSON file path or valid JSON object (${e.message})`); }
  }
  if (!isObject(payload)) throw new Error('--payload must decode to a JSON object');

  const data = { context: String(flags.context), ...payload };
  const entry = appendTypedEntry(run.ledgerPath, kind, data, deps.now());
  emitResult(
    deps,
    flags,
    { ok: true, seq: entry.seq, type: entry.type, hash: entry.hash, data: entry.data },
    [`[mqa] ${kind} #${entry.seq} recorded`],
  );
  return 0;
}

function discoverSessionRounds(sessionDir) {
  const abs = path.resolve(sessionDir);
  if (isFile(path.join(abs, 'ledger.jsonl'))) {
    return [{ round: 0, dir: abs }];
  }
  if (!isDir(abs)) throw new Error(`session directory not found: ${sessionDir}`);

  const seen = new Map();
  const manifestPath = path.join(abs, 'session.json');
  if (isFile(manifestPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (Array.isArray(m?.rounds)) {
        for (const r of m.rounds) {
          if (!isObject(r) || typeof r.dir !== 'string') continue;
          const rDir = path.resolve(abs, r.dir);
          if (isFile(path.join(rDir, 'ledger.jsonl'))) {
            seen.set(fs.realpathSync(rDir), { round: Number.isInteger(r.round) ? r.round : seen.size, dir: rDir });
          }
        }
      }
    } catch { /* fall back to directory scan */ }
  }

  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const child = path.join(abs, entry.name);
    if (!isFile(path.join(child, 'ledger.jsonl'))) continue;
    const real = fs.realpathSync(child);
    if (seen.has(real)) continue;
    const match = entry.name.match(/round[-_]?(\d+)/i);
    seen.set(real, { round: match ? Number(match[1]) : seen.size, dir: child });
  }

  return [...seen.values()].sort((a, b) => a.round - b.round);
}

export function cmdLoopStatus(flags, deps) {
  only(flags, 'project', 'session', 'max-rounds', 'max-hours', 'json');
  need(flags, 'project', 'session');
  if ('max-rounds' in flags) needPositiveInt(flags, 'max-rounds');
  if ('max-hours' in flags) need(flags, 'max-hours');
  checkBoolFlag(flags, 'json');

  const root = path.resolve(flags.project);
  const rounds = discoverSessionRounds(flags.session);
  if (rounds.length === 0) throw new Error(`no run ledgers found in session ${flags.session}`);

  let baselineObj = null;
  let baselineDir = null;
  for (const r of rounds) {
    const ents = readLedger(path.join(r.dir, 'ledger.jsonl'));
    if (ents.some((e) => e.type === 'baseline')) {
      baselineObj = readBaseline(r.dir);
      baselineDir = fs.realpathSync(r.dir);
      break;
    }
  }

  const allAttempts = [];
  const allParked = [];
  const roundSnapshots = [];
  const roundProgress = [];
  let latestRes = null;
  let latestProject = null;
  let latestIssues = [];
  let latestEntries = [];
  let latestRoundNum = 0;
  let maxRounds = DEFAULT_MAX_ROUNDS;
  let maxHours = DEFAULT_MAX_HOURS;
  let firstTsMs = null;

  for (const r of rounds) {
    const run = openRun({ project: root, run: r.dir }, deps);
    if (!run.init) continue;
    if (firstTsMs === null && run.entries[0]?.ts) firstTsMs = Date.parse(run.entries[0].ts);
    if (run.project?.profile?.limits?.rounds) maxRounds = Number(run.project.profile.limits.rounds);
    if (run.project?.profile?.limits?.hours) maxHours = Number(run.project.profile.limits.hours);

    const isBase = baselineDir && fs.realpathSync(r.dir) === baselineDir;
    const { res } = computeCheck(run, deps, { skipFixtures: true, baseline: isBase ? null : baselineObj });
    const findings = findingsFrom(run.project, run.entries, res);
    const issues = issuesFrom(findings, run.entries.filter((e) => e.type === 'triage'));

    for (const e of run.entries) {
      if (e.type === 'fix-attempt') allAttempts.push(e);
      if (e.type === 'fix-parked') allParked.push(e.data);
    }

    const activeFps = findings.map((f) => f.fingerprint);
    roundSnapshots.push({ round: r.round, failingFingerprints: activeFps });

    const newlyVisSet = new Set(res.comparison?.newly_visible || []);
    const parkedCauses = new Set(allParked.map((p) => p.cause));
    const actionableNet = issues.filter(
      (i) => i.status !== 'dismissed' && i.rank <= 3 && !parkedCauses.has(i.cause)
        && !i.findings.every((f) => newlyVisSet.has(f.ref)),
    ).length;
    const verifiedCount = (res.counts.rows?.working || 0)
      + (res.counts.cells?.passed || 0)
      + (res.counts.design?.rules?.conforming || 0)
      + (res.counts.state?.pass || 0);
    roundProgress.push({ round: r.round, verifiedCount, openActionableNetOfNewlyVisible: actionableNet });

    latestRes = res;
    latestProject = run.project;
    latestIssues = issues;
    latestEntries = run.entries;
    latestRoundNum = r.round;
  }

  if (!latestRes) throw new Error(`no initialized runs found in session ${flags.session}`);
  if ('max-rounds' in flags) maxRounds = Number(flags['max-rounds']);
  if ('max-hours' in flags) {
    const h = Number(flags['max-hours']);
    if (!Number.isFinite(h) || h <= 0) throw new Error('--max-hours must be a positive number');
    maxHours = h;
  }

  const parkedByCause = new Map();
  for (const p of allParked) parkedByCause.set(p.cause, p);
  const openActionableIssues = latestIssues.filter(
    (i) => i.status !== 'dismissed' && i.rank <= 3 && !parkedByCause.has(i.cause),
  );

  // Collect ALL unshown / incomplete items across all 4 pillars (never allow CLEAN while any pillar is incomplete or draft!)
  const unshownItems = [
    ...latestRes.rows.filter((r) => ['blocked', 'inconclusive', 'untested'].includes(r.verdict) && r.class !== 'spot-check'),
    ...latestRes.rows.filter((r) => r.class === 'current-behaviour' && r.verdict === 'not-working'),
    ...latestRes.cells.filter((c) => c.status === 'UNTESTED'),
    ...(latestRes.ui?.cells || []).filter((c) => c.status !== 'measured'),
    ...(latestRes.ui?.rules || []).filter((r) => ['unmeasured', 'no-match', 'not-shown'].includes(r.status) && r.class !== 'spot-check'),
    ...(latestRes.ui?.rules || []).filter((r) => r.class === 'inferred' && r.status === 'deviates'),
    ...(latestRes.state?.specs || []).filter((s) => ['blocked', 'inconclusive', 'untested'].includes(s.verdict)),
    ...(latestRes.comparison?.not_reshown || []),
    ...(latestRes.earlier_disagreements || []).filter((d) => d.cleared_by === null),
  ];
  if (latestProject?.design?.source_lint && !latestRes.ui?.lint) {
    unshownItems.push('source_lint');
  }
  if (latestRes.lock?.draft) {
    unshownItems.push('draft_run');
  }

  const newlyBroken = [
    ...(latestRes.comparison?.newly_broken || []),
    ...(latestRes.comparison?.missing || []),
  ];
  const verdicts = checkerVerdicts(latestEntries);
  const unclearedDisagreement = (latestRes.earlier_disagreements || []).some((d) => d.cleared_by === null);
  const verifierAgreed = verdicts.length > 0 && !verdicts.includes('disagree') && !unclearedDisagreement;

  // Verify fixture-check strictly against every configured known_bad & known_good fixture (reject spoofed empty arrays!)
  const fixtureEntries = latestEntries.filter((e) => e.type === 'fixture-check');
  const latestFixCheck = fixtureEntries.at(-1)?.data?.fixtures ?? null;
  const rw = latestProject?.realWorld || { cases: [], known_bad: [], known_good: [], audit: {} };
  let fixturesHealthy = true;
  if (rw.cases.length > 0 || rw.known_bad.length > 0 || rw.known_good.length > 0) {
    const needGood = rw.audit?.require_known_good === true;
    const hasConfiguredBad = rw.cases.length === 0 || rw.known_bad.length > 0;
    const hasConfiguredGood = !needGood || rw.known_good.length > 0;
    const recordedList = Array.isArray(latestFixCheck) ? latestFixCheck : [];
    if (!hasConfiguredBad || !hasConfiguredGood || recordedList.length === 0) {
      fixturesHealthy = false;
    } else {
      const badOk = rw.known_bad.every((kb) => {
        const hit = recordedList.find((f) => f && f.id === kb.id && f.kind === 'bad');
        if (!hit || hit.error || hit.verdict !== 'FAIL') return false;
        const types = Array.isArray(hit.types) ? hit.types : [];
        return (kb.expect_types || []).every((t) => types.includes(t));
      });
      const goodOk = rw.known_good.every((kg) => {
        const hit = recordedList.find((f) => f && f.id === kg.id && f.kind === 'good');
        return Boolean(hit && !hit.error && hit.verdict === 'PASS');
      });
      fixturesHealthy = badOk && goodOk;
    }
  } else if (Array.isArray(latestFixCheck)) {
    fixturesHealthy = latestFixCheck.every((f) => !f.error && (f.kind === 'bad' ? f.verdict === 'FAIL' : f.verdict === 'PASS'));
  }

  // Filter only the synthetic `--skip-fixtures` note when verified fixtures are healthy; ANY other incomplete/fail line blocks CLEAN!
  const SKIP_FIXTURE_LINE = 'Detector check skipped (--skip-fixtures). A release check must run it.';
  const remainingIncomplete = latestRes.incomplete.filter((l) => !(fixturesHealthy && l === SKIP_FIXTURE_LINE));
  if (unshownItems.length === 0 && remainingIncomplete.length > 0) {
    unshownItems.push(...remainingIncomplete);
  }
  const effectiveGateStatus = latestRes.fail.length > 0 ? 'FAIL' : remainingIncomplete.length > 0 ? 'INCOMPLETE' : 'PASS';
  const integrityClean = latestRes.integrity.length === 0
    && !latestRes.lock?.draft
    && latestRes.fail.length === 0
    && effectiveGateStatus === 'PASS';

  const wideningEntries = latestEntries.filter((e) => e.type === 'phase' && e.data?.phase === 'widening');
  const wideningComplete = wideningEntries.some((e) => e.data?.complete === true || e.data?.status === 'done');
  const wideningFoundNew = wideningEntries.some((e) => e.data?.found_new === true);
  const elapsedHours = firstTsMs !== null && Number.isFinite(firstTsMs)
    ? Math.max(0, (deps.now().getTime() - firstTsMs) / 3_600_000)
    : 0;

  const decision = evaluateLoopExit({
    round: latestRoundNum,
    maxRounds,
    elapsedHours,
    maxHours,
    openActionableIssues,
    parkedIssues: [...parkedByCause.values()],
    unshownRows: unshownItems,
    newlyBroken,
    verifierAgreed,
    fixturesHealthy,
    integrityClean,
    wideningComplete,
    wideningFoundNew,
    roundSnapshots,
    roundProgress,
    attemptEntries: allAttempts,
  });

  const attemptPolicies = Object.fromEntries(
    openActionableIssues.map((i) => [i.cause, evaluateAttemptPolicy(i.cause, allAttempts)]),
  );
  const conflictGraph = analyzeConflictGraph(allAttempts);

  const payload = {
    ok: true,
    exit: decision.exit,
    reason: decision.reason,
    round: latestRoundNum,
    max_rounds: maxRounds,
    rounds_count: rounds.length,
    open_actionable: openActionableIssues.map((i) => ({ cause: i.cause, title: i.title, rank: i.rank, status: i.status })),
    parked: [...parkedByCause.values()],
    newly_broken: newlyBroken,
    unshown_rows: unshownItems.length,
    fixtures_healthy: fixturesHealthy,
    integrity_clean: integrityClean,
    verifier_agreed: verifierAgreed,
    attempt_policies: attemptPolicies,
    conflict: conflictGraph,
    state_cycle: decision.stateCycle,
    joint_merges: decision.jointMerges,
  };

  const lines = [
    `[mqa] loop-status: ${decision.exit} (round ${latestRoundNum}/${maxRounds})`,
    `[mqa] ${decision.reason}`,
    `[mqa] open actionable: ${openActionableIssues.length}, parked: ${parkedByCause.size}, regressions: ${newlyBroken.length}`,
  ];
  emitResult(deps, flags, payload, lines);
  return 0;
}

export function cmdEscape(flags, deps) {
  only(flags, 'project', 'title', 'steps', 'expected', 'observed', 'class', 'id', 'recording', 'file-pattern', 'line-pattern', 'json');
  need(flags, 'project', 'title', 'steps', 'expected', 'observed', 'class');
  if ('id' in flags) need(flags, 'id');
  if ('recording' in flags) need(flags, 'recording');
  if ('file-pattern' in flags) need(flags, 'file-pattern');
  if ('line-pattern' in flags) need(flags, 'line-pattern');
  checkBoolFlag(flags, 'json');

  const cls = String(flags.class);
  if (!ESCAPE_CLASSES.includes(cls)) {
    throw new Error(`--class must be one of ${ESCAPE_CLASSES.join(', ')}`);
  }

  const root = path.resolve(flags.project);
  const qaDir = path.join(root, QA_DIR);
  const escapesDir = path.join(qaDir, 'escapes');
  fs.mkdirSync(escapesDir, { recursive: true });

  let platform = 'unknown';
  const profTxt = workingReader(root)('profile.json');
  if (profTxt !== null) {
    try { platform = JSON.parse(profTxt)?.platform || 'unknown'; } catch { /* ignore */ }
  }

  let escapeId = 'id' in flags ? String(flags.id) : null;
  if (!escapeId) {
    const existingNums = fs.readdirSync(escapesDir)
      .map((f) => /^ESC-(\d+)\.json$/i.exec(f))
      .filter(Boolean)
      .map((m) => Number(m[1]));
    const next = existingNums.length ? Math.max(...existingNums) + 1 : 1;
    escapeId = `ESC-${String(next).padStart(3, '0')}`;
  }

  const steps = String(flags.steps)
    .split(/\s*(?:;|->|\r?\n)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  const { escapeRecord, diffRule } = buildEscapeArtifact({
    id: escapeId,
    title: String(flags.title),
    platform,
    exercised: cls !== 'never_exercised',
    observed: cls === 'observed_dismissed',
    dismissed: cls === 'observed_dismissed',
    steps,
    expected: String(flags.expected),
    actual: String(flags.observed),
    recordingPath: 'recording' in flags ? path.resolve(flags.recording) : null,
    filePattern: 'file-pattern' in flags ? String(flags['file-pattern']) : null,
    linePattern: 'line-pattern' in flags ? String(flags['line-pattern']) : null,
  });

  const escapePath = path.join(escapesDir, `${escapeId}.json`);
  const tmpEsc = `${escapePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpEsc, JSON.stringify(escapeRecord, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpEsc, escapePath);

  const diffRulesPath = path.join(qaDir, 'diff-rules.json');
  withFileLock(`${diffRulesPath}.lock`, () => {
    let doc = { schema_version: 1, rules: [] };
    if (isFile(diffRulesPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(diffRulesPath, 'utf8'));
        if (isObject(parsed) && Array.isArray(parsed.rules)) doc = parsed;
      } catch (e) {
        throw new Error(`${QA_DIR}/diff-rules.json is not valid JSON: ${e.message}`);
      }
    }
    const idx = doc.rules.findIndex((r) => r && r.id === diffRule.id);
    const nextRules = [...doc.rules];
    if (idx >= 0) nextRules[idx] = diffRule;
    else nextRules.push(diffRule);
    const tmpDr = `${diffRulesPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpDr, JSON.stringify({ ...doc, rules: nextRules }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpDr, diffRulesPath);
  });

  emitResult(
    deps,
    flags,
    {
      ok: true,
      id: escapeId,
      classification: escapeRecord.classification,
      escape_path: escapePath,
      diff_rules_path: diffRulesPath,
      escapeRecord,
      diffRule,
    },
    [
      `[mqa] escape ${escapeId} recorded (${escapeRecord.classification}) -> ${escapePath}`,
      `[mqa] memory rule ${diffRule.id} added to ${diffRulesPath}`,
    ],
  );
  return 0;
}

// ============================================================================
// PLATFORM DRIVER PREFLIGHT (`driver-preflight`)
// ============================================================================

const DRIVER_MODULES = {
  macos: './drivers/macos/driver.mjs',
  web: './drivers/web/driver.mjs',
  ios: './drivers/ios/driver.mjs',
  windows: './drivers/windows/driver.mjs',
  backend: './drivers/backend/driver.mjs',
};

export async function cmdDriverPreflight(flags, deps) {
  only(flags, 'platform', 'json');
  need(flags, 'platform');
  checkBoolFlag(flags, 'json');
  const platform = String(flags.platform).toLowerCase();
  if (!(platform in DRIVER_MODULES)) {
    throw new Error(`--platform must be one of ${Object.keys(DRIVER_MODULES).join(', ')}`);
  }
  const mod = await import(DRIVER_MODULES[platform]);
  const raw = await mod.preflight();
  const ok = Boolean(raw?.ok ?? raw?.ready ?? raw?.accessibility_trusted ?? (raw?.status === 'ready'));
  const payload = { ...raw, host_platform: raw?.platform ?? process.platform, platform, ok };
  const statusLabel = raw?.status || (ok ? 'ready' : 'not_ready');
  const detail = raw?.reason ? ` — ${raw.reason}` : '';
  emitResult(deps, flags, payload, [`[mqa] driver-preflight (${platform}): ${statusLabel}${detail}`]);
  return 0;
}

// ============================================================================
// LAYER 2 SECURITY GUARDRAIL (`security-scan`) & CLOSURE (`lock-and-learn`)
// ============================================================================

export function cmdSecurityScan(flags, deps) {
  only(flags, 'project', 'files', 'sca', 'json');
  need(flags, 'project');
  if ('files' in flags) need(flags, 'files');
  checkBoolFlag(flags, 'sca');
  checkBoolFlag(flags, 'json');

  const files = 'files' in flags
    ? String(flags.files).split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const result = runSastScaScan({
    projectDir: path.resolve(flags.project),
    files,
    runSca: flags.sca === true,
  });

  const status = result.ok ? 'PASS' : 'FAIL';
  const lines = [
    `[mqa] security-scan ${status}: scanned ${result.scanned_files} file(s) — ${result.counts.critical} critical, ${result.counts.high} high, ${result.counts.medium} medium advisory`,
    ...result.findings.map((f) => `  [${f.severity.toUpperCase()}] ${f.id} (${f.file}:${f.line}): ${f.message}`),
    ...(result.sca.enabled ? [`[mqa] SCA (${result.sca.status}): ${result.sca.note}`] : []),
  ];
  emitResult(deps, flags, result, lines);
  return result.exitCode;
}

export function cmdLockAndLearn(flags, deps) {
  only(flags, 'project', 'run', 'campaign-dir', 'write-rules', 'json');
  checkBoolFlag(flags, 'write-rules');
  checkBoolFlag(flags, 'json');
  const resolvedFlags = 'run' in flags ? withResolvedProject(flags) : (need(flags, 'project'), flags);
  if ('run' in flags) need(flags, 'run');
  if ('campaign-dir' in flags) need(flags, 'campaign-dir');

  const result = buildLockAndLearn({
    projectDir: path.resolve(resolvedFlags.project),
    runDir: 'run' in flags ? path.resolve(flags.run) : null,
    campaignDir: 'campaign-dir' in flags ? path.resolve(flags['campaign-dir']) : null,
    writeRules: flags['write-rules'] === true,
  });

  const lines = [
    `[mqa] lock-and-learn: ${result.suggestedDiffRules.length} new diff rule(s) suggested (${result.skippedDuplicates.length} duplicate(s) skipped), regression tests: ${result.regressionTestAudit.locked_with_tests}/${result.regressionTestAudit.total_fixes} locked`,
    ...result.regressionTestAudit.items
      .filter((i) => !i.has_regression_test)
      .map((i) => `  [missing-test] (${i.source}) ${i.id}: ${i.recommendation}`),
    ...(result.written ? [`[mqa] wrote ${result.written.rules_added} rule(s) to ${result.written.path} (total ${result.written.total_rules})`] : []),
    '',
    ...result.agentsMdSnippet.trimEnd().split('\n'),
  ];
  emitResult(deps, flags, result, lines);
  return 0;
}

// ============================================================================
// MASTER COMMAND REGISTRY (All 14 Plan 1A + 14 Upgraded + Compatible Aliases)
// ============================================================================

export const COMMANDS = {
  // Core Plan 1A commands (100% backward-compatible)
  init: cmdInit,
  'record-feature': cmdRecordFeature,
  'record-reading': cmdRecordReading,
  'record-run': cmdRecordRun,
  'record-run-reading': cmdRecordRunReading,
  dispute: cmdDispute,
  verifier: cmdVerifier,
  status: cmdStatus,
  check: cmdCheck,
  baseline: cmdBaseline,
  findings: cmdFindings,
  triage: cmdTriage,
  review: cmdReview,
  decide: cmdDecide,

  // Compatible aliases & standalone gate utilities
  start: cmdInit,
  'record-realworld': cmdRecordRun,
  'record-review': cmdVerifier,
  report: cmdCheck,
  'review-page': cmdReview,
  lint: cmdLint,
  'verify-ledger': cmdVerifyLedger,

  // Upgraded Wave 2/3 commands (Pillars 3 & 4, Stage 2 Fix Loop, Security, Drivers, Manifest)
  'record-ui': cmdRecordUi,
  'ui-lint': cmdUiLint,
  'ui-infer': cmdUiInfer,
  'ui-note': cmdUiNote,
  'record-state': cmdRecordState,
  'record-f2p-proof': cmdRecordF2pProofCli,
  'patch-audit': cmdPatchAudit,
  'impact-map': cmdImpactMap,
  'loop-record': cmdLoopRecord,
  'loop-status': cmdLoopStatus,
  escape: cmdEscape,
  'driver-preflight': cmdDriverPreflight,
  'security-scan': cmdSecurityScan,
  'lock-and-learn': cmdLockAndLearn,
  manifest: cmdManifest,
};

export const realDeps = {
  git: realGit,
  runFrameAudit,
  signatureCheck,
  now: () => new Date(),
  log: (line) => console.log(line),
};

export function printUsage(deps) {
  const lines = [
    'Usage: node scripts/mqa.mjs <command> [options]',
    '',
    'Core Gate Commands:',
    '  init (start)         Start a run, freeze locked checks, and hash the app build',
    '  record-feature       Record a feature observation against the feature map',
    '  record-reading       Record a tester or checker reading of feature evidence',
    '  record-run           Record a real-world run and execute the temporal video audit (alias: record-realworld)',
    '  record-run-reading   Record the independent checker reading of a real-world run',
    '  dispute              Record a dispute on a detected real-world anomaly',
    '  verifier             Record the independent checker verdict (alias: record-review)',
    '  status               Print current row and real-world cell verdicts',
    '  check (report)       Evaluate the run (exit 0 PASS, 2 FAIL, 3 INCOMPLETE)',
    '  baseline             Record a protected baseline snapshot in the ledger',
    '  findings             Print ranked findings and write issues.json',
    '  triage               Group findings under a cause or dismiss a non-crash cause',
    '  review (review-page) Render the plain-language owner review page',
    '  decide               Record an owner ruling (--row, --rule, --property) or --waive',
    '',
    'Upgraded Pillar 3, Pillar 4, Fix-Loop, Security & Driver Commands:',
    '  record-ui            Validate and record a UI adherence Measurement JSON',
    '  ui-lint              Scan source code for hard-coded colour and length literals',
    '  ui-infer             Propose majority-pattern UI rules from recorded measurements',
    '  ui-note              Record an advisory reader note for a UI screen/variant',
    '  record-state         Validate (4 guards) and record a TLA+/conform/PBT state check',
    '  record-f2p-proof     Record an anti-vacuity fail-to-pass pre-fix proof',
    '  patch-audit          Run Layer-A anti-gaming diff audit + diff-rules.json check',
    '  impact-map           Compute TDAD static impact-scoped checks for changed files',
    '  loop-record          Append a validated Stage 2 fix-loop ledger entry',
    '  loop-status          Compute Stage 2 exit verdict across a multi-round session',
    '  escape               Record a human-found escape and add a Memory Loop diff rule',
    '  driver-preflight     Probe toolchain readiness for macos, web, ios, windows, or backend',
    '  security-scan        Run Layer 2 deterministic SAST, secret, and optional npm audit SCA scan',
    '  lock-and-learn       Generate deduplicated diff rules, regression-test audit & AGENTS.md guardrails',
    '  manifest             Generate (--generate) or verify (--verify) MANIFEST.sha256',
    '  lint                 Validate project QA files without starting a run',
    '  verify-ledger        Verify ledger.jsonl hash chain (and optional external anchor)',
    '  help                 Show this help message (--help, -h)',
  ];
  for (const line of lines) deps.log(line);
  return 0;
}

export const MQA_BOOLEAN_FLAGS = [
  'json',
  'generate',
  'verify',
  'help',
  'draft',
  'sca',
  'write-rules',
  'skip-fixtures',
  'dismiss',
  'waive',
  'no-watch',
  'cache-assets',
];

export function main(argv, deps = realDeps) {
  try {
    if (Array.isArray(argv) && argv.length > 0 && (argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help')) {
      return printUsage(deps);
    }
    const { positional, flags } = parseArgs(argv, {
      booleanFlags: MQA_BOOLEAN_FLAGS,
      rejectDuplicates: true,
    });
    if (positional.length === 0 && flags.help === true) {
      return printUsage(deps);
    }
    const command = COMMANDS[positional[0]];
    if (!command) {
      throw new Error(`unknown command ${positional[0] === undefined ? '(none given)' : `"${positional[0]}"`}. Commands: ${Object.keys(COMMANDS).join(', ')}`);
    }
    if (positional.length > 1) {
      throw new Error(`unexpected argument "${positional[1]}". Put a value that has spaces inside quotes.`);
    }
    const result = command(flags, deps);
    if (result && typeof result.then === 'function') {
      return result.catch((e) => {
        deps.log(`[mqa] ERROR: ${e.message}`);
        return 1;
      });
    }
    return result;
  } catch (e) {
    deps.log(`[mqa] ERROR: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const result = main(process.argv.slice(2));
  if (result && typeof result.then === 'function') {
    result.then((code) => { process.exitCode = code; });
  } else {
    process.exitCode = result;
  }
}
