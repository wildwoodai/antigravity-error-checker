# Error Checker — Web Apps, SPAs & PWAs

Platform execution playbook for modern web apps (React, Next.js, Vue, Svelte, SaaS/CRUD apps, dashboards, marketing sites, PWAs, and WebGL/Canvas apps), backed by the unified gate and fix loop in [error-checker](../SKILL.md).

## Shared Core, Drivers & References (Load On Demand)

- **Core & Swarm:** [error-checker](../SKILL.md), [SWARM-TOPOLOGY.md](./SWARM-TOPOLOGY.md), [FIX-LOOP-AND-OSCILLATION.md](./FIX-LOOP-AND-OSCILLATION.md)
- **Pillars & Verification:** [UI-ADHERENCE-PROTOCOL.md](./UI-ADHERENCE-PROTOCOL.md), [STATE-AND-PBT-PROTOCOL.md](./STATE-AND-PBT-PROTOCOL.md), [CHECKER-BRIEF.md](./CHECKER-BRIEF.md)
- **Web Drivers:** `${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/drivers/web/driver.mjs`, `cdp-client.mjs`, `dom-measure.mjs`
- **Opt-In Video Detector (`<video>` / Canvas / WebGL Apps Only):** `${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/detectors/temporal-video-audit.py`
- **Gate CLI:** `MQA="${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/mqa.mjs"`

---

## Step 0 · Web Preflight, Target Parity & Parallel Sharding

1. **Driver Preflight:** Verify local Chrome CDP binary and optional Playwright runtime:
   ```sh
   SKILL_ROOT="${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}"
   MQA="$SKILL_ROOT/scripts/mqa.mjs"
   MANIFEST="$SKILL_ROOT/MANIFEST.sha256"
   node "$MQA" manifest --verify --file "$MANIFEST" --json
   node "$MQA" driver-preflight --platform web --json
   ```
2. **Production / Preview Parity:** Test against the actual built preview/production server (`vite preview`, `next start`, or staging URL) and pin `--build-id <git-sha-or-release>` at `mqa start`. Never judge a stale dev server or cached build artifacts.
3. **Headless Progress & Review Output:** Report round status cleanly in chat using `mqa status`, `mqa findings`, and (when owner decisions are needed) `mqa review-page --project "<dir>" --run "<runDir>" --out "<runDir>/review.html"`.
4. **Parallel Headless Sharding & macOS LaunchServices Hygiene:** Unlike single-seat desktop apps, headless Chrome CDP and Playwright run safely in parallel. Fan out routes across 3–4 isolated shards via `run_workflow` (`parallel`, `model="inherit"`, ephemeral `--remote-debugging-port` + temp `--user-data-dir`), wrapping per-shard errors inside the JSON `schema` so one broken route never cancels sibling shards. **macOS Zero-Orphan Rule:** Always launch headless Chrome through `cdp-client.mjs` (`launchChromeCdp` / `launchWebBrowser`, which spawns in its own POSIX process group, attaches synchronous `exit`/`SIGINT`/`SIGTERM`/`SIGHUP` whole-tree cleanup, prefers non-`com.google.Chrome` headless binaries when available, and safely reaps stale `PPID=1` temp profiles across Chrome, Chromium, `chrome-headless-shell`, Edge, and Brave) — never leave an orphaned `--headless=new Google Chrome` running on macOS, or macOS LaunchServices will route terminal OAuth URLs (`gcloud auth login`, `gh auth login`, `open`) into the invisible headless instance instead of the user's real Chrome window.
5. **Session Start & Profile Pinning:** Set `"platform": "web"` plus `base_url`, `routes`, and `viewports` in `.qa/master-qa-loop/profile.json`. For standard SaaS/CRUD/marketing web apps, keep `real-world.json` with `"cases": []` (60fps video auditing is opt-in only for `<video>`/Canvas/WebGL/animation surfaces). Open Round 0 with pinned `--build-id`:
   ```sh
   node "$MQA" lint --project "<dir>" --json
   node "$MQA" start --project "<dir>" \
     --run "<sessionDir>/round-0" --build-id "<git-sha>"
   ```

---

## 1. High-Risk Web Failure Taxonomy

### Features & Always-On Signals
- Uncaught `pageerror`, `console.error`, failed HTTP `4xx`/`5xx`, and unhandled promise rejections.
- Broken form validation, auth/session flows, unexpected `alert`/`confirm` dialogs, keyboard-only (`Tab`/`Enter`/`Escape`) dead ends, and Back/Forward/hard-reload state loss.
- **Catcher:** `web/driver.mjs` (`Input.dispatchMouseEvent`/`dispatchKeyEvent` real pointer & keyboard — never `{ force: true }`) + `attachSignalCollector` -> `mqa record-feature`.

### Browser Rendering, Layout Stability & Opt-In Video Telemetry
- FOUC, hydration layout shift (`CLS >= 0.05`), Long Animation Frames (LoAF `> 50ms`), scroll jank, and modal/tab flicker (`WEB_TELEMETRY_INIT_SCRIPT`).
- *Opt-in only for `<video>` / Canvas / WebGL / heavy-animation web apps:* `<video>` `getVideoPlaybackQuality()` drops/stalls and Playwright `recordVideo` / CDP `Page.startScreencast` -> `temporal-video-audit.py` -> `mqa record-realworld`.

