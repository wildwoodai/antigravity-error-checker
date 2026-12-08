# Error Checker — Backend Services, APIs, CLIs, Workers & Libraries

Platform execution playbook for non-GUI projects (Node/TypeScript APIs, Cloudflare Workers, Python FastAPI/Django services, Go/Rust microservices, CLIs, SDKs, and libraries), backed by the unified gate and fix loop in [error-checker](../SKILL.md). **Requires zero GUI, zero browser capture, and zero video recording.**

## Shared Core, Drivers & References (Load On Demand)

- **Core & Swarm:** [error-checker](../SKILL.md), [SWARM-TOPOLOGY.md](./SWARM-TOPOLOGY.md), [FIX-LOOP-AND-OSCILLATION.md](./FIX-LOOP-AND-OSCILLATION.md)
- **Pillars & Verification:** [STATE-AND-PBT-PROTOCOL.md](./STATE-AND-PBT-PROTOCOL.md), [CHECKER-BRIEF.md](./CHECKER-BRIEF.md)
- **Backend Driver:** `${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/drivers/backend/driver.mjs`
- **Gate CLI:** `MQA="${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}/scripts/mqa.mjs"`

---

## Step 0 · Backend Preflight, Artifact Pinning & Session Init

1. **Driver Preflight:** Probe local runtimes (`node`, `python3`, `go`, `cargo`, `dotnet`, `curl`, `docker`, `everystate`):
   ```sh
   SKILL_ROOT="${ERROR_CHECKER_ROOT:-$HOME/.gemini/config/skills/error-checker}"
   MQA="$SKILL_ROOT/scripts/mqa.mjs"
   MANIFEST="$SKILL_ROOT/MANIFEST.sha256"
   node "$MQA" manifest --verify --file "$MANIFEST" --json
   node "$MQA" driver-preflight --platform backend --json
   ```
2. **Profile & Optional Pillars:**
   - Set `"platform": "backend"` in `.qa/master-qa-loop/profile.json`.
   - Set `"artifact"` to the actual built binary/bundle (`dist/`, `target/release/<bin>`, `bin/<cli>`) OR a live staging/local HTTP URL (`http://127.0.0.1:8787`, paired with `--build-id "<git-sha>"` at `mqa start`).
   - Keep `real-world.json` with `"cases": []`, `"media": []`, `"known_bad": []`, `"known_good": []` (skips 60fps video auditing cleanly).
   - Keep `design-contract.json` with `"rules": []` (or omit it — skips GUI adherence cleanly).
3. **Headless Progress & Review Output:** Report round status cleanly in chat using `mqa status`, `mqa findings`, and (when owner decisions are needed) `mqa review-page --project "<dir>" --run "<runDir>" --out "<runDir>/review.html"`.
4. **Lint & Start Round 0:**
   ```sh
   node "$MQA" lint --project "<dir>" --json
   node "$MQA" start --project "<dir>" --run "<sessionDir>/round-0" # add --build-id "<git-sha>" for URL artifacts
   ```

---

## 1. High-Risk Backend / API / CLI Failure Taxonomy

### Pillar 1 · Live API, CLI & Library Contracts (`feature-map.json` → `record-feature`)
- Real end-to-end HTTP calls (`2xx`/`4xx`/`5xx`, response JSON schemas, headers, auth/RBAC rejection, pagination, rate limits) against a running local server or worker (`wrangler dev`, `uvicorn`, `go run`, compiled binary).
- Real CLI invocations with realistic arguments, stdin/stdout, exit codes, file creation/modification, invalid-flag errors, and clean handling of paths with spaces/Unicode.
- **Evidence:** Save raw HTTP responses, CLI stdout/stderr JSON logs (`backend/driver.mjs` `runCliCommand` / `runHttpRequest`), and DB/file before-and-after snapshots under `<runDir>/evidence/`. Assert via `data` and `log` channels in `feature-map.json` and record via `mqa record-feature`.

