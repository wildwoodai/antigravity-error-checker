---
name: error-checker
description: >-
  Standalone headless anti-self-grading 4-pillar QA (Features/Contracts,
  Real-World End-to-End Verification, UI Adherence, Formal State/PBT) and
  guarded patch fix loop across Web, macOS, Windows, iOS, and Backend/API/CLI
  projects with blind independent verifiers and SHA-256 hash-chained evidence.
---

# Error Checker (`/error-checker`)

Run an **app-type-adaptive**, anti-self-grading 4-pillar QA and guarded repair loop where **the agent building or fixing the app never decides whether it passed**. A deterministic Node ESM gate (`scripts/mqa.mjs`) writes every observation, measurement, proof, and verdict to a SHA-256 hash-chained ledger (`ledger.jsonl`), while fresh-context read-only blind verifiers (`ec-checker`, `ec-patch-reviewer`, `ec-state-auditor`) independently audit every artifact and candidate `.patch` file.

---

## App-Type-Adaptive 4-Pillar Matrix

Error Checker automatically adapts its 4 pillars to the target project — **never forcing video-player checks onto web apps, desktop productivity apps, or backend services**:

| App Type | Pillar 1 · Features / Contracts | Pillar 2 · Real-World Verification | Pillar 3 · UI Adherence | Pillar 4 · Formal State & PBT |
|---|---|---|---|---|
| **Web Apps / SPAs / PWAs** (`platform-web.md`) | Live Chrome CDP / Playwright interactive flows (`feature-map.json`), zero `console.error` / `pageerror` / HTTP `4xx–5xx` | Browser rAF smoothness, `CLS < 0.05`, LoAF stalls (`real-world.json` keeps `cases: []` unless testing `<video>`/Canvas/WebGL) | Computed-DOM audit across Desktop/Narrow/Mobile + Light/Dark + `2x` `1:1` crops (`design-contract.json`) | Multi-tab, `fetch`/`AbortController`, storage/reload & auth invariants (`everystate` + Node/Playwright PBT) |
| **Desktop UI Apps (macOS / Windows)** (`platform-macos.md` / `platform-windows.md`) | Real AX / UIA3 clicks, shortcuts, menus, dialogs, resize & clean relaunch persistence (`feature-map.json`) | Interactive sessions & OS crash/hang/modal signals (`real-world.json` keeps `cases: []` unless testing video/canvas/3D) | Display-P3 / Per-Monitor-V2 DPI, `ui-lint`, `2x` `1:1` crops (`design-contract.json`) | Multi-window, undo, file-lock/sandbox, sheet re-entrancy & crash recovery (`everystate` + SwiftPM/`.NET`/Rust PBT) |
| **Mobile Apps (iOS / iPadOS)** (`platform-ios.md`) | XCUITest tap/swipe/deep-link/cold-kill restoration (`feature-map.json`) | Simulator interactive sessions (plus opt-in `recordVideo` VFR audit if testing video or heavy animations) | `>= 44pt` touch floor, `AX5` Dynamic Type, Safe Area / Dynamic Island, Display-P3 (`design-contract.json`) | Multi-touch races, `@MainActor` re-entrancy, Jetsam kill & offline sync (`everystate` + SwiftPM/XCUITest) |
| **Video / Media / Canvas / 3D / Game Apps** *(Opt-in on any GUI platform)* | All platform feature & shortcut checks | **Opt-in 60fps continuous temporal video audit** (`templates/presets/media-video-real-world.json` + `temporal-video-audit.py` + `known_bad`/`known_good` fixtures) | Full platform UI & viewport/ROI adherence | Seek/playback/render-surface epoch & frame-lifecycle invariants |
| **Backend Services / APIs / CLIs / Workers / Libraries** (`platform-backend.md`) | Live HTTP API & CLI invocations with `data`/`log` assertions (`feature-map.json`) | Realistic end-to-end workloads, latency/error/leak checks (`real-world.json` keeps `cases: []`; zero GUI/video) | Optional / skipped (`design-contract.json` keeps `rules: []`) — or verify JSON/CLI output schemas | Exhaustive TLA+/PBT concurrency, idempotency, DB/file crash safety & security invariants (`everystate` + Ephyra/Hypothesis/`fast-check`) |

