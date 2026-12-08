# Error Checker — Windows Desktop Apps

Platform execution playbook for **all** Windows desktop apps (WinUI 3, WPF, WinForms, Win32/C++, Qt, Electron, Tauri — productivity tools, editors, business apps, utilities, and creative/media/3D apps), backed by the unified gate and fix loop in [error-checker](../SKILL.md). *(Tier 1 TLA+/`.NET`/Rust state checks run cross-platform; live Tier 2 UIA3/`ddagrab`/`SendInput` runs require an unlocked interactive Windows desktop.)*

## Shared Core, Drivers & References (Load On Demand)

- **Core & Swarm:** [error-checker](../SKILL.md), [SWARM-TOPOLOGY.md](./SWARM-TOPOLOGY.md), [FIX-LOOP-AND-OSCILLATION.md](./FIX-LOOP-AND-OSCILLATION.md)
- **Pillars & Verification:** [UI-ADHERENCE-PROTOCOL.md](./UI-ADHERENCE-PROTOCOL.md), [STATE-AND-PBT-PROTOCOL.md](./STATE-AND-PBT-PROTOCOL.md), [CHECKER-BRIEF.md](./CHECKER-BRIEF.md)
- **Windows Driver:** `${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/drivers/windows/driver.mjs` (`mqa-windows-uia.ps1`)
- **Opt-In Video Detector (Media/Canvas/3D Apps Only):** `${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/detectors/temporal-video-audit.py`
- **Gate CLI:** `MQA="${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/mqa.mjs"`

---

## Step 0 · Windows Preflight, Ship Parity & Session Init

1. **Driver Preflight:** Verify `winapp ui`, PowerShell/UIA3 COM `CUIAutomation8`, optional `ffmpeg` (`ddagrab`/`gdigrab` if capturing video), `dotnet`, and interactive desktop availability:
   ```sh
   SKILL_ROOT="${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}"
   MQA="$SKILL_ROOT/scripts/mqa.mjs"
   MANIFEST="$SKILL_ROOT/MANIFEST.sha256"
   node "$MQA" manifest --verify --file "$MANIFEST" --json
   node "$MQA" driver-preflight --platform windows --json
   ```
   On a non-Windows host or locked/headless RDP session, record live GUI checks honestly as `blocked` — never weaken checks or fabricate UI runs.
2. **Ship-Artifact Parity:** Verify Authenticode signatures (`Get-AuthenticodeSignature`) on the packaged `.exe`/MSIX and bundled `.dll`s. Launch as a standard non-elevated user (respecting UIPI integrity boundaries) from a scratch install directory without test-bypass env vars.
3. **Headless Progress & Review Output:** Report round status cleanly in chat using `mqa status`, `mqa findings`, and (when owner decisions are needed) `mqa review-page --project "<dir>" --run "<runDir>" --out "<runDir>/review.html"`.
4. **Session Start & Profile Pinning:** Set `"platform": "windows"` plus `exe_path`, `app_user_model_id`, and `dpi_scales` in `.qa/master-qa-loop/profile.json`. Standard productivity/CRUD/utility apps keep `real-world.json` `cases: []` (60fps DXGI video auditing is opt-in only for video/canvas/3D apps). Open Round 0:
   ```sh
   node "$MQA" lint --project "<dir>" --json
   node "$MQA" start --project "<dir>" --run "<sessionDir>/round-0"
   ```
5. **Interactive Desktop Prerequisite:** Verify the session is unlocked on a physical or active virtual desktop (not headless Service/Session 0) so UIA3 and `SendInput` receive real window coordinates.
6. **Blind Feature Readings & F2P Proofs:** Pair machine checks with independent `mqa record-reading` evidence and record pre-fix failing proofs (`mqa record-f2p-proof`) before spawning fixers.

---

## 1. High-Risk Windows Failure Taxonomy

