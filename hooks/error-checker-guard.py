#!/usr/bin/env python3
"""Opt-in Antigravity PreToolUse & Stop guard hook for Error Checker.

Zero external dependencies (Python 3 stdlib only, works on macOS, Windows, and Linux).
Conforms to Antigravity hooks.json camelCase stdin/stdout JSON contract:
  - PreToolUse: blocks direct agent writes to locked `.qa/master-qa-loop/*`,
    `.qa/master-qa-loop/.active-run`, `VERIFICATION.md`, `MANIFEST.sha256`,
    `<runDir>/ledger.jsonl`, `<runDir>/locked/*`, `<runDir>/.stop-hook-count`,
    gate/driver/detector scripts, guard hooks, and the installed skill root
    (`scripts/*`, `hooks/*`, `agents/*`, `SKILL.md`, `MANIFEST.sha256`), as well
    as inner-loop `git commit`/`tag`/`rebase`/`cherry-pick` or signing-bypass
    commands while an active run marker is present.
  - Stop: prevents premature exit while an active run has not recorded a
    terminal gate exit, WITH strict `continuationActive` + `terminationReason`
    + max-N consecutive-block guards so it can never loop infinitely.

Defaults to `--mode observe` (logs decisions without blocking) until the owner
explicitly opts into `--mode enforce`. `.active-run` can NEVER downgrade
`--mode enforce` back to `observe`.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import shlex
import sys
from pathlib import Path
from typing import Any

ACTIVE_MARKER_REL = Path(".qa") / "master-qa-loop" / ".active-run"

ALWAYS_LOCKED_FILES = {
    ".qa/master-qa-loop/profile.json",
    ".qa/master-qa-loop/feature-map.json",
    ".qa/master-qa-loop/design-contract.json",
    ".qa/master-qa-loop/real-world.json",
    ".qa/master-qa-loop/owner-decisions.json",
    ".qa/master-qa-loop/diff-rules.json",
    ".qa/master-qa-loop/.active-run",
    ".qa/master-qa-loop/verification.md",
    "verification.md",
    "formal/verification.md",
    "scripts/mqa.mjs",
    "scripts/install.mjs",
    "manifest.sha256",
}

ALWAYS_LOCKED_PREFIXES = (
    ".qa/master-qa-loop/escapes/",
    "scripts/gate/",
    "scripts/detectors/",
    "scripts/drivers/",
    "hooks/",
)

FORBIDDEN_GIT_SUBCOMMANDS = {"commit", "tag", "rebase", "cherry-pick"}

GIT_OPTS_WITH_VALUE = {
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--super-prefix",
    "--config-env",
    "--exec-path",
    "--list-cmds",
    "-I",
}

FORBIDDEN_SIGNING_BYPASS_RE = re.compile(
    r"--no-gpg-sign\b|--no-sign\b"
    r"|commit\.gpgsign\s*=\s*false\b|tag\.gpgsign\s*=\s*false\b"
    r"|\bgit\s+.*\bconfig\b.*\b(?:commit\.gpgsign|tag\.gpgsign|gpg\.format|gpg\.ssh\.program|user\.signingkey)\b",
    re.IGNORECASE,
)

SHELL_WRITE_HINTS_RE = re.compile(
    r"(?:>>?|\btee\b|\brm\b|\bmv\b|\bcp\b|\bsed\s+-i|\bperl\s+-[a-z]*[ie]|\btruncate\b"
    r"|\bchmod\b|\bchown\b|\bln\b|\bdd\b|\bpython3?\s+-c|\bnode\s+-e|\bruby\s+-e|\b(?:ba|z|da)?sh\s+-c)",
    re.IGNORECASE,
)

SHELL_META_RE = re.compile(r"[><|;`#\n\r]|&&|\|\||\$\(")

TERMINAL_EXIT_TYPES = {"loop-exit"}


def derived_skill_roots() -> list[Path]:
    """Return the hook's skill root (parents[1]) and ERROR_CHECKER_ROOT / SKILL_ROOT if set."""
    roots: list[Path] = []
    try:
        self_root = Path(__file__).resolve().parents[1]
        roots.append(self_root)
    except Exception:
        pass
    for var_name in ("ERROR_CHECKER_ROOT", "SKILL_ROOT"):
        env_root = os.environ.get(var_name)
        if env_root:
            try:
                p = Path(env_root).resolve()
                if p not in roots:
                    roots.append(p)
            except Exception:
                pass
    return roots


