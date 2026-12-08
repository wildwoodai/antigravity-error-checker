import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { sha256, sha256File } from '../hashing.mjs';

export const TRIES_BEFORE_RESTART = 3;
export const MAX_ATTEMPTS_PER_CAUSE = 6;
export const DEFAULT_MAX_ROUNDS = 6;
export const DEFAULT_MAX_HOURS = 12;

export const LOOP_EXITS = Object.freeze([
  'CLEAN',
  'NEEDS_YOU',
  'OUT_OF_BUDGET',
  'STALLED',
  'OSCILLATION',
  'CONTINUE',
]);

export const ESCALATION_CLASSES = Object.freeze([
  'AMBIGUOUS_SPEC',
  'CONFLICTING_REQUIREMENTS',
  'EXHAUSTED_ATTEMPTS',
  'HIGH_RISK_CHANGE',
  'EXTERNAL_DEPENDENCY',
  'CHALLENGED_ORACLE',
  'OSCILLATION_UNRESOLVED',
]);

const ESCALATION_TO_REASON_CODE = Object.freeze({
  AMBIGUOUS_SPEC: 'ambiguous_expectation',
  CONFLICTING_REQUIREMENTS: 'ambiguous_expectation',
  EXHAUSTED_ATTEMPTS: 'attempts_exhausted',
  HIGH_RISK_CHANGE: 'hard_to_undo',
  EXTERNAL_DEPENDENCY: 'blocked_permission',
  CHALLENGED_ORACLE: 'checker_rejected_twice',
  OSCILLATION_UNRESOLVED: 'cycle_detected',
});

export const ESCAPE_CLASSES = Object.freeze([
  'never_exercised',
  'exercised_not_observed',
  'observed_dismissed',
]);

// ============================================================================
// ATTEMPT POLICY & FALSIFIED-HYPOTHESIS CARDS
// ============================================================================

/**
 * Build a Falsified-Hypothesis Card for a fresh-context restart after 3 failed tries.
 * Deliberately strips raw failed code diffs so the fresh agent does not anchor on broken code.
 */
export function buildFalsifiedHypothesisCard(cause, attempts = []) {
  const mine = attempts.filter((a) => a && a.cause === cause);
  const disproved = mine.map((a, idx) => ({
    attempt: a.attempt ?? idx + 1,
    hypothesis: String(a.hypothesis || a.suspected_root_cause || 'Unstated hypothesis'),
    outcome: String(a.status || 'failed'),
    falsified_by: String(
      a.rollback_reason ||
      a.failure_reason ||
      (Array.isArray(a.audit_script?.violations) && a.audit_script.violations.length
        ? a.audit_script.violations.map((v) => v.detail || v.rule).join('; ')
        : 'Target check still failed or regressed')
    ),
    regressed_checks: Array.isArray(a.regressed_checks) ? [...a.regressed_checks] : [],
    tabu_diff_hash: a.normalized_diff_hash || a.patch_sha256 || null,
  }));

  return {
    cause,
    attempts_prior: mine.length,
    directive:
      'Start from a clean diagnostic perspective. Do NOT repeat any disproved hypothesis or tabu patch below; gather runtime/log/debugger evidence before proposing a distinct root-cause mechanism.',
    disproved_hypotheses: disproved,
    tabu_diff_hashes: [...new Set(disproved.map((d) => d.tabu_diff_hash).filter(Boolean))],
    contains_failed_code: false,
  };
}

/**
 * Evaluate the deterministic attempt policy for a single cause:
 * 3 tries -> fresh restart with Falsified-Hypothesis Card -> 3 more tries -> auto-park.
 * Also immediately parks on 2 distinct checker rejections or explicit non-auto-fix triggers.
 */
