# Error Checker — iOS & iPadOS Simulator Apps

Platform execution playbook for **all** touch-first iOS and iPadOS apps (SwiftUI & UIKit — consumer apps, productivity, commerce, finance, social, and media/camera apps) running in Xcode Simulators, backed by the unified gate and fix loop in [error-checker](../SKILL.md). *(Physical devices cannot receive automated touch injection from `simctl`/`devicectl` and belong on the owner spot-check list.)*

## Shared Core, Drivers & References (Load On Demand)

- **Core & Swarm:** [error-checker](../SKILL.md), [SWARM-TOPOLOGY.md](./SWARM-TOPOLOGY.md), [FIX-LOOP-AND-OSCILLATION.md](./FIX-LOOP-AND-OSCILLATION.md)
- **Pillars & Verification:** [UI-ADHERENCE-PROTOCOL.md](./UI-ADHERENCE-PROTOCOL.md), [STATE-AND-PBT-PROTOCOL.md](./STATE-AND-PBT-PROTOCOL.md), [CHECKER-BRIEF.md](./CHECKER-BRIEF.md)
- **iOS Driver:** `${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/drivers/ios/driver.mjs` (`xctest-template.swift`)
- **Opt-In Video Detector (Media/Animation-Heavy Apps):** `${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/detectors/temporal-video-audit.py` (`macos-avf-decode.swift`)
- **Gate CLI:** `MQA="${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/mqa.mjs"`

---

## Step 0 · iOS Simulator Preflight, Explicit UDID & Session Init

1. **Driver Preflight:** Verify `xcodebuild`, `xcrun simctl`, installed Simulator runtimes, and `swift`:
   ```sh
   SKILL_ROOT="${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}"
   MQA="$SKILL_ROOT/scripts/mqa.mjs"
   MANIFEST="$SKILL_ROOT/MANIFEST.sha256"
   node "$MQA" manifest --verify --file "$MANIFEST" --json
   node "$MQA" driver-preflight --platform ios --json
   ```
2. **Explicit UDID Always:** Never target ambiguous `booted` when multiple simulators exist — bind an explicit Simulator UDID via `ios/driver.mjs` (`bootSimulator`, `installAndLaunch`, `configureSimulatorUi`). Up to 2 cloned simulators (`simctl clone`) may run non-overlapping suites in parallel when RAM headroom permits; fall back to serial under memory pressure.
3. **Headless Progress & Review Output:** Report round status cleanly in chat using `mqa status`, `mqa findings`, and (when owner decisions are needed) `mqa review-page --project "<dir>" --run "<runDir>" --out "<runDir>/review.html"`.
4. **Session & Profile Pinning:** Set `"platform": "ios"` plus `bundle_id`, `udid`, and `scheme` in `.qa/master-qa-loop/profile.json`. Standard UI/CRUD apps keep `real-world.json` `cases: []` (continuous video auditing is opt-in for media players or heavy animation surfaces). Open Round 0:
   ```sh
   node "$MQA" lint --project "<dir>" --json
   node "$MQA" start --project "<dir>" --run "<sessionDir>/round-0"
   ```
5. **Simulator Reset & Isolation:** Before cold-launch checks, run `xcrun simctl terminate <udid> <bundleId>` and wipe only the test app container so stale UserDefaults or Keychain items never mask clean-install bugs.

---

## 1. High-Risk iOS Failure Taxonomy

### Touch Features (All iOS Apps — Expected -> Got)
- Tap, swipe, long-press, and pinch flows; Universal Link deep links (`simctl openurl`) over open modals; cold kill (`terminateApp`) & state restoration; persisted container data (`simctl get_app_container`); and permission/alert sheets.
- **Catcher:** XCUITest (`xctest-template.swift`) + `ios/driver.mjs` + `simctl spawn <udid> log stream --style ndjson` + `JetsamEvent_*.ips`/crash scan -> `mqa record-feature`.

### UI Adherence, Display-P3 & Accessibility (`AX5` / `44pt` — All iOS Apps)
- Touch targets `< 44pt` HIG floor, Dynamic Island / Safe Area clipping, Dynamic Type `AX5` pushing CTAs off-screen (`!isHittable`), Display-P3 vs sRGB color drift, RTL layout breaks, low WCAG contrast, and asymmetric padding or non-concentric radii.
- **Catcher:** `ios/driver.mjs` (`parseAccessibilitySnapshot` with `@2x`/`@3x` point scaling + `displayP3ToSrgbHex`) + XCUITest `performAccessibilityAudit` + optional `#if DEBUG` loopback -> `mqa record-ui` + `mqa ui-lint`.

### Touch State & Lifecycle Concurrency (`everystate` + Ephyra — All iOS Apps)
- Rapid double-taps ("Pay"/"Save") or simultaneous row taps (`NavigationPath` corruption), `@MainActor` `await` re-entrancy, and sheet-on-sheet deadlocks.
- Gesture conflicts (`interactivePopGestureRecognizer` vs scroll/alert/rotation wedging overlays) and Jetsam kill while backend finishes a mutation (`serverInFlight` vs `clientInFlight` double-charge).
- **Catcher:** `everystate` TLA+/PlusCal (decoupled `serverInFlight` + `OSKillAndRelaunch` + broken `.cfg` per guard) + Tier 1 SwiftPM (`llvm-cov`) + Tier 2 `XCUITest` (`ConformObserver.swift`, `fault_proxy.py`, MTC/ASan/TSan) -> `mqa record-state`.