---

## Platform Playbooks (Load Matching Platform)

Read the playbook matching the target project's platform before executing:
- **Web App / SPA / PWA:** [references/platform-web.md](./references/platform-web.md)
- **macOS Desktop:** [references/platform-macos.md](./references/platform-macos.md)
- **Windows Desktop:** [references/platform-windows.md](./references/platform-windows.md)
- **iOS / iPadOS Simulator:** [references/platform-ios.md](./references/platform-ios.md)
- **Backend / API / CLI / Library:** [references/platform-backend.md](./references/platform-backend.md)

---

## Scope & Mode Selection (Confirmed in Chat)

When invoked via `/error-checker`, inspect the repository to detect platform, build artifact/URL, and existing `.qa/master-qa-loop/` specs. Confirm **Scope** and **Mode** concisely in chat (unless already specified by the user):

- **Scope:**
  - **`task-area` (Changed / Focused Area Only):** Collect modified or requested file paths (e.g., `git diff --name-only` or explicit user paths) and run `node "$MQA" impact-map --project "<dir>" --files "<csv>" --json` to compute the exact impacted feature rows, UI design rules, real-world cases (if enabled), state specs, and protected neighbors.
  - **`entire-app` (Full App Sweep):** Verify all pillars applicable to this project type across the entire application.
- **Modes:**
  - **`loop`** *(default when user asks to find & fix bugs)*: Full 4-pillar QA + Guarded Fix Loop, capped at **max fix rounds = `3`** by default (user-configurable `1–10`; `--max-rounds <N>`). If unresolved issues remain at the cap, stop cleanly, present exact remaining root causes and ledger evidence, and ask before continuing.
  - **`check`**: Strictly read-only verification sweep — zero source edits, zero patches.
  - **`baseline`**: Map and execute Round 0 untouched baseline, emit `review.html`, and pause for owner approval & signed commit of locked specs.
  - **`resume`**: Resume an existing session directory (`<sessionDir>`) from its latest round ledger via `mqa loop-status`.
  - **`decide`**: Record an explicit owner ruling (`mqa decide --project "<dir>" --row|--rule|--property <id> --ruling <ruling> --reason "<why>"` or `--waive`).
  - **`escape`**: Capture and classify a human-found escaped bug (`mqa escape`), calibrate a failing fixture, and add a permanent Memory Loop diff rule (see [references/ESCAPE-AND-MEMORY-LOOP.md](./references/ESCAPE-AND-MEMORY-LOOP.md)).

---

## Non-Negotiable Guardrails

1. **Strict Model Lock (`model: inherit`):** Every subagent (`ec-checker`, `ec-patch-reviewer`, `ec-state-auditor`), `run_workflow` agent, and `/swarm` worker MUST inherit the user's exact selected model (`Model: "inherit"`, or omit `model` in `swarm`). Never silently switch or downgrade models on quota/rate-limit errors — stop and report to the user.
2. **Zero Autonomous `git commit`:** Automated loops NEVER run `git commit`, `git tag`, `git rebase`, `git cherry-pick`, or signing-bypass flags. Export unified `.patch` files + SHA-256 digests under `<runDir>/patches/`; test locally via `git apply` (reverting via `git apply -R` on any regression); hand verified patches to the owner for one signed commit.
3. **Locked Judging Surface:** `.qa/master-qa-loop/{profile,feature-map,design-contract,real-world,owner-decisions,diff-rules}.json`, `VERIFICATION.md`, existing tests/specs, `hooks/`, and `scripts/*` are read-only during runs. Enforce and verify with `mqa manifest --verify` and `mqa verify-ledger`.
4. **Honest Verdicts Only:** Verdicts are strictly `working`, `not-working`, `blocked`, `inconclusive`, or `untested`. Clean completion states: *"Nothing open that these checks can find."* Never pass a check from code reading or build output alone.
5. **Default Multi-Agent Execution (`/swarm` + `/teamwork`) with Blind Firewall:** Follow [references/SWARM-TOPOLOGY.md](./references/SWARM-TOPOLOGY.md): shard read-only discovery, web/backend suites, and static/state checks in parallel; run disjoint-cause fixers in isolated `workspace: "share"` workers (channel `#fixes`, exporting `.patch` files only); and dispatch fresh, **non-forked** blind verifiers (`ec-checker`, `ec-patch-reviewer`, `ec-state-auditor` in `#verify`) with **zero access** to `<runDir>/fixer-notes/` or `#fixes` chatter. Respect the Single-Seat Desktop Mutex (`hid-lock`) on macOS/Windows GUI sessions.

