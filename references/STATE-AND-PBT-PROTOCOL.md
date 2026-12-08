# Formal State-Machine & Property-Based Testing Protocol (`everystate` + PBT)

Absorbs the full `everystate-ephyra` methodology into Error Checker's unified ledger via `mqa record-state` and `ec-state-auditor`.

---

## 1. Risk-Scaled Tiers (`VERIFICATION.md`)

Read `<project>/VERIFICATION.md` (or scaffold from `${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/templates/verification-contract.md` and add to `profile.json` → `locked_paths`). Scale rigor by **change blast radius**:

| Risk Tier | Paths / Change Types | Required State Verification Scope |
|---|---|---|
| **Quick (Low)** | Copy, docs, isolated pure helpers, low-risk tweaks | Re-run existing state regressions + `traces/incidents/` corpus. Skip authoring new TLA+ specs. |
| **Standard (Medium)** | Ordinary features, ViewModels, reducers, API handlers | Update touched `.tla` actions & PBT generators + all 4 mandatory guards + Tier 1 & Tier 2 replay + recommended `ec-state-auditor` pass. |
| **Deep (High)** | `**/billing/**`, `**/auth/**`, `**/sync/**`, `**/storage/**`, `**/render/**`, `**/player/**`, `**/updater/**`, IPC/sandbox | Exhaustive `everystate` model check + broken `.cfg` per guard + shadow-model PBT + coverage hill-climbing + **Security Invariant Layer** + Tier 2/2.5 replay + **mandatory `ec-state-auditor` fresh-context audit**. |

---

## 2. Two-Tier + Tier 2.5 Verification Architecture

1. **Formal Design Model (`everystate` TLA+ / PlusCal):**
   - Use **raw TLA+** for reactive event machines (multi-tab, gestures, menus, modals) and **PlusCal** (`everystate pcal --check`) for multi-`await` procedural pipelines.
   - Split every `await`, lock release, non-atomic read-modify-write, IPC boundary, and crash/kill point into separate actions with exact `file:line` header comments. Avoid nested `\E` in `Next` so counterexamples preserve action names.
   - Budget: target `< 100k` distinct states / `< 5s`. Separate `SpecSafety.cfg` (`SYMMETRY` + `CONSTRAINT`) from `SpecLiveness.cfg` (`WF`/`SF`, **never `SYMMETRY`**). Pass `-noconstraints` to `everystate conform` when real traces exceed small checking bounds.
2. **Tier 1 — Fast Headless Core + Coverage Hill-Climbing (1k–50k traces/min):**
   - Drive real ViewModels/reducers/services via Rust Ephyra (direct or persistent stdin/stdout JSONL worker for SwiftPM, Node/Bun, `.NET`/ASan C++), Hypothesis (Python), `fast-check` (TS/JS), or Swift PBT.
   - **Shadow-Model Generators:** ~80% enabled valid transitions + ~20% adversarial out-of-state actions (double-tap while submitting, stale async response, kill mid-write).
   - **One-Check-Per-Process Rule:** Never call the native Rust `everystate` crate repeatedly in one process; use CLI subprocesses or persistent isolated WASM worker (`conform_worker.mjs`).
   - Collect coverage (`llvm-cov`, `NODE_V8_COVERAGE`/`c8`, `coverlet`, Ephyra `coverage` feature) and feed uncovered error/cancel/recovery branches back into `<Spec>.tla` and generators.
3. **Tier 2 — Real UI Counterexample Replay (`schemaVersion: 1`):**
   - Convert every counterexample (`everystate -json` exit `11/12/13` or `conform` exit `20`) into a minimal shrunk canonical replay script (`{step, action, params, raw}`) and register it as a feature row in `feature-map.json`.
   - Drive real UIs (macOS/iOS `XCUITest`, Web Playwright/CDP, Windows `winapp ui`/`FlaUI.UIA3`) with deterministic localhost HTTP fault injection (`fault_proxy.py` hold/reorder/500/abort — zero `sleep()` flake!) and `#if DEBUG` / `[Conditional("DEBUG")]` `ConformObserver` logging at state commit points (**never emit `null` or floats**; **never silently drop actions via `default: break`**).
4. **Tier 2.5 — Full-Stack & Security Layer (`Deep` Mode):**
   - Proxy through `fault_proxy.py --upstream` against a real local test backend/DB and assert all 3 layers agree (UI state + `everystate conform` trace + DB rows), plus one uninstrumented Release-build startup smoke check.
   - Security invariants: stale-session authz bypass, cross-tenant/cross-tab isolation (`Login(A)->Logout->Login(B)`), idempotency replay across kill, and desktop path traversal (`../`, symlink swaps, Windows reserved names/UNC/ADS).

---

## 3. Four Mandatory State Guards Enforced by `mqa record-state`

Run `node "${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/mqa.mjs" record-state --project <dir> --run <runDir> --spec <id> --kind <tla|conform|pbt> --result <file> --context <ctx> --json`. A `state-check` pass is accepted ONLY if all applicable guards hold:

1. **Owner Approval & Contract Lock:** `VERIFICATION.md` is locked; agent-authored specs/properties carry `owner_approved: true` (or owner `mqa decide --project <dir> --property <id> --ruling confirmed --reason "<why>"`).
2. **Anthropic 3-Axis 15-Point PBT Legitimacy Rubric:** Non-crash PBT findings score `0..5` on `property_fidelity`, `input_realism`, and `bug_severity` — requiring `>= 12/15` total and `>= 3` per axis before entering auto-fix.
3. **Vacuity & `assume()` Discard Guard:** PBT runs execute `>= 50` examples, `<= 30%` `assume()` discard rate, `>= 1` state transition, zero swallowed exceptions; `conform` traces satisfy `>= 2` matched observations, zero ambiguity `notes`, and 100% of `Next ==` actions observed.
4. **Two-Way Proof Guard:** Valid spec exits `0`, broken mutation `.cfg` / planted fault fails (`exit 10/11/12/13`), real valid traces conform (`exit 0`), and every negative trace + archived `traces/incidents/*.jsonl` fails `conform` (`exit 20/12/13`).

Invoke `invoke_subagent(TypeName="ec-state-auditor", Model="inherit")` in `Deep` mode (recommended in `Standard`) before closing the round.