### Opt-In Video & Transition Temporal Anomalies *(Media / Video / Animation-Heavy Apps)*
- Route transition black/white flashes, keyboard show/hide resize flicker, scroll jank or frame freezes, video playback stutter or HDR/SDR tone snaps, and mid-animation blank screens.
- **Catcher (when `real-world.json` defines cases):** `ios/driver.mjs` `recordVideo` (`xcrun simctl io <udid> recordVideo`, waits for `Recording started`, stops via `SIGINT`) -> `temporal-video-audit.py` (VFR PTS + AVFoundation) -> `mqa record-realworld`.

---

## 2. Mandatory iOS Verification Matrix & Recording Rules

Exercise top user flows, shrunk state counterexamples, and UI adherence across:
1. **Dynamic Type & Appearance:** Standard + **`AX5`** (`UICTContentSizeCategoryAccessibilityExtraExtraExtraLarge`, asserting primary CTAs stay `isHittable`), plus Light & Dark modes via `configureSimulatorUi`.
2. **Orientation & Split View:** Portrait <-> Landscape (and iPad Split View where supported), verifying zero clipped controls or wedged gestures.
3. **Animations, Deep Links & Cold Kill:**
   - Animations ON vs OFF (catches mid-transition sheet/push collisions).
   - Universal Links (`simctl openurl <udid> "app://..."`) arriving over an open sheet.
   - Hard kill (`terminateApp`) + relaunch verifying clean container restoration.
4. **Feature & UI Adherence Recording:**
   ```sh
   node "$MQA" record-feature --project "<dir>" \
     --run "<runDir>" --row "<rowId>" --observation "<obs.json>" --context "<ctx>"
   node "$MQA" ui-lint --project "<dir>" --run "<runDir>" --json
   node "$MQA" record-ui --project "<dir>" --run "<runDir>" \
     --measurement "<meas.json>" --screenshot "<shot.png>" --context "<ctx>"
   node "$MQA" ui-infer --project "<dir>" --run "<runDir>" --json
   ```
5. **Opt-In Continuous Video Audit *(when `real-world.json` defines cases)*:** Always wait for `Recording started` before executing gestures and stop with `SIGINT` so H.264 `moov` atoms finalize cleanly, then record via `mqa record-realworld`.

---

## 3. Tier 1/2 State Testing, Sanitizers & Always-On Signals

1. **Build Once for Fast Replay + Sanitizers:**
   - Pass 1: `xcodebuild build-for-testing ... -enableAddressSanitizer YES -enableMainThreadChecker YES`.
   - Pass 2 (separate): `-enableThreadSanitizer YES` (ASan and TSan are mutually exclusive in Xcode).
2. **Observer Hygiene:** Never emit floats or `NSNull` in `ConformObserver.swift` (scale pinch/drag coords to ints `scalePct: 10..400`, `xPct: 0..100`). Extract traces from `$(xcrun simctl get_app_container <udid> <bundleId> data)/tmp/conform_trace.jsonl` and record via:
   ```sh
   node "$MQA" record-state --project "<dir>" --run "<runDir>" \
     --spec "<id>" --kind <tla|conform|pbt> --result "<res.json>" --context "<ctx>"
   ```
3. **Always-On Signals (Fail Any Check):** `ios/driver.mjs` `collectSignals` scans `JetsamEvent_*.ips` and crash `.ips` reports, `simctl` NDJSON fault logs, unexpected system alerts, and XCUITest hangs.

---

## 4. Guarded Fixing, Blind Verification & Release Gate

- Fixers in `workspace: "share"` (strictly `model: inherit`) export `.patch` files only (**zero `git commit`**).
- Pass Layer-A `mqa patch-audit` + Layer-B `ec-patch-reviewer`, land serially via `git apply` (revert via `git apply -R` on regression), and verify F2P + TDAD `impact-map` RTS + zero `feature`/`ui-drift` regressions.
- Finish every round with fresh non-forked `ec-checker` (+ `ec-state-auditor` in `Deep` mode) and `mqa verify-ledger`.

### iOS Release Gate Verification
```sh
node "$MQA" verify-ledger --run "<runDir>" --json
node "$MQA" check --project "<dir>" --run "<runDir>" --json
node "$MQA" report --project "<dir>" --run "<runDir>"
```

### iOS Exit Checklist
- [ ] Explicit Simulator UDID pinned for every run; zero `JetsamEvent_*.ips` or crash reports and zero unexpected system alerts.
- [ ] Dynamic Type `AX5`, Light/Dark modes, Portrait/Landscape rotations, and Universal Link deep links over sheets all verified.
- [ ] Touch targets meet `>= 44pt` HIG floor, Safe Area / Dynamic Island unobstructed, and Display-P3 colors mapped to sRGB contract.
- [ ] *(Media/Animation apps only)* If `real-world.json` defines video cases, recordings waited for `Recording started` and closed via `SIGINT` with VFR PTS audit clean.
- [ ] Physical device spot-checks listed explicitly; ready patches stored under `<runDir>/patches/` for owner-approved / signed commit; final `mqa report` and honest Markdown summary delivered in chat.