export function evaluateAttemptPolicy(cause, entries = [], opts = {}) {
  const triesBeforeRestart = opts.triesBeforeRestart ?? TRIES_BEFORE_RESTART;
  const maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS_PER_CAUSE;

  const list = (Array.isArray(entries) ? entries : [])
    .map((e) => (e && e.type === 'fix-attempt' ? e.data : e))
    .filter((a) => a && a.cause === cause);

  // Count distinct checker/reviewer rejections
  const checkerRejections = list.filter(
    (a) => a.audit_reviewer?.verdict === 'reject' || a.checker_verdict === 'disagree'
  );
  const distinctRejectedHashes = new Set(
    checkerRejections.map((a) => a.normalized_diff_hash || a.patch_sha256 || String(a.attempt))
  );
  if (distinctRejectedHashes.size >= 2) {
    return {
      cause,
      action: 'auto_park',
      attempts: list.length,
      maxAttempts,
      freshStart: false,
      escalationClass: 'CHALLENGED_ORACLE',
      reason: `Independent verifier/reviewer rejected ${distinctRejectedHashes.size} distinct candidate patches`,
      falsifiedHypothesisCard: buildFalsifiedHypothesisCard(cause, list),
    };
  }

  if (opts.highRisk) {
    return {
      cause,
      action: 'auto_park',
      attempts: list.length,
      maxAttempts,
      freshStart: false,
      escalationClass: 'HIGH_RISK_CHANGE',
      reason: opts.highRiskReason || 'Fix requires a hard-to-undo or high-risk architectural change',
      falsifiedHypothesisCard: null,
    };
  }
  if (opts.ambiguousSpec) {
    return {
      cause,
      action: 'auto_park',
      attempts: list.length,
      maxAttempts,
      freshStart: false,
      escalationClass: 'AMBIGUOUS_SPEC',
      reason: opts.ambiguousReason || 'Expected behavior is ambiguous or unconfirmed',
      falsifiedHypothesisCard: null,
    };
  }
  if (opts.conflictingRequirements) {
    return {
      cause,
      action: 'auto_park',
      attempts: list.length,
      maxAttempts,
      freshStart: false,
      escalationClass: 'CONFLICTING_REQUIREMENTS',
      reason: opts.conflictReason || 'Two locked expectations contradict each other',
      falsifiedHypothesisCard: null,
    };
  }
  if (opts.externalDependency) {
    return {
      cause,
      action: 'auto_park',
      attempts: list.length,
      maxAttempts,
      freshStart: false,
      escalationClass: 'EXTERNAL_DEPENDENCY',
      reason: opts.externalReason || 'Blocked on OS permission, external service, or unobservable hardware',
      falsifiedHypothesisCard: null,
    };
  }

  const count = list.length;
  if (count >= maxAttempts) {
    return {
      cause,
      action: 'auto_park',
      attempts: count,
      maxAttempts,
      freshStart: false,
      escalationClass: 'EXHAUSTED_ATTEMPTS',
      reason: `Exhausted ${count}/${maxAttempts} repair attempts (including fresh-context restart)`,
      falsifiedHypothesisCard: buildFalsifiedHypothesisCard(cause, list),
    };
  }

  if (count === triesBeforeRestart) {
    return {
      cause,
      action: 'fresh_restart',
      attempts: count,
      nextAttempt: count + 1,
      maxAttempts,
      freshStart: true,
      escalationClass: null,
      reason: `Reached ${triesBeforeRestart} attempts in one context; forcing fresh-context restart with Falsified-Hypothesis Card`,
      falsifiedHypothesisCard: buildFalsifiedHypothesisCard(cause, list),
    };
  }

  return {
    cause,
    action: count < triesBeforeRestart ? 'retry_same_context' : 'retry_fresh_context',
    attempts: count,
    nextAttempt: count + 1,
    maxAttempts,
    freshStart: false,
    escalationClass: null,
    reason: null,
    falsifiedHypothesisCard: count > triesBeforeRestart ? buildFalsifiedHypothesisCard(cause, list) : null,
  };
}

/**
 * Construct a standardized `fix-parked` ledger entry using one of the 7 typed escalation classes.
 */
export function buildParkedRecord({
  round,
  cause,
  escalationClass,
  summary,
  attemptsTried = 0,
  decisionNeeded,
  recommendedCommand = null,
  rejectedPatches = [],
  falsifiedHypothesisCard = null,
}) {
  if (!ESCALATION_CLASSES.includes(escalationClass)) {
    throw new Error(`unknown escalationClass "${escalationClass}" (expected one of: ${ESCALATION_CLASSES.join(', ')})`);
  }
  return {
    round: Number(round ?? 0),
    cause: String(cause),
    escalation_class: escalationClass,
    reason_code: ESCALATION_TO_REASON_CODE[escalationClass],
    summary: String(summary || ''),
    attempts_tried: Number(attemptsTried),
    decision_needed: String(decisionNeeded || 'Review evidence and advise next step'),
    recommended_command: recommendedCommand,
    rejected_patches: Array.isArray(rejectedPatches) ? [...rejectedPatches] : [],
    falsified_hypothesis_card: falsifiedHypothesisCard,
  };
}