### Pillar 2 · Realistic End-to-End Workloads & Reliability Signals
- Because backend/CLI projects have no video surface, keep `real-world.json` `cases: []` and include realistic multi-step workflows (cold start, concurrent burst, large payload, retry after timeout, graceful SIGTERM shutdown) directly as `feature-map.json` rows and state checks.
- **Always-On Signals (Fail Any Check):** Unhandled exceptions/panics, non-zero unexpected exits, memory/FD leaks under repeated runs, zombie child processes, corrupted temp files, and leaked secrets in logs.

### Pillar 4 · Formal State, Concurrency & Security Invariants (`everystate` + PBT → `record-state`)
- **Concurrency & Race Conditions:** Concurrent writes/updates, lost updates, non-atomic read-modify-write, worker queue double-processing, distributed lock expiry, and out-of-order webhook/event delivery.
- **Crash & Persistence Safety:** Mid-write process kill (`SIGKILL`), partial file writes (must use write-temp + `fsync` + atomic rename), transaction rollback integrity, and idempotency keys surviving retries.
- **Security Boundaries (`Deep` Mode):** Stale-session authz bypass, cross-tenant data leakage (`UserA -> UserB`), path traversal (`../`, symlink escape), SQL/command injection, and unsafe deserialization.
- **Catcher:** `everystate` TLA+/PlusCal + Tier 1 PBT (Rust Ephyra, Python Hypothesis, TS `fast-check`, Go `testing/quick`) + Tier 2.5 real local DB/HTTP fault-proxy replay (`fault_proxy.py --upstream`) → `mqa record-state`.

---

## 2. Parallel Execution & Zero GUI Contention

Unlike desktop GUI apps, backend/CLI checks require **no single-seat `hid-lock`**:
1. Shard independent integration suites, API routes, and PBT workers in parallel (`run_workflow`, `model="inherit"`) using isolated ephemeral ports and temporary data directories (`test_data`).
2. Record every live contract check and state check into the SHA-256 ledger:
   ```sh
   node "$MQA" record-feature --project "<dir>" --run "<runDir>" --row "<rowId>" --observation "<obs.json>" --context "<ctx>"
   node "$MQA" record-state --project "<dir>" --run "<runDir>" --spec "<id>" --kind <tla|conform|pbt> --result "<res.json>" --context "<ctx>"
   ```

---

## 3. Guarded Fixing, Blind Verification & Release Gate

- Fixers in `workspace: "share"` (strictly `model: inherit`) export `.patch` files only (**zero `git commit`**).
- Pass Layer-A `mqa patch-audit` + Layer-B `ec-patch-reviewer`, land serially via `git apply` (revert via `git apply -R` on any protected regression), and verify pre-fix FAIL → post-fix PASS (`record-f2p-proof`) + `mqa impact-map` RTS.
- Finish every round with fresh non-forked `ec-checker` (plus `ec-state-auditor` in `Deep` mode) and `mqa verify-ledger`.

### Backend Release Gate Verification
```sh
node "$MQA" verify-ledger --run "<runDir>" --json
node "$MQA" check --project "<dir>" --run "<runDir>" --json
node "$MQA" report --project "<dir>" --run "<runDir>"
```

### Backend / API / CLI Exit Checklist
- [ ] Tested against the actual built binary/bundle or live preview server (zero code-reading-only claims).
- [ ] Zero unhandled exceptions/panics, zero leaked secrets in stdout/stderr logs, and zero corrupted files/DB rows on retry or kill.
- [ ] All API/CLI contracts in `feature-map.json` verified with raw response/stdout evidence and blind `ec-checker` agreement.
- [ ] Applicable `everystate` TLA+/PBT concurrency, persistence, and security invariants verified (with `ec-state-auditor` in `Deep` mode).
- [ ] All ready patches stored under `<runDir>/patches/` for owner-approved / signed commit; final `mqa report` and honest Markdown summary delivered in chat.