def find_project_root(cwd: str) -> Path | None:
    cur = Path(cwd).resolve() if cwd else Path.cwd().resolve()
    for candidate in (cur, *cur.parents):
        if (candidate / ACTIVE_MARKER_REL).is_file():
            return candidate
        if (candidate / ".git").exists():
            return candidate if (candidate / ACTIVE_MARKER_REL).is_file() else None
    return None


def load_active_marker(project_root: Path) -> dict[str, Any] | None:
    marker_path = project_root / ACTIVE_MARKER_REL
    if not marker_path.is_file():
        return None
    try:
        data = json.loads(marker_path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def normalize_rel(target: str, project_root: Path) -> str:
    raw = str(target or "").strip().strip("'\"")
    if not raw:
        return ""
    p = Path(raw)
    try:
        resolved = p.resolve() if p.is_absolute() else (project_root / p).resolve()
        rel = resolved.relative_to(project_root.resolve())
        return rel.as_posix()
    except Exception:
        return raw.replace("\\", "/").lstrip("./")


def _is_under(child: Path, parent: Path) -> bool:
    try:
        child.resolve().relative_to(parent.resolve())
        return True
    except Exception:
        return False


def is_locked_target(target_path: str, project_root: Path, marker: dict[str, Any]) -> str | None:
    rel = normalize_rel(target_path, project_root)
    if not rel:
        return None
    rel_lower = rel.lower()

    if rel_lower in ALWAYS_LOCKED_FILES:
        return f"Locked judging file cannot be edited during an active Error Checker run: {rel}"
    for pref in ALWAYS_LOCKED_PREFIXES:
        if rel_lower.startswith(pref):
            return f"Locked gate/skill path cannot be edited during an active run: {rel}"

    # Protect run ledger, stop counter, and frozen locked snapshots
    if (
        re.search(r"(?:^|/)ledger\.jsonl$", rel_lower)
        or re.search(r"(?:^|/)\.stop-hook-count$", rel_lower)
        or re.search(r"(?:^|/)locked(?:/|$)", rel_lower)
    ):
        return f"Append-only ledger, stop counter, or frozen snapshot cannot be edited directly: {rel}"

    # Protect installed/derived skill root scripts, hooks, agents, SKILL.md, and manifest
    if target_path:
        try:
            raw_p = Path(str(target_path).strip().strip("'\""))
            abs_target = raw_p.resolve() if raw_p.is_absolute() else (project_root / raw_p).resolve()
        except Exception:
            abs_target = None
        if abs_target is not None:
            for skill_root in derived_skill_roots():
                for protected_sub in ("scripts", "hooks", "agents"):
                    sub_dir = skill_root / protected_sub
                    if sub_dir.exists() and _is_under(abs_target, sub_dir):
                        return f"Skill {protected_sub} under {skill_root.name}/{protected_sub} are read-only during runs: {target_path}"
                for protected_file in ("MANIFEST.sha256", "SKILL.md"):
                    pf = (skill_root / protected_file).resolve()
                    if abs_target == pf:
                        return f"Skill file {protected_file} is read-only during runs: {target_path}"

    # Project-specific locked paths from marker
    for extra in marker.get("locked_paths") or []:
        extra_norm = str(extra or "").replace("\\", "/").strip("/").lower()
        if not extra_norm:
            continue
        if rel_lower == extra_norm or rel_lower.startswith(extra_norm + "/"):
            return f"Project locked_path cannot be edited during an active run: {rel}"

    return None


def split_shell_segments(cmd: str) -> list[str]:
    """Split a shell command line into simple command segments, respecting quotes."""
    segments: list[str] = []
    buf: list[str] = []
    quote: str | None = None
    i = 0
    n = len(cmd)
    while i < n:
        ch = cmd[i]
        if quote:
            buf.append(ch)
            if ch == "\\" and quote == '"' and i + 1 < n:
                i += 1
                buf.append(cmd[i])
            elif ch == quote:
                quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            buf.append(ch)
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            buf.append(ch)
            i += 1
            buf.append(cmd[i])
            i += 1
            continue
        if ch in (";", "\n", "\r"):
            segments.append("".join(buf))
            buf = []
            i += 1
            continue
        if ch in ("&", "|"):
            if i + 1 < n and cmd[i + 1] == ch:
                segments.append("".join(buf))
                buf = []
                i += 2
                continue
            if ch == "|":
                segments.append("".join(buf))
                buf = []
                i += 1
                continue
        buf.append(ch)
        i += 1
    if buf:
        segments.append("".join(buf))
    return [s.strip() for s in segments if s.strip()]


def contains_forbidden_git_mutation(cmd: str) -> bool:
    """Detect git commit/tag/rebase/cherry-pick (even with -C/-c/--git-dir) and signing bypasses."""
    if FORBIDDEN_SIGNING_BYPASS_RE.search(cmd):
        return True

    for seg in split_shell_segments(cmd):
        try:
            tokens = shlex.split(seg, comments=True)
        except ValueError:
            tokens = seg.split()
        if not tokens:
            continue

        idx = 0
        # Skip leading env / KEY=VAL / command / sudo prefixes
        while idx < len(tokens):
            tok = tokens[idx]
            if tok in ("env", "command", "builtin", "sudo"):
                idx += 1
                continue
            if re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", tok):
                idx += 1
                continue
            break
        if idx >= len(tokens):
            continue

        exe = Path(tokens[idx]).name.lower()
        if exe in ("sh", "bash", "zsh", "dash", "pwsh", "powershell", "powershell.exe", "cmd", "cmd.exe") and idx + 2 < len(tokens) and tokens[idx + 1].lower() in ("-c", "-lc", "/c", "-command"):
            if contains_forbidden_git_mutation(tokens[idx + 2]):
                return True
            continue
        if exe not in ("git", "git.exe"):
            continue

        # Walk global git options (including option-with-value flags like -C <dir>, -c k=v, --git-dir <dir>)
        j = idx + 1
        while j < len(tokens):
            t = tokens[j]
            if t == "--":
                j += 1
                break
            if t in GIT_OPTS_WITH_VALUE:
                j += 2
                continue
            if t.startswith("-C") and len(t) > 2:
                j += 1
                continue
            if t.startswith("-c") and len(t) > 2:
                j += 1
                continue
            if t.startswith("-"):
                j += 1
                continue
            # First non-option token is the git subcommand
            if t.lower() in FORBIDDEN_GIT_SUBCOMMANDS:
                return True
            break

    return False


def is_clean_mqa_cli_invocation(cmd: str) -> bool:
    """Return True ONLY when `cmd` is a single unchained, non-redirected `node .../scripts/mqa.mjs ...` call."""
    if SHELL_META_RE.search(cmd):
        return False
    try:
        tokens = shlex.split(cmd, comments=False)
    except ValueError:
        return False
    if len(tokens) < 2:
        return False
    idx = 0
    while idx < len(tokens):
        tok = tokens[idx]
        if tok == "env" or re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", tok):
            idx += 1
            continue
        break
    if idx + 1 >= len(tokens):
        return False
    exe = Path(tokens[idx]).name.lower()
    if exe not in ("node", "node.exe"):
        return False
    script_arg = tokens[idx + 1].replace("\\", "/")
    return script_arg == "scripts/mqa.mjs" or script_arg.endswith("/scripts/mqa.mjs")


def shell_locked_tokens(marker: dict[str, Any]) -> list[str]:
    tokens = [
        "ledger.jsonl",
        ".stop-hook-count",
        ".active-run",
        "manifest.sha256",
        "verification.md",
        ".qa/master-qa-loop/profile.json",
        ".qa/master-qa-loop/feature-map.json",
        ".qa/master-qa-loop/design-contract.json",
        ".qa/master-qa-loop/real-world.json",
        ".qa/master-qa-loop/owner-decisions.json",
        ".qa/master-qa-loop/diff-rules.json",
        ".qa/master-qa-loop/escapes",
        "/locked/",
        "locked/",
        "scripts/gate/",
        "scripts/detectors/",
        "scripts/drivers/",
        "scripts/mqa.mjs",
        "scripts/install.mjs",
        "hooks/error-checker-guard.py",
    ]
    for skill_root in derived_skill_roots():
        sr = skill_root.as_posix().lower()
        tokens.extend(
            [
                f"{sr}/scripts",
                f"{sr}/hooks",
                f"{sr}/agents",
                f"{sr}/manifest.sha256",
                f"{sr}/skill.md",
            ]
        )
    for extra in marker.get("locked_paths") or []:
        norm = str(extra or "").replace("\\", "/").strip("/").lower()
        if norm:
            tokens.append(norm)
    return tokens


def log_observation(project_root: Path, marker: dict[str, Any], event: dict[str, Any]) -> None:
    run_dir_raw = marker.get("run_dir")
    out_dir = Path(run_dir_raw) if run_dir_raw else (project_root / ".qa" / "master-qa-loop")
    if not out_dir.is_absolute():
        out_dir = project_root / out_dir
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
        log_file = out_dir / "hook-observations.jsonl"
        entry = {"ts": datetime.datetime.now(datetime.timezone.utc).isoformat(), **event}
        with log_file.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry) + "\n")
    except Exception:
        pass