// ============================================================================
// FORMAL OSCILLATION DETECTION: STATE HASH S_t, TABU PATCHES & G_conflict
// ============================================================================

/**
 * Compute deterministic global failure-set state hash S_t over sorted unique active failing fingerprints.
 */
export function computeFailureSetHash(failingFingerprints = []) {
  const unique = [...new Set((failingFingerprints || []).map(String).filter(Boolean))].sort();
  if (unique.length === 0) return 'CLEAN_EMPTY_SET';
  return sha256(unique.join('|'));
}

/**
 * Detect exact state-set cycles S_t == S_k (for k < t) across round snapshots.
 * Each snapshot: `{ round, failingFingerprints: string[] }`.
 */
export function detectStateCycle(roundSnapshots = []) {
  const seen = new Map();
  for (const snap of roundSnapshots) {
    const fps = [...new Set((snap.failingFingerprints || []).map(String).filter(Boolean))].sort();
    if (fps.length === 0) continue; // Clean state is not a failure cycle
    const stateHash = computeFailureSetHash(fps);
    if (seen.has(stateHash)) {
      return {
        cycleDetected: true,
        currentRound: snap.round,
        matchedRound: seen.get(stateHash),
        stateHash,
        failingFingerprints: fps,
      };
    }
    seen.set(stateHash, snap.round);
  }
  return {
    cycleDetected: false,
    currentRound: roundSnapshots.length ? roundSnapshots.at(-1).round : null,
    matchedRound: null,
    stateHash: roundSnapshots.length ? computeFailureSetHash(roundSnapshots.at(-1).failingFingerprints) : 'CLEAN_EMPTY_SET',
    failingFingerprints: roundSnapshots.length ? [...new Set(roundSnapshots.at(-1).failingFingerprints || [])].sort() : [],
  };
}

/**
 * Tabu-patch check: block a candidate patch whose normalizedDiffHash matches any previously
 * reverted, failed, or rejected attempt.
 */
export function checkTabuPatch(normalizedDiffHash, entries = [], cause = null) {
  if (!normalizedDiffHash) return { blocked: false, code: null, matchedAttempt: null };
  const attempts = (Array.isArray(entries) ? entries : [])
    .map((e) => (e && e.type === 'fix-attempt' ? e.data : e))
    .filter((a) => a && (!cause || a.cause === cause));

  const failedStatuses = new Set(['failed_check', 'regressed', 'audit_rejected', 'rolled_back']);
  for (const a of attempts) {
    if (!failedStatuses.has(a.status)) continue;
    const h = a.normalized_diff_hash || a.patch_sha256;
    if (h && h === normalizedDiffHash) {
      return {
        blocked: true,
        code: 'REPEAT_BLOCKED',
        hash: normalizedDiffHash,
        matchedAttempt: a.attempt ?? null,
        matchedRound: a.round ?? null,
        detail: `Candidate patch matches tabu normalized diff hash ${normalizedDiffHash.slice(0, 12)} from prior failed attempt #${a.attempt ?? '?'}`,
      };
    }
  }
  return { blocked: false, code: null, matchedAttempt: null };
}

/**
 * Build directed regression coupling graph G_conflict (edge A -> B when fixing A broke B)
 * and detect all directed cycles (such as A <-> B oscillation).
 * For each cycle, decides whether to auto-merge into one joint constrained fix or emit OSCILLATION_UNRESOLVED.
 */