### Computed-DOM UI Craft & Design Adherence
- Square `0px` inset headers inside padded cards, off-scale radii, and mismatched sibling control heights/radii.
- Wrapped 2-line pills with dead space, padding asymmetry (`|pL-pR| > 2.5px`), uneven card rows or sibling buttons, and horizontal overflow (`scrollWidth > innerWidth`).
- Wrong rendered font fallback, low WCAG 2.1 contrast, `< 44px` mobile targets, and broken `prefers-reduced-transparency` / `overflow: clip` optics (for frosted-glass apps).
- **Catcher:** `web/dom-measure.mjs` + CDP `CSS.getPlatformFontsForNode` + `document.fonts.ready` + `2x` Retina `1:1` violation/spotlight crops -> `mqa record-ui` + `mqa ui-lint`.

### Web State & Multi-Tab Concurrency (`everystate` + Ephyra)
- Out-of-order `fetch`/`AbortController` overwrites, React StrictMode double-effects, and optimistic rollback bugs.
- Multi-tab `localStorage`/`IndexedDB`/`BroadcastChannel` races, `F5` reload RAM-vs-storage desync, 401 token refresh storms, offline/SW staleness, and cross-account logout/login leaks.
- **Catcher:** `everystate` TLA+/PlusCal + Tier 1 persistent Node/Bun worker + WASM `conform_worker.mjs` + V8 `NODE_V8_COVERAGE` + Tier 2 multi-tab Playwright + `fault_proxy.py` (`--upstream` Tier 2.5) + `ConformObserver.ts` -> `mqa record-state`.

---

## 2. Deterministic Computed-DOM Audit & `2x` `1:1` Crops

Web exposes **100% deterministic computed styles and layout geometry**:
1. **Mandatory Viewport & State Matrix:** Sweep every route in `design-contract.json` across:
   - Desktop (`1440x900`), Narrow/Tablet (`900x900` / `768x1024`), and Mobile (`390x844`).
   - Supported themes (Light/Dark) plus interactive states (active tabs, open dropdowns, accordions, modals, scrolled sticky bars).
2. **Optional Frosted-Glass Preset:** Only for apps adopting a frosted-glass design system, set `"extends": "midnight-frosted-ui"` in `design-contract.json` (otherwise define the app's own tokens and rules in `design-contract.json`).
3. **Record Measurements, Lint & Drift:**
   ```sh
   node "$MQA" ui-lint --project "<dir>" --run "<runDir>" --json
   node "$MQA" record-ui --project "<dir>" --run "<runDir>" \
     --measurement "<meas.json>" --screenshot "<shot.png>" --context "<ctx>"
   node "$MQA" ui-infer --project "<dir>" --run "<runDir>" --json
   ```
4. **Zoomed `2x` `1:1` Visual Inspection:** Inspect every exported `2x` `1:1` violation and spotlight crop via `read_file`, comparing round-numbered `r0_baseline_*` vs `r<N>_after_*` before logging advisory `mqa ui-note` items.
5. **Feature (& Opt-In Video) Recording:** Record interactive feature checks (with Expected -> Got blind readings) directly into the ledger, and run `record-realworld` ONLY when `real-world.json` defines `<video>`/Canvas cases:
   ```sh
   node "$MQA" record-feature --project "<dir>" \
     --run "<runDir>" --row "<rowId>" --observation "<obs.json>" --context "<ctx>"
   ```

---

## 3. Web State Testing, DevTools Handoff & Browser Parity

1. **Two-Tier Web State Checking:** Run Tier 1 Node/Bun store worker + WASM `conform_worker.mjs` (~2–10 ms/call), then replay shrunk counterexamples in multi-tab Playwright with `fault_proxy.py` holding racy API endpoints deterministically (zero `sleep()`). Record via:
   ```sh
   node "$MQA" record-state --project "<dir>" --run "<runDir>" \
     --spec "<id>" --kind <tla|conform|pbt> --result "<res.json>" --context "<ctx>"
   ```
2. **Chrome DevTools MCP Deep Audits:** After conformance passes, pair with `a11y-debugging` (ARIA focus traps), `cookie-debugging` (`SameSite`/401 refresh loops), and `memory-leak-debugging` (20x modal/route heap snapshot diff).
3. **Browser Engine Honesty:** State plainly in reports that Playwright WebKit is not branded Apple Safari (`safaridriver` covers branded Safari); use `chrome` / `msedge` channels when verifying branded media codecs.

---

## 4. Guarded Fixing, Blind Verification & Release Gate

- Run `mqa ui-lint` immediately after every CSS/TSX/HTML edit inside `workspace: "share"` fixers (strictly `model: inherit`, **zero `git commit`**; export `.patch` only).
- Pass Layer-A `mqa patch-audit` + Layer-B `ec-patch-reviewer`, land serially via `git apply` (revert via `git apply -R` on regression), verify F2P + TDAD `impact-map` RTS + zero `console_errors`/`http_errors`/`CLS` regressions.
- Finish every round with fresh non-forked `ec-checker` (+ `ec-state-auditor` in `Deep` mode) and `mqa verify-ledger`.

### Web Release Gate Verification
```sh
node "$MQA" verify-ledger --run "<runDir>" --json
node "$MQA" check --project "<dir>" --run "<runDir>" --json
node "$MQA" report --project "<dir>" --run "<runDir>"
```

### Web Exit Checklist
- [ ] Tested against built preview/production output with pinned `--build-id` (zero stale dev-server judgments).
- [ ] Zero uncaught `pageerror`, `console.error`, failed HTTP `4xx`/`5xx`, or unexpected modal dialogs across all shards.
- [ ] `CLS < 0.05` and zero Long Animation Frame (`> 50ms`) stalls (plus clean `<video>`/Canvas checks if applicable).
- [ ] Desktop (`1440x900`), Narrow (`900x900`/`768x1024`), and Mobile (`390x844`) computed-DOM checks + `2x` `1:1` crops inspected.
- [ ] All ready patches stored under `<runDir>/patches/` for owner-approved / signed commit; final `mqa report` and honest Markdown summary delivered in chat.