---

## End-to-End Headless CLI Procedure

Resolve the installed skill directory (global install `$HOME/.gemini/config/skills/error-checker`, or project-local `.agents/skills/error-checker`):

```sh
SKILL_ROOT="${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}"
if [ ! -f "$SKILL_ROOT/scripts/mqa.mjs" ] && [ -f ".agents/skills/error-checker/scripts/mqa.mjs" ]; then
  SKILL_ROOT=".agents/skills/error-checker"
fi
MQA="$SKILL_ROOT/scripts/mqa.mjs"
MANIFEST="$SKILL_ROOT/MANIFEST.sha256"
WEB_SUITE="$SKILL_ROOT/scripts/run-web-suite.mjs"
```

### 1. Preflight, Layer 2 Deterministic SAST/SCA & Round 0 Init
1. Verify gate integrity and platform driver readiness:
   ```sh
   node "$MQA" manifest --verify --file "$MANIFEST" --json
   node "$MQA" driver-preflight --platform <web|macos|windows|ios|backend> --json
   ```
2. **Layer 2 Deterministic SAST/SCA Pre-Review** *(zero LLM cost before spawning reviewers)*:
   ```sh
   node "$MQA" security-scan --project "<dir>" [--files "<csv>"] [--sca] --json
   ```
   Surface any secret leaks, command/shell injection, unsafe `eval`/`javascript:`, or path-traversal defects deterministically first.
3. Validate project QA specs (scaffolding missing `.qa/master-qa-loop/*.json` from `$SKILL_ROOT/templates/` on first run) and initialize Round 0:
   ```sh
   node "$MQA" lint --project "<dir>" --json
   node "$MQA" init --project "<dir>" --run "<sessionDir>/round-0" # add --build-id "<git-sha>" for URL artifacts
   ```

### 2. Round 0 Baseline & 4-Pillar Evidence Capture
1. **Web Apps (`platform: web`):** Use the deterministic zero-glue runner rather than writing custom CDP scripts:
   ```sh
   node "$WEB_SUITE" --project "<dir>" --run "<sessionDir>/round-0" \
     --url "<baseUrl>" [--routes-file "<routes.json>"] [--variants "desktop,narrow,mobile"] --json
   ```
2. **All Platforms:** Execute applicable checks and record into the SHA-256 ledger:
   - Pillar 1 (Features/Contracts): `mqa record-feature` + `mqa record-reading`
   - Pillar 2 (Real-World / Opt-In Video): `mqa record-realworld` *(ONLY when `real-world.json` defines media/video cases)*
   - Pillar 3 (UI Adherence): `mqa ui-lint`, `mqa record-ui`, `mqa ui-infer`, `mqa ui-note` *(skipped for headless backend/CLI)*
   - Pillar 4 (Formal State & PBT): `mqa record-state` *(and `ec-state-auditor` in `Deep` / recommended in `Standard` mode)*
3. **Blind Verification, Baseline Lock & Triage:**
   - Dispatch fresh non-forked `ec-checker` using the verbatim brief in [references/CHECKER-BRIEF.md](./references/CHECKER-BRIEF.md) (paths only — zero tester conclusions).
   - Lock Round 0 passing items into the Protected List:
     ```sh
     node "$MQA" baseline --project "<dir>" --run "<sessionDir>/round-0" --json
     node "$MQA" findings --project "<dir>" --run "<sessionDir>/round-0" --json
     node "$MQA" triage --project "<dir>" --run "<sessionDir>/round-0" ...
     ```
   - On a brand-new project (`baseline` mode or first run), generate `mqa review-page --project "<dir>" --run "<sessionDir>/round-0" --out "<sessionDir>/round-0/review.html"` and pause for owner approval & signed commit of locked specs.