export function analyzeConflictGraph(entries = []) {
  const attempts = (Array.isArray(entries) ? entries : [])
    .map((e) => (e && e.type === 'fix-attempt' ? e.data : e))
    .filter(Boolean);

  const edges = new Map(); // causeA -> Set<causeB>
  const edgeEvidence = [];
  const failedJointGroups = new Set();

  const addEdge = (from, to, meta) => {
    if (!from || !to || from === to) return;
    if (!edges.has(from)) edges.set(from, new Set());
    edges.get(from).add(to);
    edgeEvidence.push({ from, to, ...meta });
  };

  for (const a of attempts) {
    // Track joint constrained attempts that already failed
    if (Array.isArray(a.joint_causes) && a.joint_causes.length >= 2) {
      const jointKey = [...new Set(a.joint_causes.map(String))].sort().join('+');
      if (['failed_check', 'regressed', 'audit_rejected', 'rolled_back'].includes(a.status)) {
        failedJointGroups.add(jointKey);
      }
    }

    const regressedTargets = new Set();
    if (Array.isArray(a.regressed_causes)) {
      for (const rc of a.regressed_causes) if (rc) regressedTargets.add(String(rc));
    }
    if (Array.isArray(a.nearby_results)) {
      for (const nr of a.nearby_results) {
        if (nr && (nr.verdict === 'FAILED' || nr.verdict === 'not-working')) {
          regressedTargets.add(String(nr.cause || nr.id));
        }
      }
    }
    for (const target of regressedTargets) {
      addEdge(String(a.cause), target, { round: a.round ?? null, attempt: a.attempt ?? null, patch: a.patch_file ?? null });
    }
  }

  // Find elementary cycles via DFS (canonicalized by sorted node set to avoid duplicates)
  const cyclesByKey = new Map();
  const nodes = [...edges.keys()].sort();

  const dfs = (start, current, pathStack, visitedInPath) => {
    const neighbors = edges.get(current);
    if (!neighbors) return;
    for (const next of neighbors) {
      if (next === start && pathStack.length >= 2) {
        const key = [...pathStack].sort().join('+');
        if (!cyclesByKey.has(key)) {
          cyclesByKey.set(key, [...pathStack]);
        }
      } else if (!visitedInPath.has(next) && pathStack.length < 8) {
        visitedInPath.add(next);
        pathStack.push(next);
        dfs(start, next, pathStack, visitedInPath);
        pathStack.pop();
        visitedInPath.delete(next);
      }
    }
  };

  for (const node of nodes) {
    dfs(node, node, [node], new Set([node]));
  }

  const cycles = [];
  const jointMerges = [];
  const unresolvedOscillations = [];

  for (const [key, members] of cyclesByKey) {
    const sortedMembers = [...members].sort();
    const alreadyTriedJoint = failedJointGroups.has(key);
    const info = {
      key,
      causes: sortedMembers,
      joint_id: `JOINT:${key}`,
      already_tried_joint: alreadyTriedJoint,
      action: alreadyTriedJoint ? 'emit_oscillation_exit' : 'merge_joint_fix',
    };
    cycles.push(info);
    if (alreadyTriedJoint) unresolvedOscillations.push(info);
    else jointMerges.push(info);
  }

  return {
    edges: Object.fromEntries([...edges.entries()].map(([k, v]) => [k, [...v].sort()])),
    edgeEvidence,
    cycles,
    jointMerges,
    unresolvedOscillations,
  };
}

// ============================================================================
// F2P PRE-FIX PROOF VALIDATION (ANTI-VACUITY)
// ============================================================================

/**
 * Validate a `f2p-proof` record proving a fix's check FAILED on the pre-fix build and PASSED on the post-fix build.
 */
export function validateF2pProof(proof) {
  const reasons = [];
  if (!proof || typeof proof !== 'object') {
    return { ok: false, reasons: ['missing f2p-proof record'] };
  }
  if (!proof.check_id) reasons.push('f2p-proof missing check_id');
  if (!proof.pre_fix_build_id) reasons.push('f2p-proof missing pre_fix_build_id');
  if (!proof.post_fix_build_id) reasons.push('f2p-proof missing post_fix_build_id');
  if (proof.pre_fix_build_id && proof.post_fix_build_id && proof.pre_fix_build_id === proof.post_fix_build_id) {
    reasons.push('pre_fix_build_id and post_fix_build_id are identical (no rebuild occurred)');
  }
  const preFail = ['fail', 'failed', 'not-working'].includes(String(proof.pre_fix_verdict || '').toLowerCase());
  const postPass = ['pass', 'passed', 'working'].includes(String(proof.post_fix_verdict || '').toLowerCase());
  if (!preFail) {
    reasons.push(`vacuous check: pre_fix_verdict was "${proof.pre_fix_verdict}" (must fail on unfixed build)`);
  }
  if (!postPass) {
    reasons.push(`fix unverified: post_fix_verdict was "${proof.post_fix_verdict}" (must pass on patched build)`);
  }
  return { ok: reasons.length === 0, reasons };
}

