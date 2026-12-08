# Deterministic UI Design-System & Craft Adherence Protocol

Unifies Plan 1B's mathematical contract engine (`scripts/gate/ui/*`) with the structural craft invariants of `ui-craft-enforcer` and `frosted-ui-adherence`. **Core Law:** The gate computes every deviation from measured numbers; model visual commentary (`mqa ui-note`) is advisory ("Needs your eye") and never passes or fails a screen.

---

## 1. Four-Layer Checking Waterfall (Cheapest First)

1. **Layer 1 — Contract Lint (`design-contract.json`):**
   - Loads `schema_version` 1 & 2 contracts, W3C DTCG 2025.10 `.tokens.json` (with alias resolution & cycle detection), and built-in presets via `"extends": "midnight-frosted-ui"` (`templates/presets/midnight-frosted-ui.json`, plus `disabled_rules`).
   - Flags duplicate/near-duplicate colors ($\Delta E_{00} \le 5$), unresolved aliases, unused tokens, and invalid tolerances/bounds.
2. **Layer 2 — Multi-Language Source Lint (`mqa ui-lint`):**
   - Run `node "${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/mqa.mjs" ui-lint --project <dir> [--run <runDir>] --json`.
   - Scans Swift/SwiftUI, CSS/SCSS (incl. CSS Color 4), Tailwind/HTML/TSX/JSX/Vue/Svelte, and XAML/WinUI (alpha-first `#AARRGGBB`) for hard-coded colors, spacings, radii, font sizes, and border widths (strip comments, ignore Swift string literals like `"DEADBEEF"`).
   - **Incremental Fix Loop Rule:** Fixers run `ui-lint` immediately after every UI file edit to catch token drift before rebuilding.
3. **Layer 3 — Live Runtime Measurement (`mqa record-ui`):**
   - Platform drivers emit pure `Measurement` JSON (`screen`, `variant`, `elements[{id, role, component, parent, frame, props}]`, `signals`, `evidence`) — never derived properties or pre-computed verdicts!
   - Record via `node "${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/mqa.mjs" record-ui --project <dir> --run <runDir> --measurement <file> --screenshot <file> --context <ctx> --json`.
   - **3-Tier Extraction Fallback (Native Apps):** (1) Native AX / UIA3 / DOM tree → (2) Opt-in `#if DEBUG` loopback view-inspector hook → (3) Color-managed pixel sampling (trust tolerance widened to $\Delta E_{00} \le 5$).
4. **Layer 4 — Mandatory `2x` `1:1` Zoomed Component Inspection (`mqa ui-note`):**
   - Never rely solely on shrunk full-page screenshots. Drivers export `2x` Retina `1:1` crops for every violation and key spotlight component (headers, pills, toolbars, modals, docks, mobile hero).
   - Inspect crops via `read_file` and compare round-numbered `r0_baseline_*` vs `r<N>_after_*` crops to block `"Looks Very Similar"` no-ops and collateral `ui-drift`.
   - Log visual observations via `mqa ui-note --project <dir> --run <runDir> --screen <id> --variant <id> --screenshot <file> --note "<observation>" --context <ctx>`.

---

## 2. Color Science & Measurement Tolerances

- **Color Spaces:** Parse `#RGB`/`#RGBA`/`#RRGGBB`/`#RRGGBBAA`, CSS Color 4 `rgb()`, `color(display-p3|srgb|srgb-linear|xyz-d65 ...)`, `oklch()`, `oklab()`, and DTCG objects.
- **macOS/iOS Display-P3 Rule:** Never strip ICC profiles from PNG screenshots; convert Display-P3 → CIE XYZ D65 → sRGB cleanly before comparing against sRGB hex tokens.
- **Alpha & Perceptual Distance:** Linear-light Porter-Duff pre-compositing (`compositeOver`) + explicit `alphaMismatch` reporting. Compare via **CIEDE2000** ($\Delta E_{00} \le 2.0$ noise, $2\text{–}5$ near-duplicate, $> 5.0$ distinct; pixel-sampled tolerance $\le 5.0$) and **OKLab** ($\Delta E_{\text{OK}}$).
- **WCAG 2.1 Contrast:** Exact ratio (`>= 4.5` normal text AA, `>= 3.0` large text/UI — never round `4.49` up to `4.5`).
- **Typography & Lengths:** Lengths within `1.0` px/pt, `font_size` within `0.5`, `font_weight` & `rendered_font_family` exact.

---

## 3. Nine Generalized Structural Craft Rules

Evaluated deterministically from measured elements & geometry by `scripts/gate/ui/measure.mjs` when enabled in `design-contract.json`:
1. **`no_square_corners`:** Zero `0px` corners on non-flush-clipped painted/bordered boxes (catches padded wrappers exposing square inner headers).
2. **`concentric_radius`:** Nested architectural $R_{\text{inner}} \le R_{\text{outer}}$ AND **capsule-in-capsule parity** (interactive buttons inside a capsule track/dock MUST be capsules, never rectangular).
3. **`bilateral_padding_symmetry`:** `|padding_left - padding_right| <= 2.5px` on cards, sheets, buttons, pills, headers, modals, and docks.
4. **`uniform_sibling_heights`:** Equal row heights (`<= 4–5px`) across desktop multi-column card/split grids and identical sibling button heights (`<= 2px`) + baseline alignment in toolbar/CTA rows.
5. **`centered_single_line_pill`:** Status pills/badges/eyebrows stay single-line (`line_count == 1`), centered (`|leftGap - rightGap| <= 8px`), with zero stretched interior dead space.
6. **`no_overflow_clipping`:** `0px` horizontal document overflow (`scrollWidth <= innerWidth`), zero unexpected child-outside-parent clipping across desktop, narrow, and mobile viewports.
7. **`min_touch_target`:** Touch controls `>= 44pt` on iOS/mobile web (`42px` floor), `>= 40 epx` Fluent touch (`>= 24 epx` mouse click) on Windows.
8. **`forbidden_colours`:** Explicit deny-list of banned legacy/pastel/neon colors checked via CIEDE2000.
9. **`grid_spacing_rhythm`:** Spacing, gaps, and insets conform to the contract's base grid step (e.g. `4px`/`8px`).

---

## 4. Rest-of-App Rule Inference & Owner Rulings

Run `node "${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/mqa.mjs" ui-infer --project <dir> --run <runDir> --json` to propose candidate rules where `>= 5` elements share a value with `>= 80%` agreement (`<= 64px` spacing cap). Inferred rules hold a run at `INCOMPLETE` until the owner rules via `mqa decide --project <dir> --rule <id> --ruling <confirmed|spot-check-only|removed> --reason "<why>"` (a `removed` ruling suppresses re-proposal permanently; baseline regressions still FAIL regardless of class).