def check_pre_tool_use(payload: dict[str, Any], project_root: Path, marker: dict[str, Any], mode: str) -> dict[str, Any]:
    tool_call = payload.get("toolCall") or {}
    tool_name = str(tool_call.get("name") or "")
    args = tool_call.get("args") or {}

    violation: str | None = None

    if tool_name in ("edit_file", "write_file", "replace_file_content", "multi_replace_file_content", "write_to_file"):
        target = args.get("Path") or args.get("TargetFile") or args.get("path") or ""
        violation = is_locked_target(str(target), project_root, marker)

    elif tool_name == "read_file":
        # Optional information firewall for blind verifiers
        role = str(marker.get("role") or "").lower()
        target = str(args.get("Path") or args.get("path") or "")
        if role in ("checker", "ec-checker", "mqa-checker", "patch-reviewer", "ec-patch-reviewer", "mqa-patch-reviewer"):
            rel = normalize_rel(target, project_root).lower()
            if "/fixer-notes/" in f"/{rel}":
                violation = f"Blind verifier role ({role}) cannot read fixer notes: {rel}"

    elif tool_name == "run_command":
        cmd = str(args.get("CommandLine") or args.get("command") or "")
        if contains_forbidden_git_mutation(cmd):
            violation = (
                "Autonomous Error Checker runs must never run git commit/tag/rebase/cherry-pick or disable commit signing; "
                "export .patch files for owner review instead."
            )
        elif not is_clean_mqa_cli_invocation(cmd) and SHELL_WRITE_HINTS_RE.search(cmd):
            cmd_lower = cmd.replace("\\", "/").lower()
            for locked in shell_locked_tokens(marker):
                if locked in cmd_lower:
                    violation = f"Direct shell mutation targeting locked judging path ({locked}) is blocked during an active run."
                    break

    if not violation:
        return {"decision": "allow"}

    log_observation(
        project_root,
        marker,
        {"event": "PreToolUse", "mode": mode, "tool": tool_name, "action": "deny" if mode == "enforce" else "observe", "reason": violation},
    )
    if mode == "enforce":
        return {"decision": "deny", "reason": violation}
    return {"decision": "allow"}


