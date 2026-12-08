# Error Checker — macOS Desktop Apps

Platform execution playbook for **all** macOS desktop apps — productivity & document apps, developer tools, utilities, menu-bar apps, creative/media/video apps, and macOS Electron/Tauri/Uno hosts — backed by the unified gate and fix loop in [error-checker](../SKILL.md).

## Shared Core, Drivers & References (Load On Demand)

- **Core & Swarm:** [error-checker](../SKILL.md), [SWARM-TOPOLOGY.md](./SWARM-TOPOLOGY.md), [FIX-LOOP-AND-OSCILLATION.md](./FIX-LOOP-AND-OSCILLATION.md)
- **Pillars & Verification:** [UI-ADHERENCE-PROTOCOL.md](./UI-ADHERENCE-PROTOCOL.md), [STATE-AND-PBT-PROTOCOL.md](./STATE-AND-PBT-PROTOCOL.md), [CHECKER-BRIEF.md](./CHECKER-BRIEF.md)
- **macOS Driver:** `${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/drivers/macos/driver.mjs` (`mqa-macos-driver.swift`)
- **Opt-In Video Detector (Media/Canvas/3D Apps Only):** `${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/detectors/temporal-video-audit.py` (`macos-avf-decode.swift`)
- **Gate CLI:** `MQA="${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/mqa.mjs"`

---

## Step 0 · macOS Preflight, Ship Parity & Session Init

1. **Driver Preflight:** Compile/cache `mqa-macos-driver.swift` under `~/.cache/master-qa-loop/bin/` (never inside `scripts/`):
   ```sh
   SKILL_ROOT="${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}"
   MQA="$SKILL_ROOT/scripts/mqa.mjs"
   MANIFEST="$SKILL_ROOT/MANIFEST.sha256"
   node "$MQA" manifest --verify --file "$MANIFEST" --json
   node "$MQA" driver-preflight --platform macos --json
   ```
   Verify Accessibility (and Screen Recording if capturing screenshots/video). If missing, record `blocked` with exact System Settings guidance — never bypass permissions.
2. **Ship-Artifact Parity:** Verify signatures on the actual `.app` bundle and every binary in `Contents/MacOS/`:
   ```sh
   codesign --verify --deep --strict "<App.app>"
   syspolicy_check distribution "<App.app>"
   codesign -dr - "<App.app>/Contents/MacOS/<Binary>"
   ```
   Never overwrite `/Applications/<App>.app` during loops — run rebuilt builds from a scratch bundle path and isolate/restore user preferences via `profile.json` lifecycle hooks.
3. **Headless Progress & Review Output:** Report round status cleanly in chat using `mqa status`, `mqa findings`, and (when owner decisions are needed) `mqa review-page --project "<dir>" --run "<runDir>" --out "<runDir>/review.html"`.

---

## 1. High-Risk macOS Failure Taxonomy

### Feature Contracts (All macOS Apps — Expected -> Got)
- Cold launch (and `open -a` file open for document/media apps), primary create/edit/save workflows, menu bar & keyboard shortcuts (`Cmd+N/O/S/W/Z/Q`), sheets & dialogs, Window Resize / Maximize / Full-Screen layout behavior, multi-window switching, and Clean Quit & Relaunch persistence.
- **Catcher:** `macos/driver.mjs` `CGEvent` HID + `AXUIElement` tree + `log show --style ndjson` + `.ips` crash/hang scan -> `mqa record-feature`.

### UI Adherence & Display-P3 Craft (All GUI macOS Apps)
- Off-token Display-P3 vs sRGB colors, square `0px` inset panels, mismatched button heights/radii, asymmetric padding, right-edge clipping on compact/maximized windows, and font family/weight drift.
- **Catcher:** 3-tier extraction (`AXUIElement` with `AXManualAccessibility` + `AXAttributedStringForRange` -> optional `#if DEBUG` loopback -> ICC-preserved P3->sRGB pixel fallback) -> `mqa record-ui` + `mqa ui-lint`.

### Formal State & Concurrency (`everystate` + Ephyra — All macOS Apps)
- `Cmd+S`/`Cmd+W` menu re-entrancy during sheets (`NSMenuItemValidation` missed), multi-window `NSDocument` & Dock reopen after `window-all-closed`.
- `NSFilePresenter`/iCloud blind overwrite, `NSUndoManager` async race, sheet-on-sheet drop, App Sandbox security-scoped bookmarks, and Electron/Tauri IPC races.
- **Catcher:** `everystate` TLA+/PlusCal + Tier 1 SwiftPM/Rust Ephyra (`llvm-cov`) + Tier 2 macOS `XCUITest` (`ConformObserver.swift`, MTC/ASan/TSan, real disk mutation) -> `mqa record-state`.

### Opt-In 60fps Temporal Video & Window Anomalies *(Video, Media, Canvas, 3D & Game Apps Only)*
- **Only enable when the app renders continuous video, canvas, WebGL/Metal viewports, or smooth animations** (copy `<SKILL_ROOT>/templates/presets/media-video-real-world.json` into `.qa/master-qa-loop/real-world.json`). Standard productivity, editor, utility, and menu-bar macOS apps keep `real-world.json` `cases: []`!
- Catches 1–4 frame black/white flashes, sustained black/white holds, scissor clips, hover `ToolTip` occlusion (dwell >= 1000 ms), paused-scrub strobe, HDR <-> Rec.709 tone snaps, unrequested `CGDisplaySetDisplayMode` modesets, window vanishes, and `SecurityAgent`/Keychain modals via `macos/driver.mjs` (60 fps full-display capture + 40 Hz sentinel) + `temporal-video-audit.py` -> `mqa record-realworld`.

