# Escape Capture, Two-Sided Calibration & Memory Loop Protocol

Whenever a human finds a defect that earlier QA missed, record an escape via `mqa escape`. A human-found escape is the highest-value signal for hardening the verification suite permanently.

---

## 1. Escape Recording & Classification (`mqa escape`)

Never jump straight to patching an escaped bug. Record and classify it first:

```sh
node "${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/mqa.mjs" escape \
  --project "<dir>" \
  --title "<short defect title>" \
  --steps "<exact human reproduction steps>" \
  --expected "<what user expected>" \
  --observed "<what actually happened>" \
  --class <never_exercised|exercised_not_observed|observed_dismissed> \
  --json
```

**Mandatory Escape Taxonomy:**
- **`never_exercised`:** QA never performed what the human did (wrong file/clip, missing second-file same-session case, missing gesture or mode switch, recording too short).
- **`exercised_not_observed`:** QA performed the steps, but the capture or detector could not see the failure (e.g., window-only capture missed full-display blackout, 1 fps sampling missed 2-frame flash, SDR capture missed HDR modeset).
- **`observed_dismissed`:** An instrument flagged the fault, but a previous agent explained it away, re-ran until clean, or waived it.

---

## 2. Red-First Calibration (Two-Sided TPR + TNR Rule)

1. **Save the Failing Artifact:**
   - For video/rendering escapes: copy the recording into `.qa/master-qa-loop/escapes/` (or reference via git-ignored `local.json`) and add it to `real-world.json` → `known_bad` with `expect_types`.
   - For state/concurrency escapes: archive the minimal violating trace under `traces/incidents/` and map its `replay_case_id` in `VERIFICATION.md` and `feature-map.json`.
   - For UI/feature escapes: add the missing `feature-map.json` row or `design-contract.json` rule.
2. **Prove Red on the Buggy Build BEFORE Fixing:**
   - Run `mqa check` on the unpatched build and confirm the gate FAILS on the new check/fixture. If the detector still passes on the `known_bad` recording, upgrade the detector or add the missing instrument first!
3. **Maintain Two-Sided Calibration (`known_bad` + `known_good`):**
   - Always pair `known_bad` (True Positive Rate — detector MUST flag) with at least one pinned clean `known_good` recording (True Negative Rate — detector MUST pass). This prevents hyper-sensitive threshold tweaks from triggering false-positive fix storms on dark-theme UIs or normal video cuts.

---

## 3. The Memory Loop (Diff Rules, Sibling Sweeps & Scheduled Pruning)

Every confirmed escape or post-run regression feeds three continuous-improvement steps:

1. **Diff-Triggered Guard Promotion (`diff-rules.json`):**
   - `mqa escape` appends a lightweight regex-triggered rule into `.qa/master-qa-loop/diff-rules.json` (with `origin_escape_id` and `last_hit_date`) so `mqa patch-audit` fires targeted warnings only when future diffs touch matching files/symbols (e.g., auth/API routes, render surfaces, async handlers, design token files).
2. **Sibling-Bug Codebase Sweep:**
   - After fixing the root cause, scan the codebase for sibling occurrences of the exact same anti-pattern (e.g., other Metal/SwiftUI views, other `async void` handlers, other modal sheets, or other unguarded `fetch` hooks) and fix the whole bug class in one clean pass.
3. **Scheduled Rule & Check Pruning:**
   - Periodically audit `.qa/master-qa-loop/diff-rules.json`, `feature-map.json`, and `design-contract.json` for stale rules with zero hits across multiple milestones, duplicate checks, or 0%-mutation-kill assertions. Propose removals via `mqa review-page --project "<dir>" --run "<runDir>" --out "<runDir>/review.html"` so instruction files and check suites stay lean under Antigravity's 20,000-token customization budget.