### 3. Guarded Fix Loop (`loop` Mode, Capped at `maxRounds`, Default `3`)
Load [references/FIX-LOOP-AND-OSCILLATION.md](./references/FIX-LOOP-AND-OSCILLATION.md) and [references/SWARM-TOPOLOGY.md](./references/SWARM-TOPOLOGY.md):

1. **Round 1 — Surgical Fix per Disjoint Root Cause:**
   - Partition disjoint write sets via `mqa impact-map`. Record `mqa loop-record --kind fix-plan` and pre-fix failing proof via `mqa record-f2p-proof`.
   - Fixers write causal `diagnosis.json` (live runtime/log evidence, never symptom guesses) and export unified diffs to `<runDir>/patches/<cause>-a<k>.patch` (**NO `git commit`**).
   - Audit every patch through **3 independent gates**:
     1. Layer 2: `node "$MQA" security-scan --project "<dir>" --files "<changedCsv>" --json`
     2. Layer A: `node "$MQA" patch-audit --project "<dir>" --patch "<patchPath>" --claim "<summary>" --evidence "<evidencePaths>" --json`
     3. Layer B: Fresh non-forked **`ec-patch-reviewer`** (`Model: "inherit"`, zero fixer notes) → `ACCEPT | REJECT | FLAG_OWNER`.
   - Apply accepted patches **serially** via `git apply`, rebuild, re-run target F2P check (must flip FAIL → PASS) + every impacted protected check from `mqa impact-map` (TDAD RTS) + **3–5 diff-scoped mutation checks** for Rank-1/2 fixes.
   - If **any** protected check regresses (`newly_broken`), immediately revert via `git apply -R`, archive the rejected patch, record `fix-attempt` (`status: "rolled_back"`), and feed the exact regression fingerprint back.
2. **Round 2+ — Stubborn Bug Parallel Worktree Tournament:**
   - If a root cause survives Round 1 (fails blind `ec-checker` re-run or causes a regression), spawn **2–3 parallel `workspace: "share"` fixer workers** via `swarm(action="add", ...)` (always **omitting `model`**), each testing a distinct competing root-cause hypothesis and exporting a clean `.patch` under `<runDir>/patches/` before `swarm(action="kill")`.
   - Invoke fresh non-forked **`ec-patch-reviewer`** in **Multi-Candidate Tournament Judging Mode** (locked issue record + Layer-2/Layer-A outputs + candidate `.patch` files ONLY — ZERO fixer rationales) to disqualify hacks and pick ONE winner (`WINNER: Candidate X`) or `REJECT_ALL` / `FLAG_OWNER`.
   - Apply the winning patch serially via `git apply`, rebuild, verify live with fresh blind `ec-checker`, and query `node "$MQA" loop-status --project "<dir>" --session "<sessionDir>" --max-rounds <N> --json`.
3. **Attempt Policy, Oscillation & Cap Enforcement:**
   - Enforce 3 tries → fresh-start restart with a **Falsified-Hypothesis Card** (zero raw failed code) → 3 more tries (max `6`), Tabu diff hashes (`REPEAT_BLOCKED`), Failure-Vector Cycle (`S_t`) & Conflict Graph (`G_conflict`) joint merges / `OSCILLATION` halt, and immediate auto-park on `HIGH_RISK_CHANGE` / `AMBIGUOUS_SPEC` / 2 checker rejections (`CHALLENGED_ORACLE`).
   - **Hard Round Cap & Anti-Endless-Loop Convergence:** Count **all** fix-and-re-audit cycles (including `ec-checker` and `ec-state-auditor` combined) against the configured `maxRounds` cap (default `3`, range `1–10`). If the same bug class re-opens across `>= 2` consecutive audit rounds (especially static regex/lexer/shell-parser heuristics), stop patching individual permutations — either pivot once to a fail-closed architectural boundary or stop cleanly (`NEEDS_YOU` / `OUT_OF_BUDGET`), summarize the exact trade-offs, and ask the user before running any additional rounds.
