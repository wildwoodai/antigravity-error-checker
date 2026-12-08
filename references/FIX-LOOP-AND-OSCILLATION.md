# Guarded Fix Loop, Regression Protection & Oscillation Control

This protocol governs the guarded fix loop across `mqa.mjs` commands `baseline`, `triage`, `record-f2p-proof`, `impact-map`, `patch-audit`, `loop-record`, `loop-status`, `check`, and `report`.

---

## 1. Round-by-Round Lifecycle

### Round 0 (Baseline — Zero Edits)
1. Run `mqa driver-preflight --platform <p> --json` and `mqa manifest --verify --json`.
2. Open Round 0 (`mqa init --project <dir> --run <round0Dir>`, alias `mqa start`) and report concise status updates in chat (plus `mqa status` / `mqa findings` as evidence lands).
3. Map features/contracts (`feature-map.json`), applicable design rules (`design-contract.json`), opt-in video cases (`real-world.json`, empty for non-video apps), and state contracts (`VERIFICATION.md`).
4. Run full untouched sweep across all applicable pillars → run independent `ec-checker` → lock baseline via `mqa baseline --project <dir> --run <round0Dir>`. Every passing feature, real-world cell, UI pair, and state check enters the **Protected List**.
5. First run on a new app: emit `mqa review-page --project <dir> --run <round0Dir> --out <round0Dir>/review.html` and stop once for owner approval & signed commit of the locked specs.
6. Run `mqa triage` to reproduce, group by root cause, score non-crash/non-glitch findings on the **15-point PBT legitimacy rubric** (`>= 12/15`, `>= 3/axis`; lower scores park as `AMBIGUOUS_SPEC`), and rank:
   - **Rank 1:** Crashes, hangs, data loss, whole-screen glitches, critical security/state violations.
   - **Rank 2:** Features failing an independent expectation (`owner`, `spec`, `docs`, `platform`, `previous-release`) + baseline regressions.
   - **Rank 3:** Measured deviations from confirmed design rules.
   - **Rank 4:** Code-only observations, inferred unconfirmed UI rules, advisory `ui-note` items (listed for owner; never auto-fixed).

### Rounds 1..N (Fix, Guard & Verify)
For each round (recorded in `<sessionDir>/round-<N>/` with a fresh `ledger.jsonl` per rebuilt build):
1. Record `mqa loop-record --kind phase` (`plan`) and `fix-plan` entries (suspected root cause, ordered steps `S1..Sk`, target files, `around_checks` from `mqa impact-map`, reversibility).
2. **Pre-Fix Fail Proof (Mandatory):** Confirm the target check fails on the pre-fix build and record `mqa record-f2p-proof --project <dir> --run <runDir> --cause <id> --check <checkId> --pre-build <sha> --pre-verdict fail --evidence <file> --context <ctx>`.
3. **Causal Diagnosis Before Editing:** Fixer writes `diagnosis.json` citing live runtime/log/debugger evidence explaining *why* the defect occurs (preventing symptom clamping).
4. **Patch & Two-Layer Audit:**
   - Export unified diff to `<runDir>/patches/<cause>-a<k>.patch` (NO `git commit`).
   - **Layer A (Mechanical):** `mqa patch-audit --project <dir> --patch <file> --claim "<summary>" --json` — rejects locked-path edits, deleted/skipped tests, weakened assertions, relaxed thresholds, `diff-rules.json` violations, and `CODE_ONLY_EXCUSES` claims.
   - **Layer B (Semantic Blind Review):** Invoke `ec-patch-reviewer` (`model: inherit`, fresh context, no fixer notes) for `ACCEPT | REJECT | FLAG_OWNER`.
5. **Local Verification & Immediate Regression Rollback:**
   - Apply patch (`git apply`), rebuild, re-run the target check (must flip FAIL → PASS) + every impacted protected check returned by `mqa impact-map --project <dir> --files <csv> --json` + smoke check.
   - Run 3–5 diff-scoped mutation checks on changed lines for Rank-1/2 fixes to ensure the test catches real regressions.
   - If **any** protected check fails (`newly_broken`), immediately revert (`git apply -R`), log `fix-attempt` with `status: "rolled_back"` and exact `rollback_reason`, and feed the regression constraint back to the fixer.