---

## 2. Single-Seat Desktop Mutex & Real-User Verification

Real macOS HID input (`CGEvent` at `.cghidEventTap`) owns the physical cursor and focus:
1. **Acquire `hid-lock` (`withHidLock`):** Strictly ONE desktop GUI session at a time (`~/.cache/master-qa-loop/locks/desktop-hid.lock`). Parallel swarm workers run CPU-only checks (`mqa ui-lint`, `everystate`, Tier 1 SwiftPM, `ec-patch-reviewer`) outside active HID/capture sessions.
2. **Core Interactive Verification Sequence (All macOS Apps):**
   - Cold launch into a clean scratch state -> verify initial window renders cleanly with zero unexpected `SecurityAgent`/`ProblemReporter`/`ReportCrash` modals.
   - Exercise core interactive workflows via real clicks, drags, text input, menu bar actions, and keyboard shortcuts (`Cmd+S/W/Z`, Escape, Tab navigation).
   - Verify window resize, compact width, maximized/full-screen transitions, and Light/Dark appearance switches with zero clipped or vanished controls.
   - Verify persistence across clean `Cmd+Q` & cold relaunch.
3. **Opt-In 60fps Quiet-Capture Sequence *(Video, Media, Canvas & 3D Apps Only)*:**
   - Pause heavy compilation and fuzzing during 60 fps recording (`Quiet-Capture Quiescence Barrier`). Verify `zero_window_ticks == 0`, `display_modeset_count == 0`, `unexpected_modal_ticks == 0`, and `drag_miss_count == 0`.
   - Test representative media/canvas assets (cold open, uninterrupted playback/render, `hover_dwell >= 1000ms`, smooth 60–80 Hz drag/scrub while active and paused, view-mode switches, and switching to a second asset in the same session).
   - When full `ffmpeg` is absent, `temporal-video-audit.py` compiles and caches `macos-avf-decode.swift` (hardware AVFoundation decode). Record via:
     ```sh
     node "$MQA" record-realworld \
       --project "<dir>" --run "<runDir>" --case "<caseId>" --media "<mediaId>" \
       --run-dir "<captureDir>" --results "<results.json>" --context "<ctx>"
     ```

---

## 3. UI Extraction, Always-On Signals & State Testing

1. **UI Measurement & Source Lint:** Export Measurement JSON + `2x` crops via `macos/driver.mjs` (`inspectMeasurements`), preserving Display-P3 ICC profiles for CIE XYZ D65 conversion:
   ```sh
   node "$MQA" ui-lint --project "<dir>" --run "<runDir>" --json
   node "$MQA" record-ui --project "<dir>" --run "<runDir>" \
     --measurement "<meas.json>" --screenshot "<shot.png>" --context "<ctx>"
   node "$MQA" ui-infer --project "<dir>" --run "<runDir>" --json
   ```
2. **Always-On Signals (Fail Any Check):** `macos/driver.mjs` `collectSignals` scans `~/Library/Logs/DiagnosticReports/*.ips`, `log show --style ndjson` error/fault lines, AX responsiveness hang probes, `MTL_DEBUG_LAYER=1` / `MTL_SHADER_VALIDATION=1` (debug Metal builds), and OS modal windows.
3. **State Testing (`everystate` + SwiftPM/XCUITest):** Use `CONFORM_TRACE_AUTO=1` for App Sandbox containers; test `Cmd` shortcuts AND Menu Bar clicks in Tier 2 `XCUITest`; record via:
   ```sh
   node "$MQA" record-state --project "<dir>" --run "<runDir>" \
     --spec "<id>" --kind <tla|conform|pbt> --result "<res.json>" --context "<ctx>"
   ```

---

## 4. Guarded Fixing, Blind Verification & Release Gate

- Fixers in `workspace: "share"` (strictly `model: inherit`) export `.patch` files only (**zero `git commit`**).
- Every patch passes Layer-A `mqa patch-audit` + Layer-B `ec-patch-reviewer` before serial `@integrator` `git apply` (and immediate `git apply -R` on any `feature` or `ui-drift` regression).
- Finish each round with fresh non-forked `ec-checker` (plus `ec-state-auditor` in `Deep` mode) and `mqa verify-ledger`.
- If a fix touches shared cross-platform core code, label the patch `"not checked on sibling platforms"` in the final report.

### macOS Release Gate Verification
```sh
node "$MQA" verify-ledger --run "<runDir>" --json
node "$MQA" check --project "<dir>" --run "<runDir>" --json
node "$MQA" report --project "<dir>" --run "<runDir>"
```

### macOS Exit Checklist
- [ ] `codesign --verify --deep --strict` and `syspolicy_check distribution` pass on the exact tested `.app` bundle.
- [ ] Single-seat `hid-lock` released cleanly; zero unexpected OS modals or window vanishes during interactive runs.
- [ ] Zero new crash/hang `.ips` reports, zero OS fault log spikes, and Display-P3 -> sRGB UI measurements verified against `design-contract.json`.
- [ ] *(Media/Canvas/3D apps only)* If `real-world.json` defines video cases, two-sided `known_bad`/`known_good` temporal calibration fixtures pass cleanly.
- [ ] All ready patches stored under `<runDir>/patches/` for owner-approved / signed commit; final `mqa report` and honest Markdown summary delivered in chat.