// ============================================================================
// YUBIKEY-SAFE PATCH-FILE WORKFLOW (ZERO `git commit` EVER!)
// ============================================================================

function runGit(repoDir, args) {
  // Never pass signing overrides, never run git commit/tag/config!
  const forbidden = new Set(['commit', 'tag', 'config', 'rebase', 'cherry-pick', 'push']);
  if (args.length > 0 && forbidden.has(args[0])) {
    throw new Error(`Refused git subcommand "${args[0]}": loop-control never commits, tags, pushes, or alters git config`);
  }
  return execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Export working-tree changes as a unified `.patch` file with SHA-256 checksum (never commits).
 */
export function exportPatch({ repoDir, outPath, baseRef = null, paths = [] }) {
  const args = ['diff', '--binary'];
  if (baseRef) args.push(String(baseRef));
  if (Array.isArray(paths) && paths.length > 0) args.push('--', ...paths);
  const diffText = runGit(repoDir, args);
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, diffText, 'utf8');
  const digest = sha256(diffText);
  return {
    patchPath: path.resolve(outPath),
    sha256: digest,
    bytes: Buffer.byteLength(diffText, 'utf8'),
    empty: diffText.trim().length === 0,
  };
}

/**
 * Verify that an on-disk `.patch` file matches its recorded SHA-256 digest.
 */
export function verifyPatchSha256(patchPath, expectedSha256) {
  if (!patchPath || !fs.existsSync(patchPath)) {
    return { ok: false, actual: null, reason: `patch file not found: ${patchPath}` };
  }
  const actual = sha256File(patchPath);
  if (actual !== expectedSha256) {
    return { ok: false, actual, reason: `patch sha256 mismatch (expected ${expectedSha256}, got ${actual})` };
  }
  return { ok: true, actual, reason: null };
}

/**
 * Apply a verified `.patch` file onto a working copy using `git apply` (never commits).
 */
export function applyPatch({ repoDir, patchPath, expectedSha256 = null, checkOnly = false }) {
  if (expectedSha256) {
    const v = verifyPatchSha256(patchPath, expectedSha256);
    if (!v.ok) throw new Error(v.reason);
  }
  if (!fs.existsSync(patchPath)) throw new Error(`patch file not found: ${patchPath}`);
  const absPatch = path.resolve(patchPath);
  runGit(repoDir, ['apply', '--check', absPatch]);
  if (!checkOnly) {
    runGit(repoDir, ['apply', absPatch]);
  }
  return { ok: true, applied: !checkOnly, patchPath: absPatch };
}

/**
 * Cleanly revert a previously applied `.patch` file using `git apply -R`.
 */
export function revertPatch({ repoDir, patchPath }) {
  if (!fs.existsSync(patchPath)) throw new Error(`patch file not found: ${patchPath}`);
  const absPatch = path.resolve(patchPath);
  runGit(repoDir, ['apply', '-R', '--check', absPatch]);
  runGit(repoDir, ['apply', '-R', absPatch]);
  return { ok: true, reverted: true, patchPath: absPatch };
}

/**
 * Archive a rejected/rolled-back patch into `rejectedDir` with metadata (never silently deleted!).
 */