6. **End-of-Round Rebuild & Full Protected Sweep:** Rebuild cleanly in `<sessionDir>/round-<N+1>/`, re-run the entire protected list (both `feature` and `ui-drift` regressions, comparing `r0_baseline_*` vs `r<N>_after_*`), and dispatch independent `ec-checker` (+ `ec-state-auditor` if state specs touched).

---

## 2. Attempt Policy, Falsified-Hypothesis Cards & Cycle Detection

Query `node "${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/mqa.mjs" loop-status --project <dir> --session <sessionDir> --json` after every attempt and round:

| Rule | Trigger | Deterministic Action |
|---|---|---|
| **Tries 1–3** | Attempt `< 3` fails or regresses | Retry with exact failure/regression constraint; block any patch whose normalized diff hash is in `tabu_diff_hashes` (`REPEAT_BLOCKED`). |
| **Fresh-Start Reset** | Attempt `=== 3` fails | Spawn a brand-new fixer context given ONLY a **Falsified-Hypothesis Card** (disproved hypotheses + falsifying evidence + `tabu_diff_hashes`; **zero raw failed code** so it does not anchor on broken edits) for up to 3 more tries (max `6`). |
| **Immediate Auto-Park** | `AMBIGUOUS_SPEC`, `CONFLICTING_REQUIREMENTS`, `HIGH_RISK_CHANGE` (data migration, signing/entitlements, removing visible behavior), `EXTERNAL_DEPENDENCY` (OS permission/hardware), or **2 distinct checker/reviewer rejections** (`CHALLENGED_ORACLE`) | Record `mqa loop-record --kind fix-parked` immediately with `decision_needed` and present clear options to the owner in chat (and via `mqa review-page --out <runDir>/review.html`). |
| **Failure-Vector Cycle (`OSCILLATION`)** | Exact hash `S_t` of open failure fingerprints repeats (`A -> B -> A` thrash) | Halt alternating patches immediately; inspect Conflict Graph `G_conflict` — either merge coupled causes into one joint fix or park as `OSCILLATION_UNRESOLVED`. |
| **Stall Guard (`STALLED`)** | 2 consecutive rounds close 0 issues (excluding `newly_visible`) | Stop loop cleanly; report missing instrument or root blocker. |
| **Bug-Class Churn / Red-Team Convergence (`ARCH_PIVOT_REQUIRED`)** | Same bug class (e.g. static regex/lexer/shell-parser bypass) re-opens across `>= 2` consecutive `ec-checker` or `ec-state-auditor` rounds | Stop permutation whack-a-mole immediately; pivot once to a fail-closed architectural boundary or exit cleanly (`NEEDS_YOU` / `OUT_OF_BUDGET`) and ask the user before running additional rounds. |
| **Budget Cap (`OUT_OF_BUDGET`)** | Configured `maxRounds` (default `3`, CLI fallback `6`, ceiling `10`) across **all** `ec-checker` + `ec-state-auditor` rounds combined, or `12` hours reached | Stop cleanly; print open items, residual blind spots, and patches ready for review, and ask the user before continuing. |

---

## 3. Widening Before `CLEAN` & Honest Terminal Exits

Zero open issues only proves current checks stopped firing. Before recording `loop-exit` = `CLEAN`, run **one widening pass**:
1. *(Video/media apps only)* Verify all `known_bad` (TPR) and `known_good` (TNR) fixtures calibrate cleanly.
2. Verify planted faults catch rate (broken feature assertion / altered UI measurement / broken TLA+ `.cfg` / injected glitch frame if video-enabled).
3. Run an unscripted exploratory pass exercising real edge cases (UI navigation/inputs or API/CLI boundary payloads); any new defect reopens the loop.

**Allowed Terminal Exits:** `CLEAN` (*"Nothing open that these checks can find"* — requires 0 `blocked`/`inconclusive`/`untested` unless ruled `spot-check-only`, 0 `newly_broken`, independent `ec-checker` `agree`), `NEEDS_YOU`, `OUT_OF_BUDGET`, `STALLED`, `OSCILLATION`.
