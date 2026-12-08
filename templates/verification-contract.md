# Project Verification Contract (`VERIFICATION.md`)

> Place at `<project>/VERIFICATION.md` (or `formal/VERIFICATION.md`) and include its path in
> `.qa/master-qa-loop/profile.json` -> `locked_paths`.
> In a git repository, this contract counts only once signed and committed by the owner.

---

## 1. Catastrophic Failure Promises (Never Ship)

List the 3-6 non-negotiable invariants for this application (cite specs/docs where available):

1. **No silent data loss or corruption:** Saved documents, preferences, and sync state are never lost or truncated across crashes, kills, relaunches, or concurrent writes.
2. **No double side effects / lost updates:** Retries, rapid double-clicks, or overlapping async responses never duplicate mutations or overwrite newer state with stale results.
3. **No wedged UI or infinite loading state:** Every async operation, sheet, modal, job, or stream reaches a clean terminal or cancelable state.
4. **No boundary or authorization violation:** Users never read or mutate data outside their authorized scope or active workspace.

---

## 2. Risk-Tier Path Rules (`Quick` / `Standard` / `Deep`)

| Risk Tier | Paths / Change Types | Required Verification Depth |
|---|---|---|
| **Quick (Low)** | Copy, docs, isolated styling tweaks, pure helpers | Existing state regressions + Tier 1 targeted checks |
| **Standard (Medium)** | Feature flows, ViewModels/reducers, API handlers | Update `.tla` actions / PBT generators + 4 mandatory guards + Tier 1 & Tier 2 replay |
| **Deep (High)** | `**/storage/**`, `**/sync/**`, `**/auth/**`, `**/billing/**`, `**/render/**`, `**/player/**` | Exhaustive `everystate` model check + broken `.cfg` mutation + real trace conform + bad trace rejection + PBT legitimacy rubric (>=12/15) + Tier 2 UI replay + independent state auditor |

---

## 3. Four Mandatory State Verification Guards

Every `state-check` pass recorded into the Error Checker ledger must satisfy:

1. **Owner Approval & Contract Lock:** `VERIFICATION.md` is listed in `locked_paths` and agent-authored properties/specs have explicit owner approval (`owner_approved: true`).
2. **Anthropic 3-Axis 15-Point PBT Legitimacy Rubric:** Non-crash PBT findings are scored `0..5` on `property_fidelity`, `input_realism`, and `bug_severity` (minimum `12/15` total, `>=3` per axis; lower scores park for owner intent ruling).
3. **Vacuity & `assume()` Discard Guard:** PBT runs execute `>=50` examples with `<=30%` `assume()` discard rate, `>=1` exercised transition, zero swallowed exceptions, and all required `Next ==` actions observed in valid traces.
4. **Two-Way Proof Guard:** Every property/spec must fail on a planted fault or broken `.cfg` mutation (`exit 10/11/12/13`), accept recorded real runs (`exit 0`), and reject a deliberately corrupted `bad_trace` and every archived incident trace (`exit 20/12/13`).

---

## 4. Runnable Commands

```sh
# Model check (expect exit 0)
everystate -workers auto -json -config formal/AppState.cfg formal/AppState.tla

# Broken mutation check ("See it fail", expect exit 10/11/12/13)
everystate -workers auto -json -config formal/AppStateBroken.cfg formal/AppState.tla

# Trace conformance (good trace -> exit 0; corrupted / incident trace -> exit 20/12/13)
everystate conform -json -config formal/AppState.cfg -trace traces/valid/run.jsonl formal/AppState.tla
everystate conform -json -config formal/AppState.cfg -trace traces/negative/bad.jsonl formal/AppState.tla
```

---

## 5. Incident Log & Counterexample Replay Mapping

Archive every escaped bug or state violation as a failing trace under `traces/incidents/` and link its replay row in `feature-map.json`:

- `traces/incidents/inc_001_example.jsonl` -> `replay_case_id: F-1` *(Replace with real incidents as escapes are captured.)*
