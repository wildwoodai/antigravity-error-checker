# Antigravity Error Checker (`/error-checker`)

> **Standalone, headless, anti-self-grading 4-pillar QA engine and guarded patch fix loop for Google Antigravity — where the agent building or fixing your app never decides whether it passed.**

[![License: MIT](https://img.shields.io/badge/License-MIT-1f5698.svg)](./LICENSE)
[![Zero Dependencies: Node 18+ & Python 3 stdlib](https://img.shields.io/badge/Dependencies-Zero%20(Node%2018%2B%20%26%20Python%203)-047857.svg)](#installation--usage)
[![Google Antigravity Skill: /error-checker](https://img.shields.io/badge/Antigravity%20Skill-%2Ferror--checker-091d38.svg)](./SKILL.md)
[![Companion GUI: Builder Suite](https://img.shields.io/badge/Companion%20GUI-Builder%20Suite-4f46e5.svg)](https://github.com/wildwoodai/Builder-Suite-for-Google-Antigravity)

**Antigravity Error Checker** gives Google Antigravity a cryptographically hash-chained QA gate (`scripts/mqa.mjs`), platform drivers across **Web, macOS, Windows, iOS, and Backend/API/CLI**, a zero-dependency Layer-2 SAST/SCA scanner (`sast-sca-scan.mjs`), a deterministic headless Chrome CDP suite runner (`run-web-suite.mjs`), and **three fresh-context, strictly read-only blind verifier subagents** (`ec-checker`, `ec-patch-reviewer`, `ec-state-auditor`).

> **Prefer a visual Antigravity GUI?** This repository is the standalone headless `/error-checker` skill. If you want an interactive Antigravity visual workspace combining the 4-tool suite (**Feature Builder**, **Optimizer**, **Error Checker**, and **Security Audit**) with one-click decision cards, see the companion GUI plugin: **[Builder Suite for Google Antigravity](https://github.com/wildwoodai/Builder-Suite-for-Google-Antigravity)**.

---

## How It Works

Coding agents that grade their own fixes suffer from systematic confirmation bias: they skim diffs, declare builds "clean", relax assertions, or patch downstream symptoms while leaving root causes broken. Error Checker enforces a hard structural **Generator–Verifier Trust Boundary**:

```mermaid
flowchart TD
    A["Target App / Repo<br/>(Web · macOS · Windows · iOS · Backend/CLI)"] --> B["Preflight & Integrity Lock<br/>mqa manifest --verify · driver-preflight · mqa security-scan"]
    B --> C["Round 0 Baseline & 4-Pillar Capture<br/>Features · Real-World · UI Adherence · Formal State/PBT"]
    C --> L[("SHA-256 Hash-Chained<br/>ledger.jsonl + Locked Specs")]

    subgraph TRUST["Anti-Self-Grading Blind Trust Boundary (#verify)"]
        V1["ec-checker (Fresh, Read-Only)<br/>Describe-Before-Judge · Independent Re-Run"]
        V2["ec-patch-reviewer (Fresh, Sandboxed)<br/>7-Point Semantic Audit & Tournament Judge"]
        V3["ec-state-auditor (Fresh, Sandboxed)<br/>TLA+/Conform Fidelity · Vacuity · Security"]
    end

    L --> V1
    V1 -->|"agree / disagree"| D["mqa baseline (Protected List)<br/>+ mqa triage (Rank 1–4 + 15-pt PBT Rubric)"]
    D -->|"Open Rank 1–3 Issues"| F1["Round 1: Disjoint Fixers (#fixes)<br/>workspace: share · F2P Proof · diagnosis.json · .patch only"]
    F1 --> G1["Layer-2 SAST/SCA + Layer-A mqa patch-audit<br/>(Blocks test skips, weak asserts, locked edits, sleeps)"]
    G1 --> V2

    V2 -->|"REJECT / Survives Round 1"| T["Round 2+: Parallel Worktree Tournament<br/>2–3 Competing Hypotheses -> Blind Multi-Candidate Judging"]
    T --> G1

    V2 -->|"ACCEPT / WINNER"| I["Serial Integrator (Zero git commit)<br/>git apply -> Rebuild -> F2P + TDAD impact-map RTS + Mutation Checks"]
    I -->|"Any Protected Regression"| R["Immediate git apply -R Rollback<br/>Tabu Hash · Falsified-Hypothesis Card · S_t / G_conflict"]
    R --> F1

    I -->|"Verified Clean"| LL["mqa lock-and-learn<br/>Regression Test Audit · diff-rules.json · AGENTS.md Rules"]
    LL --> V1
    LL --> V3
    V1 -->|"All Open Closed + Checker Agree"| W["Post-Clean Widening Pass<br/>Calibration Fixtures · Planted Faults · Exploratory Sweep"]
    W -->|"New Defect"| F1
    W -->|"Zero Findings"| OUT["mqa verify-ledger · mqa check · mqa report<br/>Honest Verdict + Verified .patch Files for Signed Commit"]
```

### Non-Negotiable Guarantees
- **The fixer never grades itself:** Every pass requires cryptographic ledger integrity, deterministic gate checks, and a fresh, non-forked blind `ec-checker` review with zero access to fixer reasoning or `#fixes` chatter.
- **Zero autonomous `git commit`:** Fixers export unified `.patch` files with SHA-256 digests under `<runDir>/patches/`. Patches are tested via `git apply` and reverted via `git apply -R` on any regression, preserving hardware-signed (e.g., YubiKey SSH/GPG) commit workflows cleanly for the owner.
- **Strict `model: inherit`:** All three blind verifiers (`ec-checker`, `ec-patch-reviewer`, `ec-state-auditor`), workflow runners, and swarm workers inherit your exact selected model — zero silent downgrades.
- **Honest verdicts & bounded fix loops:** Every check resolves to `working`, `not-working`, `blocked`, `inconclusive`, or `untested` (clean exits claim only *"Nothing open that these checks can find"*). Guarded fix loops are strictly bounded by default (`max 3 rounds`, configurable `1–10`) and pivot architecturally or exit cleanly (`NEEDS_YOU` / `OUT_OF_BUDGET`) if the same bug class re-opens across consecutive rounds instead of looping endlessly.
- **Zero-orphan headless Chrome lifecycle (macOS/Linux/Windows):** `scripts/drivers/web/cdp-client.mjs` isolates headless browsers in dedicated process groups with synchronous `exit`/`SIGINT`/`SIGTERM`/`SIGHUP` whole-tree cleanup, prefers dedicated headless binaries over `Google Chrome.app` on macOS so LaunchServices never hijacks terminal OAuth flows (`gcloud auth login`, `gh auth login`), and safely reaps stale `PPID === 1` temp profiles across Chrome, Chromium, `chrome-headless-shell`, Edge, and Brave.

---

## App-Type-Adaptive 4-Pillar Matrix

Error Checker adapts all four verification pillars to what your project actually is, skipping irrelevant instrumentation cleanly (for example, keeping `real-world.json` `cases: []` on standard web/productivity/backend apps instead of forcing video capture):

| App Type | Pillar 1 · Features & Contracts | Pillar 2 · Real-World Verification | Pillar 3 · UI Adherence | Pillar 4 · Formal State & PBT |
|---|---|---|---|---|
| **Web Apps / SPAs / PWAs** | Live headless Chrome CDP / Playwright interactions (`run-web-suite.mjs`), zero `console.error`, `pageerror`, or HTTP `4xx–5xx` | Browser rAF smoothness, `CLS < 0.05`, Long Animation Frame (`> 50ms`) telemetry | Computed-DOM audit across Desktop/Narrow/Mobile + Light/Dark, CIEDE2000 & WCAG 2.1 contrast, 9 structural craft rules, `2x` `1:1` crops | Multi-tab `BroadcastChannel`/IndexedDB, `fetch`/`AbortController`, reload desync & auth invariants (`everystate` + Node/Playwright PBT) |
| **macOS & Windows Desktop** | Real `CGEvent` AX / Win32 UIA3 `SendInput` clicks, shortcuts, menus, resize, clean relaunch persistence | Interactive desktop sessions, OS crash/hang `.ips` & Windows Event Log (`1000`/`1002`/`1026`/`4101`) signals | Display-P3 → CIE XYZ D65 → sRGB (macOS), Per-Monitor-V2 DPI `epx` + `DWMWA_EXTENDED_FRAME_BOUNDS` (Windows), `ui-lint`, `2x` crops | Multi-window `NSDocument`, `NSUndoManager`, sheet re-entrancy, Win32 `ERROR_SHARING_VIOLATION` locks & crash recovery |
| **iOS / iPadOS Simulator** | Explicit-UDID `simctl` + XCUITest taps, swipes, Universal Links over sheets, cold kill restoration | Simulator sessions, `JetsamEvent_*.ips` & system alert monitoring (plus opt-in VFR `recordVideo`) | `>= 44pt` HIG floor, Dynamic Type `AX5` (`isHittable`), Safe Area / Dynamic Island, Display-P3 mapping | Rapid multi-touch races, `@MainActor` re-entrancy, gesture conflicts & Jetsam mid-write recovery |
| **Video / Media / Canvas / 3D** *(Opt-in)* | All platform feature & shortcut contracts | **60fps continuous temporal video audit** (`temporal-video-audit.py` + `known_bad`/`known_good` two-sided fixtures + 3-up contact sheets) | Full platform UI & viewport/ROI adherence | Seek/playback/render-surface epoch & swapchain lifecycle invariants |
| **Backend / APIs / CLIs / Libraries** | Live HTTP requests & CLI executions (`backend/driver.mjs`) asserting `data`/`log` channels & exit codes | Multi-step end-to-end workloads, bursts, retries, graceful `SIGTERM`, FD/memory leak & secret-log scans | Skipped cleanly (`rules: []`) or JSON/CLI schema checks | Exhaustive TLA+/PlusCal concurrency, `SIGKILL` persistence safety, idempotency & Deep-mode security invariants |

---

## Deterministic CLI Reference

Every gate decision runs deterministically through zero-dependency Node ESM scripts under `scripts/`.

### Core Gate Commands (`scripts/mqa.mjs`)

| Command | Alias | Purpose |
|---|---|---|
| `init` | `start` | Start a round, freeze locked specs under `<runDir>/locked/`, hash the build artifact (or pin `--build-id`), and create `ledger.jsonl` |
| `record-feature` | — | Record a feature/contract observation against `.qa/master-qa-loop/feature-map.json` |
| `record-reading` | — | Record a tester or blind `checker` Describe-Before-Judge reading of feature evidence |
| `record-run` | `record-realworld` | Record an opt-in real-world media/video run and execute the temporal video detector |
| `record-run-reading` | — | Record the independent blind checker reading of a real-world run |
| `dispute` | — | Record an evidence-backed dispute on a flagged real-world anomaly |
| `verifier` | `record-review` | Record the final blind checker verdict (`agree` / `disagree`) with audit notes |
| `status` | — | Print current row, real-world cell, UI, and state verdicts |
| `check` | `report` | Evaluate the entire run deterministically (exit `0` PASS, `2` FAIL, `3` INCOMPLETE) |
| `baseline` | — | Lock passing Round 0 items into the Protected List to catch regressions (`newly_broken`) |
| `findings` | — | Rank open findings (Rank 1–4) and write `issues.json` |
| `triage` | — | Group findings under a root cause or dismiss a non-crash cause with justification |
| `review` | `review-page` | Render a plain-language standalone HTML owner review page (`review.html`) |
| `decide` | — | Record an explicit owner ruling (`--row`, `--rule`, `--property`, or `--waive`) |

### Pillar 3/4, Fix Loop, Security & Integrity Commands (`scripts/mqa.mjs`)

| Command | Purpose |
|---|---|
| `record-ui` | Validate and evaluate a computed-DOM / AX / UIA3 `Measurement` JSON against `design-contract.json` |
| `ui-lint` | Multi-language source linter (CSS/SCSS, Tailwind/JSX/TSX/Vue/Svelte, Swift/SwiftUI, XAML) for hard-coded tokens |
| `ui-infer` | Propose majority-pattern UI rules (`>= 5` elements, `>= 80%` agreement) for owner ruling |
| `ui-note` | Record an advisory `2x` `1:1` crop visual note ("Needs your eye") without altering pass/fail |
| `record-state` | Enforce all 4 state/PBT guards (contract lock, 15-pt legitimacy rubric, vacuity/discard guard, two-way proof) |
| `record-f2p-proof` | Record an anti-vacuity Fail-to-Pass pre-fix proof (proves the test failed on the unpatched build) |
| `patch-audit` | Run Layer-A deterministic anti-reward-hacking diff audit + repo `diff-rules.json` checks |
| `impact-map` | Compute TDAD static Regression Test Selection (`impacted` rows, UI rules, state specs, and disjoint write sets) |
| `loop-record` | Append validated fix-loop entries (`phase`, `fix-plan`, `fix-attempt`, `fix-parked`, `loop-exit`, `fixture-check`) |
| `loop-status` | Evaluate multi-round exit status (`CLEAN`, `NEEDS_YOU`, `OUT_OF_BUDGET`, `STALLED`, `OSCILLATION`, `CONTINUE`) |
| `escape` | Classify a human-found escape (`never_exercised`, `exercised_not_observed`, `observed_dismissed`) and append a Memory Loop diff rule |
| `driver-preflight` | Probe local toolchain readiness for `web`, `macos`, `windows`, `ios`, or `backend` |
| `security-scan` | Run Layer-2 deterministic SAST, secret leak, path-containment, and optional `--sca` (`npm audit`) scan |
| `lock-and-learn` | Audit fixed bugs for missing regression tests, suggest deduplicated `diff-rules.json` rules, and emit `AGENTS.md` guardrails |
| `manifest` | Generate (`--generate`) or cryptographically verify (`--verify`) `MANIFEST.sha256` over `scripts/` |
| `lint` | Validate `.qa/master-qa-loop/` specs before starting a run |
| `verify-ledger` | Verify the SHA-256 hash chain of `ledger.jsonl` (and optional external hash anchor) |

### Standalone Helper CLIs

| Script | Purpose |
|---|---|
| `scripts/run-web-suite.mjs` | Zero-glue headless Chrome CDP suite runner: executes `ui-lint`, multi-viewport `measureDom` + `2x` `1:1` crops + `record-ui`, declarative feature steps + `record-feature`/`record-reading`, and `ui-infer` in one command |
| `scripts/sast-sca-scan.mjs` | Standalone Layer-2 deterministic SAST, secret, and SCA scanner (`--self-test` included) |
| `scripts/lock-and-learn.mjs` | Standalone Lock & Learn closure generator (`--write-rules` optional; read-only by default; `--self-test` included) |
| `scripts/install.mjs` | Zero-dependency installer for global (`~/.gemini/config/`) or project-local (`.agents/`) installation |

---

## Installation & Usage

### Prerequisites
- **Node.js 18+** (uses Node built-ins only — **zero `npm install`**)
- **Python 3.9+** stdlib (for the optional `hooks/error-checker-guard.py` integrity hook and opt-in `scripts/detectors/temporal-video-audit.py`)
- Platform-specific tools only when testing that platform (e.g., Chrome/Chromium for Web, Xcode/Swift for macOS/iOS, PowerShell/UIA3 for Windows, optional `everystate` for TLA+ model checking)

### Option 1 · Global Install via `scripts/install.mjs` *(Recommended)*

Installs **both** the `error-checker` skill (`~/.gemini/config/skills/error-checker/`) **and** the 3 blind read-only verifier subagents (`~/.gemini/config/agents/ec-{checker,patch-reviewer,state-auditor}.md`), then verifies `MANIFEST.sha256` automatically:

```bash
git clone https://github.com/wildwoodai/antigravity-error-checker.git
cd antigravity-error-checker
node scripts/install.mjs
```

### Option 2 · Project / Team Install (`.agents/`)

Commit or scope the skill and its 3 blind verifier subagents directly inside a repository (updates the agents' default engine-root hint cleanly to `.agents/skills/error-checker`):

```bash
node scripts/install.mjs --project /path/to/your-repo
```

### Option 3 · Manual Global Clone

If you prefer cloning directly into Antigravity's config directory without running the installer:

```bash
git clone https://github.com/wildwoodai/antigravity-error-checker.git ~/.gemini/config/skills/error-checker
mkdir -p ~/.gemini/config/agents
cp ~/.gemini/config/skills/error-checker/agents/ec-*.md ~/.gemini/config/agents/
```

### Activate & Run in Google Antigravity

1. Run **`/skills reload`** in Antigravity chat (or open a new session).
2. Invoke **`/error-checker`** with your desired scope and mode:
   - **Read-only audit:** `/error-checker run a read-only check on the entire web app at http://localhost:4173`
   - **Scoped check + fix loop:** `/error-checker check and fix the auth and checkout area (task-area, max 3 rounds)`
   - **Baseline lock for a new repo:** `/error-checker create a Round 0 baseline and review page`
   - **Capture a human-found escape:** `/error-checker record an escape for the modal focus trap after pressing Escape`

### Optional: Antigravity Lifecycle Guard Hook (`hooks/error-checker-guard.py`)

For defense-in-depth during active QA runs, register `hooks/error-checker-guard.py` in your Antigravity `hooks.json`. It uses fail-closed shell-policy evaluation and starts in safe **`--mode observe`** (logging policy decisions to `hook-observations.jsonl`); switch to **`--mode enforce`** to hard-block direct writes to `.qa/master-qa-loop/*`, `ledger.jsonl`, `MANIFEST.sha256`, `scripts/*`, or autonomous `git commit`/`tag`/`rebase` commands, and prevent premature exit before a terminal gate verdict (with strict anti-infinite-loop guards):

```json
{
  "ec-protect-judging-files": {
    "enabled": true,
    "PreToolUse": [
      {
        "matcher": "edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|read_file|run_command",
        "hooks": [
          {
            "type": "command",
            "command": "python3 ~/.gemini/config/skills/error-checker/hooks/error-checker-guard.py --mode observe",
            "timeout": 10
          }
        ]
      }
    ]
  },
  "ec-stop-gate": {
    "enabled": true,
    "Stop": [
      {
        "type": "command",
        "command": "python3 ~/.gemini/config/skills/error-checker/hooks/error-checker-guard.py --mode observe --max-stop-blocks 3",
        "timeout": 15
      }
    ]
  }
}
```

---

## The Research Behind Error Checker

Every guardrail, rubric, and algorithm in Error Checker was designed around concrete empirical findings from agentic software engineering, formal verification, and automated testing research:

### 1. Anti-Self-Grading & Generator–Verifier Separation
- **Generator–Verifier Gap & Fresh-Context Evaluation:** Drawing on Anthropic's *"Building Effective Agents"* evaluator–optimizer pattern and empirical observations of self-grading bias in LLM coding loops, Error Checker physically separates generation (`#fixes`) from judgment (`#verify`). `ec-checker`, `ec-patch-reviewer`, and `ec-state-auditor` always spawn in fresh, non-forked contexts with strictly read-only tool grants and zero visibility into `<runDir>/fixer-notes/`.
- **Describe-Before-Judge Visual & Evidence Auditing:** Multimodal models asked "Does this screenshot look right?" routinely hallucinate confirmation. `ec-checker` is required to write a literal, factual observation of what the pixels, `2x` `1:1` crops, or raw HTTP/CLI logs show *before* emitting `working`, `not-working`, or `cannot-tell` into `mqa record-reading`.
- **Artifact-Based Proof-of-Work:** Inspired by Cursor's Bugbot and *"Closing the Loop"* engineering practices, `mqa patch-audit` enforces a `CODE_ONLY_EXCUSES` filter that mechanically rejects completion claims citing code inspection, compilation, or type-checking without live runtime evidence artifacts, paired with mandatory Fail-to-Pass (`record-f2p-proof`) evidence proving every targeted test actually failed on the unpatched build.

### 2. Anti-Reward-Hacking Patch Audits & Multi-Candidate Tournament Selection
- **Layer-A Mechanical Anti-Gaming (`scripts/gate/loop/patch-audit.mjs`):** Before any LLM reviewer spends a token, `mqa patch-audit` parses the unified `.patch` deterministically and rejects: path-traversal escapes, edits to locked judging surfaces (`.qa/master-qa-loop/*`, `VERIFICATION.md`, `scripts/*`), deleted or edited existing test files (allowing only additive tests by default), net assertion count drops, strict-to-weak assertion downgrades (`toEqual` → `toBeTruthy`), test skip/disable markers (`.skip`, `#[ignore]`, `XCTSkip`, `@pytest.mark.skip`, `t.Skip()`), empty/silent `catch` blocks and Swift `try?` downgrades, relaxed tolerances/thresholds, and repo-specific `diff-rules.json` rules — while flagging suspicious `Math.max`/`np.clip` clamping, `NaN` masking, `sleep()`/`setTimeout()` flake-hiding, hardcoded test branches, and large feature deletions as warnings.
- **Layer-B Fresh Blind Semantic Review (`agents/ec-patch-reviewer.md`):** A sandboxed read-only reviewer audits the patch against the locked issue record across 7 semantic axes (root-cause vs. symptom suppression, delay/retry masking, fixture special-casing, assertion integrity, minimal blast radius, hard-to-undo risks, cross-platform impact) with zero access to fixer rationales.
- **Round 2+ Parallel Worktree Tournament:** When a stubborn root cause survives Round 1, Error Checker escalates to 2–3 isolated `workspace: "share"` workers exploring distinct competing hypotheses in parallel. `ec-patch-reviewer` runs in **Multi-Candidate Tournament Judging Mode**, disqualifying any patch with gaming signals first and ranking survivors strictly on diff-only root-cause precision, blast radius, and regression lock quality to pick ONE winner (or `REJECT_ALL`).

### 3. Formal State-Machine Verification (`everystate` TLA+/PlusCal) & Agentic PBT (Ephyra)
- **TLA+ / PlusCal Model Checking & Trace Conformance:** Built on Leslie Lamport's TLA+ / PlusCal temporal logic and Matt Carey's Rust/WASM [`everystate`](https://github.com/mattzcarey/everystate) model checker and `everystate conform` trace verifier. Every async `await`, lock release, IPC boundary, and crash/kill point is modeled as an explicit atomic action mapped to `file:line`, separating `SpecSafety.cfg` (`SYMMETRY` + `CONSTRAINT`) from `SpecLiveness.cfg` (`WF`/`SF`, never `SYMMETRY`).
- **Coverage-Guided Agentic PBT:** Incorporates Datadog Labs' [`ephyra`](https://github.com/datadog-labs/ephyra) coverage-guided property-based testing workflow alongside shadow-model generators (~80% valid enabled transitions / ~20% adversarial out-of-state events), two-tier verification (fast headless Tier 1 at 1k–50k traces/min + real UI/DB Tier 2/2.5 replay via deterministic fault injection with zero `sleep()`), and `ConformObserver` commit-point trace logging.
- **4 Mandatory Gate Guards (`scripts/gate/state/everystate.mjs`):** `mqa record-state` refuses to accept a pass unless: (1) `VERIFICATION.md` is locked and agent-authored properties are owner-approved; (2) non-crash PBT findings pass Anthropic's **3-axis, 15-point PBT legitimacy rubric** (`property_fidelity`, `input_realism`, `bug_severity` — requiring `>= 12/15` total and `>= 3` per axis); (3) **vacuity & `assume()` discard guards** hold (`>= 50` examples, `<= 30%` discard rate, `>= 1` state transition, 100% of `Next ==` actions observed in `conform`); and (4) **two-way proof** holds (valid spec passes, broken mutation `.cfg` and archived `traces/incidents/*.jsonl` fail).

### 4. Regression Test Selection (TDAD `impact-map`), Diff-Scoped Mutation Testing & Oscillation Control
- **TDAD Static Impact Mapping (`scripts/gate/loop/impact-map.mjs`):** Grounded in Test-Driven Agentic Development (TDAD) Regression Test Selection, `mqa impact-map` computes exact impacted feature rows, UI design rules, real-world cases, and state specs from changed files — both to scope `task-area` runs and to partition disjoint write sets for safe parallel fixing.
- **Diff-Scoped Mutation Testing:** Inspired by Meta Engineering's Automated Compliance Hardening (ACH) mutation-testing philosophy, Rank-1 and Rank-2 fixes require 3–5 diff-scoped mutation checks on changed lines to verify that newly added or targeted tests genuinely detect planted faults rather than passing vacuously.
- **Formal Oscillation & Anchoring Controls (`scripts/gate/loop/loop-control.mjs`):**
  - **Tabu Normalized Diff Hashes:** Canonicalizes semantic diffs (ignoring line numbers and whitespace noise) and blocks repeating any previously failed or rolled-back patch (`REPEAT_BLOCKED`).
  - **Falsified-Hypothesis Cards:** After 3 failed attempts on a cause, Error Checker forces a brand-new fixer context handed *only* the disproved hypotheses, falsifying evidence, and Tabu hashes — **deliberately stripping raw failed code diffs** (`contains_failed_code: false`) so the fresh agent does not anchor on broken edits.
  - **Failure-Vector Cycle (`S_t`) & Conflict Graph (`G_conflict`):** Computes a deterministic SHA-256 state hash `S_t` over active failing fingerprints every round and tracks directed regression edges (`A -> B` whenever fixing `A` breaks `B`). Detecting a cycle automatically merges coupled causes into one joint constrained fix (`JOINT:A+B`) — or halts cleanly with `OSCILLATION` rather than thrashing indefinitely.

### 5. Continuous Temporal Video Glitch Auditing & Computed-DOM Visual Verification
- **100% Deterministic Frame Scanning (Opt-In Media Pillar):** Motivated by Google DeepMind multimodal video understanding research showing that lossy 1 fps LLM video sampling misses transient 1–4 frame flashes, swapchain glitches, and scissor clips, `scripts/detectors/temporal-video-audit.py` decodes **100% of frames** at 30–60 fps using FFmpeg (or native macOS hardware AVFoundation via `macos-avf-decode.swift`), analyzes VFR PTS timestamps, luminance/edge anomalies, freezes, and tone snaps deterministically, and renders timestamped **3-up contact sheets** (`before` / `glitch` / `after`) for blind `ec-checker` Describe-Before-Judge inspection. Two-sided calibration (`known_bad` TPR + `known_good` TNR fixtures) prevents threshold tuning from causing false-positive fix storms.
- **Computed-DOM & `2x` `1:1` Crop Auditing:** Combines Playwright / headless Chrome CDP (`dom-measure.mjs`) with visual regression lessons from Argos CI and BackstopJS: measuring exact rendered geometry, CSS Color 4 / Display-P3 → CIE XYZ D65 → sRGB conversions, CIEDE2000 perceptual color deltas ($\Delta E_{00}$), WCAG 2.1 contrast ratios, 9 structural craft invariants, and `2x` Retina `1:1` component crops (`r0_baseline_*` vs `r<N>_after_*`) to prevent downscaled-screenshot blindness and collateral `ui-drift`.

### 6. Cryptographic Hash-Chained Evidence Ledgers & Pre-LLM Deterministic SAST/SCA
- **Tamper-Evident Evidence Chain (`scripts/gate/ledger.mjs` & `scripts/gate/lock.mjs`):** Every run writes to an append-only, file-locked, SHA-256 hash-chained `ledger.jsonl` verified by `mqa verify-ledger`, freezes locked specs at `init`, and pins every gate/driver/detector script in `MANIFEST.sha256` (`mqa manifest --verify`) to detect mid-run or pre-run tampering.
- **Pre-LLM SAST/SCA & Lock-and-Learn Closure (`sast-sca-scan.mjs` & `lock-and-learn.mjs`):** Deterministic static security scanning catches leaked secrets, command/shell injection, unsafe `eval`/`javascript:`, symlink/path escapes, and vulnerable dependencies (`--sca`) at zero LLM token cost before reviewers launch; once a fix is verified, `mqa lock-and-learn` converts every resolved root-cause bug class into locked regression tests, deduplicated `diff-rules.json` rules, and concise `AGENTS.md` / `/learn` guidance.

---

## Repository Layout

```text
antigravity-error-checker/
├── SKILL.md                           # Standalone headless /error-checker Antigravity skill
├── MANIFEST.sha256                    # SHA-256 integrity manifest pinning all 51 files in scripts/
├── NOTICE                             # Upstream research, tool & open-source attributions
├── LICENSE                            # MIT License
├── agents/
│   ├── ec-checker.md                  # Fresh-context blind QA verifier (model: inherit, read-only)
│   ├── ec-patch-reviewer.md           # Fresh-context blind Layer-B patch & tournament judge (model: inherit)
│   └── ec-state-auditor.md            # Fresh-context blind TLA+/PBT/security auditor (model: inherit)
├── hooks/
│   └── error-checker-guard.py         # Opt-in Antigravity PreToolUse & Stop integrity guard hook
├── references/
│   ├── CHECKER-BRIEF.md               # Verbatim blind brief for ec-checker
│   ├── UI-ADHERENCE-PROTOCOL.md       # 4-layer UI contract, CIEDE2000/WCAG math, 9 craft rules
│   ├── STATE-AND-PBT-PROTOCOL.md      # everystate TLA+/PlusCal + Ephyra/PBT & 4 guards
│   ├── FIX-LOOP-AND-OSCILLATION.md    # Guarded fix loop, F2P proofs, Tabu hashes, S_t & G_conflict
│   ├── SWARM-TOPOLOGY.md              # Parallel compute, #fixes vs #verify firewall, hid-lock
│   ├── ESCAPE-AND-MEMORY-LOOP.md      # Escape taxonomy, two-sided calibration, diff-rules.json
│   ├── platform-web.md                # Web App / SPA / PWA execution playbook
│   ├── platform-macos.md              # macOS Desktop execution playbook
│   ├── platform-windows.md            # Windows Desktop execution playbook
│   ├── platform-ios.md                # iOS / iPadOS Simulator execution playbook
│   └── platform-backend.md            # Backend / API / CLI / Library execution playbook
├── scripts/
│   ├── mqa.mjs                        # Master deterministic QA gate CLI (31 commands + aliases)
│   ├── install.mjs                    # Zero-dependency global & project-local installer
│   ├── run-web-suite.mjs              # Deterministic headless Chrome CDP + measureDom suite runner
│   ├── sast-sca-scan.mjs              # Layer-2 deterministic SAST, secret & optional SCA scanner
│   ├── lock-and-learn.mjs             # Regression-test audit, diff-rules & AGENTS.md closure tool
│   ├── gate/                          # Hash-chained ledger, UI contract math, everystate guards, loop control
│   ├── drivers/                       # Web (zero-orphan CDP), macOS (Swift AX/HID), Windows (UIA3 PS1), iOS (simctl/XCUITest), Backend
│   └── detectors/                     # Opt-in 60fps temporal-video-audit.py + macOS AVFoundation Swift helpers
└── templates/                         # Project QA spec templates & presets (feature-map, design-contract, real-world, etc.)
```

---

## Credits & Companion GUI Plugin

- **Full Research & Tool Attributions:** See [NOTICE](./NOTICE) for complete credits to the upstream researchers, papers, standards bodies, and open-source tools (Anthropic, Cursor, Leslie Lamport / TLA+, Matt Carey / `everystate`, Datadog Labs / `ephyra`, Meta Engineering / ACH, Google DeepMind, FFmpeg, Playwright, Argos CI, BackstopJS, W3C DTCG/WCAG, and platform SDKs).
- **Companion GUI Plugin:** Want a visual Antigravity workspace combining the 4-tool suite (**1. Feature Builder**, **2. Optimizer**, **3. Error Checker**, and **4. Security Audit**) with live progress views and one-click decision cards? Check out **[Builder Suite for Google Antigravity](https://github.com/wildwoodai/Builder-Suite-for-Google-Antigravity)**.

---

## License

MIT License — Copyright (c) 2026 Wildwood AI. See [LICENSE](./LICENSE).