### Feature Contracts (All Windows Apps — Expected -> Got)
- Cold launch with real data/files, primary workflows, `Ctrl+S`/`Alt+F4`/`Escape`/Tab/Arrows, Windowed <-> Maximized (`Win+Up`) <-> Fullscreen (`F11`), keyboard focus retention after toolbar clicks, and clean exit & relaunch persistence.
- **Catcher:** `windows/driver.mjs` (`winapp ui` / UIA3 `CUIAutomation8` + Win32 `SendInput` — never legacy WinAppDriver) + `Get-WinEvent` (1000/1002/1026 + GPU TDR 4101) -> `mqa record-feature`.

### UI Adherence & Per-Monitor-V2 DPI (`epx` — All GUI Windows Apps)
- Clipping or overlap across 100% <-> 150%/200% per-monitor DPI (`WM_DPICHANGED`), High Contrast hidden controls, off-token XAML colors (`#AARRGGBB` alpha-first!), square `0px` panels, uneven sibling controls, and touch targets `< 40 epx` Fluent (`< 24 epx` mouse click).
- **Catcher:** `windows/driver.mjs` (`DWMWA_EXTENDED_FRAME_BOUNDS` strips invisible 7–8 px border + `GetDpiForWindow` `epx` normalization + `COLORREF` -> hex) + optional `#if DEBUG` loopback -> `mqa record-ui` + `mqa ui-lint`.

### Windows State, File Locks & Concurrency (`everystate` + Ephyra — All Windows Apps)
- `DispatcherQueue`/`async void`/STA re-entrancy & `.Result`/`.Wait()` UI deadlocks, and Win32 `ERROR_SHARING_VIOLATION` (`0x80070020`) file locks (Defender/Indexer/OneDrive).
- WinUI `ContentDialog` double-show `COMException`, missing-`Owner` modal z-order trap, `MAX_PATH`/reserved names (`CON`/`NUL`/`COM1`)/UNC/NTFS ADS, MSIX/Registry mid-write kill recovery, GDI/USER handle leaks, and Electron/Tauri IPC.
- **Catcher:** `everystate` TLA+/PlusCal + Tier 1 deterministic `SynchronizationContext` `.NET` (`coverlet`) / MSVC ASan C++ child worker + Tier 2 `FlaUI.UIA3` (`ConformObserver.cs`, `[Conditional("DEBUG")]`, real `FileShare.None` lock injection, `fault_proxy.py`, AppVerifier) -> `mqa record-state`.

### Opt-In 60fps DXGI Video & Swapchain Anomalies *(Video, Media, Canvas & 3D Apps Only)*
- **Only enable when the app renders continuous video, DirectX/OpenGL/WebGL viewports, or smooth animations** (copy `<SKILL_ROOT>/templates/presets/media-video-real-world.json` into `.qa/master-qa-loop/real-world.json`).
- Catches D3D11/D3D12/DXGI flip-model swapchain flashes, sustained black/white holds, hover `ToolTip` occlusion (dwell >= 1000 ms), paused-scrub strobe, unrequested `EnumDisplaySettingsW` modesets, 1–4 frame window vanishes, and unexpected `CredentialUIBroker`/`Consent`/`SmartScreen`/`WerFault` dialogs via `windows/driver.mjs` + `temporal-video-audit.py` -> `mqa record-realworld`.

---

## 2. Single-Seat Desktop Mutex, DPI Matrix & Recording

1. **Acquire `hid-lock` (`withHidLock`):** Strictly ONE Windows GUI session at a time (`~/.cache/master-qa-loop/locks/desktop-hid.lock`). Pause heavy builds and fuzzing during opt-in 60 fps `ddagrab` capture (`Quiet-Capture Quiescence Barrier`).
2. **Per-Monitor-V2 DPI & Window Chrome Accuracy:** `mqa-windows-uia.ps1` runs Per-Monitor-V2 DPI aware, strips invisible Win10/11 frame borders via `DWMWA_EXTENDED_FRAME_BOUNDS`, and normalizes element bounds into effective pixels (`epx`).
3. **Mandatory Display Matrix:** Sweep top flows and UI adherence at both 100% and 150%/200% DPI scaling plus High Contrast mode.
4. **Feature, UI (& Opt-In Video) Recording:**
   ```sh
   node "$MQA" record-feature --project "<dir>" \
     --run "<runDir>" --row "<rowId>" --observation "<obs.json>" --context "<ctx>"
   node "$MQA" ui-lint --project "<dir>" --run "<runDir>" --json
   node "$MQA" record-ui --project "<dir>" --run "<runDir>" \
     --measurement "<meas.json>" --screenshot "<shot.png>" --context "<ctx>"
   node "$MQA" ui-infer --project "<dir>" --run "<runDir>" --json
   ```
   *(Run `record-realworld` only when `real-world.json` defines media/video cases.)*