4. **Mandatory "Lock & Learn" Systemic Closure (After Every Verified Fix):**
   ```sh
   node "$MQA" lock-and-learn --project "<dir>" --run "<roundDir>" [--write-rules] --json
   ```
   Close every `regressionTestAudit` gap with a permanent regression test, add deduplicated `.qa/master-qa-loop/diff-rules.json` guardrails, and surface concise `AGENTS.md` / `/learn` rules.

### 4. Post-Clean Widening Pass & Final Honest Report
1. Before declaring `CLEAN`, run **one widening pass**: verify two-sided `known_bad`/`known_good` fixtures (if video-enabled), run planted-fault checks, and execute one unscripted exploratory edge-case sweep; record `mqa loop-record --kind phase` (`{"phase":"widening","complete":true,"found_new":false}`). Any new defect reopens the loop.
2. Run final cryptographic & gate checks and deliver a crisp, bulleted honest Markdown report in chat (2–4 short top-level summary bullets — verdict, verified fixes, remaining/parked items, next step — followed by exact evidence paths rather than a dense prose paragraph):
   ```sh
   node "$MQA" verify-ledger --run "<finalRoundDir>" --json
   node "$MQA" check --project "<dir>" --run "<finalRoundDir>" --json
   node "$MQA" report --project "<dir>" --run "<finalRoundDir>"
   ```
   List exact verified patch paths under `<runDir>/patches/` for owner review and hardware-signed commit, plus any parked decisions or residual blind spots.

---

## Optional Proactive Recipe · Recurring Read-Only QA Smoke Watch (`/schedule`)

Pair `/error-checker` with Antigravity's native **`/schedule`** command (e.g., nightly or pre-release) in strictly read-only **`check` mode** (zero file edits, zero commits):
1. Run `node "$MQA" security-scan --project "<dir>" --json`.
2. Run `node "$WEB_SUITE" --project "<dir>" --run "<roundDir>" --url "<baseUrl>" --json` (for web apps) or the project's platform smoke checks + `node "$MQA" check --project "<dir>" --run "<roundDir>" --json`.
3. Report a concise pass/regression alert with exact evidence paths whenever a feature flow, UI rule, state check, or security rule regresses.

---

## References & Blind Verifier Subagents (Load On Demand)

- [references/CHECKER-BRIEF.md](./references/CHECKER-BRIEF.md) — Verbatim blind brief for `ec-checker`
- [references/UI-ADHERENCE-PROTOCOL.md](./references/UI-ADHERENCE-PROTOCOL.md) — 4-layer UI contract, CIEDE2000/WCAG color math, 9 structural craft rules, `2x` `1:1` crops
- [references/STATE-AND-PBT-PROTOCOL.md](./references/STATE-AND-PBT-PROTOCOL.md) — `everystate` TLA+/PlusCal + Ephyra/PBT 2-tier architecture & 4 mandatory guards
- [references/FIX-LOOP-AND-OSCILLATION.md](./references/FIX-LOOP-AND-OSCILLATION.md) — Guarded fix loop, F2P proofs, Falsified-Hypothesis Cards, Tabu hashes, `S_t` & `G_conflict`
- [references/SWARM-TOPOLOGY.md](./references/SWARM-TOPOLOGY.md) — Parallel compute, `#fixes` vs `#verify` blind firewall, `hid-lock` quiescence
- [references/ESCAPE-AND-MEMORY-LOOP.md](./references/ESCAPE-AND-MEMORY-LOOP.md) — Human-found escape taxonomy, two-sided calibration, `diff-rules.json` memory loop
- Blind Read-Only Subagents: [ec-checker](./agents/ec-checker.md), [ec-patch-reviewer](./agents/ec-patch-reviewer.md), [ec-state-auditor](./agents/ec-state-auditor.md)