def has_terminal_gate_exit(project_root: Path, marker: dict[str, Any]) -> bool:
    if marker.get("terminal_exit"):
        return True
    run_dir_raw = marker.get("run_dir")
    if not run_dir_raw:
        return False
    run_dir = Path(run_dir_raw)
    if not run_dir.is_absolute():
        run_dir = project_root / run_dir
    ledger_path = run_dir / "ledger.jsonl"
    if not ledger_path.is_file():
        return False
    try:
        lines = [ln.strip() for ln in ledger_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
        for ln in reversed(lines[-25:]):
            entry = json.loads(ln)
            if entry.get("type") in TERMINAL_EXIT_TYPES:
                return True
    except Exception:
        return False
    return False


def check_stop(payload: dict[str, Any], project_root: Path, marker: dict[str, Any], mode: str, max_blocks: int) -> dict[str, Any]:
    # Hard anti-infinite-loop guards per Antigravity hooks.md contract
    if payload.get("continuationActive") is True:
        return {}
    term_reason = str(payload.get("terminationReason") or "")
    if term_reason and term_reason != "NO_TOOL_CALL":
        return {}
    if has_terminal_gate_exit(project_root, marker):
        return {}

    run_dir_raw = marker.get("run_dir")
    run_dir = Path(run_dir_raw) if run_dir_raw else (project_root / ".qa" / "master-qa-loop")
    if not run_dir.is_absolute():
        run_dir = project_root / run_dir
    counter_file = run_dir / ".stop-hook-count"
    count = 0
    try:
        if counter_file.is_file():
            count = int(counter_file.read_text(encoding="utf-8").strip() or "0")
    except Exception:
        count = 0

    if count >= max_blocks:
        return {}

    reason = (
        "Active Error Checker run has not recorded a terminal gate verdict "
        "(CLEAN, NEEDS_YOU, OUT_OF_BUDGET, STALLED, OSCILLATION, or check report). "
        "Run `mqa check` / `mqa loop-status` and record the gate outcome before stopping."
    )
    log_observation(
        project_root,
        marker,
        {"event": "Stop", "mode": mode, "action": "continue" if mode == "enforce" else "observe", "count": count + 1, "reason": reason},
    )
    if mode != "enforce":
        return {}

    try:
        run_dir.mkdir(parents=True, exist_ok=True)
        counter_file.write_text(str(count + 1), encoding="utf-8")
    except Exception:
        pass
    return {"decision": "continue", "reason": reason}


def main() -> int:
    ap = argparse.ArgumentParser(description="Error Checker Antigravity lifecycle guard hook")
    ap.add_argument("--mode", choices=["observe", "enforce"], default="observe", help="observe (log only) or enforce (block)")
    ap.add_argument("--max-stop-blocks", type=int, default=3, help="Max consecutive Stop continuations before allowing exit")
    args = ap.parse_args()

    raw = sys.stdin.read().strip()
    if not raw:
        print("{}")
        return 0
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        print("{}")
        return 0

    event_name = str(payload.get("hookEventName") or "")
    cwd = str(payload.get("cwd") or "")
    if not cwd:
        ws = payload.get("workspacePaths") or []
        if isinstance(ws, list) and ws:
            cwd = str(ws[0])

    project_root = find_project_root(cwd)
    if project_root is None:
        print(json.dumps({"decision": "allow"} if event_name == "PreToolUse" else {}))
        return 0

    marker = load_active_marker(project_root)
    if marker is None:
        print(json.dumps({"decision": "allow"} if event_name == "PreToolUse" else {}))
        return 0

    # Marker may tighten observe -> enforce, NEVER downgrade CLI --mode enforce -> observe.
    marker_mode = str(marker.get("hook_mode") or "").lower()
    if args.mode == "enforce" or marker_mode == "enforce":
        effective_mode = "enforce"
    else:
        effective_mode = "observe"

    if event_name == "PreToolUse":
        out = check_pre_tool_use(payload, project_root, marker, effective_mode)
    elif event_name == "Stop":
        out = check_stop(payload, project_root, marker, effective_mode, args.max_stop_blocks)
    else:
        out = {}

    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