5. **Zoomed Crop Inspection & Human Escapes:**
   - Inspect exported `2x` `1:1` crops via `read_file` before recording advisory `mqa ui-note` observations.
   - Verify `drag_miss_count == 0` across hit-verified `SendInput` drags on sliders, splitters, and resize edges.
   - Capture any missed Windows-specific defect via `mqa escape --project "<dir>"` so future runs guard against recurrence.

---

## 3. Tier 1/2 State Testing & Always-On Signals

1. **Windows-Safe Spec Pairing:** Use `SPEC=PATH` (never colon `:`, which collides with `C:\...`) in state verification commands. Isolate MSVC `/fsanitize=address` C++ workers in a child process so access violations (`0xC0000005`) shrink cleanly.
2. **Real Win32 Lock & Kill Testing:** Inject real `FileShare.None` locks in Tier 2 `FlaUI.UIA3` tests to prove atomic `ReplaceFile` retry survives antivirus/indexer locks, plus `app.Kill()` mid-session recovery and AppVerifier GDI/USER handle leak checks. Record via:
   ```sh
   node "$MQA" record-state --project "<dir>" --run "<runDir>" \
     --spec "<id>" --kind <tla|conform|pbt> --result "<res.json>" --context "<ctx>"
   ```
3. **Always-On Signals (Fail Any Check):** `windows/driver.mjs` `collectSignals` monitors Windows Event Log (`1000` Application Error, `1002` Application Hang, `1026` .NET Runtime, `4101` GPU Display TDR), WER crash dumps / ProcDump, `WerFault.exe`, and unexpected UAC/SmartScreen/Credential dialogs.

---

## 4. Guarded Fixing, Blind Verification & Release Gate

- Fixers in `workspace: "share"` (strictly `model: inherit`) export `.patch` files only (**zero `git commit`**).
- Pass Layer-A `mqa patch-audit` + Layer-B `ec-patch-reviewer`, land serially via `git apply` (revert via `git apply -R` on regression), and verify F2P + TDAD `impact-map` RTS + zero `feature`/`ui-drift` regressions.
- Finish every round with fresh non-forked `ec-checker` (+ `ec-state-auditor` in `Deep` mode) and `mqa verify-ledger`.
- If a Windows fix touches shared core code used by macOS, label the patch `"not checked on sibling platforms"` in the report.

### Windows Release Gate Verification
```sh
node "$MQA" verify-ledger --run "<runDir>" --json
node "$MQA" check --project "<dir>" --run "<runDir>" --json
node "$MQA" report --project "<dir>" --run "<runDir>"
```

### Windows Exit Checklist
- [ ] Authenticode signatures verified on packaged `.exe`/MSIX and bundled `.dll`s; launched non-elevated respecting UIPI boundaries.
- [ ] Single-seat `hid-lock` released; zero unexpected modals or window vanishes during interactive runs.
- [ ] Per-Monitor-V2 DPI (`100%` and `150%/200%`) + High Contrast verified with `DWMWA_EXTENDED_FRAME_BOUNDS` and `epx` normalization.
- [ ] Zero Windows Event Log errors (`1000`/`1002`/`1026`/`4101`), zero WER crash dumps, and zero `ERROR_SHARING_VIOLATION` unhandled failures.
- [ ] All ready patches stored under `<runDir>/patches/` for owner-approved / signed commit; final `mqa report` and honest Markdown summary delivered in chat.