export function archiveRejectedPatch({ patchPath, rejectedDir, cause, attempt, reason, metadata = {} }) {
  if (!patchPath || !fs.existsSync(patchPath)) {
    throw new Error(`cannot archive missing patch: ${patchPath}`);
  }
  fs.mkdirSync(rejectedDir, { recursive: true });
  const safeCause = String(cause || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
  const baseName = `${safeCause}-attempt-${attempt ?? 0}-${sha256File(patchPath).slice(0, 8)}`;
  const destPatch = path.join(rejectedDir, `${baseName}.patch`);
  const destMeta = path.join(rejectedDir, `${baseName}.meta.json`);
  fs.copyFileSync(patchPath, destPatch);
  const metaDoc = {
    cause,
    attempt: attempt ?? null,
    reason: String(reason || ''),
    patch_sha256: sha256File(destPatch),
    archived_at: new Date().toISOString(),
    ...metadata,
  };
  fs.writeFileSync(destMeta, JSON.stringify(metaDoc, null, 2) + '\n', 'utf8');
  return { patchPath: destPatch, metaPath: destMeta, sha256: metaDoc.patch_sha256 };
}

// ============================================================================
// ESCAPE WORKFLOW & MEMORY LOOP (`diff-rules.json` GENERATOR)
// ============================================================================

/**
 * Classify a human-found escaped bug into the 3-way root-cause taxonomy.
 */
export function classifyEscape({ exercised, observed, dismissed }) {
  if (!exercised) {
    return {
      classification: 'never_exercised',
      remediation: 'Add a permanent feature row / real-world case covering this trigger, clip, or state sequence.',
    };
  }
  if (!observed) {
    return {
      classification: 'exercised_not_observed',
      remediation: 'Upgrade detector/capture/telemetry instrumentation (e.g., full-display ROI, 60fps PTS, or new assertion channel) and pin recording as known_bad.',
    };
  }
  return {
    classification: dismissed ? 'observed_dismissed' : 'exercised_not_observed',
    remediation: dismissed
      ? 'Tighten gate/triage rules so this anomaly class cannot be waived or dismissed without owner sign-off, and add to calibration set.'
      : 'Strengthen oracle assertion so the observed mismatch reliably fails the gate.',
  };
}

/**
 * Generate both a permanent escape regression case record and a Memory-Loop `diff-rules.json` entry.
 */
export function buildEscapeArtifact({
  id,
  title,
  platform,
  exercised = false,
  observed = false,
  dismissed = false,
  steps = [],
  expected,
  actual,
  recordingPath = null,
  filePattern = null,
  linePattern = null,
  checkGuidance = null,
}) {
  if (!id || !title) throw new Error('escape artifact requires id and title');
  const { classification, remediation } = classifyEscape({ exercised, observed, dismissed });
  const recordingSha256 = recordingPath && fs.existsSync(recordingPath) ? sha256File(recordingPath) : null;

  const escapeRecord = {
    schema_version: 1,
    id: String(id),
    title: String(title),
    platform: String(platform || 'unknown'),
    classification,
    remediation,
    steps: Array.isArray(steps) ? steps : [],
    expected: String(expected || ''),
    actual: String(actual || ''),
    recording_sha256: recordingSha256,
    must_fail_before_fix: true,
    added_to_planted_faults: true,
    created_at: new Date().toISOString().slice(0, 10),
  };

  const diffRule = {
    id: `DR-${String(id).replace(/[^A-Za-z0-9_-]/g, '-')}`,
    file_pattern: filePattern || '.*',
    line_pattern: linePattern || null,
    severity: 'warn',
    check: checkGuidance || `Guard against escaped defect ${id} (${title}): verify ${expected || 'invariant holds'}.`,
    origin_escape_id: String(id),
    last_hit_date: null,
  };

  return { escapeRecord, diffRule };
}

// ============================================================================
// AUTHORITATIVE STAGE 2 EXIT DECISION ENGINE
// ============================================================================

/**
 * Compute the authoritative Stage 2 loop exit decision:
 * `CLEAN` | `NEEDS_YOU` | `OUT_OF_BUDGET` | `STALLED` | `OSCILLATION` | `CONTINUE`.
 */
export function evaluateLoopExit({
  round = 0,
  maxRounds = DEFAULT_MAX_ROUNDS,
  elapsedHours = 0,
  maxHours = DEFAULT_MAX_HOURS,
  openActionableIssues = [],
  parkedIssues = [],
  unshownRows = [],
  newlyBroken = [],
  verifierAgreed = false,
  fixturesHealthy = true,
  integrityClean = true,
  wideningComplete = false,
  wideningFoundNew = false,
  roundSnapshots = [],
  roundProgress = [], // [{ round, verifiedCount, openActionableNetOfNewlyVisible }]
  attemptEntries = [],
}) {
  // 1. Formal oscillation check: conflict graph unresolved cycles OR state-set revisit
  const conflict = analyzeConflictGraph(attemptEntries);
  const stateCycle = detectStateCycle(roundSnapshots);

  if (conflict.unresolvedOscillations.length > 0) {
    return {
      exit: 'OSCILLATION',
      reason: `Unresolved A<->B regression cycle after joint fix attempt: ${conflict.unresolvedOscillations.map((c) => c.causes.join(' <-> ')).join('; ')}`,
      conflict,
      stateCycle,
      jointMerges: conflict.jointMerges,
    };
  }
  if (stateCycle.cycleDetected && conflict.jointMerges.length === 0) {
    return {
      exit: 'OSCILLATION',
      reason: `Global failing-check state repeated (round ${stateCycle.currentRound} matches round ${stateCycle.matchedRound}, state hash ${stateCycle.stateHash.slice(0, 12)})`,
      conflict,
      stateCycle,
      jointMerges: [],
    };
  }

  const actionableCount = openActionableIssues.length;
  const parkedCount = parkedIssues.length;
  const unshownCount = unshownRows.length;
  const regressionsCount = newlyBroken.length;

  // 2. Strict CLEAN exit (requires zero actionable, zero parked, zero unshown, zero regressions,
  //    clean integrity, checker agree, fixtures healthy, and post-clean widening clean!)
  if (
    actionableCount === 0 &&
    parkedCount === 0 &&
    unshownCount === 0 &&
    regressionsCount === 0 &&
    integrityClean &&
    verifierAgreed &&
    fixturesHealthy &&
    wideningComplete &&
    !wideningFoundNew
  ) {
    return {
      exit: 'CLEAN',
      reason: 'Nothing open that these checks can find (full sweep, independent checker, calibration fixtures, and widening all passed).',
      conflict,
      stateCycle,
      jointMerges: [],
    };
  }

  // 3. NEEDS_YOU exit: nothing auto-fixable remains, and what remains needs the owner
  if (
    actionableCount === 0 &&
    regressionsCount === 0 &&
    (parkedCount > 0 || unshownCount > 0)
  ) {
    return {
      exit: 'NEEDS_YOU',
      reason: `No auto-fixable Rank 1-3 issues remain; ${parkedCount} parked item(s) and ${unshownCount} unshown/blocked row(s) require owner decision.`,
      conflict,
      stateCycle,
      jointMerges: [],
    };
  }

  // 4. Budget exhaustion check (rounds or wall-clock hours)
  if (round >= maxRounds || elapsedHours >= maxHours) {
    const limitKind = round >= maxRounds ? `round cap (${round}/${maxRounds})` : `time cap (${elapsedHours}h/${maxHours}h)`;
    return {
      exit: 'OUT_OF_BUDGET',
      reason: `Reached ${limitKind} with ${actionableCount} open issue(s) and ${regressionsCount} regression(s) unresolved. Not called done.`,
      conflict,
      stateCycle,
      jointMerges: conflict.jointMerges,
    };
  }

  // 5. STALLED check: two consecutive rounds achieved zero net progress (delta V <= 0 and delta O >= 0)
  if (roundProgress.length >= 3) {
    const last3 = roundProgress.slice(-3);
    const noGain1 = (last3[1].verifiedCount <= last3[0].verifiedCount) &&
      (last3[1].openActionableNetOfNewlyVisible >= last3[0].openActionableNetOfNewlyVisible);
    const noGain2 = (last3[2].verifiedCount <= last3[1].verifiedCount) &&
      (last3[2].openActionableNetOfNewlyVisible >= last3[1].openActionableNetOfNewlyVisible);
    if (noGain1 && noGain2 && (actionableCount > 0 || regressionsCount > 0)) {
      return {
        exit: 'STALLED',
        reason: `Two consecutive rounds (rounds ${last3[1].round} and ${last3[2].round}) achieved zero net verified progress.`,
        conflict,
        stateCycle,
        jointMerges: conflict.jointMerges,
      };
    }
  }

  // 6. Otherwise CONTINUE
  return {
    exit: 'CONTINUE',
    reason: conflict.jointMerges.length > 0
      ? `Continue into round ${round + 1} with ${conflict.jointMerges.length} auto-merged joint conflict cause(s).`
      : actionableCount === 0 && !wideningComplete
        ? 'All issues resolved; run post-clean widening pass before CLEAN exit.'
        : `Continue into round ${round + 1} (${actionableCount} actionable issue(s), ${regressionsCount} regression(s)).`,
    nextRound: round + 1,
    conflict,
    stateCycle,
    jointMerges: conflict.jointMerges,
  };
}
