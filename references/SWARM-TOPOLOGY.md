# Swarm-Optimized Multi-Agent Execution Topology (Error Checker)

Execute Error Checker at maximum safe speed using Antigravity's native orchestration (`run_workflow`, `/swarm`, `invoke_subagent`) while obeying two non-negotiable rules:
1. **Strict Model Lock (`model: inherit`):** Every `invoke_subagent` (including `browser`), every `swarm` worker spawn (omit `model`), and every `run_workflow` `agent(...)` MUST inherit the exact user-selected model. Never switch any worker's or coordinator's model mid-run, and never auto-fallback on quota errors — stop and report to the owner.
2. **Zero Inner-Loop `git commit`:** Autonomous fixers NEVER run `git commit`, `git tag`, `git rebase`, or signing-bypass flags. All fixes move as unified `.patch` files + SHA-256 manifests and are committed only by the owner with their hardware key.

---

## 1. Golden Rule: Parallel Compute, Serial Physical I/O, Serial Merge Queue

| Workload | Antigravity Primitive | Workspace | Concurrency Policy |
|---|---|---|---|
| **Round 0 Discovery** (feature map, design contract, state/PBT inventory) | `run_workflow` (`parallel` w/ JSON `schema`, `model="inherit"`) | `inherit` (read-only) | **3x Parallel** — zero mutation risk |
| **Static `ui-lint`, `everystate` TLA+, Ephyra/PBT, `impact-map`** | `run_workflow` or `/swarm` `@tester-state` | `inherit` / tmp | **Parallel** — CPU-only, zero GUI contention |
| **Web E2E & Computed-DOM Sweeps** | `run_workflow` (`parallel` sharding routes on ephemeral ports + tmp Chrome profiles) | `inherit` | **Parallel (3–4 shards)** — wrap per-shard errors inside JSON `schema` so one failure never cancels sibling shards |
| **iOS Simulator Sweeps** | `@driver-ios` (`simctl` explicit UDID) | `inherit` | **Serial or 2 cloned Simulators** when RAM permits |
| **Backend / API / CLI Suites** | `run_workflow` (`parallel` sharding routes/commands on ephemeral ports + tmp dirs) | `inherit` | **Parallel (no GUI lock)** — fast isolated contract & PBT shards |
| **macOS / Windows Live HID (& Opt-In 60 fps Capture)** | Single `@driver-macos` / `@driver-windows` | `inherit` | **STRICT SINGLE-SEAT MUTEX (`hid-lock`) + Quiet-Capture Quiescence Barrier** (pause heavy builds/fuzzers during opt-in 60 fps recording!) |
| **Disjoint-Cause Fixing** | Native `/swarm` (`@fixer-1..k`, `model` omitted) | `workspace: "share"` | **Parallel ONLY for disjoint write sets** computed by `mqa impact-map` (`partitionDisjointCauses`). Each fixer exports `<runDir>/patches/<cause>-a<k>.patch` (**NO `git commit`**). |
| **Stubborn Rank-1 Cause (Tournament)** | `/swarm` `K=2` fixers with distinct diagnostic angles | `workspace: "share"` | Parallel hypotheses; winner chosen by F2P + RTS + mutant kill rate |
| **Patch Integration & Local Merge Queue** | Serial `@integrator` (or `@coordinator`) | Primary workspace | **Strictly Serial:** `git apply --check` → `git apply` → `mqa patch-audit` → rebuild → F2P + TDAD RTS → revert via `git apply -R` on any protected regression |
| **4-Lens Blind Verification Swarm** | Parallel `invoke_subagent` or `/swarm` verifiers (**NEVER `fork`**) | `inherit` (read-only) | **Parallel fresh contexts:** `ec-checker` + `ec-patch-reviewer` + `ec-state-auditor` + deterministic `mqa verify-ledger` & `mqa manifest --verify` |

---

## 2. Channel Isolation & Context-Leakage Firewall

Antigravity's swarm board is public to all members in a channel. Prevent fixer rationalizations from contaminating blind verifiers:
1. Create dedicated channels when running `>= 6` workers:
   - `#fixes`: `@fixer-*` workers and `@integrator` coordinate patch handoffs.
   - `#verify`: `@ec-checker`, `@ec-patch-reviewer`, `@ec-state-auditor` post independent verdicts.
   - `main`: Only terse machine pointers (`patch: <path> | f2p: <path> | status: ready`), round transitions, and owner escalations.
2. **Board Pointer Hygiene:** Fixers write detailed notes only to `<runDir>/fixer-notes/<cause>.md`. Blind verifiers NEVER read `fixer-notes/` and NEVER subscribe to `#fixes`.
3. **Peer-to-Peer Handoffs:** Tag only the next peer (`@ec-patch-reviewer`, `@integrator`); tag `@coordinator` only for deliverables, blockers, or `SCOPE_EXPANSION_REQUEST` when a fixer discovers it must touch a file outside its assigned write set.

---

## 3. Signing-Safe `workspace: "share"` Patch Handoff

Because `swarm(action="kill")` permanently deletes a worker's `share` workspace and signed commits require owner approval / hardware key interaction:
1. Fixer makes edits in its isolated `workspace: "share"`, runs local unit/Tier-1 tests and `mqa ui-lint`, and writes `git diff > "<absRunDir>/patches/<cause>-a<k>.patch"` (plus SHA-256 digest and `diagnosis.json`).
2. Fixer runs `node "${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/mqa.mjs" patch-audit --project "<dir>" --patch "<patch>" --json` and fixes any Layer-A violations before handoff.
3. `@ec-patch-reviewer` inspects the `.patch` + Layer-A JSON + issue record blindly and replies `ACCEPT`, `REJECT`, or `FLAG_OWNER`.
4. `@integrator` lands accepted patches serially via `git apply` into the primary workspace, runs `mqa impact-map` RTS checks, and updates `mqa loop-record --kind fix-attempt`.
5. **Semantic Interference Recovery ("Green Alone, Red Together"):** If Patch B passes in its own share but regresses after Patch A lands on the stack, `@integrator` reverts Patch B (`git apply -R`) and returns Patch A's minimal diff + the exact newly-broken fingerprint to `@fixer-B`.
6. Only AFTER the `.patch` is safely stored under `<runDir>/patches/` (or landed cleanly) may `@coordinator` kill idle `fixer-*` workers.

---

## 4. Quiet-Capture Quiescence Barrier (Eliminating Infra Noise)

Before any opt-in 60 fps macOS/Windows recording or latency-sensitive check:
1. Acquire the atomic Single-Seat Desktop Mutex (`~/.cache/master-qa-loop/locks/desktop-hid.lock` via platform driver `withHidLock`).
2. Pause heavy parallel compilation, Ephyra fuzzing, and multi-shard browser workers so host CPU/GPU contention cannot inject synthetic `FREEZE_STALL` or dropped frames.
3. Verify zero unexpected modals, stable foreground window geometry, and log host telemetry (`cpu_util`, `memory_pressure`, `display_refresh_hz`) into `telemetry.json`. If host noise exceeds threshold, classify the capture `inconclusive (INFRA_NOISE)` instead of filing a bogus defect.
