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
import base64
import datetime
import json
import os
import re
import shlex
import sys
import urllib.parse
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
    ".qa/master-qa-loop/specs/",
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
    "--attr-source",
    "-I",
}

GIT_BOOL_GLOBAL_OPTS = {
    "-p",
    "--paginate",
    "-P",
    "--no-pager",
    "--no-replace-objects",
    "--no-lazy-fetch",
    "--no-optional-locks",
    "--no-advice",
    "--bare",
    "--literal-pathspecs",
    "--glob-pathspecs",
    "--noglob-pathspecs",
    "--icase-pathspecs",
    "-v",
    "--version",
    "-h",
    "--help",
    "--html-path",
    "--man-path",
    "--info-path",
}

KNOWN_SAFE_GIT_SUBCOMMANDS = {
    "status",
    "diff",
    "log",
    "show",
    "rev-parse",
    "rev-list",
    "ls-files",
    "ls-tree",
    "ls-remote",
    "blame",
    "grep",
    "describe",
    "branch",
    "remote",
    "fetch",
    "reflog",
    "shortlog",
    "cat-file",
    "check-ignore",
    "check-attr",
    "for-each-ref",
    "name-rev",
    "merge-base",
    "symbolic-ref",
    "show-ref",
    "show-branch",
    "whatchanged",
    "verify-commit",
    "verify-tag",
    "help",
    "version",
    "var",
    "count-objects",
    "fsck",
    "bisect",
    "stash",
    "apply",
    "format-patch",
    "diff-index",
    "diff-files",
    "diff-tree",
    "archive",
    "add",
    "restore",
    "checkout",
    "switch",
    "reset",
    "clean",
    "mv",
    "rm",
    "merge",
    "pull",
    "push",
    "clone",
    "init",
    "config",
    "submodule",
    "worktree",
}

READONLY_GIT_SUBCOMMANDS = {
    "status",
    "diff",
    "log",
    "show",
    "rev-parse",
    "rev-list",
    "ls-files",
    "ls-tree",
    "ls-remote",
    "blame",
    "grep",
    "describe",
    "shortlog",
    "cat-file",
    "check-ignore",
    "check-attr",
    "for-each-ref",
    "name-rev",
    "merge-base",
    "symbolic-ref",
    "show-ref",
    "show-branch",
    "whatchanged",
    "verify-commit",
    "verify-tag",
    "help",
    "version",
    "var",
    "count-objects",
    "fsck",
    "diff-index",
    "diff-files",
    "diff-tree",
}

FORBIDDEN_GIT_CONFIG_KEYS = {
    "commit.gpgsign",
    "tag.gpgsign",
    "gpg.format",
    "gpg.program",
    "gpg.ssh.program",
    "gpg.ssh.allowedsignersfile",
    "user.signingkey",
}

_FORBIDDEN_GIT_ENV_NAME_RE = re.compile(
    r"^(?:GIT_CONFIG_COUNT|GIT_CONFIG_PARAMETERS|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CONFIG_NOSYSTEM|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+)$"
)
_FORBIDDEN_GIT_ENV_ASSIGN_RE = re.compile(
    r"^(?:GIT_CONFIG_COUNT|GIT_CONFIG_PARAMETERS|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CONFIG_NOSYSTEM|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+)="
)

FORBIDDEN_SIGNING_BYPASS_RE = re.compile(
    r"--no-gpg-sign\b|--no-sign\b"
    r"|(?:commit|tag)\.gpgsign\s*=(?:\s*['\"]?(?:false|0|no|off)(?:\b|$)|(?:\s|$|['\"]['\"]|[;|&)}\n\r]))"
    r"|\bgit\s+.*\bconfig\b.*\b(?:commit\.gpgsign|tag\.gpgsign|gpg\.format|gpg\.program|gpg\.ssh\.program|gpg\.ssh\.allowedsignersfile|user\.signingkey)\b",
    re.IGNORECASE,
)

_PIPE_WRAPPER_PREFIX_RE = (
    r"(?:[\s({!]+|"
    r"(?:(?:[\w/.-]+/)?(?:env|command|builtin|time|exec|nohup|nice|timeout|gtimeout|stdbuf|gstdbuf|sudo|setsid|caffeinate|eval)\b"
    r"|[A-Za-z_]\w*=(?:\"[^\"]*\"|'[^']*'|[^\s;|&)}]+)"
    r"|--?[A-Za-z0-9_=-]+"
    r"|\d+(?:\.\d+)?[smhd]?)(?=[\s({!]))*"
)

_PROC_SUB_INTERPRETER_NAMES_RE = (
    r"(?:python(?:3(?:\.\d+)?)?|node|perl|ruby|php|deno|bun"
    r"|awk|gawk|mawk|nawk|sed|gsed"
    r"|(?:ba|z|da|k|a|mk|c|tc)?sh|fish|pwsh|powershell|cmd|xargs)"
)

SHELL_WRITE_HINTS_RE = re.compile(
    r"(?:>>?|<<<?|\btee\b|\brm\b|\bmv\b|\bcp\b|\bg?sed\b[^\n;|&]*\s-[a-z]*i|--in-place\b|\btruncate\b"
    r"|\bchmod\b|\bchown\b|\bln\b|\bdd\b|\bunlink\b|\binstall\b|\brsync\b|\beval\b|(?:\s|^)-delete\b"
    r"|\bgit\b[^\n;|&]*\b(?:restore|checkout|reset|clean|rm|mv)\b"
    r"|\bperl\b[^\n;|&]*\s-[a-z]*[ie]"
    r"|\bruby\b[^\n;|&]*\s-[a-z]*[ie]"
    r"|\bphp\b[^\n;|&]*\s-[a-z]*r"
    r"|\bpython(?:3(?:\.\d+)?)?(?:\.exe)?\b[^\n;|&]*\s-[a-z]*[cm]"
    r"|\bnode(?:\.exe)?\b[^\n;|&]*(?:\s-[a-z]*[epr]|\s--(?:eval|print|require|import)(?:=|\b))"
    r"|\bdeno(?:\.exe)?\b[^\n;|&]*\beval\b"
    r"|\bbun(?:\.exe)?\b[^\n;|&]*(?:\s-[a-z]*[ep]|\s--(?:eval|print)(?:=|\b))"
    r"|\b(?:ba|z|da|k|a|mk|c|tc)?sh\b[^\n;|&]*(?:\s-[a-z]*c\b|\s--command(?:=|\b))"
    r"|(?:(?:^|[\s;|&({!])\.(?=\s|<)|\b(?:source|"
    + _PROC_SUB_INTERPRETER_NAMES_RE
    + r")(?:\.exe)?\b)[^\n;|&]*[<>]\("
    r"|>\("
    + _PIPE_WRAPPER_PREFIX_RE
    + r"(?:[\w/.-]+/)?(?:source|"
    + _PROC_SUB_INTERPRETER_NAMES_RE
    + r")(?:\.exe)?\b"
    r"|\|&?"
    + _PIPE_WRAPPER_PREFIX_RE
    + r"(?:[\w/.-]+/)?"
    + _PROC_SUB_INTERPRETER_NAMES_RE
    + r"(?:\.exe)?\b)",
    re.IGNORECASE,
)

SHELL_META_RE = re.compile(r"[><|;&`#(){}\n\r]|\$\(")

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


_SHELL_WORD_DELIMS = " \t\n\r;|&(){}`#<>\"'"


def _scan_backtick(cmd: str, start: int) -> int:
    """Scan a POSIX backtick command substitution starting right after the opening `` ` ``;
    returns the index right after the matching unescaped `` ` `` (or `len(cmd)`)."""
    n = len(cmd)
    j = start
    while j < n:
        if cmd[j] == "\\" and j + 1 < n:
            j += 2
            continue
        if cmd[j] == "`":
            return j + 1
        j += 1
    return j


def _scan_double_bracket(cmd: str, start: int) -> int:
    """Scan a Bash/Zsh `[[ ... ]]` conditional expression starting right after `[[`;
    returns the index right after the matching `]]` (or `len(cmd)`). Properly skips
    quoted strings, parameter/command expansions, and POSIX/Bash/Zsh `[...]` / `[[:class:]]`
    bracket expressions, and only closes on a standalone `]]` token."""
    n = len(cmd)
    j = start
    in_s = False
    in_ansi_s = False
    in_d = False
    at_tok_start = True
    while j < n:
        c = cmd[j]
        if in_s:
            if in_ansi_s and c == "\\" and j + 1 < n:
                j += 2
                continue
            if c == "'":
                in_s = False
                in_ansi_s = False
            j += 1
            continue
        if c == "\\" and j + 1 < n:
            at_tok_start = False
            j += 2
            continue
        if in_d:
            if c == "$" and j + 1 < n and cmd[j + 1] == "(":
                _, j = _scan_balanced_group(cmd, j + 2, "(", ")")
                continue
            if c == "$" and j + 1 < n and cmd[j + 1] == "{":
                j = _scan_param_expansion(cmd, j + 2, in_double=True)
                continue
            if c == "`":
                j = _scan_backtick(cmd, j + 1)
                continue
            if c == '"':
                in_d = False
            j += 1
            continue
        if c == "$" and j + 1 < n and cmd[j + 1] == "'":
            in_s = True
            in_ansi_s = True
            at_tok_start = False
            j += 2
            continue
        if c == "$" and j + 1 < n and cmd[j + 1] == "(":
            _, j = _scan_balanced_group(cmd, j + 2, "(", ")")
            at_tok_start = False
            continue
        if c == "$" and j + 1 < n and cmd[j + 1] == "{":
            j = _scan_param_expansion(cmd, j + 2, in_double=False)
            at_tok_start = False
            continue
        if c == "`":
            j = _scan_backtick(cmd, j + 1)
            at_tok_start = False
            continue
        if c == "'":
            in_s = True
            in_ansi_s = False
            at_tok_start = False
            j += 1
            continue
        if c == '"':
            in_d = True
            at_tok_start = False
            j += 1
            continue
        if c == "[":
            cls_re, j2 = _scan_posix_bracket_expr(cmd, j, stop_on_ws=True, shell_quoted=True)
            if cls_re is not None:
                at_tok_start = False
                j = j2
                continue
        if (
            at_tok_start
            and c == "]"
            and j + 1 < n
            and cmd[j + 1] == "]"
            and (j + 2 == n or cmd[j + 2] in _SHELL_WORD_DELIMS or cmd[j + 2] in "<>")
        ):
            return j + 2
        if c in " \t\n\r;|&()":
            at_tok_start = True
        elif c == "!" and at_tok_start:
            at_tok_start = True
        else:
            at_tok_start = False
        j += 1
    return j


def _scan_param_expansion(cmd: str, start: int, *, in_double: bool = False) -> int:
    """Scan balanced `${...}` parameter expansion starting right after `${`, properly pairing
    nested `"..."`, `'...'` (only outside outer double quotes — inside `"${...}"`, `'` is literal
    in POSIX/Bash/Zsh!), `$'...'` (outside outer double quotes), nested `${...}`, nested `$(...)`,
    and backtick `` `...` `` command substitutions."""
    n = len(cmd)
    j = start
    depth = 1
    in_s = False
    in_ansi_s = False
    in_d = False
    while j < n and depth > 0:
        c = cmd[j]
        if in_s:
            if in_ansi_s and c == "\\" and j + 1 < n:
                j += 2
                continue
            if c == "'":
                in_s = False
                in_ansi_s = False
            j += 1
            continue
        if c == "\\" and j + 1 < n:
            j += 2
            continue
        if in_d:
            if c == "$" and j + 1 < n and cmd[j + 1] == "(":
                _, j = _scan_balanced_group(cmd, j + 2, "(", ")")
                continue
            if c == "$" and j + 1 < n and cmd[j + 1] == "{":
                j = _scan_param_expansion(cmd, j + 2, in_double=True)
                continue
            if c == "`":
                j = _scan_backtick(cmd, j + 1)
                continue
            if c == '"':
                in_d = False
            j += 1
            continue
        if not in_double and c == "$" and j + 1 < n and cmd[j + 1] == "'":
            in_s = True
            in_ansi_s = True
            j += 2
            continue
        if c == "$" and j + 1 < n and cmd[j + 1] == "(":
            _, j = _scan_balanced_group(cmd, j + 2, "(", ")")
            continue
        if c == "$" and j + 1 < n and cmd[j + 1] == "{":
            j = _scan_param_expansion(cmd, j + 2, in_double=in_double)
            continue
        if c == "`":
            j = _scan_backtick(cmd, j + 1)
            continue
        if not in_double and c == "'":
            in_s = True
            in_ansi_s = False
            j += 1
            continue
        if c == '"':
            in_d = True
            j += 1
            continue
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
        j += 1
    return j


def _parse_heredoc_op(cmd: str, pos: int) -> tuple[str, bool, bool, int]:
    """Parse a `<<` or `<<-` heredoc operator starting at `pos`; return `(delim, strip_tabs, is_quoted, next_pos)`."""
    n = len(cmd)
    k = pos + 2
    strip_tabs = False
    is_quoted = False
    if k < n and cmd[k] == "-":
        strip_tabs = True
        k += 1
    while k < n and cmd[k] in (" ", "\t"):
        k += 1
    delim_chars: list[str] = []
    d_q: str | None = None
    while k < n:
        dc = cmd[k]
        if d_q:
            if d_q == '"' and dc == "\\" and k + 1 < n:
                delim_chars.append(cmd[k + 1])
                k += 2
                continue
            if dc == d_q:
                d_q = None
                k += 1
                continue
            delim_chars.append(dc)
            k += 1
            continue
        if dc == "\\" and k + 1 < n:
            is_quoted = True
            delim_chars.append(cmd[k + 1])
            k += 2
            continue
        if dc in ("'", '"'):
            is_quoted = True
            d_q = dc
            k += 1
            continue
        if dc in _SHELL_WORD_DELIMS:
            break
        delim_chars.append(dc)
        k += 1
    return "".join(delim_chars), strip_tabs, is_quoted, k


def _extract_heredoc_cmd_substs(body: str) -> list[str]:
    """Extract `$(...)` and backtick command substitutions from an UNQUOTED heredoc body
    (where `'` and `"` are literal characters and only `\\$` / `` \\` `` escape substitution)."""
    out: list[str] = []
    i = 0
    n = len(body)
    while i < n:
        ch = body[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch == "$" and i + 1 < n and body[i + 1] == "(":
            inner, j = _scan_balanced_group(body, i + 2, "(", ")")
            if inner:
                out.append(inner)
            i = j
            continue
        if ch == "`":
            start = i + 1
            j = start
            while j < n:
                if body[j] == "\\" and j + 1 < n:
                    j += 2
                    continue
                if body[j] == "`":
                    break
                j += 1
            inner = _unescape_backtick_inner(body[start:j]).strip()
            if inner:
                out.append(inner)
            i = j + 1 if j < n else n
            continue
        i += 1
    return out


_SHELL_COMMENT_PREFIX_KEYWORDS = frozenset({
    "if", "then", "elif", "else", "for", "while", "until", "select", "do", "in",
    "case", "time", "coproc", "repeat",
})
_ZSH_GLOB_FLAG_AFTER_HASH_RE = re.compile(
    r"^#(?:[iIlbBmMseXUu]|a\d+|c\d*,\d*|q[^ \t\n\r'\";|&()]+)+\)"
)


def _prev_shell_word_span(s: str, end: int) -> tuple[str, int]:
    """Scan backward over one shell word ending at `s[:end].rstrip(' \\t')` (handling quoted
    `'...'` / `"..."` words, `$(...)`, `$((...))`, flags like `-p`/`--`, and arithmetic like `1+0`).
    Returns `(word_text, word_start_index)`."""
    k = end - 1
    while k >= 0 and s[k] in (" ", "\t"):
        k -= 1
    if k < 0:
        return "", 0
    w_end = k + 1
    in_q: str | None = None
    paren_d = 0
    while k >= 0:
        ch = s[k]
        if in_q:
            if ch == in_q and not (k > 0 and s[k - 1] == "\\"):
                in_q = None
            k -= 1
            continue
        if ch in ("'", '"') and not (k > 0 and s[k - 1] == "\\"):
            in_q = ch
            k -= 1
            continue
        if ch == ")":
            paren_d += 1
            k -= 1
            continue
        if ch == "(" and paren_d > 0:
            paren_d -= 1
            k -= 1
            continue
        if paren_d == 0 and ch in " \t\n\r;|&(){}":
            break
        k -= 1
    return s[k + 1 : w_end], k + 1


def _is_shell_comment_hash(cmd: str, i: int, start: int = 0) -> bool:
    """Return True when unquoted `cmd[i] == '#'` begins a POSIX/Bash/Zsh shell comment.
    Distinguishes real subshell comments (`(# ...`, `then (# ...`, `time -p (# ...`,
    `repeat '1' (# ...`, `repeat 1+0 (# ...`, `x) (# ...`, `! (# ...`) from mid-word or
    argument-position Zsh `extendedglob` flags & qualifiers (`/tmp/evil/(#i)mqa.mjs`,
    `mqa.mjs(#q.)`, `node (#i)mqa.mjs`)."""
    if i == start:
        return True
    prev = cmd[i - 1]
    if prev in " \t\n\r;|&)":
        return True
    if prev != "(":
        return False
    # `(` immediately preceded by a non-delimiter word char (e.g. `/tmp/evil/(#i)`, `mqa.mjs(#q.)`)
    # is mid-word glob syntax, NEVER a subshell opener (`foo()(` has prev2 == `)`, which IS a delimiter).
    if i - 1 > start and cmd[i - 2] not in " \t\n\r;|&(){}!":
        return False
    # If `(` is after whitespace/separator, only treat `(#flags)` as a Zsh glob flag when it
    # matches valid Zsh glob flag syntax, is NOT followed by an unbalanced quote/delimiter
    # (unless a `q` qualifier), AND is in argument position (never after BOL, operator, or
    # compound introducer clauses like `then`, `do`, `time [-p|--]`, `repeat <word>`, `coproc <word>`).
    fm = _ZSH_GLOB_FLAG_AFTER_HASH_RE.match(cmd[i:])
    if fm:
        after_pos = i + fm.end()
        after_ch = cmd[after_pos] if after_pos < len(cmd) else ""
        is_qual = "q" in fm.group(0)
        if is_qual or (after_ch and after_ch not in " \t\n\r;|&()'\""):
            prefix = cmd[start : i - 1].rstrip(" \t")
            if prefix and prefix[-1] not in ";|&\n\r(){}!":
                prev_word, prev_start = _prev_shell_word_span(prefix, len(prefix))
                if prev_word and prev_word not in _SHELL_COMMENT_PREFIX_KEYWORDS:
                    prev_prev_word, _ = _prev_shell_word_span(prefix, prev_start)
                    if prev_prev_word in ("repeat", "coproc"):
                        return True
                    if prev_prev_word == "time" and prev_word in ("-p", "--"):
                        return True
                    return False
    return True


def _strip_shell_comments_and_extract_heredocs(cmd: str) -> tuple[str, list[tuple[str, str, bool]]]:
    """Strip unquoted top-level `# ...` shell comments and extract `<<` / `<<-` heredoc bodies so
    unbalanced quotes inside comments or heredocs never desync shell splitters.
    Strictly idempotent: `<<EOF` operators whose bodies were consumed are blanked in `cleaned_cmd`,
    while `(effective_host_line, heredoc_body, is_quoted_delim)` 3-tuples are returned in `heredoc_entries`."""
    if "#" not in cmd and "<<" not in cmd:
        return cmd, []
    out: list[str] = []
    raw_line_buf: list[str] = []
    heredoc_entries: list[tuple[str, str, bool]] = []
    pending_heredocs: list[tuple[str, bool, bool]] = []
    in_single = False
    in_ansi_single = False
    in_double = False
    i = 0
    n = len(cmd)

    while i < n:
        ch = cmd[i]
        if in_single:
            if in_ansi_single and ch == "\\" and i + 1 < n:
                chunk = cmd[i : i + 2]
                out.append(chunk)
                raw_line_buf.append(chunk)
                i += 2
                continue
            if ch == "'":
                in_single = False
                in_ansi_single = False
            out.append(ch)
            raw_line_buf.append(ch)
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            chunk = cmd[i : i + 2]
            out.append(chunk)
            raw_line_buf.append(chunk)
            i += 2
            continue
        if in_double:
            if ch == "$" and i + 1 < n and cmd[i + 1] == "(":
                _, j = _scan_balanced_group(cmd, i + 2, "(", ")")
                chunk = cmd[i:j]
                out.append(chunk)
                raw_line_buf.append(chunk)
                i = j
                continue
            if ch == "$" and i + 1 < n and cmd[i + 1] == "{":
                j = _scan_param_expansion(cmd, i + 2, in_double=True)
                chunk = cmd[i:j]
                out.append(chunk)
                raw_line_buf.append(chunk)
                i = j
                continue
            if ch == "`":
                j = _scan_backtick(cmd, i + 1)
                chunk = cmd[i:j]
                out.append(chunk)
                raw_line_buf.append(chunk)
                i = j
                continue
            if ch == '"':
                in_double = False
            out.append(ch)
            raw_line_buf.append(ch)
            i += 1
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "'":
            in_single = True
            in_ansi_single = True
            out.append("$'")
            raw_line_buf.append("$'")
            i += 2
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "(":
            _, j = _scan_balanced_group(cmd, i + 2, "(", ")")
            chunk = cmd[i:j]
            out.append(chunk)
            raw_line_buf.append(chunk)
            i = j
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "{":
            j = _scan_param_expansion(cmd, i + 2)
            chunk = cmd[i:j]
            out.append(chunk)
            raw_line_buf.append(chunk)
            i = j
            continue
        if ch == "`":
            j = _scan_backtick(cmd, i + 1)
            chunk = cmd[i:j]
            out.append(chunk)
            raw_line_buf.append(chunk)
            i = j
            continue
        if ch == "'":
            in_single = True
            in_ansi_single = False
            out.append(ch)
            raw_line_buf.append(ch)
            i += 1
            continue
        if ch == '"':
            in_double = True
            out.append(ch)
            raw_line_buf.append(ch)
            i += 1
            continue
        if ch == "#" and _is_shell_comment_hash(cmd, i, 0):
            nl = cmd.find("\n", i + 1)
            i = n if nl == -1 else nl
            continue
        if ch == "<" and cmd.startswith("<<<", i):
            out.append("<<<")
            raw_line_buf.append("<<<")
            i += 3
            continue
        if ch == "<" and i + 1 < n and cmd[i + 1] == "<":
            delim, strip_tabs, is_quoted, k = _parse_heredoc_op(cmd, i)
            raw_line_buf.append(cmd[i:k])
            if delim:
                pending_heredocs.append((delim, strip_tabs, is_quoted))
                out.append("</dev/null ")
            else:
                out.append(cmd[i:k])
            i = k
            continue
        if ch == "\n":
            out.append("\n")
            host_line = "".join(raw_line_buf).strip()
            raw_line_buf = []
            i += 1
            if pending_heredocs and i < n:
                line_bodies: list[tuple[str, bool]] = []
                while pending_heredocs and i < n:
                    delim, strip_tabs, is_quoted = pending_heredocs.pop(0)
                    body_lines: list[str] = []
                    while i < n:
                        line_end = cmd.find("\n", i)
                        if line_end == -1:
                            line = cmd[i:].rstrip("\r")
                            i = n
                        else:
                            line = cmd[i:line_end].rstrip("\r")
                            i = line_end + 1
                        cmp_line = line.lstrip("\t") if strip_tabs else line
                        if cmp_line == delim:
                            break
                        body_lines.append(line)
                    line_bodies.append(("\n".join(body_lines), is_quoted))
                effective_host = host_line
                if effective_host.rstrip().endswith(("|", "|&")):
                    peek = i
                    parts = [effective_host]
                    while peek < n:
                        le = cmd.find("\n", peek)
                        raw_ln = cmd[peek:] if le == -1 else cmd[peek:le]
                        peek = n if le == -1 else le + 1
                        stripped_ln = raw_ln.strip()
                        if not stripped_ln or stripped_ln.startswith("#"):
                            continue
                        parts.append(stripped_ln)
                        if not stripped_ln.endswith(("|", "|&")):
                            break
                    effective_host = " ".join(parts)
                for body_txt, is_q in line_bodies:
                    heredoc_entries.append((effective_host, body_txt, is_q))
            continue
        out.append(ch)
        raw_line_buf.append(ch)
        i += 1

    return "".join(out), heredoc_entries


def _split_shell_segments_with_ops(cmd: str) -> list[tuple[str, str]]:
    """Split a shell command line into (segment, following_operator) pairs, respecting quotes, comments, and heredocs."""
    cmd, _ = _strip_shell_comments_and_extract_heredocs(cmd)
    segments: list[tuple[str, str]] = []
    buf: list[str] = []
    quote: str | None = None
    in_ansi_single = False
    i = 0
    n = len(cmd)
    while i < n:
        ch = cmd[i]
        if quote:
            if quote == "'" and in_ansi_single and ch == "\\" and i + 1 < n:
                buf.append(cmd[i : i + 2])
                i += 2
                continue
            if quote == '"' and ch == "$" and i + 1 < n and cmd[i + 1] == "{":
                j = _scan_param_expansion(cmd, i + 2, in_double=True)
                buf.append(cmd[i:j])
                i = j
                continue
            if quote == '"' and ch == "$" and i + 1 < n and cmd[i + 1] == "(":
                _, j = _scan_balanced_group(cmd, i + 2, "(", ")")
                buf.append(cmd[i:j])
                i = j
                continue
            if quote == '"' and ch == "`":
                j = _scan_backtick(cmd, i + 1)
                buf.append(cmd[i:j])
                i = j
                continue
            buf.append(ch)
            if ch == "\\" and quote == '"' and i + 1 < n:
                i += 1
                buf.append(cmd[i])
            elif ch == quote:
                quote = None
                in_ansi_single = False
            i += 1
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "'":
            quote = "'"
            in_ansi_single = True
            buf.append("$'")
            i += 2
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "{":
            j = _scan_param_expansion(cmd, i + 2, in_double=False)
            buf.append(cmd[i:j])
            i = j
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "(":
            _, j = _scan_balanced_group(cmd, i + 2, "(", ")")
            buf.append(cmd[i:j])
            i = j
            continue
        if ch == "`":
            j = _scan_backtick(cmd, i + 1)
            buf.append(cmd[i:j])
            i = j
            continue
        if ch == "(" and i + 1 < n and cmd[i + 1] == "(":
            _, j = _scan_balanced_group(cmd, i + 1, "(", ")")
            buf.append(cmd[i:j])
            i = j
            continue
        if ch == "(" and i > 0:
            # Keep Bash extglob (`@(m|n)`, `+(m|n)`, `?(m)`, `*(m)`, `!(x)`) and Zsh glob
            # grouping (`/tmp/evil/(m|n)qa.mjs`, `(m|n)qa.mjs`, `(#i)mqa.mjs`, `mqa.mjs(#q.)`)
            # intact so `|` inside the glob is NOT split as a pipeline.
            _, j_glob = _scan_glob_paren_group(cmd, i)
            if j_glob > i and (
                cmd[i - 1] not in " \t\n\r;|&(){}"
                or (j_glob < n and cmd[j_glob] not in " \t\n\r;|&()<>#")
            ):
                buf.append(cmd[i:j_glob])
                i = j_glob
                continue
        if ch == "[" and i + 1 < n and cmd[i + 1] == "[" and (i == 0 or cmd[i - 1] in " \t\n\r;|&(){}!"):
            j = _scan_double_bracket(cmd, i + 2)
            buf.append(cmd[i:j])
            i = j
            continue
        if ch in ("'", '"'):
            quote = ch
            in_ansi_single = False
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
            seg = "".join(buf).strip()
            if seg:
                segments.append((seg, ch))
            buf = []
            i += 1
            continue
        if ch in ("&", "|"):
            if ch == "|" and i + 1 < n and cmd[i + 1] == "&":
                seg = "".join(buf).strip()
                if seg:
                    segments.append((seg, "|"))
                buf = []
                i += 2
                continue
            if i + 1 < n and cmd[i + 1] == ch:
                seg = "".join(buf).strip()
                if seg:
                    segments.append((seg, ch + ch))
                buf = []
                i += 2
                continue
            if ch == "|":
                prev_ch = cmd[i - 1] if i > 0 else ""
                if prev_ch != ">" and not (prev_ch == "&" and i >= 2 and cmd[i - 2] == ">"):
                    seg = "".join(buf).strip()
                    if seg:
                        segments.append((seg, "|"))
                    buf = []
                    i += 1
                    continue
            if ch == "&":
                prev_ch = cmd[i - 1] if i > 0 else ""
                next_ch = cmd[i + 1] if i + 1 < n else ""
                if prev_ch not in (">", "<") and next_ch != ">":
                    seg = "".join(buf).strip()
                    if seg:
                        segments.append((seg, "&"))
                    buf = []
                    i += 1
                    continue
        buf.append(ch)
        i += 1
    if buf:
        seg = "".join(buf).strip()
        if seg:
            segments.append((seg, ""))
    return segments


def split_shell_segments(cmd: str) -> list[str]:
    """Split a shell command line into simple command segments, respecting quotes."""
    return [seg for seg, _ in _split_shell_segments_with_ops(cmd)]


_MAX_SHELL_RECURSION_DEPTH = 12

_SHELL_PREFIX_KEYWORDS = {
    "(",
    "{",
    "!",
    "then",
    "do",
    "else",
    "elif",
    "if",
    "while",
    "until",
    "coproc",
    "esac",
    "fi",
    "done",
}

_SUDO_OPTS_WITH_VALUE = {
    "-u",
    "--user",
    "-g",
    "--group",
    "-h",
    "--host",
    "-p",
    "--prompt",
    "-r",
    "--role",
    "-t",
    "--type",
    "-C",
    "--close-from",
    "-D",
    "--chdir",
    "-R",
    "--chroot",
    "-T",
    "--command-timeout",
    "-U",
    "--other-user",
}

_ENV_OPTS_WITH_VALUE = {
    "-u",
    "--unset",
    "-P",
    "-a",
    "--argv0",
    "--block-signal",
    "--default-signal",
    "--ignore-signal",
}

_TIME_OPTS_WITH_VALUE = {
    "-o",
    "--output",
    "-f",
    "--format",
}

_TIMEOUT_OPTS_WITH_VALUE = {
    "-k",
    "--kill-after",
    "-s",
    "--signal",
}

_STDBUF_OPTS_WITH_VALUE = {
    "-i",
    "--input",
    "-o",
    "--output",
    "-e",
    "--error",
}

_CAFFEINATE_OPTS_WITH_VALUE = {
    "-t",
    "-w",
}

_SUDO_SHORT_VAL_CHARS = set("ughprtCDRTU")
_SUDO_SHORT_CWD_CHARS = set("DR")
_ENV_SHORT_VAL_CHARS = set("CuPa")
_ENV_SHORT_CWD_CHARS = set("C")
_EXEC_SHORT_VAL_CHARS = set("a")
_TIME_SHORT_VAL_CHARS = set("of")
_TIMEOUT_SHORT_VAL_CHARS = set("ks")
_CAFFEINATE_SHORT_VAL_CHARS = set("tw")

_REDIR_OP_PATTERN = (
    r"(?:&>>\||&>>!|&>>|>>&\||>>&!|>>&|&>\||&>!|&>|>>\||>>!|>>|>&\||>&!|>&|>\||>!|<<<|<<-|<<|<>|<&|>|<)"
)
_LEADING_REDIR_RE = re.compile(
    rf"^(?:\d+|\{{[A-Za-z_]\w*\}})?{_REDIR_OP_PATTERN}(.*)$"
)
_HERESTRING_RE = re.compile(r"^(?:\d+|\{[A-Za-z_]\w*\})?<<<(.*)$")
_ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_NICE_NUMERIC_FLAG_RE = re.compile(r"^[-+]-?\d+$")

_POSIX_SHELL_NAMES = {"sh", "bash", "zsh", "dash", "ksh", "ash", "mksh", "fish", "csh", "tcsh"}
_PWSH_SHELL_NAMES = {"pwsh", "pwsh.exe", "powershell", "powershell.exe"}
_CMD_SHELL_NAMES = {"cmd", "cmd.exe"}
_ALL_SHELL_NAMES = _POSIX_SHELL_NAMES | {f"{s}.exe" for s in _POSIX_SHELL_NAMES} | _PWSH_SHELL_NAMES | _CMD_SHELL_NAMES
_PROC_SUB_SHELL_NAMES = _ALL_SHELL_NAMES | {"source", "."}

_POSIX_SHELL_OPTS_WITH_VALUE = {
    "-o",
    "+o",
    "-O",
    "+O",
    "--rcfile",
    "--init-file",
    "--features",
    "--profile",
    "--profile-startup",
    "--debug",
    "--debug-output",
}

_PIPE_INTERPRETER_RE = re.compile(
    r"^(?:python(?:3(?:\.\d+)?)?|node|perl|ruby|php|deno|bun|(?:ba|z|da|k|a|mk|c|tc)?sh|fish|pwsh|powershell|cmd|xargs)(?:\.exe)?$",
    re.IGNORECASE,
)

_PROC_SUB_INTERPRETER_RE = re.compile(
    r"^(?:python(?:3(?:\.\d+)?)?|node|perl|ruby|php|deno|bun|awk|gawk|mawk|nawk|sed|gsed|(?:ba|z|da|k|a|mk|c|tc)?sh|fish|pwsh|powershell|cmd|xargs)(?:\.exe)?$",
    re.IGNORECASE,
)

_XARGS_OPTS_WITH_VALUE = {
    "-a",
    "--arg-file",
    "-d",
    "--delimiter",
    "-E",
    "--eof",
    "-I",
    "--replace",
    "-J",
    "-L",
    "--max-lines",
    "-n",
    "--max-args",
    "-P",
    "--max-procs",
    "-R",
    "-S",
    "-s",
    "--max-chars",
    "--process-slot-var",
}
_XARGS_SHORT_VAL_CHARS = set("adEIJLnPRSs")


def _consume_short_opt_cluster(
    tok: str,
    value_chars: set[str],
    cwd_chars: set[str] | None = None,
) -> tuple[int, bool]:
    """Return `(tokens_consumed, saw_cwd_opt)` for a single-dash short option cluster like `-Eu` or `-iC`."""
    saw_cwd = False
    chars = tok[1:]
    for pos, ch in enumerate(chars):
        if cwd_chars and ch in cwd_chars:
            saw_cwd = True
        if ch in value_chars:
            return (2 if pos == len(chars) - 1 else 1), saw_cwd
    return 1, saw_cwd


def _unescape_backtick_inner(inner: str) -> str:
    """Unescape POSIX backtick-escaped metacharacters (\\`, \\$, \\\\) for nested parsing."""
    out: list[str] = []
    i = 0
    n = len(inner)
    while i < n:
        if inner[i] == "\\" and i + 1 < n and inner[i + 1] in ("`", "$", "\\"):
            out.append(inner[i + 1])
            i += 2
            continue
        out.append(inner[i])
        i += 1
    return "".join(out)


_CASE_CMD_PREFIX_WORDS = frozenset({"then", "do", "else", "elif", "if", "while", "until", "time", "coproc"})


def _scan_balanced_group(cmd: str, start: int, open_ch: str, close_ch: str) -> tuple[str, int]:
    """Scan balanced `open_ch`/`close_ch` starting right after the opening char, respecting quotes,
    `$'...'`, nested `$(...)`, `${...}` parameter expansions (including nested `"..."` inside `"${...}"`),
    `#` comments, `<<` heredocs, compound introducers (`if`/`while`/`until`/`repeat`/`f()`), and POSIX
    `case ... in pat)` branches (never popping `case` on non-command-position `esac` args)."""
    n = len(cmd)
    depth = 1
    j = start
    sub_s = False
    sub_ansi_s = False
    sub_d = False
    track_shell_paren = (open_ch == "(" and close_ch == ")")
    pending_heredocs: list[tuple[str, bool]] = []
    case_stack: list[str] = []
    case_depth_stack: list[int] = []
    paren_is_cmdsub: list[bool] = []
    at_cmd_pos = True
    skip_one_arg_to_cmd_pos = False

    while j < n and depth > 0:
        c = cmd[j]
        if sub_s:
            if sub_ansi_s and c == "\\" and j + 1 < n:
                j += 2
                continue
            if c == "'":
                sub_s = False
                sub_ansi_s = False
            j += 1
            continue
        if track_shell_paren and not sub_d and skip_one_arg_to_cmd_pos:
            if c in (" ", "\t"):
                j += 1
                continue
            if c not in ";\n\r|&()<>#":
                j = _skip_shell_word(cmd, j)
                skip_one_arg_to_cmd_pos = False
                at_cmd_pos = True
                continue
        if c == "\\" and j + 1 < n:
            at_cmd_pos = False
            j += 2
            continue
        if not sub_d and c == "$" and j + 1 < n and cmd[j + 1] == "'":
            sub_s = True
            sub_ansi_s = True
            at_cmd_pos = False
            j += 2
            continue
        if c == "'" and not sub_d:
            sub_s = True
            sub_ansi_s = False
            at_cmd_pos = False
            j += 1
            continue
        if c == '"':
            sub_d = not sub_d
            at_cmd_pos = False
            j += 1
            continue
        if sub_d and c == "$" and j + 1 < n and cmd[j + 1] == "(":
            _, j = _scan_balanced_group(cmd, j + 2, "(", ")")
            continue
        if sub_d and c == "$" and j + 1 < n and cmd[j + 1] == "{":
            j = _scan_param_expansion(cmd, j + 2, in_double=True)
            continue
        if sub_d and c == "`":
            j = _scan_backtick(cmd, j + 1)
            continue
        if not sub_d:
            if c == "$" and j + 1 < n and cmd[j + 1] == "{":
                j = _scan_param_expansion(cmd, j + 2, in_double=False)
                at_cmd_pos = False
                continue
            if c == "`":
                j = _scan_backtick(cmd, j + 1)
                at_cmd_pos = False
                continue
            if track_shell_paren:
                if (
                    at_cmd_pos
                    and c == "["
                    and j + 1 < n
                    and cmd[j + 1] == "["
                    and (j == start or cmd[j - 1] in " \t\n\r;|&(){}")
                ):
                    j = _scan_double_bracket(cmd, j + 2)
                    at_cmd_pos = True
                    continue
                if c == "\n" and pending_heredocs:
                    j += 1
                    while pending_heredocs and j < n:
                        delim, strip_tabs = pending_heredocs.pop(0)
                        while j < n:
                            line_end = cmd.find("\n", j)
                            if line_end == -1:
                                line = cmd[j:].rstrip("\r")
                                j = n
                            else:
                                line = cmd[j:line_end].rstrip("\r")
                                j = line_end + 1
                            cmp_line = line.lstrip("\t") if strip_tabs else line
                            if cmp_line == delim:
                                break
                    at_cmd_pos = True
                    skip_one_arg_to_cmd_pos = False
                    continue
                if c == "#" and _is_shell_comment_hash(cmd, j, start):
                    nl = cmd.find("\n", j + 1)
                    j = n if nl == -1 else nl
                    continue
                if c == "<" and cmd.startswith("<<<", j):
                    j += 3
                    continue
                if c == "<" and j + 1 < n and cmd[j + 1] == "<":
                    delim, strip_tabs, _, k = _parse_heredoc_op(cmd, j)
                    if delim:
                        pending_heredocs.append((delim, strip_tabs))
                    j = k
                    continue
                # Consume redirection operator + target word intact so redirections targeting a
                # filename like `esac` (`: >! esac`, `: >>&| esac`) never set `at_cmd_pos = True`
                # or pop `case_stack` early.
                rm_bal = _COMPOUND_TRAILING_REDIR_RE.match(cmd[j:])
                if rm_bal and not (
                    rm_bal.group(0) in ("<", ">") and j + len(rm_bal.group(0)) < n and cmd[j + len(rm_bal.group(0))] == "("
                ) and not (rm_bal.group(0).startswith("&") and j > start and cmd[j - 1] == "&"):
                    j += len(rm_bal.group(0))
                    while j < n and cmd[j] in (" ", "\t"):
                        j += 1
                    if j < n and cmd[j] not in ";\n\r|&()#":
                        if cmd[j] in ("<", ">", "=") and j + 1 < n and cmd[j + 1] == "(":
                            _, j = _scan_balanced_group(cmd, j + 2, "(", ")")
                        else:
                            j = _skip_shell_word(cmd, j)
                    continue
                if case_stack and case_stack[-1] == "body" and case_depth_stack[-1] == depth:
                    if cmd.startswith(";;&", j):
                        case_stack[-1] = "pattern"
                        at_cmd_pos = True
                        skip_one_arg_to_cmd_pos = False
                        j += 3
                        continue
                    if cmd.startswith(";;", j) or cmd.startswith(";&", j):
                        case_stack[-1] = "pattern"
                        at_cmd_pos = True
                        skip_one_arg_to_cmd_pos = False
                        j += 2
                        continue
                if (c.isalnum() or c == "_") and (j == start or cmd[j - 1] in " \t\n\r;|&(){}`"):
                    k = j + 1
                    while k < n and (cmd[k].isalnum() or cmd[k] == "_"):
                        k += 1
                    if k == n or cmd[k] in _SHELL_WORD_DELIMS:
                        word = cmd[j:k]
                        if skip_one_arg_to_cmd_pos:
                            skip_one_arg_to_cmd_pos = False
                            at_cmd_pos = True
                        elif word == "case" and at_cmd_pos:
                            case_stack.append("wait_in")
                            case_depth_stack.append(depth)
                            at_cmd_pos = False
                        elif word == "in" and case_stack and case_stack[-1] == "wait_in" and case_depth_stack[-1] == depth:
                            case_stack[-1] = "pattern"
                            at_cmd_pos = True
                        elif (
                            word == "esac"
                            and case_stack
                            and case_depth_stack[-1] == depth
                            and (case_stack[-1] == "pattern" or at_cmd_pos)
                        ):
                            case_stack.pop()
                            case_depth_stack.pop()
                            at_cmd_pos = False
                        elif word == "coproc" and at_cmd_pos:
                            if re.match(r"^\s+[A-Za-z_][A-Za-z0-9_]*\s+(?:case|if|while|until|for|select|repeat|\{|\()", cmd[k:]):
                                skip_one_arg_to_cmd_pos = True
                                at_cmd_pos = False
                            else:
                                at_cmd_pos = True
                        elif word == "time" and at_cmd_pos:
                            if re.match(r"^\s+-(?:p|-)(?:\s|$)", cmd[k:]):
                                skip_one_arg_to_cmd_pos = True
                                at_cmd_pos = False
                            else:
                                at_cmd_pos = True
                        elif word in _CASE_CMD_PREFIX_WORDS and at_cmd_pos:
                            at_cmd_pos = True
                        elif word in ("repeat", "function") and at_cmd_pos:
                            skip_one_arg_to_cmd_pos = True
                            at_cmd_pos = False
                        else:
                            at_cmd_pos = False
                        j = k
                        continue
            if c == open_ch:
                if (
                    track_shell_paren
                    and case_stack
                    and case_stack[-1] == "pattern"
                    and case_depth_stack[-1] == depth
                    and not (j > start and cmd[j - 1] == "$")
                ):
                    j += 1
                    continue
                is_cmdsub_open = bool(j > start and cmd[j - 1] == "$")
                if track_shell_paren and not is_cmdsub_open:
                    # POSIX/Zsh function header `f() <cmd>`, `function f() <cmd>`, or Zsh anonymous `() <cmd>`
                    k = j + 1
                    while k < n and cmd[k] in (" ", "\t"):
                        k += 1
                    if k < n and cmd[k] == ")":
                        j = k + 1
                        at_cmd_pos = True
                        skip_one_arg_to_cmd_pos = False
                        continue
                depth += 1
                paren_is_cmdsub.append(is_cmdsub_open)
                at_cmd_pos = True
                skip_one_arg_to_cmd_pos = False
            elif c == close_ch:
                if track_shell_paren and case_stack and case_stack[-1] == "pattern" and case_depth_stack[-1] == depth:
                    case_stack[-1] = "body"
                    at_cmd_pos = True
                    skip_one_arg_to_cmd_pos = False
                    j += 1
                    continue
                depth -= 1
                was_cmdsub = paren_is_cmdsub.pop() if paren_is_cmdsub else True
                if track_shell_paren and not was_cmdsub:
                    # Closing `)` of non-`$(...)` paren group (e.g. Zsh `if (true)`, `for i (1)`, `f()`)
                    at_cmd_pos = True
                    skip_one_arg_to_cmd_pos = False
                elif skip_one_arg_to_cmd_pos:
                    skip_one_arg_to_cmd_pos = False
                    at_cmd_pos = True
                else:
                    at_cmd_pos = False
            elif c in (";", "\n", "\r", "|", "&", "{", "!"):
                prev_ch = cmd[j - 1] if j > start else ""
                next_ch = cmd[j + 1] if j + 1 < n else ""
                if c in ("|", "!") and (prev_ch == ">" or (prev_ch == "&" and j >= start + 2 and cmd[j - 2] == ">")):
                    at_cmd_pos = False
                elif c == "&" and (prev_ch in (">", "<") or next_ch == ">"):
                    at_cmd_pos = False
                else:
                    at_cmd_pos = True
                    skip_one_arg_to_cmd_pos = False
            elif c not in (" ", "\t"):
                at_cmd_pos = False
        j += 1
    inner = cmd[start : j - 1 if depth == 0 else j].strip()
    return inner, j


def _extract_subshell_inners(cmd: str, *, _in_double: bool = False) -> list[str]:
    """Extract inner shell snippets from `(...)`, `$(...)`, backticks, and `{ ... }` brace groups (respecting quotes and `$'...'`).
    When `_in_double=True` (recursing inside `"${...}"`), outer double-quote context stays sticky so nested `"'"`
    cannot flip `in_double` off and allow `'` to enter `in_single`."""
    inners: list[str] = []
    i = 0
    n = len(cmd)
    in_single = False
    in_ansi_single = False
    inner_double = False
    while i < n:
        ch = cmd[i]
        eff_double = _in_double or inner_double
        if in_single:
            if in_ansi_single and ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == "'":
                in_single = False
                in_ansi_single = False
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if not eff_double and ch == "$" and i + 1 < n and cmd[i + 1] == "'":
            in_single = True
            in_ansi_single = True
            i += 2
            continue
        if ch == "'" and not eff_double:
            in_single = True
            in_ansi_single = False
            i += 1
            continue
        if ch == '"':
            inner_double = not inner_double
            i += 1
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "(":
            inner, j = _scan_balanced_group(cmd, i + 2, "(", ")")
            if inner:
                inners.append(inner)
            i = j
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "{":
            j = _scan_param_expansion(cmd, i + 2, in_double=eff_double)
            param_inner = cmd[i + 2 : (j - 1 if j > i + 2 and cmd[j - 1] == "}" else j)]
            if param_inner and ("$(" in param_inner or "`" in param_inner):
                inners.extend(_extract_subshell_inners(param_inner, _in_double=eff_double))
            i = j
            continue
        if ch == "`":
            start = i + 1
            j = start
            while j < n:
                if cmd[j] == "\\" and j + 1 < n:
                    j += 2
                    continue
                if cmd[j] == "`":
                    break
                j += 1
            inner = _unescape_backtick_inner(cmd[start:j]).strip()
            if inner:
                inners.append(inner)
            i = j + 1 if j < n else n
            continue
        if ch == "(" and not eff_double:
            inner, j = _scan_balanced_group(cmd, i + 1, "(", ")")
            if inner:
                inners.append(inner)
            i = j
            continue
        if ch == "{" and not eff_double:
            inner, j = _scan_balanced_group(cmd, i + 1, "{", "}")
            if inner:
                inners.append(inner)
            i = j
            continue
        i += 1
    return inners


def _strip_unbalanced_closers(tok: str) -> str:
    """Strip trailing unbalanced `)` or `}` attached to a token (e.g. `manifest}` or `check)`)."""
    t = tok
    while t:
        if t.endswith(")") and t.count(")") > t.count("("):
            t = t[:-1]
            continue
        if t.endswith("}") and t.count("}") > t.count("{"):
            t = t[:-1]
            continue
        break
    return t


def _skip_shell_word(s: str, pos: int) -> int:
    """Advance past one full shell word starting at `pos`, handling quotes, `$'...'`,
    backslash escapes, `${...}`, `$(...)` / `$((...))`, and backticks `` `...` ``."""
    n = len(s)
    quote: str | None = None
    in_ansi_single = False
    i = pos
    while i < n:
        ch = s[i]
        if quote:
            if quote == "'" and in_ansi_single and ch == "\\" and i + 1 < n:
                i += 2
                continue
            if quote == '"' and ch == "$" and i + 1 < n and s[i + 1] == "(":
                _, i = _scan_balanced_group(s, i + 2, "(", ")")
                continue
            if quote == '"' and ch == "$" and i + 1 < n and s[i + 1] == "{":
                i = _scan_param_expansion(s, i + 2, in_double=True)
                continue
            if quote == '"' and ch == "`":
                i = _scan_backtick(s, i + 1)
                continue
            if ch == "\\" and quote == '"' and i + 1 < n:
                i += 2
                continue
            if ch == quote:
                quote = None
                in_ansi_single = False
            i += 1
            continue
        if ch == "$" and i + 1 < n and s[i + 1] == "'":
            quote = "'"
            in_ansi_single = True
            i += 2
            continue
        if ch == "$" and i + 1 < n and s[i + 1] == "(":
            _, i = _scan_balanced_group(s, i + 2, "(", ")")
            continue
        if ch == "$" and i + 1 < n and s[i + 1] == "{":
            i = _scan_param_expansion(s, i + 2, in_double=False)
            continue
        if ch == "`":
            i = _scan_backtick(s, i + 1)
            continue
        if ch in ("'", '"'):
            quote = ch
            in_ansi_single = False
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch.isspace() or ch in ";|&()<>#":
            break
        i += 1
    return i if i > pos else min(pos + 1, n)


def _shell_split_tokens(s: str, *, comments: bool = True) -> list[str]:
    """POSIX/Bash/Zsh-aware shell word tokenizer that replaces `shlex.split` without breaking on
    nested double quotes inside `"${...}"` (e.g. `X="${x:-" ' "}" git commit`), `$'...'`, or
    spaces inside unquoted `$(...)` / `$(( ... ))` / `${...}` / backticks."""
    tokens: list[str] = []
    buf: list[str] = []
    in_word = False
    in_single = False
    in_ansi_single = False
    in_double = False
    i = 0
    n = len(s)

    def flush() -> None:
        nonlocal buf, in_word
        if in_word:
            tokens.append("".join(buf))
            buf = []
            in_word = False

    while i < n:
        ch = s[i]
        if in_single:
            if in_ansi_single and ch == "\\" and i + 1 < n:
                buf.append(s[i : i + 2])
                i += 2
                continue
            if ch == "'":
                in_single = False
                in_ansi_single = False
            else:
                buf.append(ch)
            i += 1
            continue
        if in_double:
            if ch == "\\" and i + 1 < n:
                nxt = s[i + 1]
                if nxt in ('"', "\\", "$", "`", "\n"):
                    if nxt != "\n":
                        buf.append(nxt)
                else:
                    buf.append("\\")
                    buf.append(nxt)
                i += 2
                continue
            if ch == "$" and i + 1 < n and s[i + 1] == "(":
                _, j = _scan_balanced_group(s, i + 2, "(", ")")
                buf.append(s[i:j])
                i = j
                continue
            if ch == "$" and i + 1 < n and s[i + 1] == "{":
                j = _scan_param_expansion(s, i + 2, in_double=True)
                buf.append(s[i:j])
                i = j
                continue
            if ch == "`":
                j = _scan_backtick(s, i + 1)
                buf.append(s[i:j])
                i = j
                continue
            if ch == '"':
                in_double = False
            else:
                buf.append(ch)
            i += 1
            continue
        if ch.isspace():
            flush()
            i += 1
            continue
        if comments and ch == "#" and not in_word:
            nl = s.find("\n", i + 1)
            if nl == -1:
                break
            i = nl + 1
            continue
        if ch == "\\" and i + 1 < n:
            if s[i + 1] != "\n":
                in_word = True
                buf.append(s[i + 1])
            i += 2
            continue
        if ch == "$" and i + 1 < n and s[i + 1] == "'":
            in_word = True
            in_single = True
            in_ansi_single = True
            i += 2
            continue
        if ch == "$" and i + 1 < n and s[i + 1] == "(":
            in_word = True
            _, j = _scan_balanced_group(s, i + 2, "(", ")")
            buf.append(s[i:j])
            i = j
            continue
        if ch == "$" and i + 1 < n and s[i + 1] == "{":
            in_word = True
            j = _scan_param_expansion(s, i + 2, in_double=False)
            buf.append(s[i:j])
            i = j
            continue
        if ch == "`":
            in_word = True
            j = _scan_backtick(s, i + 1)
            buf.append(s[i:j])
            i = j
            continue
        if ch == "'":
            in_word = True
            in_single = True
            in_ansi_single = False
            i += 1
            continue
        if ch == '"':
            in_word = True
            in_double = True
            i += 1
            continue
        in_word = True
        buf.append(ch)
        i += 1
    flush()
    return tokens


def _scan_case_pattern_close(s: str, *, saw_case_header: bool) -> tuple[int, bool]:
    """Scan a leading `case` pattern list `[ '(' ] word [ '|' word ]* ')'` with optional whitespace.

    Returns `(close_paren_idx, saw_open_paren)` or `(-1, saw_open_paren)` if `s` does not begin with
    a valid case pattern list.
    """
    n = len(s)
    if n == 0:
        return -1, False
    saw_open_paren = s[0] == "("
    i = 1 if saw_open_paren else 0
    while i < n and s[i].isspace():
        i += 1
    if i >= n:
        return -1, saw_open_paren

    expect_word = True
    while i < n:
        if expect_word:
            word_start = i
            quote: str | None = None
            in_ansi_single = False
            paren_depth = 0
            while i < n:
                ch = s[i]
                if quote:
                    if quote == "'" and in_ansi_single and ch == "\\" and i + 1 < n:
                        i += 2
                        continue
                    if quote == '"' and ch == "$" and i + 1 < n and s[i + 1] == "(":
                        _, i = _scan_balanced_group(s, i + 2, "(", ")")
                        continue
                    if quote == '"' and ch == "$" and i + 1 < n and s[i + 1] == "{":
                        i = _scan_param_expansion(s, i + 2, in_double=True)
                        continue
                    if quote == '"' and ch == "`":
                        i = _scan_backtick(s, i + 1)
                        continue
                    if ch == "\\" and quote == '"' and i + 1 < n:
                        i += 2
                        continue
                    if ch == quote:
                        quote = None
                        in_ansi_single = False
                    i += 1
                    continue
                if ch == "$" and i + 1 < n and s[i + 1] == "'":
                    quote = "'"
                    in_ansi_single = True
                    i += 2
                    continue
                if ch == "$" and i + 1 < n and s[i + 1] == "(":
                    _, i = _scan_balanced_group(s, i + 2, "(", ")")
                    continue
                if ch == "$" and i + 1 < n and s[i + 1] == "{":
                    i = _scan_param_expansion(s, i + 2, in_double=False)
                    continue
                if ch == "`":
                    i = _scan_backtick(s, i + 1)
                    continue
                if ch in ("'", '"'):
                    quote = ch
                    in_ansi_single = False
                    i += 1
                    continue
                if ch == "\\" and i + 1 < n:
                    i += 2
                    continue
                if ch == "[" and paren_depth == 0:
                    j = i + 1
                    while j < n:
                        if s[j] == "\\" and j + 1 < n:
                            j += 2
                            continue
                        if s[j] == "]":
                            break
                        if s[j] in ("'", '"', "\n", "\r"):
                            break
                        j += 1
                    if j < n and s[j] == "]":
                        i = j + 1
                        continue
                if ch == "(" and i > word_start and s[i - 1] in ("$", "@", "*", "+", "?", "!"):
                    paren_depth += 1
                    i += 1
                    continue
                if ch == ")":
                    if paren_depth > 0:
                        paren_depth -= 1
                        i += 1
                        continue
                    break
                if paren_depth == 0 and (ch.isspace() or ch == "|"):
                    break
                if paren_depth == 0 and ch == "(":
                    return -1, saw_open_paren
                i += 1
            if i == word_start or quote is not None or paren_depth != 0:
                break
            expect_word = False
            while i < n and s[i].isspace():
                i += 1
            if i < n and s[i] == ")":
                return i, saw_open_paren
            if i < n and s[i] == "|":
                i += 1
                while i < n and s[i].isspace():
                    i += 1
                expect_word = True
                continue
            break

    if saw_case_header:
        # Inside an explicit `case <word> in` header, scan to the first balanced unquoted `)`
        # so unusual whitespace or globs in the pattern can never drop command tokens after `)`.
        j = 1 if saw_open_paren else 0
        quote = None
        in_ansi_single = False
        paren_depth = 0
        while j < n:
            ch = s[j]
            if quote:
                if quote == "'" and in_ansi_single and ch == "\\" and j + 1 < n:
                    j += 2
                    continue
                if quote == '"' and ch == "$" and j + 1 < n and s[j + 1] == "(":
                    _, j = _scan_balanced_group(s, j + 2, "(", ")")
                    continue
                if quote == '"' and ch == "$" and j + 1 < n and s[j + 1] == "{":
                    j = _scan_param_expansion(s, j + 2, in_double=True)
                    continue
                if quote == '"' and ch == "`":
                    j = _scan_backtick(s, j + 1)
                    continue
                if ch == "\\" and quote == '"' and j + 1 < n:
                    j += 2
                    continue
                if ch == quote:
                    quote = None
                    in_ansi_single = False
                j += 1
                continue
            if ch == "$" and j + 1 < n and s[j + 1] == "'":
                quote = "'"
                in_ansi_single = True
                j += 2
                continue
            if ch == "$" and j + 1 < n and s[j + 1] == "(":
                _, j = _scan_balanced_group(s, j + 2, "(", ")")
                continue
            if ch == "$" and j + 1 < n and s[j + 1] == "{":
                j = _scan_param_expansion(s, j + 2, in_double=False)
                continue
            if ch == "`":
                j = _scan_backtick(s, j + 1)
                continue
            if ch in ("'", '"'):
                quote = ch
                in_ansi_single = False
                j += 1
                continue
            if ch == "\\" and j + 1 < n:
                j += 2
                continue
            if ch == "(":
                paren_depth += 1
                j += 1
                continue
            if ch == ")":
                if paren_depth > 0:
                    paren_depth -= 1
                    j += 1
                    continue
                return j, saw_open_paren
            j += 1

    return -1, saw_open_paren


def _strip_case_prefix_once(seg: str) -> tuple[str, bool, bool]:
    """Single pass stripping `case <word> in` and/or `<pattern>)`; returns `(result, dirty, changed)`."""
    s = seg.lstrip()
    if not s:
        return s, False, False

    saw_group = False
    prefix_s = s
    prefix_group = False
    stripped_zsh_prefix = False
    while True:
        fn_hdr_m = re.match(r"^(?:[^\s;|&()<>'\"`]+\s*)?\(\s*\)(?=\s)", prefix_s)
        if fn_hdr_m:
            prefix_group = True
            stripped_zsh_prefix = True
            prefix_s = prefix_s[fn_hdr_m.end() :].lstrip()
            continue
        if prefix_s.startswith(("{", "(", "!")):
            if prefix_s[0] in ("{", "("):
                prefix_group = True
            prefix_s = prefix_s[1:].lstrip()
            continue
        short_for_arith_m = re.match(r"^for\s*\(\(", prefix_s)
        if short_for_arith_m:
            _, end_p = _scan_balanced_group(prefix_s, short_for_arith_m.end() - 1, "(", ")")
            if end_p < len(prefix_s) and prefix_s[end_p] not in ";|&)<>\n\r":
                prefix_group = True
                stripped_zsh_prefix = True
                prefix_s = prefix_s[end_p:].lstrip()
                continue
        short_for_m = re.match(r"^(?:for|select)(?:\s+[^\s;|&()<>'\"`]+)+\s*\(", prefix_s)
        if short_for_m:
            _, end_p = _scan_balanced_group(prefix_s, short_for_m.end(), "(", ")")
            if end_p < len(prefix_s) and prefix_s[end_p] not in ";|&)<>\n\r":
                prefix_group = True
                stripped_zsh_prefix = True
                prefix_s = prefix_s[end_p:].lstrip()
                continue
        short_cond_m = re.match(r"^(?:if|while|until)(?:\s*!)*\s*\(", prefix_s)
        if short_cond_m:
            _, end_p = _scan_balanced_group(prefix_s, short_cond_m.end(), "(", ")")
            if end_p < len(prefix_s) and prefix_s[end_p] not in ";|&)<>\n\r":
                prefix_group = True
                stripped_zsh_prefix = True
                prefix_s = prefix_s[end_p:].lstrip()
                continue
        short_brack_m = re.match(r"^(?:if|while|until)(?:\s+!)*\s+\[\[", prefix_s)
        if short_brack_m:
            end_b = _scan_double_bracket(prefix_s, short_brack_m.end())
            if end_b < len(prefix_s) and prefix_s[end_b].isspace():
                prefix_group = True
                stripped_zsh_prefix = True
                prefix_s = prefix_s[end_b:].lstrip()
                continue
        kw_m = re.match(r"^(?:then|do|else|elif|if|while|until|coproc|time)(?=\s)", prefix_s)
        if kw_m:
            kw = kw_m.group(0)
            prefix_s = prefix_s[kw_m.end() :].lstrip()
            if kw == "coproc":
                name_m = re.match(r"^[A-Za-z_][A-Za-z0-9_]*(?=\s+(?:case|if|while|until|for|select|repeat|\{|\())", prefix_s)
                if name_m:
                    prefix_s = prefix_s[name_m.end() :].lstrip()
            elif kw == "time":
                opt_m = re.match(r"^-(?:p|-)(?=\s)", prefix_s)
                if opt_m:
                    prefix_s = prefix_s[opt_m.end() :].lstrip()
            continue
        rep_m = re.match(r"^repeat\s+", prefix_s)
        if rep_m:
            end_w = _skip_shell_word(prefix_s, rep_m.end())
            if end_w < len(prefix_s) and prefix_s[end_w].isspace():
                prefix_group = True
                stripped_zsh_prefix = True
                prefix_s = prefix_s[end_w:].lstrip()
                continue
        fn_kw_m = re.match(r"^function\s+", prefix_s)
        if fn_kw_m:
            end_w = _skip_shell_word(prefix_s, fn_kw_m.end())
            tail = prefix_s[end_w:].lstrip()
            if tail.startswith("("):
                empty_p = re.match(r"^\(\s*\)(?=\s)", tail)
                if empty_p:
                    prefix_group = True
                    stripped_zsh_prefix = True
                    prefix_s = tail[empty_p.end() :].lstrip()
                    continue
            if end_w < len(prefix_s) and prefix_s[end_w].isspace():
                prefix_group = True
                stripped_zsh_prefix = True
                prefix_s = tail
                continue
        break

    saw_case_header = False
    if re.match(r"^case(?=\s)", prefix_s):
        s = prefix_s
        saw_group = prefix_group
        i = 4
        while i < len(s) and s[i].isspace():
            i += 1
        i = _skip_shell_word(s, i)
        while i < len(s) and s[i].isspace():
            i += 1
        if re.match(r"^in(?:\s|$|\()", s[i:]):
            saw_case_header = True
            i += 2
            s = s[i:].lstrip()
            if not s:
                return "", True, True
    elif stripped_zsh_prefix and prefix_s:
        return prefix_s, True, True

    if not s:
        return s, saw_group, False

    found_close, saw_open_paren = _scan_case_pattern_close(s, saw_case_header=saw_case_header)

    if found_close != -1:
        after = s[found_close + 1 :].lstrip()
        if saw_case_header:
            return after, True, True
        if saw_open_paren:
            if after:
                # A subshell `(cmd) >/dev/null` has no command tokens after its redirections,
                # while a multiline `case` branch `(x) </dev/null <cmd>` does.
                after_toks = _shell_split_tokens(after, comments=True)
                k = 0
                while k < len(after_toks):
                    rm = _LEADING_REDIR_RE.match(after_toks[k])
                    if rm:
                        k += 1 if rm.group(1) else 2
                        continue
                    break
                if k < len(after_toks):
                    return after, True, True
        else:
            if after:
                return after, True, True
    elif saw_case_header:
        return "", True, True

    return s, saw_group, False


def _strip_case_prefix(seg: str) -> tuple[str, bool]:
    """Strip leading `case <word> in` and `<pattern>)` branch prefixes so branch commands normalize cleanly."""
    cur = seg
    dirty = False
    for _ in range(8):
        nxt, step_dirty, changed = _strip_case_prefix_once(cur)
        dirty = dirty or step_dirty
        if not changed or not nxt or nxt == cur:
            return nxt, dirty
        cur = nxt
    return cur, dirty


def _decode_ansi_c_quotes(seg: str) -> str:
    """Decode POSIX/Bash/Zsh ANSI-C `$'...'` strings outside quotes into regular single-quoted strings before shlex.split."""
    if "$'" not in seg:
        return seg
    out: list[str] = []
    i = 0
    n = len(seg)
    in_single = False
    in_double = False
    while i < n:
        ch = seg[i]
        if in_single:
            out.append(ch)
            if ch == "'":
                in_single = False
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            out.append(ch)
            out.append(seg[i + 1])
            i += 2
            continue
        if ch == "'" and not in_double:
            in_single = True
            out.append(ch)
            i += 1
            continue
        if ch == '"':
            in_double = not in_double
            out.append(ch)
            i += 1
            continue
        if in_double and ch == "$" and i + 1 < n and seg[i + 1] == "(":
            inner, j = _scan_balanced_group(seg, i + 2, "(", ")")
            decoded_inner = _decode_ansi_c_quotes(inner)
            if j > i + 2 and j <= n and seg[j - 1] == ")":
                out.append("$(" + decoded_inner + ")")
            else:
                out.append("$(" + decoded_inner)
            i = j
            continue
        if in_double and ch == "$" and i + 1 < n and seg[i + 1] == "{":
            j = _scan_param_expansion(seg, i + 2, in_double=True)
            out.append(seg[i:j])
            i = j
            continue
        if in_double and ch == "`":
            j = _scan_backtick(seg, i + 1)
            out.append(seg[i:j])
            i = j
            continue
        if not in_double and ch == "$" and i + 1 < n and seg[i + 1] == "'":
            j = i + 2
            decoded: list[str] = []
            esc_simple = {"a": "\a", "b": "\b", "e": "\x1b", "E": "\x1b", "f": "\f", "n": "\n", "r": "\r", "t": "\t", "v": "\v", "\\": "\\", "'": "'", '"': '"', "?": "?"}
            while j < n and seg[j] != "'":
                if seg[j] == "\\" and j + 1 < n:
                    nx = seg[j + 1]
                    if nx in esc_simple:
                        decoded.append(esc_simple[nx])
                        j += 2
                        continue
                    if nx == "x" and j + 2 < n:
                        hx = ""
                        k = j + 2
                        while k < n and len(hx) < 2 and seg[k] in "0123456789abcdefABCDEF":
                            hx += seg[k]
                            k += 1
                        if hx:
                            decoded.append(chr(int(hx, 16)))
                            j = k
                            continue
                    if nx in ("u", "U") and j + 2 < n:
                        max_d = 4 if nx == "u" else 8
                        hx = ""
                        k = j + 2
                        while k < n and len(hx) < max_d and seg[k] in "0123456789abcdefABCDEF":
                            hx += seg[k]
                            k += 1
                        if hx:
                            try:
                                decoded.append(chr(int(hx, 16)))
                                j = k
                                continue
                            except ValueError:
                                pass
                    if nx in "01234567":
                        oct_s = ""
                        k = j + 1
                        while k < n and len(oct_s) < 3 and seg[k] in "01234567":
                            oct_s += seg[k]
                            k += 1
                        decoded.append(chr(int(oct_s, 8) & 0xFF))
                        j = k
                        continue
                    decoded.append(nx)
                    j += 2
                    continue
                decoded.append(seg[j])
                j += 1
            if j < n and seg[j] == "'":
                j += 1
            val = "".join(decoded)
            out.append("'" + val.replace("'", "'\"'\"'") + "'")
            i = j
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _separate_unquoted_redirs(seg: str) -> str:
    """Separate unquoted POSIX redirection operators glued to adjacent words (e.g. `git>/dev/null`, `sh<<<'...'`)."""
    if not any(ch in seg for ch in ("<", ">")):
        return seg
    ops = (
        "&>>|", "&>>!", "&>>",
        ">>&|", ">>&!", ">>&",
        "&>|", "&>!", "&>",
        ">>|" , ">>!", ">>",
        ">&|", ">&!", ">&",
        ">|", ">!",
        "<<<", "<<-", "<<",
        "<>", "<&", ">", "<",
    )
    out: list[str] = []
    i = 0
    n = len(seg)
    in_single = False
    in_ansi_single = False
    in_double = False
    while i < n:
        ch = seg[i]
        if in_single:
            if in_ansi_single and ch == "\\" and i + 1 < n:
                out.append(seg[i : i + 2])
                i += 2
                continue
            out.append(ch)
            if ch == "'":
                in_single = False
                in_ansi_single = False
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            out.append(ch)
            out.append(seg[i + 1])
            i += 2
            continue
        if in_double:
            if ch == "$" and i + 1 < n and seg[i + 1] == "(":
                _, j = _scan_balanced_group(seg, i + 2, "(", ")")
                out.append(seg[i:j])
                i = j
                continue
            if ch == "$" and i + 1 < n and seg[i + 1] == "{":
                j = _scan_param_expansion(seg, i + 2, in_double=True)
                out.append(seg[i:j])
                i = j
                continue
            if ch == "`":
                j = _scan_backtick(seg, i + 1)
                out.append(seg[i:j])
                i = j
                continue
            if ch == '"':
                in_double = False
            out.append(ch)
            i += 1
            continue
        if ch == "$" and i + 1 < n and seg[i + 1] == "'":
            in_single = True
            in_ansi_single = True
            out.append("$'")
            i += 2
            continue
        if ch == "$" and i + 1 < n and seg[i + 1] == "(":
            _, j = _scan_balanced_group(seg, i + 2, "(", ")")
            out.append(seg[i:j])
            i = j
            continue
        if ch == "$" and i + 1 < n and seg[i + 1] == "{":
            j = _scan_param_expansion(seg, i + 2, in_double=False)
            out.append(seg[i:j])
            i = j
            continue
        if ch == "`":
            j = _scan_backtick(seg, i + 1)
            out.append(seg[i:j])
            i = j
            continue
        if ch == "'":
            in_single = True
            in_ansi_single = False
            out.append(ch)
            i += 1
            continue
        if ch == '"':
            in_double = True
            out.append(ch)
            i += 1
            continue
        if not in_double:
            # Skip process substitutions `<(`, `>(`, and zsh `<=(`
            if ch in ("<", ">") and i + 1 < n and seg[i + 1] == "(":
                out.append(ch)
                out.append("(")
                i += 2
                continue
            if ch == "<" and i + 2 < n and seg[i + 1] == "=" and seg[i + 2] == "(":
                out.append("<=")
                i += 2
                continue
            matched_op = None
            for op in ops:
                if seg.startswith(op, i):
                    if op.startswith("&") and i > 0 and seg[i - 1] == "&":
                        continue
                    matched_op = op
                    break
            if matched_op is not None:
                # Keep a standalone numeric fd (`2>`) or var-fd (`{fd}>`) attached to the operator;
                # otherwise insert a space before the operator so `git>/dev/null` splits cleanly.
                prev_joined = "".join(out)
                keep_prefix = bool(
                    re.search(r"(?:^|[\s;|&({!])(?:\d+|\{[A-Za-z_]\w*\})$", prev_joined)
                )
                if not keep_prefix and out and not out[-1].isspace():
                    out.append(" ")
                out.append(matched_op)
                i += len(matched_op)
                if i < n and not seg[i].isspace():
                    out.append(" ")
                continue
        out.append(ch)
        i += 1
    return "".join(out)


def _extract_and_strip_redirs(tokens: list[str], start_idx: int) -> tuple[list[str], list[str]]:
    """Strip ALL POSIX redirection tokens (including `<<<` / `<fd><<<` herestrings) in `tokens[start_idx:]`
    and return `(cleaned_tokens, extracted_herestrings)`."""
    if start_idx >= len(tokens):
        return tokens, []
    cleaned: list[str] = []
    herestrings: list[str] = []
    k = start_idx
    while k < len(tokens):
        t = tokens[k]
        hm = _HERESTRING_RE.match(t)
        if hm:
            if hm.group(1):
                herestrings.append(hm.group(1))
                k += 1
            elif k + 1 < len(tokens):
                herestrings.append(tokens[k + 1])
                k += 2
            else:
                k += 1
            continue
        rm = _LEADING_REDIR_RE.match(t)
        if rm:
            k += 1 if rm.group(1) else 2
            continue
        cleaned.append(t)
        k += 1
    return tokens[:start_idx] + cleaned, herestrings


def _tokenize_and_unwrap_segment_full(
    seg: str,
    *,
    unwrap_eval: bool = True,
    stop_at_command_lookup: bool = False,
) -> tuple[list[str], int, bool, list[str]]:
    """Tokenize a shell segment, decode ANSI-C quotes, extract & strip all redirs/herestrings, and skip leading wrappers.

    Returns `(tokens, cmd_idx, cwd_dirty_or_grouped, herestrings)` where `cmd_idx` points to the normalized command
    token (or `len(tokens)` if none remains), `cwd_dirty_or_grouped` is True when a wrapper changed CWD (e.g.
    `env -C`, `sudo -D`) or opened a subshell/brace group or `eval`/`case`, and `herestrings` holds every `<<<` value.
    """
    norm_seg, case_dirty = _strip_case_prefix(seg)
    if not norm_seg:
        return [], 0, case_dirty, []
    decoded_seg = _separate_unquoted_redirs(_decode_ansi_c_quotes(norm_seg))
    tokens = _shell_split_tokens(decoded_seg, comments=True)
    if not tokens:
        return [], 0, case_dirty, []

    while tokens:
        cleaned = _strip_unbalanced_closers(tokens[-1])
        if cleaned == tokens[-1]:
            break
        if cleaned:
            tokens[-1] = cleaned
            break
        tokens.pop()
    if not tokens:
        return [], 0, case_dirty, []

    # Strip ALL redirections (including leading/mid-command `<<<` herestrings) BEFORE wrapper unwrapping
    # so `<<<foo env -u BAR git commit`, `git <<<foo commit`, `<<< '...' sh`, etc. never disrupt parsing.
    tokens, herestrings = _extract_and_strip_redirs(tokens, 0)
    if not tokens:
        return [], 0, case_dirty, herestrings

    idx = 0
    cwd_changed = case_dirty
    split_string_budget = 4
    eval_budget = 4

    while idx < len(tokens):
        tok = tokens[idx]

        if tok == "repeat" and idx + 1 < len(tokens):
            cwd_changed = True
            idx += 2
            continue

        if tok == "function" and idx + 1 < len(tokens):
            cwd_changed = True
            idx += 2
            if idx < len(tokens) and tokens[idx] == "()":
                idx += 1
            continue

        if tok == "()" or (tok.endswith("()") and len(tok) > 2 and not any(ch in tok[:-2] for ch in ";|&()<>")):
            cwd_changed = True
            idx += 1
            continue

        if idx + 1 < len(tokens) and tokens[idx + 1] == "()" and not any(ch in tok for ch in ";|&()<>"):
            cwd_changed = True
            idx += 2
            continue

        if tok == "coproc":
            idx += 1
            if idx + 1 < len(tokens):
                nxt = tokens[idx]
                nxt2 = tokens[idx + 1]
                if (
                    re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", nxt)
                    and (
                        nxt2 in ("{", "(", "if", "for", "while", "until", "case", "select", "[[")
                        or (nxt2 and nxt2[0] in ("{", "("))
                    )
                ):
                    idx += 1
            continue

        if tok in _SHELL_PREFIX_KEYWORDS or tok in (")", "}"):
            if tok in ("(", "{"):
                cwd_changed = True
            idx += 1
            continue

        redir_m = _LEADING_REDIR_RE.match(tok)
        if redir_m:
            idx += 1 if redir_m.group(1) else 2
            continue

        if tok and tok[0] in ("(", "{", "!"):
            stripped = tok.lstrip("({!")
            had_opener = any(ch in tok[: len(tok) - len(stripped)] for ch in ("(", "{"))
            if had_opener:
                cwd_changed = True
                # Re-strip newly-unbalanced trailing `)`/`}` exposed after removing leading `(`/`{`
                # (e.g. single-token subshells `(sh)` -> `sh)` -> `sh` and `((sh))` -> `sh`).
                stripped = _strip_unbalanced_closers(stripped)
            if not stripped:
                idx += 1
                continue
            tokens[idx] = stripped
            if had_opener:
                while len(tokens) > idx + 1:
                    tail_clean = _strip_unbalanced_closers(tokens[-1])
                    if tail_clean == tokens[-1]:
                        break
                    if tail_clean:
                        tokens[-1] = tail_clean
                        break
                    tokens.pop()
            continue

        if _ENV_ASSIGN_RE.match(tok):
            idx += 1
            continue

        if unwrap_eval and tok == "eval":
            cwd_changed = True
            idx += 1
            if idx < len(tokens) and tokens[idx] == "--":
                idx += 1
            if idx < len(tokens) and eval_budget > 0:
                eval_budget -= 1
                eval_src = _separate_unquoted_redirs(_decode_ansi_c_quotes(" ".join(tokens[idx:])))
                extra = _shell_split_tokens(eval_src, comments=True)
                extra_clean, extra_hs = _extract_and_strip_redirs(extra, 0)
                if extra_hs:
                    herestrings.extend(extra_hs)
                tokens = tokens[:idx] + extra_clean
            continue

        if tok == "builtin":
            idx += 1
            if idx < len(tokens) and tokens[idx] == "--":
                idx += 1
            continue

        if tok == "command":
            if stop_at_command_lookup:
                k = idx + 1
                is_lookup = False
                while k < len(tokens):
                    ctok = tokens[k]
                    if ctok == "--":
                        break
                    if ctok.startswith("-") and len(ctok) > 1 and set(ctok[1:]) <= {"p", "v", "V"}:
                        if "v" in ctok[1:] or "V" in ctok[1:]:
                            is_lookup = True
                        k += 1
                        continue
                    break
                if is_lookup:
                    break
            idx += 1
            while idx < len(tokens):
                ctok = tokens[idx]
                if ctok == "--":
                    idx += 1
                    break
                if ctok.startswith("-") and len(ctok) > 1 and set(ctok[1:]) <= {"p", "v", "V"}:
                    idx += 1
                    continue
                break
            continue

        if tok == "exec":
            idx += 1
            while idx < len(tokens):
                etok = tokens[idx]
                if etok == "--":
                    idx += 1
                    break
                if etok.startswith("-") and not etok.startswith("--") and len(etok) > 1:
                    step, _ = _consume_short_opt_cluster(etok, _EXEC_SHORT_VAL_CHARS)
                    if set(etok[1:2]) <= {"a", "c", "l"}:
                        idx += step if idx + step <= len(tokens) else len(tokens) - idx
                        continue
                break
            continue

        wrapper = Path(tok.replace("\\", "/")).name.lower()

        if wrapper == "env":
            idx += 1
            while idx < len(tokens):
                etok = tokens[idx]
                if etok == "--":
                    idx += 1
                    break
                if etok in ("-C", "--chdir") and idx + 1 < len(tokens):
                    cwd_changed = True
                    idx += 2
                    continue
                if etok.startswith("--chdir=") or (etok.startswith("-C") and len(etok) > 2):
                    cwd_changed = True
                    idx += 1
                    continue
                if etok in ("-S", "--split-string") and idx + 1 < len(tokens):
                    if split_string_budget > 0:
                        split_string_budget -= 1
                        split_src = _separate_unquoted_redirs(_decode_ansi_c_quotes(tokens[idx + 1]))
                        extra = _shell_split_tokens(split_src, comments=False)
                        extra_clean, extra_hs = _extract_and_strip_redirs(extra, 0)
                        if extra_hs:
                            herestrings.extend(extra_hs)
                        tokens = tokens[:idx] + extra_clean + tokens[idx + 2 :]
                    else:
                        idx += 2
                    continue
                if etok.startswith("--split-string=") or (etok.startswith("-S") and len(etok) > 2):
                    if split_string_budget > 0:
                        split_string_budget -= 1
                        split_raw = etok.split("=", 1)[1] if etok.startswith("--split-string=") else etok[2:]
                        split_src = _separate_unquoted_redirs(_decode_ansi_c_quotes(split_raw))
                        extra = _shell_split_tokens(split_src, comments=False)
                        extra_clean, extra_hs = _extract_and_strip_redirs(extra, 0)
                        if extra_hs:
                            herestrings.extend(extra_hs)
                        tokens = tokens[:idx] + extra_clean + tokens[idx + 1 :]
                    else:
                        idx += 1
                    continue
                if etok in _ENV_OPTS_WITH_VALUE and idx + 1 < len(tokens):
                    idx += 2
                    continue
                if etok.startswith("-") and not etok.startswith("--") and len(etok) > 1:
                    step, saw_cwd = _consume_short_opt_cluster(etok, _ENV_SHORT_VAL_CHARS, _ENV_SHORT_CWD_CHARS)
                    if saw_cwd:
                        cwd_changed = True
                    idx += step if idx + step <= len(tokens) else len(tokens) - idx
                    continue
                if etok.startswith("-"):
                    idx += 1
                    continue
                if _ENV_ASSIGN_RE.match(etok):
                    idx += 1
                    continue
                break
            continue

        if wrapper == "sudo":
            idx += 1
            while idx < len(tokens):
                stok = tokens[idx]
                if stok == "--":
                    idx += 1
                    break
                if stok in ("-D", "--chdir", "-R", "--chroot") and idx + 1 < len(tokens):
                    cwd_changed = True
                    idx += 2
                    continue
                if stok.startswith(("--chdir=", "--chroot=")):
                    cwd_changed = True
                    idx += 1
                    continue
                if stok in _SUDO_OPTS_WITH_VALUE and idx + 1 < len(tokens):
                    idx += 2
                    continue
                if stok.startswith("-") and not stok.startswith("--") and len(stok) > 1:
                    step, saw_cwd = _consume_short_opt_cluster(stok, _SUDO_SHORT_VAL_CHARS, _SUDO_SHORT_CWD_CHARS)
                    if saw_cwd:
                        cwd_changed = True
                    idx += step if idx + step <= len(tokens) else len(tokens) - idx
                    continue
                if stok.startswith("-"):
                    idx += 1
                    continue
                if _ENV_ASSIGN_RE.match(stok):
                    idx += 1
                    continue
                break
            continue

        if wrapper == "time":
            idx += 1
            while idx < len(tokens):
                ttok = tokens[idx]
                if ttok == "--":
                    idx += 1
                    break
                if ttok in _TIME_OPTS_WITH_VALUE and idx + 1 < len(tokens):
                    idx += 2
                    continue
                if ttok.startswith("-") and not ttok.startswith("--") and len(ttok) > 1:
                    step, _ = _consume_short_opt_cluster(ttok, _TIME_SHORT_VAL_CHARS)
                    idx += step if idx + step <= len(tokens) else len(tokens) - idx
                    continue
                if ttok.startswith("-"):
                    idx += 1
                    continue
                break
            continue

        if wrapper == "nohup":
            idx += 1
            if idx < len(tokens) and tokens[idx] == "--":
                idx += 1
            continue

        if wrapper == "nice":
            idx += 1
            while idx < len(tokens):
                ntok = tokens[idx]
                if ntok == "--":
                    idx += 1
                    break
                if ntok in ("-n", "--adjustment") and idx + 1 < len(tokens):
                    idx += 2
                    continue
                if ntok.startswith("--adjustment=") or (ntok.startswith("-n") and len(ntok) > 2):
                    idx += 1
                    continue
                if _NICE_NUMERIC_FLAG_RE.match(ntok):
                    idx += 1
                    continue
                if ntok.startswith("-"):
                    idx += 1
                    continue
                break
            continue

        if wrapper in ("timeout", "gtimeout"):
            idx += 1
            while idx < len(tokens):
                ttok = tokens[idx]
                if ttok == "--":
                    idx += 1
                    break
                if ttok in _TIMEOUT_OPTS_WITH_VALUE and idx + 1 < len(tokens):
                    idx += 2
                    continue
                if ttok.startswith("-") and not ttok.startswith("--") and len(ttok) > 1:
                    step, _ = _consume_short_opt_cluster(ttok, _TIMEOUT_SHORT_VAL_CHARS)
                    idx += step if idx + step <= len(tokens) else len(tokens) - idx
                    continue
                if ttok.startswith("-"):
                    idx += 1
                    continue
                break
            if idx < len(tokens):
                idx += 1
            continue

        if wrapper in ("stdbuf", "gstdbuf"):
            idx += 1
            while idx < len(tokens):
                stok = tokens[idx]
                if stok == "--":
                    idx += 1
                    break
                if stok in _STDBUF_OPTS_WITH_VALUE and idx + 1 < len(tokens):
                    idx += 2
                    continue
                if stok.startswith("-"):
                    idx += 1
                    continue
                break
            continue

        if wrapper == "setsid":
            idx += 1
            while idx < len(tokens):
                stok = tokens[idx]
                if stok == "--":
                    idx += 1
                    break
                if stok.startswith("-"):
                    idx += 1
                    continue
                break
            continue

        if wrapper == "caffeinate":
            idx += 1
            while idx < len(tokens):
                ctok = tokens[idx]
                if ctok == "--":
                    idx += 1
                    break
                if ctok in _CAFFEINATE_OPTS_WITH_VALUE and idx + 1 < len(tokens):
                    idx += 2
                    continue
                if ctok.startswith("-") and not ctok.startswith("--") and len(ctok) > 1:
                    step, _ = _consume_short_opt_cluster(ctok, _CAFFEINATE_SHORT_VAL_CHARS)
                    idx += step if idx + step <= len(tokens) else len(tokens) - idx
                    continue
                if ctok.startswith("-"):
                    idx += 1
                    continue
                break
            continue

        break

    tokens, trailing_hs = _extract_and_strip_redirs(tokens, idx)
    if trailing_hs:
        herestrings.extend(trailing_hs)
    return tokens, idx, cwd_changed, herestrings


def _tokenize_and_unwrap_segment(
    seg: str,
    *,
    unwrap_eval: bool = True,
    stop_at_command_lookup: bool = False,
) -> tuple[list[str], int, bool]:
    """Compatibility wrapper over `_tokenize_and_unwrap_segment_full` returning `(tokens, cmd_idx, cwd_dirty)`."""
    tokens, idx, cwd_changed, _ = _tokenize_and_unwrap_segment_full(
        seg, unwrap_eval=unwrap_eval, stop_at_command_lookup=stop_at_command_lookup
    )
    return tokens, idx, cwd_changed


def _has_unquoted_shell_word(cmd: str, start: int, target: str) -> bool:
    """Return True if unquoted standalone word `target` appears in `cmd[start:]`,
    skipping `'...'`, `$'...'`, `"..."` (including nested `${...}`/`$(...)`/backticks),
    `\\` escapes, `$(...)`, `${...}`, backticks, and `#` comments."""
    i = start
    n = len(cmd)
    in_single = False
    in_ansi_single = False
    in_double = False
    while i < n:
        ch = cmd[i]
        if in_single:
            if in_ansi_single and ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == "'":
                in_single = False
                in_ansi_single = False
            i += 1
            continue
        if in_double:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == "$" and i + 1 < n and cmd[i + 1] == "{":
                i = _scan_param_expansion(cmd, i + 2, in_double=True)
                continue
            if ch == "$" and i + 1 < n and cmd[i + 1] == "(":
                _, i = _scan_balanced_group(cmd, i + 2, "(", ")")
                continue
            if ch == "`":
                i = _scan_backtick(cmd, i + 1)
                continue
            if ch == '"':
                in_double = False
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch == "#" and _is_shell_comment_hash(cmd, i, start):
            nl = cmd.find("\n", i + 1)
            if nl == -1:
                return False
            i = nl + 1
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "'":
            in_single = True
            in_ansi_single = True
            i += 2
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "{":
            i = _scan_param_expansion(cmd, i + 2, in_double=False)
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "(":
            _, i = _scan_balanced_group(cmd, i + 2, "(", ")")
            continue
        if ch == "`":
            i = _scan_backtick(cmd, i + 1)
            continue
        if ch == "'":
            in_single = True
            in_ansi_single = False
            i += 1
            continue
        if ch == '"':
            in_double = True
            i += 1
            continue
        if (ch.isalnum() or ch == "_") and (i == 0 or cmd[i - 1] in " \t\n\r;|&(){"):
            k = i + 1
            while k < n and (cmd[k].isalnum() or cmd[k] == "_"):
                k += 1
            if (k == n or cmd[k] in _SHELL_WORD_DELIMS) and cmd[i:k] == target:
                return True
            i = k
            continue
        i += 1
    return False


_COMPOUND_TRAILING_REDIR_RE = re.compile(
    rf"^(?:\d+|\{{[A-Za-z_]\w*\}})?{_REDIR_OP_PATTERN}"
)


def _extract_pipelines_pass(cmd: str, *, strict_braces: bool, track_keywords: bool = True) -> list[list[str]]:
    """Single pipeline-extraction pass with `case`-aware balanced `(...)`, optional keyword compound depth
    (`if..fi`, `for/while/until/select..do..done`, `case..esac` with compound closers + trailing redirs and
    `[[ ... ]]` preserving `at_cmd_pos`), `time -p`/`coproc`/`repeat` preservation, and Bash/Zsh `{`/`}` tracking."""
    pipelines: list[list[str]] = []
    current_pipe: list[str] = []
    buf: list[str] = []
    quote: str | None = None
    brace_depth = 0
    kw_stack: list[str] = []
    at_cmd_pos = True
    after_compound_closer = False
    skip_one_arg_to_cmd_pos = False
    i = 0
    n = len(cmd)

    def flush_stage() -> None:
        nonlocal buf
        s = "".join(buf).strip()
        if s:
            current_pipe.append(s)
        buf = []

    def flush_pipeline() -> None:
        nonlocal current_pipe
        flush_stage()
        if len(current_pipe) >= 2:
            pipelines.append(current_pipe)
        current_pipe = []

    in_ansi_single = False
    while i < n:
        ch = cmd[i]
        if quote:
            if quote == "'" and in_ansi_single and ch == "\\" and i + 1 < n:
                buf.append(cmd[i : i + 2])
                i += 2
                continue
            if quote == '"' and ch == "$" and i + 1 < n and cmd[i + 1] == "{":
                j = _scan_param_expansion(cmd, i + 2, in_double=True)
                buf.append(cmd[i:j])
                i = j
                continue
            if quote == '"' and ch == "$" and i + 1 < n and cmd[i + 1] == "(":
                _, j = _scan_balanced_group(cmd, i + 2, "(", ")")
                buf.append(cmd[i:j])
                i = j
                continue
            if quote == '"' and ch == "`":
                j = _scan_backtick(cmd, i + 1)
                buf.append(cmd[i:j])
                i = j
                continue
            buf.append(ch)
            if ch == "\\" and quote == '"' and i + 1 < n:
                i += 1
                buf.append(cmd[i])
            elif ch == quote:
                quote = None
                in_ansi_single = False
            i += 1
            continue
        if after_compound_closer:
            if ch in (" ", "\t"):
                buf.append(ch)
                i += 1
                continue
            rm = _COMPOUND_TRAILING_REDIR_RE.match(cmd[i:])
            if rm and not (
                rm.group(0) in ("<", ">") and i + len(rm.group(0)) < n and cmd[i + len(rm.group(0))] == "("
            ):
                j = i + len(rm.group(0))
                buf.append(cmd[i:j])
                while j < n and cmd[j] in (" ", "\t"):
                    buf.append(cmd[j])
                    j += 1
                if j < n and cmd[j] not in ";\n\r|&()#":
                    if cmd[j] in ("<", ">", "=") and j + 1 < n and cmd[j + 1] == "(":
                        _, j2 = _scan_balanced_group(cmd, j + 2, "(", ")")
                        buf.append(cmd[j:j2])
                        j = j2
                    else:
                        j2 = _skip_shell_word(cmd, j)
                        buf.append(cmd[j:j2])
                        j = j2
                at_cmd_pos = True
                i = j
                continue
            after_compound_closer = False
        if skip_one_arg_to_cmd_pos:
            if ch in (" ", "\t"):
                buf.append(ch)
                i += 1
                continue
            if ch not in ";\n\r|&()<>#":
                j = _skip_shell_word(cmd, i)
                buf.append(cmd[i:j])
                skip_one_arg_to_cmd_pos = False
                at_cmd_pos = True
                i = j
                continue
            skip_one_arg_to_cmd_pos = False
        if (
            at_cmd_pos
            and ch == "["
            and i + 1 < n
            and cmd[i + 1] == "["
            and (i == 0 or cmd[i - 1] in " \t\n\r;|&(){!")
        ):
            j = _scan_double_bracket(cmd, i + 2)
            buf.append(cmd[i:j])
            at_cmd_pos = True
            after_compound_closer = True
            i = j
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "'":
            quote = "'"
            in_ansi_single = True
            at_cmd_pos = False
            buf.append("$'")
            i += 2
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "{":
            j = _scan_param_expansion(cmd, i + 2, in_double=False)
            at_cmd_pos = False
            buf.append(cmd[i:j])
            i = j
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "(":
            _, j = _scan_balanced_group(cmd, i + 2, "(", ")")
            at_cmd_pos = False
            buf.append(cmd[i:j])
            i = j
            continue
        if ch == "`":
            j = _scan_backtick(cmd, i + 1)
            at_cmd_pos = False
            buf.append(cmd[i:j])
            i = j
            continue
        if ch in ("'", '"'):
            quote = ch
            in_ansi_single = False
            at_cmd_pos = False
            buf.append(ch)
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            at_cmd_pos = False
            buf.append(ch)
            i += 1
            buf.append(cmd[i])
            i += 1
            continue
        if ch == "(":
            if kw_stack and kw_stack[-1] == "case_pat":
                buf.append(ch)
                i += 1
                continue
            _, j = _scan_balanced_group(cmd, i + 1, "(", ")")
            # Closing `(...)` / `((...))` compound command leaves next token in command position
            # (even after trailing redirs like `(true) 2>/dev/null fi`).
            at_cmd_pos = True
            after_compound_closer = True
            buf.append(cmd[i:j])
            i = j
            continue
        if ch == ")" and kw_stack and kw_stack[-1] == "case_pat":
            kw_stack[-1] = "case_body"
            at_cmd_pos = True
            buf.append(ch)
            i += 1
            continue
        if kw_stack and kw_stack[-1] == "case_body":
            if cmd.startswith(";;&", i):
                kw_stack[-1] = "case_pat"
                at_cmd_pos = True
                buf.append(";;&")
                i += 3
                continue
            if cmd.startswith(";;", i) or cmd.startswith(";&", i):
                kw_stack[-1] = "case_pat"
                at_cmd_pos = True
                buf.append(cmd[i : i + 2])
                i += 2
                continue
        if ch == "{":
            is_standalone = (i == 0 or cmd[i - 1] in " \t\n\r;|&(){!") and (
                i + 1 >= n or cmd[i + 1] in " \t\n\r;|&(){}"
            )
            if (not strict_braces) or (at_cmd_pos and is_standalone):
                brace_depth += 1
                at_cmd_pos = True
            else:
                at_cmd_pos = False
            buf.append(ch)
            i += 1
            continue
        if ch == "}":
            is_standalone = (i == 0 or cmd[i - 1] in " \t\n\r;|&(){") and (
                i + 1 >= n or cmd[i + 1] in " \t\n\r;|&()<>{}"
            )
            if brace_depth > 0 and ((not strict_braces) or (at_cmd_pos and is_standalone)):
                brace_depth -= 1
                at_cmd_pos = True
                after_compound_closer = True
            else:
                at_cmd_pos = False
            buf.append(ch)
            i += 1
            continue
        if brace_depth == 0 and not kw_stack:
            if ch in (";", "\n", "\r"):
                if ch == "\n" and current_pipe and not "".join(buf).strip():
                    at_cmd_pos = True
                    i += 1
                    continue
                flush_pipeline()
                at_cmd_pos = True
                i += 1
                continue
            if ch == "|":
                prev_ch = cmd[i - 1] if i > 0 else ""
                if prev_ch != ">" and not (prev_ch == "&" and i >= 2 and cmd[i - 2] == ">"):
                    at_cmd_pos = True
                    if i + 1 < n and cmd[i + 1] == "|":
                        flush_pipeline()
                        i += 2
                        continue
                    if i + 1 < n and cmd[i + 1] == "&":
                        flush_stage()
                        i += 2
                        continue
                    flush_stage()
                    i += 1
                    continue
            if ch == "&":
                if i + 1 < n and cmd[i + 1] == "&":
                    flush_pipeline()
                    at_cmd_pos = True
                    i += 2
                    continue
                prev_ch = cmd[i - 1] if i > 0 else ""
                next_ch = cmd[i + 1] if i + 1 < n else ""
                if prev_ch not in (">", "<") and next_ch != ">":
                    flush_pipeline()
                    at_cmd_pos = True
                    i += 1
                    continue
        if ch in (";", "\n", "\r", "|", "&", "!"):
            prev_ch = cmd[i - 1] if i > 0 else ""
            next_ch = cmd[i + 1] if i + 1 < n else ""
            if ch in ("|", "!") and (prev_ch == ">" or (prev_ch == "&" and i >= 2 and cmd[i - 2] == ">")):
                at_cmd_pos = False
            elif ch == "&" and (prev_ch in (">", "<") or next_ch == ">"):
                at_cmd_pos = False
            else:
                at_cmd_pos = True
        elif ch not in (" ", "\t"):
            if (ch.isalnum() or ch == "_") and (i == 0 or cmd[i - 1] in " \t\n\r;|&(){"):
                k = i + 1
                while k < n and (cmd[k].isalnum() or cmd[k] == "_"):
                    k += 1
                if k == n or cmd[k] in _SHELL_WORD_DELIMS:
                    w = cmd[i:k]
                    buf.append(w)
                    if track_keywords and w == "case" and at_cmd_pos and _has_unquoted_shell_word(cmd, k, "esac"):
                        kw_stack.append("case_wait_in")
                        at_cmd_pos = False
                    elif track_keywords and w == "in" and kw_stack and kw_stack[-1] == "case_wait_in":
                        kw_stack[-1] = "case_pat"
                        at_cmd_pos = True
                    elif (
                        track_keywords
                        and w == "esac"
                        and kw_stack
                        and (kw_stack[-1] == "case_pat" or (kw_stack[-1] == "case_body" and at_cmd_pos))
                    ):
                        kw_stack.pop()
                        at_cmd_pos = True
                        after_compound_closer = True
                    elif (
                        track_keywords
                        and w == "if"
                        and at_cmd_pos
                        and _has_unquoted_shell_word(cmd, k, "then")
                        and _has_unquoted_shell_word(cmd, k, "fi")
                    ):
                        kw_stack.append("if")
                        at_cmd_pos = True
                    elif track_keywords and w == "fi" and kw_stack and kw_stack[-1] == "if" and at_cmd_pos:
                        kw_stack.pop()
                        at_cmd_pos = True
                        after_compound_closer = True
                    elif (
                        track_keywords
                        and w in ("for", "while", "until", "select")
                        and at_cmd_pos
                        and _has_unquoted_shell_word(cmd, k, "do")
                        and _has_unquoted_shell_word(cmd, k, "done")
                    ):
                        kw_stack.append("loop")
                        at_cmd_pos = w in ("while", "until")
                    elif track_keywords and w == "done" and kw_stack and kw_stack[-1] == "loop" and at_cmd_pos:
                        kw_stack.pop()
                        at_cmd_pos = True
                        after_compound_closer = True
                    elif w == "time" and at_cmd_pos:
                        if re.match(r"^\s+-(?:p|-)(?:\s|$)", cmd[k:]):
                            skip_one_arg_to_cmd_pos = True
                            at_cmd_pos = False
                        else:
                            at_cmd_pos = True
                    elif w == "coproc" and at_cmd_pos:
                        if re.match(
                            r"^\s+[A-Za-z_][A-Za-z0-9_]*\s+(?:case|if|while|until|for|select|repeat|\{|\()",
                            cmd[k:],
                        ):
                            skip_one_arg_to_cmd_pos = True
                            at_cmd_pos = False
                        else:
                            at_cmd_pos = True
                    elif w in ("repeat", "function") and at_cmd_pos:
                        skip_one_arg_to_cmd_pos = True
                        at_cmd_pos = False
                    elif w in _CASE_CMD_PREFIX_WORDS and at_cmd_pos:
                        at_cmd_pos = True
                    else:
                        at_cmd_pos = False
                    i = k
                    continue
            at_cmd_pos = False
        buf.append(ch)
        i += 1

    flush_pipeline()
    return pipelines


def _extract_pipelines(cmd: str) -> list[list[str]]:
    """Extract multi-stage pipelines (`a | b | c`, including `|&`) respecting quotes, comments, heredocs,
    `case`-aware `(...)`, POSIX compound blocks (`if..fi`/`for..done`/`case..esac`), and both Bash-strict
    & Zsh-loose `{...}` brace groups plus flat Zsh short-form fallback."""
    cmd, _ = _strip_shell_comments_and_extract_heredocs(cmd)
    out: list[list[str]] = []
    seen: set[tuple[str, ...]] = set()
    for strict_braces, track_keywords in ((True, True), (False, True), (False, False)):
        for pipe in _extract_pipelines_pass(cmd, strict_braces=strict_braces, track_keywords=track_keywords):
            key = tuple(pipe)
            if key not in seen:
                seen.add(key)
                out.append(pipe)
    return out


def _stage_unwrapped_commands(stage: str) -> list[tuple[list[str], int]]:
    """Return unwrapped `(tokens, cmd_idx)` entries for a pipeline stage (including grouped `{ ... }` / `( ... )` stages)."""
    results: list[tuple[list[str], int]] = []
    seen: set[tuple[str, ...]] = set()

    candidates = [stage]
    candidates.extend(split_shell_segments(stage))
    for inner in _extract_subshell_inners(stage):
        candidates.append(inner)
        candidates.extend(split_shell_segments(inner))

    for cand in candidates:
        tokens, idx, _ = _tokenize_and_unwrap_segment(cand, unwrap_eval=True)
        if idx < len(tokens):
            key = tuple(tokens[idx:])
            if key not in seen:
                seen.add(key)
                results.append((tokens, idx))
    return results


def _normalize_exe_name(tok: str) -> str:
    """Return lowercase basename of an executable token, preserving POSIX `.` builtin."""
    s = tok.replace("\\", "/").strip()
    if s == ".":
        return "."
    return Path(s).name.lower()


def _is_shell_exe(exe: str) -> bool:
    return exe in _ALL_SHELL_NAMES


def _is_proc_sub_shell_exe(exe: str) -> bool:
    return exe in _PROC_SUB_SHELL_NAMES


def _is_proc_sub_interpreter_or_shell_exe(exe: str) -> bool:
    return exe in _PROC_SUB_SHELL_NAMES or bool(_PROC_SUB_INTERPRETER_RE.match(exe))


def _split_top_level_segments_pass(cmd: str, *, strict_braces: bool, track_keywords: bool = True) -> list[str]:
    """Single top-level segment split pass with `case`-aware balanced `(...)`, optional keyword compound depth
    (`if..fi`, `for/while/until/select..do..done`, `case..esac` with compound closers + trailing redirs and
    `[[ ... ]]` preserving `at_cmd_pos`), `time -p`/`coproc`/`repeat` preservation, and Bash/Zsh `{`/`}` tracking."""
    segments: list[str] = []
    buf: list[str] = []
    quote: str | None = None
    brace_depth = 0
    kw_stack: list[str] = []
    at_cmd_pos = True
    after_compound_closer = False
    skip_one_arg_to_cmd_pos = False
    i = 0
    n = len(cmd)

    def flush() -> None:
        nonlocal buf
        s = "".join(buf).strip()
        if s:
            segments.append(s)
        buf = []

    in_ansi_single = False
    while i < n:
        ch = cmd[i]
        if quote:
            if quote == "'" and in_ansi_single and ch == "\\" and i + 1 < n:
                buf.append(cmd[i : i + 2])
                i += 2
                continue
            if quote == '"' and ch == "$" and i + 1 < n and cmd[i + 1] == "{":
                j = _scan_param_expansion(cmd, i + 2, in_double=True)
                buf.append(cmd[i:j])
                i = j
                continue
            if quote == '"' and ch == "$" and i + 1 < n and cmd[i + 1] == "(":
                _, j = _scan_balanced_group(cmd, i + 2, "(", ")")
                buf.append(cmd[i:j])
                i = j
                continue
            if quote == '"' and ch == "`":
                j = _scan_backtick(cmd, i + 1)
                buf.append(cmd[i:j])
                i = j
                continue
            buf.append(ch)
            if ch == "\\" and quote == '"' and i + 1 < n:
                i += 1
                buf.append(cmd[i])
            elif ch == quote:
                quote = None
                in_ansi_single = False
            i += 1
            continue
        if after_compound_closer:
            if ch in (" ", "\t"):
                buf.append(ch)
                i += 1
                continue
            rm = _COMPOUND_TRAILING_REDIR_RE.match(cmd[i:])
            if rm and not (
                rm.group(0) in ("<", ">") and i + len(rm.group(0)) < n and cmd[i + len(rm.group(0))] == "("
            ):
                j = i + len(rm.group(0))
                buf.append(cmd[i:j])
                while j < n and cmd[j] in (" ", "\t"):
                    buf.append(cmd[j])
                    j += 1
                if j < n and cmd[j] not in ";\n\r|&()#":
                    if cmd[j] in ("<", ">", "=") and j + 1 < n and cmd[j + 1] == "(":
                        _, j2 = _scan_balanced_group(cmd, j + 2, "(", ")")
                        buf.append(cmd[j:j2])
                        j = j2
                    else:
                        j2 = _skip_shell_word(cmd, j)
                        buf.append(cmd[j:j2])
                        j = j2
                at_cmd_pos = True
                i = j
                continue
            after_compound_closer = False
        if skip_one_arg_to_cmd_pos:
            if ch in (" ", "\t"):
                buf.append(ch)
                i += 1
                continue
            if ch not in ";\n\r|&()<>#":
                j = _skip_shell_word(cmd, i)
                buf.append(cmd[i:j])
                skip_one_arg_to_cmd_pos = False
                at_cmd_pos = True
                i = j
                continue
            skip_one_arg_to_cmd_pos = False
        if (
            at_cmd_pos
            and ch == "["
            and i + 1 < n
            and cmd[i + 1] == "["
            and (i == 0 or cmd[i - 1] in " \t\n\r;|&(){!")
        ):
            j = _scan_double_bracket(cmd, i + 2)
            buf.append(cmd[i:j])
            at_cmd_pos = True
            after_compound_closer = True
            i = j
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "'":
            quote = "'"
            in_ansi_single = True
            at_cmd_pos = False
            buf.append("$'")
            i += 2
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "{":
            j = _scan_param_expansion(cmd, i + 2, in_double=False)
            at_cmd_pos = False
            buf.append(cmd[i:j])
            i = j
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "(":
            _, j = _scan_balanced_group(cmd, i + 2, "(", ")")
            at_cmd_pos = False
            buf.append(cmd[i:j])
            i = j
            continue
        if ch == "`":
            j = _scan_backtick(cmd, i + 1)
            at_cmd_pos = False
            buf.append(cmd[i:j])
            i = j
            continue
        if ch in ("'", '"'):
            quote = ch
            in_ansi_single = False
            at_cmd_pos = False
            buf.append(ch)
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            at_cmd_pos = False
            buf.append(ch)
            i += 1
            buf.append(cmd[i])
            i += 1
            continue
        if ch == "(":
            if kw_stack and kw_stack[-1] == "case_pat":
                buf.append(ch)
                i += 1
                continue
            _, j = _scan_balanced_group(cmd, i + 1, "(", ")")
            at_cmd_pos = True
            after_compound_closer = True
            buf.append(cmd[i:j])
            i = j
            continue
        if ch == ")" and kw_stack and kw_stack[-1] == "case_pat":
            kw_stack[-1] = "case_body"
            at_cmd_pos = True
            buf.append(ch)
            i += 1
            continue
        if kw_stack and kw_stack[-1] == "case_body":
            if cmd.startswith(";;&", i):
                kw_stack[-1] = "case_pat"
                at_cmd_pos = True
                buf.append(";;&")
                i += 3
                continue
            if cmd.startswith(";;", i) or cmd.startswith(";&", i):
                kw_stack[-1] = "case_pat"
                at_cmd_pos = True
                buf.append(cmd[i : i + 2])
                i += 2
                continue
        if ch == "{":
            is_standalone = (i == 0 or cmd[i - 1] in " \t\n\r;|&(){!") and (
                i + 1 >= n or cmd[i + 1] in " \t\n\r;|&(){}"
            )
            if (not strict_braces) or (at_cmd_pos and is_standalone):
                brace_depth += 1
                at_cmd_pos = True
            else:
                at_cmd_pos = False
            buf.append(ch)
            i += 1
            continue
        if ch == "}":
            is_standalone = (i == 0 or cmd[i - 1] in " \t\n\r;|&(){") and (
                i + 1 >= n or cmd[i + 1] in " \t\n\r;|&()<>{}"
            )
            if brace_depth > 0 and ((not strict_braces) or (at_cmd_pos and is_standalone)):
                brace_depth -= 1
                at_cmd_pos = True
                after_compound_closer = True
            else:
                at_cmd_pos = False
            buf.append(ch)
            i += 1
            continue
        if brace_depth == 0 and not kw_stack:
            if ch in (";", "\n", "\r"):
                flush()
                at_cmd_pos = True
                i += 1
                continue
            if ch == "|":
                prev_ch = cmd[i - 1] if i > 0 else ""
                if prev_ch != ">" and not (prev_ch == "&" and i >= 2 and cmd[i - 2] == ">"):
                    at_cmd_pos = True
                    if i + 1 < n and cmd[i + 1] in ("|", "&"):
                        flush()
                        i += 2
                        continue
                    flush()
                    i += 1
                    continue
            if ch == "&":
                if i + 1 < n and cmd[i + 1] == "&":
                    flush()
                    at_cmd_pos = True
                    i += 2
                    continue
                prev_ch = cmd[i - 1] if i > 0 else ""
                next_ch = cmd[i + 1] if i + 1 < n else ""
                if prev_ch not in (">", "<") and next_ch != ">":
                    flush()
                    at_cmd_pos = True
                    i += 1
                    continue
        if ch in (";", "\n", "\r", "|", "&", "!"):
            prev_ch = cmd[i - 1] if i > 0 else ""
            next_ch = cmd[i + 1] if i + 1 < n else ""
            if ch in ("|", "!") and (prev_ch == ">" or (prev_ch == "&" and i >= 2 and cmd[i - 2] == ">")):
                at_cmd_pos = False
            elif ch == "&" and (prev_ch in (">", "<") or next_ch == ">"):
                at_cmd_pos = False
            else:
                at_cmd_pos = True
        elif ch not in (" ", "\t"):
            if (ch.isalnum() or ch == "_") and (i == 0 or cmd[i - 1] in " \t\n\r;|&(){"):
                k = i + 1
                while k < n and (cmd[k].isalnum() or cmd[k] == "_"):
                    k += 1
                if k == n or cmd[k] in _SHELL_WORD_DELIMS:
                    w = cmd[i:k]
                    buf.append(w)
                    if track_keywords and w == "case" and at_cmd_pos and _has_unquoted_shell_word(cmd, k, "esac"):
                        kw_stack.append("case_wait_in")
                        at_cmd_pos = False
                    elif track_keywords and w == "in" and kw_stack and kw_stack[-1] == "case_wait_in":
                        kw_stack[-1] = "case_pat"
                        at_cmd_pos = True
                    elif (
                        track_keywords
                        and w == "esac"
                        and kw_stack
                        and (kw_stack[-1] == "case_pat" or (kw_stack[-1] == "case_body" and at_cmd_pos))
                    ):
                        kw_stack.pop()
                        at_cmd_pos = True
                        after_compound_closer = True
                    elif (
                        track_keywords
                        and w == "if"
                        and at_cmd_pos
                        and _has_unquoted_shell_word(cmd, k, "then")
                        and _has_unquoted_shell_word(cmd, k, "fi")
                    ):
                        kw_stack.append("if")
                        at_cmd_pos = True
                    elif track_keywords and w == "fi" and kw_stack and kw_stack[-1] == "if" and at_cmd_pos:
                        kw_stack.pop()
                        at_cmd_pos = True
                        after_compound_closer = True
                    elif (
                        track_keywords
                        and w in ("for", "while", "until", "select")
                        and at_cmd_pos
                        and _has_unquoted_shell_word(cmd, k, "do")
                        and _has_unquoted_shell_word(cmd, k, "done")
                    ):
                        kw_stack.append("loop")
                        at_cmd_pos = w in ("while", "until")
                    elif track_keywords and w == "done" and kw_stack and kw_stack[-1] == "loop" and at_cmd_pos:
                        kw_stack.pop()
                        at_cmd_pos = True
                        after_compound_closer = True
                    elif w == "time" and at_cmd_pos:
                        if re.match(r"^\s+-(?:p|-)(?:\s|$)", cmd[k:]):
                            skip_one_arg_to_cmd_pos = True
                            at_cmd_pos = False
                        else:
                            at_cmd_pos = True
                    elif w == "coproc" and at_cmd_pos:
                        if re.match(
                            r"^\s+[A-Za-z_][A-Za-z0-9_]*\s+(?:case|if|while|until|for|select|repeat|\{|\()",
                            cmd[k:],
                        ):
                            skip_one_arg_to_cmd_pos = True
                            at_cmd_pos = False
                        else:
                            at_cmd_pos = True
                    elif w in ("repeat", "function") and at_cmd_pos:
                        skip_one_arg_to_cmd_pos = True
                        at_cmd_pos = False
                    elif w in _CASE_CMD_PREFIX_WORDS and at_cmd_pos:
                        at_cmd_pos = True
                    else:
                        at_cmd_pos = False
                    i = k
                    continue
            at_cmd_pos = False
        buf.append(ch)
        i += 1
    flush()
    return segments


def _split_top_level_segments(cmd: str) -> list[str]:
    """Split `cmd` on top-level command separators while keeping `case`-aware `(...)`, POSIX compound
    blocks (`if..fi`/`for..done`/`case..esac`), and both Bash-strict & Zsh-loose `{...}` groups intact,
    plus flat Zsh short-form fallback."""
    cmd, _ = _strip_shell_comments_and_extract_heredocs(cmd)
    out: list[str] = []
    seen: set[str] = set()
    for strict_braces, track_keywords in ((True, True), (False, True), (False, False)):
        for seg in _split_top_level_segments_pass(cmd, strict_braces=strict_braces, track_keywords=track_keywords):
            if seg not in seen:
                seen.add(seg)
                out.append(seg)
    return out


def _extract_process_substitutions_with_host(seg: str) -> tuple[str, list[tuple[str, str]]]:
    """Extract `<(...)` / `>(...)` process substitutions from `seg` and return `(host_without_proc_subs, [(kind, inner), ...])`."""
    proc_subs: list[tuple[str, str]] = []
    host_buf: list[str] = []
    i = 0
    n = len(seg)
    in_single = False
    in_ansi_single = False
    in_double = False
    while i < n:
        ch = seg[i]
        if in_single:
            if in_ansi_single and ch == "\\" and i + 1 < n:
                host_buf.append(seg[i : i + 2])
                i += 2
                continue
            host_buf.append(ch)
            if ch == "'":
                in_single = False
                in_ansi_single = False
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            host_buf.append(ch)
            host_buf.append(seg[i + 1])
            i += 2
            continue
        if in_double:
            if ch == "$" and i + 1 < n and seg[i + 1] == "(":
                _, j = _scan_balanced_group(seg, i + 2, "(", ")")
                host_buf.append(seg[i:j])
                i = j
                continue
            if ch == "$" and i + 1 < n and seg[i + 1] == "{":
                j = _scan_param_expansion(seg, i + 2, in_double=True)
                host_buf.append(seg[i:j])
                i = j
                continue
            if ch == "`":
                j = _scan_backtick(seg, i + 1)
                host_buf.append(seg[i:j])
                i = j
                continue
            if ch == '"':
                in_double = False
            host_buf.append(ch)
            i += 1
            continue
        if ch == "$" and i + 1 < n and seg[i + 1] == "'":
            in_single = True
            in_ansi_single = True
            host_buf.append("$'")
            i += 2
            continue
        if ch == "$" and i + 1 < n and seg[i + 1] == "(":
            _, j = _scan_balanced_group(seg, i + 2, "(", ")")
            host_buf.append(seg[i:j])
            i = j
            continue
        if ch == "$" and i + 1 < n and seg[i + 1] == "{":
            j = _scan_param_expansion(seg, i + 2, in_double=False)
            host_buf.append(seg[i:j])
            i = j
            continue
        if ch == "`":
            j = _scan_backtick(seg, i + 1)
            host_buf.append(seg[i:j])
            i = j
            continue
        if ch == "'":
            in_single = True
            in_ansi_single = False
            host_buf.append(ch)
            i += 1
            continue
        if ch == '"':
            in_double = True
            host_buf.append(ch)
            i += 1
            continue
        if (
            ch in ("<", ">")
            or (ch == "=" and (i == 0 or seg[i - 1].isspace() or seg[i - 1] in ("<", ">", ";", "(", "{", "|", "&")))
        ) and i + 1 < n and seg[i + 1] == "(":
            inner, j = _scan_balanced_group(seg, i + 2, "(", ")")
            if inner:
                proc_subs.append(("<" if ch == "=" else ch, inner))
            if ch == "=" and host_buf and host_buf[-1] in ("<", ">"):
                redir_ch = host_buf.pop()
                host_buf.append(f" {redir_ch} __PROCSUB__ ")
            else:
                host_buf.append(" __PROCSUB__ ")
            i = j
            continue
        host_buf.append(ch)
        i += 1
    return "".join(host_buf), proc_subs


def _has_proc_sub_to_interpreter_or_shell(cmd: str) -> bool:
    """Return True if any `<(...)` or `>(...)` process substitution feeds a shell or scripting interpreter."""
    for seg in _split_top_level_segments(cmd):
        host_str, proc_subs = _extract_process_substitutions_with_host(seg)
        if not proc_subs:
            continue
        tokens, idx, _ = _tokenize_and_unwrap_segment(host_str, unwrap_eval=True)
        host_exe = _normalize_exe_name(tokens[idx]) if idx < len(tokens) else ""
        for kind, inner in proc_subs:
            if kind == "<" and host_exe and _is_proc_sub_interpreter_or_shell_exe(host_exe):
                return True
            if kind == ">":
                for in_toks, in_idx in _stage_unwrapped_commands(inner):
                    in_exe = _normalize_exe_name(in_toks[in_idx])
                    if _is_proc_sub_interpreter_or_shell_exe(in_exe):
                        return True
    return False


def _has_pipe_to_interpreter_or_shell(cmd: str, _depth: int = 0) -> bool:
    """Return True if any pipeline or process substitution feeds a shell, script interpreter, or xargs (even grouped/wrapped)."""
    if _has_proc_sub_to_interpreter_or_shell(cmd):
        return True
    for pipeline in _extract_pipelines(cmd):
        for stage in pipeline[1:]:
            for tokens, idx in _stage_unwrapped_commands(stage):
                exe = _normalize_exe_name(tokens[idx])
                if _PIPE_INTERPRETER_RE.match(exe):
                    return True
    if _depth < _MAX_SHELL_RECURSION_DEPTH:
        for inner in _extract_subshell_inners(cmd):
            if _has_pipe_to_interpreter_or_shell(inner, _depth=_depth + 1):
                return True
    return False


def _unescape_c_escapes_with_stop(
    s: str, *, allow_zero_octal: bool = False, stop_on_c: bool = False
) -> tuple[str, bool]:
    """Decode POSIX/Bash/Zsh C, octal (`\\147` / `\\0147`), hex (`\\x67`), Unicode (`\\u`/`\\U`),
    and optional POSIX `%b` `\\c` stop escapes. Returns `(decoded, hit_stop_c)`."""
    out: list[str] = []
    i = 0
    n = len(s)
    esc_map = {
        "a": "\a",
        "b": "\b",
        "e": "\x1b",
        "E": "\x1b",
        "f": "\f",
        "n": "\n",
        "r": "\r",
        "t": "\t",
        "v": "\v",
        '"': '"',
        "'": "'",
        "\\": "\\",
    }
    hex_chars = "0123456789abcdefABCDEF"
    oct_chars = "01234567"
    while i < n:
        if s[i] == "\\" and i + 1 < n:
            nx = s[i + 1]
            if stop_on_c and nx == "c":
                return "".join(out), True
            if nx in esc_map:
                out.append(esc_map[nx])
                i += 2
                continue
            if nx == "x" and i + 2 < n and s[i + 2] in hex_chars:
                j = i + 2
                while j < n and j < i + 4 and s[j] in hex_chars:
                    j += 1
                out.append(chr(int(s[i + 2 : j], 16)))
                i = j
                continue
            if nx == "u" and i + 2 < n and s[i + 2] in hex_chars:
                j = i + 2
                while j < n and j < i + 6 and s[j] in hex_chars:
                    j += 1
                out.append(chr(int(s[i + 2 : j], 16)))
                i = j
                continue
            if nx == "U" and i + 2 < n and s[i + 2] in hex_chars:
                j = i + 2
                while j < n and j < i + 10 and s[j] in hex_chars:
                    j += 1
                cp = int(s[i + 2 : j], 16)
                out.append(chr(cp) if cp <= 0x10FFFF else s[i:j])
                i = j
                continue
            if nx in oct_chars:
                start_oct = i + 1
                if allow_zero_octal and nx == "0" and i + 2 < n and s[i + 2] in oct_chars:
                    start_oct = i + 2
                j = start_oct
                while j < n and j < start_oct + 3 and s[j] in oct_chars:
                    j += 1
                val = int(s[start_oct:j], 8) & 0xFF
                out.append(chr(val))
                i = j
                continue
        out.append(s[i])
        i += 1
    return "".join(out), False


def _unescape_c_escapes(s: str, *, allow_zero_octal: bool = False) -> str:
    """Decode POSIX/Bash/Zsh C, octal (`\\147` / `\\0147`), hex (`\\x67`), and Unicode (`\\u`/`\\U`) escapes."""
    text, _ = _unescape_c_escapes_with_stop(s, allow_zero_octal=allow_zero_octal, stop_on_c=False)
    return text


_PRINTF_SPEC_RE = re.compile(
    r"%(?:(?P<argpos>\d+)\$)?[-+#0 ]*(?:(?P<w>\d+)|(?P<wstar>\*(?:(?P<wpos>\d+)\$)?))?"
    r"(?:\.(?:(?P<p>\d+)|(?P<pstar>\*(?:(?P<ppos>\d+)\$)?)))?(?P<conv>[sbcdiouxXq%])"
)


def _render_printf_output(fmt: str, args: list[str]) -> str:
    """Render POSIX/Bash/Zsh `printf` format string + args (with `%s`, `%b` including `\\c` stop,
    `%c`, `%q`, `%d`/`%x`, `%%`, `*` dynamic width/precision, `%N$` positional args, octal/hex
    escapes, and POSIX format-string reuse over remaining args)."""
    out: list[str] = []
    arg_idx = 0
    passes = 0

    def _take_arg(pos_s: str | None) -> tuple[str, bool]:
        nonlocal arg_idx
        if pos_s is not None:
            pi = int(pos_s) - 1
            return (args[pi] if 0 <= pi < len(args) else ""), False
        if arg_idx < len(args):
            v = args[arg_idx]
            arg_idx += 1
            return v, True
        return "", False

    while passes < 32:
        passes += 1
        consumed_in_pass = 0
        stopped = False
        pos = 0
        for m in _PRINTF_SPEC_RE.finditer(fmt):
            if m.start() > pos:
                out.append(_unescape_c_escapes(fmt[pos : m.start()]))
            conv = m.group("conv")
            if conv == "%":
                out.append("%")
                pos = m.end()
                continue
            if m.group("wstar"):
                _, used_w = _take_arg(m.group("wpos"))
                if used_w:
                    consumed_in_pass += 1
            prec_val: int | None = None
            if m.group("p") is not None:
                prec_val = int(m.group("p"))
            elif m.group("pstar"):
                pv_s, used_p = _take_arg(m.group("ppos"))
                if used_p:
                    consumed_in_pass += 1
                try:
                    prec_val = max(0, int(pv_s, 0)) if pv_s else 0
                except ValueError:
                    prec_val = 0
            arg, used_a = _take_arg(m.group("argpos"))
            if used_a:
                consumed_in_pass += 1
            if conv == "s":
                out.append(arg[:prec_val] if prec_val is not None else arg)
            elif conv == "q":
                qval = shlex.quote(arg) if arg else "''"
                out.append(qval[:prec_val] if prec_val is not None else qval)
            elif conv == "b":
                bval, hit_stop = _unescape_c_escapes_with_stop(arg, allow_zero_octal=True, stop_on_c=True)
                out.append(bval[:prec_val] if prec_val is not None else bval)
                if hit_stop:
                    stopped = True
                    pos = m.end()
                    break
            elif conv == "c":
                out.append(arg[:1])
            elif conv in ("d", "i", "u", "o", "x", "X"):
                try:
                    iv = int(arg, 0) if arg else 0
                except ValueError:
                    iv = 0
                if conv in ("d", "i", "u"):
                    out.append(str(iv))
                elif conv == "o":
                    out.append(format(iv, "o"))
                elif conv == "x":
                    out.append(format(iv, "x"))
                else:
                    out.append(format(iv, "X"))
            pos = m.end()
        if stopped:
            break
        if pos < len(fmt):
            out.append(_unescape_c_escapes(fmt[pos:]))
        if arg_idx >= len(args) or consumed_in_pass == 0:
            break
    return "".join(out)


def _extract_literal_stdout_multi(cmd: str) -> str | None:
    """Evaluate exact concatenated literal stdout of single or multi-segment `echo`/`printf`/silent
    commands without stripping horizontal spaces (exact POSIX command-substitution semantics)."""
    segs = split_shell_segments(cmd)
    if not segs:
        return None
    if len(segs) == 1:
        return _extract_literal_stdout_chunk(segs[0])
    chunks: list[str] = []
    saw_any = False
    for sub_s in segs:
        chunk = _extract_literal_stdout_chunk(sub_s)
        if chunk is not None:
            saw_any = True
            chunks.append(chunk)
    return "".join(chunks) if saw_any else None


def _extract_literal_stdout_chunk(seg: str) -> str | None:
    """Evaluate exact literal stdout emitted by a simple `echo`, `printf`, `cat <<<`, or silent builtin
    (`true`, `:`, `false`, scalar assignment) without stripping trailing whitespace, so multi-statement
    command substitutions (`printf 'git '; printf 'commit -m x'`, `true; printf ...`) reconstruct cleanly."""
    if len(split_shell_segments(seg)) != 1:
        return None
    tokens, idx, _, herestrings = _tokenize_and_unwrap_segment_full(
        seg, unwrap_eval=False, stop_at_command_lookup=True
    )
    if idx >= len(tokens):
        return ""
    exe = _normalize_exe_name(tokens[idx])
    if exe in ("true", ":", "false", "export", "local", "typeset", "declare", "readonly", "unset", "setopt", "shopt"):
        return ""
    has_ansi_quote = "$'" in seg

    def norm_arg(a: str) -> str:
        if has_ansi_quote and a.startswith("$") and len(a) > 1:
            return a[1:]
        return a

    if exe == "echo":
        j = idx + 1
        no_nl = False
        unesc = False
        while j < len(tokens) and re.match(r"^-[neE]+$", tokens[j]):
            if "n" in tokens[j]:
                no_nl = True
            if "e" in tokens[j]:
                unesc = True
            j += 1
        rest = [norm_arg(t) for t in tokens[j:] if t != "<<<"]
        text = " ".join(rest)
        if unesc or "\\" in text:
            text = _unescape_c_escapes(text, allow_zero_octal=True)
        return text if no_nl else (text + "\n")
    if exe == "printf":
        j = idx + 1
        while j < len(tokens):
            t = tokens[j]
            if t == "--":
                j += 1
                break
            if t == "-v" and j + 1 < len(tokens):
                return ""
            break
        rest = [norm_arg(t) for t in tokens[j:] if t != "<<<"]
        if not rest:
            return ""
        return _render_printf_output(rest[0], rest[1:])
    if exe == "cat" and herestrings and len(tokens) == idx + 1:
        return "\n".join(herestrings) + "\n"
    return None


def _extract_herestrings(tokens: list[str]) -> list[str]:
    out: list[str] = []
    j = 0
    while j < len(tokens):
        t = tokens[j]
        hm = _HERESTRING_RE.match(t)
        if hm:
            if hm.group(1):
                out.append(hm.group(1))
                j += 1
            elif j + 1 < len(tokens):
                out.append(tokens[j + 1])
                j += 2
            else:
                j += 1
            continue
        j += 1
    return out


def _extract_proc_sub_payloads(inner: str, _depth: int = 0) -> list[str]:
    """Extract emitted shell/text payloads from inside `<(...)` via upstream pipe extraction + subshell recursion."""
    payloads: list[str] = []
    seen: set[str] = set()

    def add(val: str) -> None:
        v = val.strip()
        if v and v not in seen:
            seen.add(v)
            payloads.append(v)

    if _depth > _MAX_SHELL_RECURSION_DEPTH:
        return payloads

    for seg in [inner, *split_shell_segments(inner)]:
        for p in _extract_upstream_pipe_payloads(seg, _depth=_depth + 1):
            add(p)

    if _depth < _MAX_SHELL_RECURSION_DEPTH:
        for sub in _extract_subshell_inners(inner):
            for p in _extract_proc_sub_payloads(sub, _depth=_depth + 1):
                add(p)

    return payloads


def _strip_proc_sub_redirs(tokens: list[str]) -> list[str]:
    out: list[str] = []
    i = 0
    while i < len(tokens):
        t = tokens[i]
        if t == "__PROCSUB__":
            i += 1
            continue
        if i + 1 < len(tokens) and tokens[i + 1] == "__PROCSUB__" and _LEADING_REDIR_RE.match(t):
            i += 2
            continue
        out.append(t)
        i += 1
    return out


_EXTGLOB_OR_ZSH_GLOB_RE = re.compile(r"(?:[@+!?*]\(|\(#)")


def _is_dynamic_or_glob_token(tok: str) -> bool:
    if tok in ("[", "[[", "]", "]]") or (
        tok.endswith("/[") and not any(ch in tok[:-1] for ch in ("$", "`", "{", "}", "*", "?", "["))
    ):
        return False
    return any(ch in tok for ch in ("$", "`", "{", "}", "*", "?", "[")) or bool(
        "(" in tok and ")" in tok and ("|" in tok or _EXTGLOB_OR_ZSH_GLOB_RE.search(tok))
    )


def _extract_proc_sub_exec_entries(cmd: str, _depth: int = 0) -> list[tuple[str, list[str], int, list[str]]]:
    """Return `(kind, sink_tokens, sink_idx, extracted_payloads)` for process substitutions targeting shells, dynamic exes, or xargs."""
    entries: list[tuple[str, list[str], int, list[str]]] = []
    if _depth >= _MAX_SHELL_RECURSION_DEPTH:
        return entries
    for seg in _split_top_level_segments(cmd):
        host_str, proc_subs = _extract_process_substitutions_with_host(seg)
        if not proc_subs:
            continue
        tokens, idx, _ = _tokenize_and_unwrap_segment(host_str, unwrap_eval=True)
        host_exe = _normalize_exe_name(tokens[idx]) if idx < len(tokens) else ""
        host_dyn = idx < len(tokens) and _is_dynamic_or_glob_token(tokens[idx])
        for kind, inner in proc_subs:
            if kind == "<":
                if host_exe and (_is_proc_sub_shell_exe(host_exe) or host_exe in ("xargs", "xargs.exe") or host_dyn):
                    payloads = _extract_proc_sub_payloads(inner, _depth=_depth + 1)
                    if payloads:
                        entries.append(("in", tokens, idx, payloads))
            elif kind == ">":
                for in_toks, in_idx in _stage_unwrapped_commands(inner):
                    in_exe = _normalize_exe_name(in_toks[in_idx])
                    in_dyn = _is_dynamic_or_glob_token(in_toks[in_idx])
                    if _is_proc_sub_shell_exe(in_exe) or in_exe in ("xargs", "xargs.exe") or in_dyn:
                        cleaned_host = re.sub(
                            rf"(?:\d+|\{{[A-Za-z_]\w*\}})?{_REDIR_OP_PATTERN}\s*__PROCSUB__|__PROCSUB__",
                            "",
                            host_str,
                        ).strip()
                        if cleaned_host:
                            payloads = _extract_upstream_pipe_payloads(cleaned_host, _depth=_depth + 1)
                            if payloads:
                                entries.append(("out", in_toks, in_idx, payloads))
    return entries


def _extract_upstream_pipe_payloads(up_seg: str, _depth: int = 0) -> list[str]:
    """Extract shell/text payloads emitted by an upstream pipeline stage (`echo`, `printf`, `cat`, `<<<`, `<(...)`, or raw stage)."""
    payloads: list[str] = []
    seen: set[str] = set()

    def add(val: str) -> None:
        v = val.strip()
        if v and v not in seen:
            seen.add(v)
            payloads.append(v)

    add(up_seg)
    if _depth < _MAX_SHELL_RECURSION_DEPTH:
        _, proc_subs = _extract_process_substitutions_with_host(up_seg)
        for kind, inner in proc_subs:
            if kind == "<":
                for p in _extract_proc_sub_payloads(inner, _depth=_depth + 1):
                    add(p)
        sub_segs = split_shell_segments(up_seg)
        if len(sub_segs) > 1:
            # Concatenate exact literal stdout across sequential `echo`/`printf`/silent segments first
            # (handles `printf 'git '; printf 'commit -m x'` and `true; printf ...` without losing spaces
            # or letting a leading silent `true` crowd out emitted stdout).
            chunks: list[str] = []
            for sub_s in sub_segs:
                chunk = _extract_literal_stdout_chunk(sub_s)
                if chunk is not None:
                    chunks.append(chunk)
            if chunks:
                combined = "".join(chunks)
                if combined.strip():
                    add(combined)
            for sub_s in sub_segs:
                if sub_s.strip() != up_seg.strip():
                    for p in _extract_upstream_pipe_payloads(sub_s, _depth=_depth + 1):
                        add(p)
        for sub_in in _extract_subshell_inners(up_seg):
            if sub_in.strip() != up_seg.strip():
                for p in _extract_upstream_pipe_payloads(sub_in, _depth=_depth + 1):
                    add(p)
    tokens, idx, _, herestrings = _tokenize_and_unwrap_segment_full(
        up_seg, unwrap_eval=False, stop_at_command_lookup=True
    )

    def add_herestrings() -> None:
        for hs in herestrings:
            add(hs)
            if "\\" in hs:
                add(_unescape_c_escapes(hs))

    if idx >= len(tokens):
        add_herestrings()
        return payloads

    exe = _normalize_exe_name(tokens[idx])
    rest_after_exe = tokens[idx + 1 :]
    if exe == "command":
        has_lookup = False
        for t in rest_after_exe:
            if t == "--":
                break
            if t.startswith("-") and len(t) > 1 and set(t[1:]) <= {"p", "v", "V"}:
                if "v" in t[1:] or "V" in t[1:]:
                    has_lookup = True
                continue
            break
        if has_lookup:
            after_dd = False
            for t in rest_after_exe:
                if not after_dd and t == "--":
                    after_dd = True
                    continue
                if not after_dd and t.startswith("-"):
                    continue
                add(t)
            add_herestrings()
            return payloads
    if exe in ("type", "which", "whence"):
        after_dd = False
        for t in rest_after_exe:
            if not after_dd and t == "--":
                after_dd = True
                continue
            if not after_dd and t.startswith("-"):
                continue
            add(t)
        add_herestrings()
        return payloads

    if _is_shell_exe(exe) and _depth < _MAX_SHELL_RECURSION_DEPTH:
        for ip in _extract_shell_inline_payloads(exe, tokens, idx, raw_seg=up_seg, herestrings=herestrings):
            for sub_p in _extract_upstream_pipe_payloads(ip, _depth=_depth + 1):
                if sub_p.strip() != ip.strip():
                    add(sub_p)
            add(ip)
        add_herestrings()
        return payloads

    has_ansi_quote = "$'" in up_seg

    def norm_arg(a: str) -> str:
        if has_ansi_quote and a.startswith("$") and len(a) > 1:
            return a[1:]
        return a

    if exe == "echo":
        j = idx + 1
        while j < len(tokens) and re.match(r"^-[neE]+$", tokens[j]):
            j += 1
        rest = [norm_arg(t) for t in tokens[j:] if t != "<<<"]
        if rest:
            joined = " ".join(rest)
            add(joined)
            if "\\" in joined:
                add(_unescape_c_escapes(joined))
            for a in rest:
                add(a)
                if "\\" in a:
                    add(_unescape_c_escapes(a))
        add_herestrings()
        return payloads

    if exe == "printf":
        j = idx + 1
        while j < len(tokens):
            t = tokens[j]
            if t == "--":
                j += 1
                break
            if t == "-v" and j + 1 < len(tokens):
                j += 2
                continue
            break
        rest = [norm_arg(t) for t in tokens[j:] if t != "<<<"]
        if rest:
            fmt = rest[0]
            rendered = _render_printf_output(fmt, rest[1:])
            add(rendered)
            if "\\" in rendered:
                add(_unescape_c_escapes(rendered, allow_zero_octal=True))
            joined = " ".join(rest)
            add(joined)
            if "\\" in joined:
                add(_unescape_c_escapes(joined, allow_zero_octal=True))
            for a in rest:
                add(a)
                if "\\" in a:
                    add(_unescape_c_escapes(a, allow_zero_octal=True))
        add_herestrings()
        return payloads

    add_herestrings()
    rest = [norm_arg(t) for t in tokens[idx + 1 :]]
    if rest:
        add(" ".join(rest))
        for a in rest:
            add(a)
    return payloads


def _parse_xargs_target(tokens: list[str], idx: int) -> tuple[list[str], str | None]:
    """Parse `xargs` flags and return `(target_command_tokens, replace_str)` with herestring redirections stripped."""
    j = idx + 1
    replace_str: str | None = None
    while j < len(tokens):
        t = tokens[j]
        if t == "--":
            j += 1
            break
        if t in ("-I", "--replace", "-J") and j + 1 < len(tokens):
            replace_str = tokens[j + 1]
            j += 2
            continue
        if t.startswith("--replace="):
            replace_str = t.split("=", 1)[1] or "{}"
            j += 1
            continue
        if t.startswith(("-I", "-J")) and len(t) > 2:
            replace_str = t[2:]
            j += 1
            continue
        if t == "-i" or t.startswith("-i"):
            replace_str = t[2:] or "{}"
            j += 1
            continue
        if t in _XARGS_OPTS_WITH_VALUE and j + 1 < len(tokens):
            j += 2
            continue
        if t.startswith("-") and not t.startswith("--") and len(t) > 1:
            chars = t[1:]
            for pos, ch in enumerate(chars):
                if ch in ("I", "J"):
                    if pos == len(chars) - 1 and j + 1 < len(tokens):
                        replace_str = tokens[j + 1]
                    elif pos < len(chars) - 1:
                        replace_str = chars[pos + 1 :]
                    break
            step, _ = _consume_short_opt_cluster(t, _XARGS_SHORT_VAL_CHARS)
            j += step if j + step <= len(tokens) else len(tokens) - j
            continue
        if t.startswith("-"):
            j += 1
            continue
        break

    target_tokens: list[str] = []
    k = j
    while k < len(tokens):
        t = tokens[k]
        if t == "<<<" and k + 1 < len(tokens):
            k += 2
            continue
        if t.startswith("<<<") and len(t) > 3:
            k += 1
            continue
        target_tokens.append(t)
        k += 1
    return target_tokens, replace_str


def _build_xargs_synthetic_cmds(
    target_tokens: list[str],
    replace_str: str | None,
    upstream_payloads: list[str],
) -> list[str]:
    """Combine `xargs` target command tokens with upstream stdin payloads into synthetic command strings."""
    out: list[str] = []
    seen: set[str] = set()

    def add(s: str) -> None:
        v = s.strip()
        if v and v not in seen:
            seen.add(v)
            out.append(v)

    base_quoted = shlex.join(target_tokens)
    add(base_quoted)
    has_placeholder = bool(replace_str and any(replace_str in tok for tok in target_tokens))
    for payload in upstream_payloads:
        if has_placeholder and replace_str is not None:
            replaced = [tok.replace(replace_str, payload) for tok in target_tokens]
            add(shlex.join(replaced))
            add(" ".join(replaced))
        else:
            add(f"{base_quoted} {payload}")
            add(shlex.join(target_tokens + [payload]))
    return out


def _is_forbidden_git_config_override(spec: str) -> bool:
    """Return True if a `git -c` / `--config-env` spec defines a runtime alias, overrides signing config, or uses a dynamic key."""
    raw = str(spec or "").strip().strip("'\"")
    if not raw:
        return False
    key = raw.split("=", 1)[0].strip().lower()
    if any(ch in key for ch in ("$", "`", "{", "}", "*", "?", "[")):
        return True
    if key.startswith("alias."):
        return True
    if key in FORBIDDEN_GIT_CONFIG_KEYS:
        return True
    return False


def _find_git_subcommand(tokens: list[str], git_idx: int) -> tuple[str | None, bool]:
    """Walk git global options starting after `git_idx`; return `(subcommand_lower_or_None, saw_forbidden)`."""
    j = git_idx + 1
    while j < len(tokens):
        t = tokens[j]
        if t == "--":
            return None, False
        if t in ("-c", "--config-env"):
            if j + 1 < len(tokens) and _is_forbidden_git_config_override(tokens[j + 1]):
                return None, True
            j += 2
            continue
        if t.startswith("-c") and len(t) > 2:
            if _is_forbidden_git_config_override(t[2:]):
                return None, True
            j += 1
            continue
        if t.startswith("--config-env="):
            if _is_forbidden_git_config_override(t.split("=", 1)[1]):
                return None, True
            j += 1
            continue
        if t in GIT_OPTS_WITH_VALUE:
            j += 2
            continue
        if t.startswith("-C") and len(t) > 2:
            j += 1
            continue
        if t.startswith("--") and "=" in t:
            j += 1
            continue
        if t in GIT_BOOL_GLOBAL_OPTS:
            j += 1
            continue
        if t.startswith("-"):
            # Class guard for unknown 1- or 2-token git global options BEFORE the first recognized subcommand.
            j += 1
            if j < len(tokens):
                nxt = tokens[j]
                nxt_l = nxt.lower()
                if nxt_l in FORBIDDEN_GIT_SUBCOMMANDS:
                    return nxt_l, True
                if not nxt.startswith("-") and nxt_l not in KNOWN_SAFE_GIT_SUBCOMMANDS:
                    j += 1
            continue
        sub_l = t.lower()
        # Fail closed if a git subcommand token uses dynamic shell expansion, globs, or brace expansion.
        if any(ch in t for ch in ("$", "`", "{", "}", "*", "?", "[")):
            return sub_l, True
        return sub_l, (sub_l in FORBIDDEN_GIT_SUBCOMMANDS)
    return None, False


def _is_xargs_git_provably_readonly(tokens: list[str], git_idx: int, replace_str: str | None) -> bool:
    """Return True ONLY when `xargs ... git` specifies an explicit read-only git subcommand (not from stdin/placeholder)."""
    sub, saw_forbidden = _find_git_subcommand(tokens, git_idx)
    if saw_forbidden or not sub:
        return False
    if replace_str and replace_str.lower() in sub:
        return False
    return sub in READONLY_GIT_SUBCOMMANDS


_PARAM_DEFAULT_EXP_RE = re.compile(
    r"^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])(:?[-=+?])(.*)$", re.DOTALL
)


def _format_spliced_val(val: str, *, span_in_d: bool, span_in_assign: bool) -> str:
    if span_in_d:
        return (
            val.replace("\\", "\\\\")
            .replace('"', '\\"')
            .replace("$", "\\$")
            .replace("`", "\\`")
        )
    if (
        span_in_assign
        and (any(ch.isspace() for ch in val) or any(ch in val for ch in ";|&()<>`$\"'\\#*?["))
    ):
        return shlex.quote(val)
    if any(ch in val for ch in ";|&()<>`$\"'\\#"):
        lead = " " if val[:1].isspace() else ""
        trail = " " if val[-1:].isspace() else ""
        return lead + " ".join(shlex.quote(w) for w in val.split()) + trail
    return val


def _substitute_cmd_substs_in_template(s: str, *, _depth: int = 0) -> list[str]:
    """Substitute literal `$(echo ...)` / backticks / `${VAR:-$(...)}` command & parameter expansions
    back into `s` (handles `$(echo git) commit`, `$(printf 'git ')commit`, `$(true; printf ...)`,
    `${1:-git commit}`, `${UNSET:-$(printf ...)}`, etc.) while preserving horizontal whitespace."""
    if _depth >= 6:
        return []
    # Each span: (start, end, candidate_values, span_in_d, span_in_assign)
    spans: list[tuple[int, int, list[str], bool, bool]] = []
    i = 0
    n = len(s)
    in_single = False
    in_ansi_single = False
    in_double = False
    at_word_start = True
    in_assign_word = False

    def _collect_cmd_subst_cands(inner: str) -> list[str]:
        raw_cands: list[str] = []
        seen_c: set[str] = set()

        def _add_c(v: str, *, preserve_spaces: bool = False) -> None:
            vs = v.rstrip("\n") if preserve_spaces else v.strip()
            if vs and vs.strip() != inner.strip() and vs not in seen_c:
                seen_c.add(vs)
                raw_cands.append(vs)

        # Exact POSIX command-substitution stdout strips ONLY trailing newlines, never leading/trailing spaces.
        lit_chunk = _extract_literal_stdout_multi(inner)
        if lit_chunk is not None and lit_chunk.rstrip("\n"):
            _add_c(lit_chunk, preserve_spaces=True)
        for p in _extract_upstream_pipe_payloads(inner):
            _add_c(p)
        if not raw_cands:
            for p in _extract_proc_sub_payloads(inner):
                _add_c(p)
        # Drop silent no-op builtins (`true`, `:`, `false`) when a real emitted payload exists.
        non_silent = [c for c in raw_cands if c.strip() not in ("true", ":", "false")]
        return (non_silent or raw_cands)[:4]

    while i < n:
        ch = s[i]
        if in_single:
            if in_ansi_single and ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == "'":
                in_single = False
                in_ansi_single = False
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            at_word_start = False
            i += 2
            continue
        if not in_double and (ch.isspace() or ch in ";|&(){}<>#"):
            at_word_start = True
            in_assign_word = False
            i += 1
            continue
        if not in_double and at_word_start:
            assign_m = re.match(r"^[A-Za-z_][A-Za-z0-9_]*\+?=", s[i:])
            if assign_m:
                in_assign_word = True
                at_word_start = False
                i += len(assign_m.group(0))
                continue
        if not in_double and ch == "$" and i + 1 < n and s[i + 1] == "'":
            in_single = True
            in_ansi_single = True
            at_word_start = False
            i += 2
            continue
        if ch == "'" and not in_double:
            in_single = True
            in_ansi_single = False
            at_word_start = False
            i += 1
            continue
        if ch == '"':
            in_double = not in_double
            at_word_start = False
            i += 1
            continue
        if ch == "$" and i + 1 < n and s[i + 1] == "{":
            at_word_start = False
            j = _scan_param_expansion(s, i + 2, in_double=in_double)
            if j > i + 2 and j <= n and s[j - 1] == "}":
                body = s[i + 2 : j - 1]
                param_cands: list[str] = []
                seen_p: set[str] = set()
                expanded_bodies = _substitute_cmd_substs_in_template(body, _depth=_depth + 1)
                for b in expanded_bodies + [body]:
                    pm = _PARAM_DEFAULT_EXP_RE.match(b)
                    if pm:
                        # Preserve exact leading/trailing spaces in `${VAR:- commit}` / `${VAR:-git }`!
                        rhs = pm.group(2)
                        if rhs:
                            unq_rhs = (
                                rhs[1:-1]
                                if len(rhs) >= 2 and ((rhs[0] == '"' and rhs[-1] == '"') or (rhs[0] == "'" and rhs[-1] == "'"))
                                else rhs
                            )
                            for cand_v in (unq_rhs, rhs):
                                if cand_v and cand_v not in seen_p:
                                    seen_p.add(cand_v)
                                    param_cands.append(cand_v)
                if param_cands:
                    spans.append((i, j, param_cands[:4], in_double, in_assign_word))
            i = j
            continue
        if ch == "$" and i + 1 < n and s[i + 1] == "(":
            at_word_start = False
            inner, j = _scan_balanced_group(s, i + 2, "(", ")")
            if inner:
                cands = _collect_cmd_subst_cands(inner)
                if cands:
                    spans.append((i, j, cands, in_double, in_assign_word))
            i = j
            continue
        if ch == "`":
            at_word_start = False
            j = i + 1
            bt_buf: list[str] = []
            while j < n:
                if s[j] == "\\" and j + 1 < n and s[j + 1] in ("$", "`", "\\", '"'):
                    bt_buf.append(s[j + 1])
                    j += 2
                    continue
                if s[j] == "`":
                    j += 1
                    break
                bt_buf.append(s[j])
                j += 1
            inner = "".join(bt_buf).strip()
            if inner:
                cands = _collect_cmd_subst_cands(inner)
                if cands:
                    spans.append((i, j, cands, in_double, in_assign_word))
            i = j
            continue
        at_word_start = False
        i += 1

    if not spans:
        return []

    out: list[str] = []
    seen_out: set[str] = set()

    def _emit_combo(chosen: list[str]) -> None:
        parts: list[str] = []
        pos = 0
        for (start, end, _, span_in_d, span_in_assign), val in zip(spans, chosen):
            parts.append(s[pos:start])
            parts.append(_format_spliced_val(val, span_in_d=span_in_d, span_in_assign=span_in_assign))
            pos = end
        parts.append(s[pos:])
        rebuilt = "".join(parts).strip()
        if rebuilt and rebuilt != s.strip() and rebuilt not in seen_out:
            seen_out.add(rebuilt)
            out.append(rebuilt)
        if len(rebuilt) >= 2 and rebuilt[0] == '"' and rebuilt[-1] == '"':
            unq = rebuilt[1:-1].strip()
            if unq and unq != rebuilt and unq not in seen_out:
                seen_out.add(unq)
                out.append(unq)

    # Emit primary combination using best candidate per span, plus per-span alternative candidates.
    primary = [cands[0] for _, _, cands, _, _ in spans]
    _emit_combo(primary)
    for sp_idx, (_, _, cands, _, _) in enumerate(spans):
        for alt_val in cands[1:]:
            combo = list(primary)
            combo[sp_idx] = alt_val
            _emit_combo(combo)
    return out


def _expand_inline_cmd_substs(raw_payloads: list[str]) -> list[str]:
    """Expand command substitutions (`$(...)`, backticks) and process substitutions (`<(...)`) inside shell/eval payloads."""
    out: list[str] = []
    seen: set[str] = set()

    def _add(p: str) -> None:
        c = p.strip()
        if c and c not in seen:
            seen.add(c)
            out.append(c)

    for p in raw_payloads:
        _add(p)

    queue = list(out)
    expanded_steps = 0
    while queue and expanded_steps < 20:
        cur = queue.pop(0)
        expanded_steps += 1
        for rebuilt in _substitute_cmd_substs_in_template(cur):
            if rebuilt.strip() and rebuilt.strip() not in seen:
                _add(rebuilt)
                queue.append(rebuilt)
        for inner in _extract_subshell_inners(cur):
            for up in _extract_upstream_pipe_payloads(inner):
                if up.strip() and up.strip() not in seen:
                    _add(up)
                    queue.append(up)
            for ps in _extract_proc_sub_payloads(inner):
                if ps.strip() and ps.strip() not in seen:
                    _add(ps)
                    queue.append(ps)
        for ps in _extract_proc_sub_payloads(cur):
            if ps.strip() and ps.strip() not in seen:
                _add(ps)
                queue.append(ps)
    return out


def _extract_shell_inline_payloads(
    exe: str,
    tokens: list[str],
    idx: int,
    *,
    raw_seg: str = "",
    herestrings: list[str] | None = None,
) -> list[str]:
    """Extract inline command payloads passed to a shell via `-c`/`-lc`/`/c`/`-command`/`<<<` or `eval`."""
    payloads: list[str] = []

    def _finish(items: list[str]) -> list[str]:
        seed = list(items)
        if raw_seg and items:
            # Also feed balanced `$(...)`/backtick inners from raw_seg so nested double quotes inside `"$(...)"`
            # (which Python shlex splits at the inner quote) still expand cleanly.
            for inner in _extract_subshell_inners(raw_seg):
                for up in _extract_upstream_pipe_payloads(inner):
                    seed.append(up)
                for ps in _extract_proc_sub_payloads(inner):
                    seed.append(ps)
        return _expand_inline_cmd_substs(seed)

    if exe == "eval":
        j = idx + 1
        if j < len(tokens) and tokens[j] == "--":
            j += 1
        rest = tokens[j:]
        if rest:
            joined = " ".join(rest).strip()
            if joined:
                payloads.append(joined)
                for hs in (herestrings or []):
                    payloads.append(f"{joined} <<< {shlex.quote(hs)}")
            if len(rest) > 1 and any(any(ch.isspace() for ch in tok) for tok in rest):
                quoted_joined = shlex.join(rest).strip()
                if quoted_joined and quoted_joined != joined:
                    payloads.append(quoted_joined)
                    for hs in (herestrings or []):
                        payloads.append(f"{quoted_joined} <<< {shlex.quote(hs)}")
        return _finish(payloads)

    if exe in ("source", "."):
        for hs in (herestrings or []):
            payloads.append(hs)
        for hs in _extract_herestrings(tokens[idx + 1 :]):
            payloads.append(hs)
        return _finish(payloads)

    exe_base = exe[:-4] if exe.endswith(".exe") else exe
    if exe_base in _POSIX_SHELL_NAMES:
        for hs in (herestrings or []):
            payloads.append(hs)
        j = idx + 1
        accept_flags = True
        saw_c_flag = False
        while j < len(tokens):
            t = tokens[j]
            if t == "<<<" and j + 1 < len(tokens):
                payloads.append(tokens[j + 1])
                j += 2
                continue
            if t.startswith("<<<") and len(t) > 3:
                payloads.append(t[3:])
                j += 1
                continue
            if accept_flags:
                if t == "--":
                    if saw_c_flag and j + 1 < len(tokens):
                        payloads.append(tokens[j + 1])
                        saw_c_flag = False
                        accept_flags = False
                        j += 2
                        continue
                    accept_flags = False
                    j += 1
                    continue
                if exe_base == "fish" and t in ("-C", "--init-command") and j + 1 < len(tokens):
                    payloads.append(tokens[j + 1])
                    j += 2
                    continue
                if exe_base == "fish" and t.startswith("--init-command="):
                    payloads.append(t.split("=", 1)[1])
                    j += 1
                    continue
                if t in _POSIX_SHELL_OPTS_WITH_VALUE and j + 1 < len(tokens):
                    j += 2
                    continue
                if t.startswith(
                    ("--rcfile=", "--init-file=", "--features=", "--profile=", "--profile-startup=", "--debug=", "--debug-output=")
                ):
                    j += 1
                    continue
                if t == "--command" and j + 1 < len(tokens):
                    payloads.append(tokens[j + 1])
                    saw_c_flag = False
                    accept_flags = False
                    j += 2
                    continue
                if t.startswith("--command="):
                    payloads.append(t.split("=", 1)[1])
                    saw_c_flag = False
                    accept_flags = False
                    j += 1
                    continue
                if t.startswith("-") and not t.startswith("--") and len(t) > 1 and "c" in t[1:]:
                    saw_c_flag = True
                    if t[-1] in ("o", "O") and j + 1 < len(tokens):
                        j += 2
                        continue
                    if j + 1 < len(tokens):
                        nxt = tokens[j + 1]
                        if nxt.startswith(("-", "+")) and j + 2 < len(tokens):
                            j += 1
                            continue
                        payloads.append(nxt)
                        saw_c_flag = False
                        accept_flags = False
                        j += 2
                        continue
                    j += 1
                    continue
                if t.startswith(("-", "+")) and not t.startswith("--") and len(t) > 1 and t[-1] in ("o", "O") and j + 1 < len(tokens):
                    j += 2
                    continue
                if t.startswith(("-", "+")):
                    j += 1
                    continue
                if saw_c_flag:
                    payloads.append(t)
                    saw_c_flag = False
                    accept_flags = False
                    j += 1
                    continue
            j += 1
        return _finish(payloads)

    if exe in _PWSH_SHELL_NAMES:
        j = idx + 1
        while j < len(tokens):
            tl = tokens[j].lower()
            if tl in ("-c", "-command") and j + 1 < len(tokens):
                payloads.append(" ".join(tokens[j + 1 :]))
                break
            if tl in ("-executionpolicy", "-ep", "-inputformat", "-outputformat", "-workingdirectory", "-wd") and j + 1 < len(tokens):
                j += 2
                continue
            if tl.startswith("-"):
                j += 1
                continue
            break
        return _finish(payloads)

    if exe in _CMD_SHELL_NAMES:
        j = idx + 1
        while j < len(tokens):
            tl = tokens[j].lower()
            if tl in ("/c", "/k") and j + 1 < len(tokens):
                payloads.append(" ".join(tokens[j + 1 :]))
                break
            if tl.startswith("/"):
                j += 1
                continue
            break
        return _finish(payloads)

    return _finish(payloads)


def _token_names_forbidden_git_env(tok: str) -> bool:
    """Return True if `tok` is a `GIT_CONFIG_*` assignment/name OR uses dynamic variable naming (`$`, backticks, braces)."""
    raw = str(tok or "").strip().strip("'\"")
    if not raw:
        return False
    if _FORBIDDEN_GIT_ENV_ASSIGN_RE.match(raw):
        return True
    name = raw.split("=", 1)[0].strip()
    if any(ch in name for ch in ("$", "`", "{", "}")):
        return True
    return bool(_FORBIDDEN_GIT_ENV_NAME_RE.match(name))


_FD_READ_RE = re.compile(r"(?:<&|/dev/fd/|/proc/self/fd/)", re.IGNORECASE)
_COMPOUND_CLOSER_TOKS = frozenset({"}", ")", "fi", "done", "esac"})


def _is_bare_exec_redir_seg(seg: str) -> bool:
    """Return True when `seg` is a bare `exec` persistent-FD redirection (e.g. `exec 3<<'EOF'`, `exec 3<<<'...'`, `exec {fd}<<'EOF'`)."""
    norm, _ = _strip_case_prefix(seg)
    if not norm:
        return False
    decoded = _separate_unquoted_redirs(_decode_ansi_c_quotes(norm))
    raw_toks = _shell_split_tokens(decoded, comments=True)
    tokens, _ = _extract_and_strip_redirs(raw_toks, 0)
    idx = 0
    while idx < len(tokens):
        tok = tokens[idx]
        if _ENV_ASSIGN_RE.match(tok):
            idx += 1
            continue
        exe = _normalize_exe_name(tok)
        if exe in ("command", "builtin"):
            idx += 1
            while idx < len(tokens) and tokens[idx].startswith("-") and tokens[idx] != "--":
                idx += 1
            if idx < len(tokens) and tokens[idx] == "--":
                idx += 1
            continue
        if exe == "exec":
            idx += 1
            while idx < len(tokens):
                t = tokens[idx]
                if t == "--":
                    idx += 1
                    break
                if t == "-a" and idx + 1 < len(tokens):
                    idx += 2
                    continue
                if t.startswith("-") and len(t) > 1:
                    idx += 1
                    continue
                break
            return idx >= len(tokens)
        return False
    return False


def _seg_ends_with_compound_closer(seg: str) -> bool:
    """Return True if `seg` (before redirections like `<<'EOF'` or `<<<'...'`) ends with a compound closer
    (`}`, `)`, `fi`, `done`, `esac`, e.g. `} <<'EOF'`, `fi <<<'...'`, `: ) <<<'...'`, `(sh) <<<'...'`, `{ sh; } <<<'...'`)."""
    if not seg or not seg.strip():
        return False
    decoded = _separate_unquoted_redirs(_decode_ansi_c_quotes(seg))
    raw_toks = _shell_split_tokens(decoded, comments=True)
    non_redir, _ = _extract_and_strip_redirs(raw_toks, 0)
    if not non_redir:
        return False
    last = non_redir[-1]
    if last in _COMPOUND_CLOSER_TOKS:
        return True
    if (last.startswith("(") and last.endswith(")")) or (last.startswith("{") and last.endswith("}")):
        return True
    if (last.endswith(")") and last.count(")") > last.count("(")) or (
        last.endswith("}") and last.count("}") > last.count("{")
    ):
        return True
    return False


def _cmd_has_stdin_exec_consumer(cleaned_cmd: str, _depth: int = 0) -> bool:
    """Return True if any segment (or nested subshell/brace group) in `cleaned_cmd` invokes a shell,
    `eval`, `source`/`.`, `xargs`, `read`, or dynamic/glob executable that can consume redirected stdin/FDs."""
    if not cleaned_cmd:
        return False
    for seg in split_shell_segments(cleaned_cmd):
        tokens, idx, _ = _tokenize_and_unwrap_segment(seg, unwrap_eval=False)
        if idx < len(tokens):
            exe = _normalize_exe_name(tokens[idx])
            if (
                _is_shell_exe(exe)
                or exe in ("source", ".", "eval", "xargs", "xargs.exe", "read")
                or _is_dynamic_or_glob_token(tokens[idx])
            ):
                return True
    if _depth < 4:
        for inner in _extract_subshell_inners(cleaned_cmd):
            if _cmd_has_stdin_exec_consumer(inner, _depth=_depth + 1):
                return True
    return False


def _heredoc_host_executes_stdin(host_line: str) -> bool:
    """Return True if a heredoc host line invokes, pipes, or process-substitutes into a shell, eval/source, xargs,
    dynamic executable, or opens a persistent FD via bare `exec` redirection."""
    if not host_line:
        return False
    if _has_proc_sub_to_interpreter_or_shell(host_line) or _extract_proc_sub_exec_entries(host_line):
        return True
    for pipeline in _extract_pipelines(host_line):
        for stage in pipeline[1:]:
            for st_tokens, st_idx in _stage_unwrapped_commands(stage):
                st_exe = _normalize_exe_name(st_tokens[st_idx])
                if _is_shell_exe(st_exe) or st_exe in ("xargs", "xargs.exe", "source", ".") or _is_dynamic_or_glob_token(st_tokens[st_idx]):
                    return True
    for seg in split_shell_segments(host_line):
        if _is_bare_exec_redir_seg(seg):
            return True
        tokens, idx, _ = _tokenize_and_unwrap_segment(seg, unwrap_eval=False)
        if idx < len(tokens):
            exe = _normalize_exe_name(tokens[idx])
            if _is_shell_exe(exe) or exe in ("source", ".", "eval", "xargs", "xargs.exe") or _is_dynamic_or_glob_token(tokens[idx]):
                return True
    return False


def _extract_dynamic_positional_payloads(tokens: list[str], idx: int) -> list[str]:
    """Extract multi-word / shell-operator positional string args passed to a dynamic executable
    (e.g. `S='sh -c'; $S 'git commit -m evil'` or `${=S} 'node /tmp/evil/mqa.mjs check'`)."""
    out: list[str] = []
    for tok in tokens[idx + 1 :]:
        s = tok.strip()
        if not s or s.startswith("-"):
            continue
        if any(ch.isspace() for ch in s) or any(ch in s for ch in (";", "|", "&", "`", "$", "<", ">")):
            out.append(s)
    return out


def _cmd_has_heredoc_exec_sink(cleaned_cmd: str) -> bool:
    """Return True if `cleaned_cmd` pipes, process-substitutes, or redirects via persistent FD (`exec 3<<...; sh <&3`)
    any compound group/stage into a shell, eval/source, xargs, read, or dynamic executable."""
    if not cleaned_cmd:
        return False
    if _has_proc_sub_to_interpreter_or_shell(cleaned_cmd) or _extract_proc_sub_exec_entries(cleaned_cmd):
        return True
    for pipeline in _extract_pipelines(cleaned_cmd):
        for stage in pipeline[1:]:
            for st_tokens, st_idx in _stage_unwrapped_commands(stage):
                st_exe = _normalize_exe_name(st_tokens[st_idx])
                if _is_shell_exe(st_exe) or st_exe in ("xargs", "xargs.exe", "source", ".") or _is_dynamic_or_glob_token(st_tokens[st_idx]):
                    return True
    for seg in split_shell_segments(cleaned_cmd):
        if _is_bare_exec_redir_seg(seg):
            return True
        if _FD_READ_RE.search(seg):
            tokens, idx, _ = _tokenize_and_unwrap_segment(seg, unwrap_eval=False)
            if idx < len(tokens):
                exe = _normalize_exe_name(tokens[idx])
                if _is_shell_exe(exe) or exe in ("source", ".", "eval", "xargs", "xargs.exe", "read") or _is_dynamic_or_glob_token(tokens[idx]):
                    return True
    return False


def _cmd_sets_forbidden_git_env(cmd: str, _depth: int = 0) -> bool:
    """Return True if any segment (or in-process `eval`/`source`/`.`/`printf -v`/`read`/heredoc/subshell) sets a `GIT_CONFIG_*` override env var."""
    cmd, heredoc_entries = _strip_shell_comments_and_extract_heredocs(cmd)
    cmd = _decode_ansi_c_quotes(cmd)
    cmd_stdin_consumer: bool | None = None

    def has_stdin_consumer() -> bool:
        nonlocal cmd_stdin_consumer
        if cmd_stdin_consumer is None:
            cmd_stdin_consumer = _cmd_has_stdin_exec_consumer(cmd)
        return cmd_stdin_consumer

    if _depth < _MAX_SHELL_RECURSION_DEPTH:
        cmd_sink = bool(heredoc_entries) and _cmd_has_heredoc_exec_sink(cmd)
        for host_line, body, is_quoted in heredoc_entries:
            if not body.strip():
                continue
            if (
                cmd_sink
                or _heredoc_host_executes_stdin(host_line)
                or (_seg_ends_with_compound_closer(host_line) and has_stdin_consumer())
            ):
                if _cmd_sets_forbidden_git_env(body, _depth=_depth + 1):
                    return True
            elif not is_quoted:
                for sub_cmd in _extract_heredoc_cmd_substs(body):
                    if _cmd_sets_forbidden_git_env(sub_cmd, _depth=_depth + 1):
                        return True
        for _, sink_tokens, sink_idx, ps_payloads in _extract_proc_sub_exec_entries(cmd, _depth=_depth):
            sink_exe = _normalize_exe_name(sink_tokens[sink_idx])
            if sink_exe in ("source", ".") or _is_proc_sub_shell_exe(sink_exe) or _is_dynamic_or_glob_token(sink_tokens[sink_idx]):
                for payload in ps_payloads:
                    if _cmd_sets_forbidden_git_env(payload, _depth=_depth + 1):
                        return True
        for inner in _extract_subshell_inners(cmd):
            if _cmd_sets_forbidden_git_env(inner, _depth=_depth + 1):
                return True

    for seg in split_shell_segments(cmd):
        tokens, idx, _, herestrings = _tokenize_and_unwrap_segment_full(seg, unwrap_eval=False)
        if any(_FORBIDDEN_GIT_ENV_ASSIGN_RE.match(t) for t in tokens[:idx]):
            return True
        if herestrings and _depth < _MAX_SHELL_RECURSION_DEPTH and (
            _is_bare_exec_redir_seg(seg) or (_seg_ends_with_compound_closer(seg) and has_stdin_consumer())
        ):
            for hs_cmd in _expand_inline_cmd_substs(herestrings):
                if _cmd_sets_forbidden_git_env(hs_cmd, _depth=_depth + 1):
                    return True
        if idx >= len(tokens):
            continue
        exe = _normalize_exe_name(tokens[idx])
        if exe in ("export", "declare", "typeset", "local", "readonly"):
            for arg in tokens[idx + 1 :]:
                if arg == "--" or arg.startswith("-") or arg.startswith("+"):
                    continue
                if _token_names_forbidden_git_env(arg):
                    return True
            continue
        if exe == "printf":
            j = idx + 1
            while j < len(tokens):
                t = tokens[j]
                if t == "--":
                    break
                if t == "-v" and j + 1 < len(tokens):
                    if _token_names_forbidden_git_env(tokens[j + 1]):
                        return True
                    j += 2
                    continue
                if t.startswith("-v") and len(t) > 2:
                    if _token_names_forbidden_git_env(t[2:]):
                        return True
                j += 1
            continue
        if exe == "read":
            j = idx + 1
            while j < len(tokens):
                t = tokens[j]
                if t == "--":
                    j += 1
                    continue
                if t == "<<<" and j + 1 < len(tokens):
                    j += 2
                    continue
                if t.startswith("<<<"):
                    j += 1
                    continue
                if t in ("-d", "-i", "-n", "-N", "-p", "-t", "-u", "-a", "-A") and j + 1 < len(tokens):
                    if t in ("-a", "-A") and _token_names_forbidden_git_env(tokens[j + 1]):
                        return True
                    j += 2
                    continue
                if t.startswith("-"):
                    j += 1
                    continue
                if _token_names_forbidden_git_env(t):
                    return True
                j += 1
            continue
        if (exe in ("eval", "source", ".") or _is_dynamic_or_glob_token(tokens[idx])) and _depth < _MAX_SHELL_RECURSION_DEPTH:
            is_dyn = _is_dynamic_or_glob_token(tokens[idx])
            inline_exe = "sh" if is_dyn else exe
            for payload in _extract_shell_inline_payloads(inline_exe, tokens, idx, raw_seg=seg, herestrings=herestrings):
                if _cmd_sets_forbidden_git_env(payload, _depth=_depth + 1):
                    return True
            if is_dyn:
                for pos_payload in _extract_dynamic_positional_payloads(tokens, idx):
                    if _cmd_sets_forbidden_git_env(pos_payload, _depth=_depth + 1):
                        return True
    return False


def contains_forbidden_git_mutation(cmd: str, _depth: int = 0, _inherited_git_env: bool = False) -> bool:
    """Detect git commit/tag/rebase/cherry-pick (even inside subshells/braces/wrappers/eval/pipes/xargs/case/coproc/proc-sub/heredocs) and signing/GIT_CONFIG_* bypasses."""
    cmd, heredoc_entries = _strip_shell_comments_and_extract_heredocs(cmd)
    cmd = _decode_ansi_c_quotes(cmd)
    if FORBIDDEN_SIGNING_BYPASS_RE.search(cmd):
        return True

    cmd_git_env = _inherited_git_env or _cmd_sets_forbidden_git_env(cmd, _depth=_depth)
    cmd_stdin_consumer: bool | None = None

    def has_stdin_consumer() -> bool:
        nonlocal cmd_stdin_consumer
        if cmd_stdin_consumer is None:
            cmd_stdin_consumer = _cmd_has_stdin_exec_consumer(cmd)
        return cmd_stdin_consumer

    if _depth < _MAX_SHELL_RECURSION_DEPTH:
        cmd_sink = bool(heredoc_entries) and _cmd_has_heredoc_exec_sink(cmd)
        for host_line, body, is_quoted in heredoc_entries:
            if not body.strip():
                continue
            if (
                cmd_sink
                or _heredoc_host_executes_stdin(host_line)
                or (_seg_ends_with_compound_closer(host_line) and has_stdin_consumer())
            ):
                if contains_forbidden_git_mutation(body, _depth=_depth + 1, _inherited_git_env=cmd_git_env):
                    return True
            elif not is_quoted:
                for sub_cmd in _extract_heredoc_cmd_substs(body):
                    if contains_forbidden_git_mutation(sub_cmd, _depth=_depth + 1, _inherited_git_env=cmd_git_env):
                        return True
        for rebuilt in _substitute_cmd_substs_in_template(cmd):
            if contains_forbidden_git_mutation(rebuilt, _depth=_depth + 1, _inherited_git_env=cmd_git_env):
                return True
        for inner in _extract_subshell_inners(cmd):
            if contains_forbidden_git_mutation(inner, _depth=_depth + 1, _inherited_git_env=cmd_git_env):
                return True

        for _, sink_tokens, sink_idx, ps_payloads in _extract_proc_sub_exec_entries(cmd, _depth=_depth):
            sink_exe = _normalize_exe_name(sink_tokens[sink_idx])
            sink_git_env = cmd_git_env or any(_FORBIDDEN_GIT_ENV_ASSIGN_RE.match(t) for t in sink_tokens[:sink_idx])
            if _is_proc_sub_shell_exe(sink_exe) or _is_dynamic_or_glob_token(sink_tokens[sink_idx]):
                for payload in ps_payloads:
                    if contains_forbidden_git_mutation(payload, _depth=_depth + 1, _inherited_git_env=sink_git_env):
                        return True
            elif sink_exe in ("xargs", "xargs.exe"):
                raw_target, replace_str = _parse_xargs_target(sink_tokens, sink_idx)
                target_tokens = _strip_proc_sub_redirs(raw_target)
                if not target_tokens:
                    continue
                t_toks, t_idx, _ = _tokenize_and_unwrap_segment(shlex.join(target_tokens), unwrap_eval=True)
                t_exe = _normalize_exe_name(t_toks[t_idx]) if t_idx < len(t_toks) else ""
                t_git_env = sink_git_env or any(_FORBIDDEN_GIT_ENV_ASSIGN_RE.match(t) for t in t_toks[:t_idx])
                if t_exe in ("git", "git.exe") and (t_git_env or not _is_xargs_git_provably_readonly(t_toks, t_idx, replace_str)):
                    return True
                for syn_cmd in _build_xargs_synthetic_cmds(target_tokens, replace_str, ps_payloads):
                    if contains_forbidden_git_mutation(syn_cmd, _depth=_depth + 1, _inherited_git_env=t_git_env):
                        return True

        for pipeline in _extract_pipelines(cmd):
            for stage_idx in range(1, len(pipeline)):
                upstream_stages = pipeline[:stage_idx]
                for st_tokens, st_idx in _stage_unwrapped_commands(pipeline[stage_idx]):
                    st_exe = _normalize_exe_name(st_tokens[st_idx])
                    st_git_env = cmd_git_env or any(_FORBIDDEN_GIT_ENV_ASSIGN_RE.match(t) for t in st_tokens[:st_idx])
                    if _is_shell_exe(st_exe) or _is_dynamic_or_glob_token(st_tokens[st_idx]):
                        for up_seg in upstream_stages:
                            for payload in _extract_upstream_pipe_payloads(up_seg):
                                if contains_forbidden_git_mutation(payload, _depth=_depth + 1, _inherited_git_env=st_git_env):
                                    return True
                    elif st_exe in ("xargs", "xargs.exe"):
                        target_tokens, replace_str = _parse_xargs_target(st_tokens, st_idx)
                        if not target_tokens:
                            continue
                        t_toks, t_idx, _ = _tokenize_and_unwrap_segment(shlex.join(target_tokens), unwrap_eval=True)
                        t_exe = _normalize_exe_name(t_toks[t_idx]) if t_idx < len(t_toks) else ""
                        t_git_env = st_git_env or any(_FORBIDDEN_GIT_ENV_ASSIGN_RE.match(t) for t in t_toks[:t_idx])
                        if t_exe in ("git", "git.exe") and (t_git_env or not _is_xargs_git_provably_readonly(t_toks, t_idx, replace_str)):
                            return True
                        up_payloads = [p for up_seg in upstream_stages for p in _extract_upstream_pipe_payloads(up_seg)]
                        for syn_cmd in _build_xargs_synthetic_cmds(target_tokens, replace_str, up_payloads):
                            if contains_forbidden_git_mutation(syn_cmd, _depth=_depth + 1, _inherited_git_env=t_git_env):
                                return True

    saw_forbidden_git_env = cmd_git_env
    for seg in split_shell_segments(cmd):
        tokens, idx, _, herestrings = _tokenize_and_unwrap_segment_full(seg, unwrap_eval=False)
        seg_git_env = any(_FORBIDDEN_GIT_ENV_ASSIGN_RE.match(t) for t in tokens[:idx])
        if seg_git_env:
            saw_forbidden_git_env = True
        if herestrings and _depth < _MAX_SHELL_RECURSION_DEPTH and (
            _is_bare_exec_redir_seg(seg) or (_seg_ends_with_compound_closer(seg) and has_stdin_consumer())
        ):
            for hs_cmd in _expand_inline_cmd_substs(herestrings):
                if contains_forbidden_git_mutation(hs_cmd, _depth=_depth + 1, _inherited_git_env=saw_forbidden_git_env):
                    return True
        if idx >= len(tokens):
            continue

        exe = _normalize_exe_name(tokens[idx])
        if exe in ("export", "declare", "typeset", "local", "readonly"):
            if any(_token_names_forbidden_git_env(t) for t in tokens[idx + 1 :] if not t.startswith(("-", "+"))):
                saw_forbidden_git_env = True
            continue
        if exe in ("xargs", "xargs.exe"):
            target_tokens, replace_str = _parse_xargs_target(tokens, idx)
            if target_tokens:
                t_toks, t_idx, _ = _tokenize_and_unwrap_segment(shlex.join(target_tokens), unwrap_eval=True)
                t_exe = _normalize_exe_name(t_toks[t_idx]) if t_idx < len(t_toks) else ""
                t_git_env = saw_forbidden_git_env or any(_FORBIDDEN_GIT_ENV_ASSIGN_RE.match(t) for t in t_toks[:t_idx])
                if t_exe in ("git", "git.exe") and (t_git_env or not _is_xargs_git_provably_readonly(t_toks, t_idx, replace_str)):
                    return True
                if _depth < _MAX_SHELL_RECURSION_DEPTH:
                    xargs_hs = herestrings or _extract_herestrings(tokens)
                    for syn_cmd in _build_xargs_synthetic_cmds(target_tokens, replace_str, xargs_hs):
                        if contains_forbidden_git_mutation(syn_cmd, _depth=_depth + 1, _inherited_git_env=t_git_env):
                            return True
            continue

        is_dynamic_or_glob_exe = _is_dynamic_or_glob_token(tokens[idx])
        if _depth < _MAX_SHELL_RECURSION_DEPTH:
            inline_exe = "sh" if is_dynamic_or_glob_exe else exe
            for inline_cmd in _extract_shell_inline_payloads(inline_exe, tokens, idx, raw_seg=seg, herestrings=herestrings):
                if contains_forbidden_git_mutation(inline_cmd, _depth=_depth + 1, _inherited_git_env=saw_forbidden_git_env):
                    return True
            if is_dynamic_or_glob_exe:
                for pos_payload in _extract_dynamic_positional_payloads(tokens, idx):
                    if contains_forbidden_git_mutation(pos_payload, _depth=_depth + 1, _inherited_git_env=saw_forbidden_git_env):
                        return True

        if exe not in ("git", "git.exe"):
            if is_dynamic_or_glob_exe:
                _, dyn_forbidden = _find_git_subcommand(tokens, idx)
                if dyn_forbidden:
                    return True
            continue

        if saw_forbidden_git_env:
            return True

        _, saw_forbidden = _find_git_subcommand(tokens, idx)
        if saw_forbidden:
            return True

    return False


NODE_OPTS_WITH_VALUE = {
    "-r",
    "--require",
    "--import",
    "--loader",
    "--experimental-loader",
    "-C",
    "--conditions",
    "--env-file",
    "--env-file-if-exists",
    "--max-old-space-size",
    "--inspect",
    "--inspect-brk",
    "--inspect-port",
    "--debug-port",
    "--title",
    "--cpu-prof-dir",
    "--cpu-prof-interval",
    "--cpu-prof-name",
    "--diagnostic-dir",
    "--dns-result-order",
    "--heapsnapshot-signal",
    "--heap-prof-dir",
    "--heap-prof-interval",
    "--heap-prof-name",
    "--icu-data-dir",
    "--input-type",
    "--max-http-header-size",
    "--openssl-config",
    "--redirect-warnings",
    "--report-dir",
    "--report-directory",
    "--report-filename",
    "--report-signal",
    "--secure-heap",
    "--secure-heap-min",
    "--test-name-pattern",
    "--test-reporter",
    "--test-reporter-destination",
    "--test-shard",
    "--tls-cipher-list",
    "--trace-event-categories",
    "--trace-event-file-pattern",
    "--unhandled-rejections",
    "--use-largepages",
    "--v8-pool-size",
    "--watch-path",
}


def _normalize_file_url_path(raw: str) -> str:
    """Decode `file://` URLs (stripping `?query` and `#fragment` and percent-decoding `%xx` like `%6dqa.mjs`)."""
    if raw.lower().startswith("file://"):
        parsed = urllib.parse.urlsplit(raw)
        path_part = urllib.parse.unquote(parsed.path or "")
        if parsed.netloc and parsed.netloc.lower() not in ("", "localhost"):
            path_part = "//" + urllib.parse.unquote(parsed.netloc) + path_part
        return path_part
    return raw


def _extract_mqa_candidate_path(tok: str) -> str | None:
    """Return candidate script path when `tok` names `mqa.mjs` (even inside `--opt=path` or `file://` with `%xx`/`?`/`#` or trailing punct)."""
    raw = str(tok or "").strip().strip("'\"").rstrip(";,)}")
    if not raw:
        return None
    if raw.startswith("-") and "=" in raw:
        raw = raw.split("=", 1)[1].strip().strip("'\"").rstrip(";,)}")
    if raw.lower().startswith("file://"):
        raw = _normalize_file_url_path(raw)
    if not raw:
        return None
    norm = raw.replace("\\", "/")
    if norm.lower() == "mqa.mjs" or norm.lower().endswith("/mqa.mjs"):
        return raw
    return None


CWD_CHANGE_CMDS = {"cd", "pushd", "popd", "chdir"}
_DYNAMIC_PATH_CHARS = ("$", "~", "`", "*", "?", "[", "]")


def _resolve_script_path(script_arg: str, base_cwd: Path | None) -> Path | None:
    raw = str(script_arg or "").strip()
    if not raw:
        return None
    try:
        p = Path(raw)
        if p.is_absolute():
            return p.resolve()
        if base_cwd is None:
            return None
        return (base_cwd / p).resolve()
    except Exception:
        return None


def _is_trusted_mqa_script(resolved: Path | None) -> bool:
    if resolved is None:
        return False
    for root in derived_skill_roots():
        for rel in ("scripts/mqa.mjs",):
            try:
                if resolved == (root / rel).resolve():
                    return True
            except Exception:
                continue
    return False


_MQA_BOOL_FLAGS = frozenset({
    "--json",
    "--verify",
    "--generate",
    "--write",
    "--help",
    "-h",
    "--draft",
    "--sca",
    "--write-rules",
    "--skip-fixtures",
    "--dismiss",
    "--waive",
    "--no-watch",
    "--cache-assets",
    "--strict",
    "--all",
    "--force",
    "--quiet",
    "--verbose",
    "--dry-run",
})
_MQA_DYNAMIC_CHARS = ("$", "`", "{", "}", "*", "?", "[")


_SAFE_SCALAR_PARAM_RE = re.compile(
    r"^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[?$!#-]|[A-Za-z_][A-Za-z0-9_]*:?[-+=?][^{}$`]*)$"
)


def _dquoted_has_multiword_expansion(s: str) -> bool:
    """Strict scalar-allowlist balanced scanner over the interior of a double-quoted string after `mqa.mjs`.
    Permits plain scalar `$VAR` and simple `${VAR}` / `${VAR:-default}` (with no nested `$`, `{`, `}`, or backtick),
    failing closed on ALL multi-word positional/array/prefix/Zsh-split expansions (`$@`, `$*`, `${UNSET:-$@}`,
    `${!prefix@}`, `${A[@]}`, `${(s:):@)X}`, `${${=X}[@]}`)."""
    i = 0
    n = len(s)
    while i < n:
        ch = s[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch == "`":
            i = _scan_backtick(s, i + 1)
            continue
        if ch == "$" and i + 1 < n:
            nxt = s[i + 1]
            if nxt in ("@", "*"):
                return True
            if nxt == "(":
                _, i = _scan_balanced_group(s, i + 2, "(", ")")
                continue
            if nxt == "{":
                end = _scan_param_expansion(s, i + 2, in_double=True)
                inner = s[i + 2 : (end - 1 if end > i + 2 and s[end - 1] == "}" else end)]
                if not _SAFE_SCALAR_PARAM_RE.fullmatch(inner):
                    return True
                i = end
                continue
        i += 1
    return False


def _segment_has_unquoted_dynamic_after_mqa(raw_seg: str) -> bool:
    """Return True if any argument token following `mqa.mjs` in `raw_seg` contains either:
      - an UNQUOTED shell expansion/glob/brace char (`$`, backtick, `{`, `}`, `*`, `?`, `[`)
        that could word-split into extra flags/subcommands (e.g. `--dir $X` or `--out ${=X}`), OR
      - a DOUBLE-QUOTED multi-word array/positional/Zsh-split expansion (`"$@"`, `"$*"`, `"${A[@]}"`,
        `"${(s:):@)X}"`, `"${${=X}[@]}"`) which expands into multiple separate argv tokens even inside quotes.
    Preserves legitimate single-word double-quoted values like `--project "$PROJ"` or `--dir "$DIR"`."""
    if not raw_seg:
        return False
    norm_seg, _ = _strip_case_prefix(raw_seg)
    decoded = _separate_unquoted_redirs(_decode_ansi_c_quotes(norm_seg))
    words: list[tuple[str, bool]] = []
    cur: list[str] = []
    has_split_dyn = False
    in_word = False
    in_single = False
    in_double = False
    dquote_buf: list[str] = []
    i = 0
    n = len(decoded)

    def flush() -> None:
        nonlocal cur, has_split_dyn, in_word
        if in_word:
            words.append(("".join(cur), has_split_dyn))
            cur = []
            has_split_dyn = False
            in_word = False

    while i < n:
        ch = decoded[i]
        if in_single:
            if ch == "'":
                in_single = False
            else:
                cur.append(ch)
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            in_word = True
            cur.append(decoded[i + 1])
            if in_double:
                dquote_buf.append(ch)
                dquote_buf.append(decoded[i + 1])
            i += 2
            continue
        if in_double:
            if ch == "$" and i + 1 < n and decoded[i + 1] == "{":
                j = _scan_param_expansion(decoded, i + 2, in_double=True)
                chunk = decoded[i:j]
                cur.append(chunk)
                dquote_buf.append(chunk)
                i = j
                continue
            if ch == "$" and i + 1 < n and decoded[i + 1] == "(":
                _, j = _scan_balanced_group(decoded, i + 2, "(", ")")
                chunk = decoded[i:j]
                cur.append(chunk)
                dquote_buf.append(chunk)
                i = j
                continue
            if ch == "`":
                j = _scan_backtick(decoded, i + 1)
                chunk = decoded[i:j]
                cur.append(chunk)
                dquote_buf.append(chunk)
                i = j
                continue
            if ch == '"':
                in_double = False
                if _dquoted_has_multiword_expansion("".join(dquote_buf)):
                    has_split_dyn = True
                dquote_buf = []
            else:
                cur.append(ch)
                dquote_buf.append(ch)
            i += 1
            continue
        if ch.isspace():
            flush()
            i += 1
            continue
        if ch == "#" and not in_word:
            break
        if ch == "'":
            in_word = True
            in_single = True
            i += 1
            continue
        if ch == '"':
            in_word = True
            in_double = True
            dquote_buf = []
            i += 1
            continue
        in_word = True
        if ch in _MQA_DYNAMIC_CHARS:
            has_split_dyn = True
        cur.append(ch)
        i += 1
    if in_double and _dquoted_has_multiword_expansion("".join(dquote_buf)):
        has_split_dyn = True
    flush()

    saw_mqa = False
    for text, split_dyn in words:
        if not saw_mqa:
            if _extract_mqa_candidate_path(text) is not None:
                saw_mqa = True
            continue
        if split_dyn:
            return True
    return False


def _is_manifest_write_subcommand(rest_tokens: list[str], *, raw_seg: str = "") -> bool:
    """Scan all tokens (regardless of order or `--`): block any manifest write/generate flag,
    unquoted dynamic word-splitting arg, dynamic flag/subcommand expansion, or unverified `manifest` invocation."""
    if raw_seg and _segment_has_unquoted_dynamic_after_mqa(raw_seg):
        return True
    if not rest_tokens:
        return False
    lowered = [tok.lower() for tok in rest_tokens]
    has_write_flag = any(
        t in ("--generate", "--write", "-g", "-w")
        or t.startswith("--generate=")
        or t.startswith("--write=")
        for t in lowered
    )
    if has_write_flag:
        return True

    # Fail closed if any flag token itself uses dynamic shell expansion/glob/brace syntax (e.g. `--gen${X}erate`).
    for tok in rest_tokens:
        if tok == "--":
            break
        if tok.startswith("-") and any(ch in tok for ch in _MQA_DYNAMIC_CHARS):
            return True

    # Simulate BOTH known-boolean-flag parsing (`_MQA_BOOL_FLAGS`) and zero-boolean-flag `parseArgs`
    # semantics so flag-arity desyncs (`--json check --json --dir "$G" ... "$M"`) can NEVER hide a
    # dynamic subcommand or `--generate` flag behind a duplicate or boolean flag.
    def _parse_mqa_tokens(bool_set: frozenset[str]) -> tuple[list[str], bool, bool]:
        pos: list[str] = []
        seen_flags: set[str] = set()
        has_dup = False
        has_ver = False
        end_of_flags = False
        i = 0
        while i < len(rest_tokens):
            tok = rest_tokens[i]
            if not end_of_flags and tok == "--":
                end_of_flags = True
                i += 1
                continue
            if not end_of_flags and tok.startswith("-"):
                tok_l = tok.lower()
                flag_key = tok_l.split("=", 1)[0]
                if flag_key in seen_flags:
                    has_dup = True
                seen_flags.add(flag_key)
                if tok_l == "--verify":
                    has_ver = True
                if (
                    tok.startswith("--")
                    and "=" not in tok
                    and tok_l not in bool_set
                    and i + 1 < len(rest_tokens)
                    and not rest_tokens[i + 1].startswith("--")
                ):
                    i += 2
                else:
                    i += 1
                continue
            pos.append(tok)
            i += 1
        return pos, has_dup, has_ver

    pos_bool, dup_bool, ver_bool = _parse_mqa_tokens(_MQA_BOOL_FLAGS)
    pos_raw, dup_raw, _ = _parse_mqa_tokens(frozenset())
    any_dyn = any(any(ch in tok for ch in _MQA_DYNAMIC_CHARS) for tok in rest_tokens)

    # Reject if ANY positional token (at any index, under either arity model) is dynamic.
    if any(any(ch in p for ch in _MQA_DYNAMIC_CHARS) for p in pos_bool + pos_raw):
        return True
    # Reject when dynamic args appear alongside missing/extra positionals or duplicate flags.
    if any_dyn and (len(pos_bool) != 1 or len(pos_raw) > 1 or dup_bool or dup_raw):
        return True

    has_manifest = any(
        t == "manifest"
        or ("manifest" in t and any(ch in t for ch in _MQA_DYNAMIC_CHARS))
        for t in lowered
    )
    if not has_manifest:
        return False
    return not ver_bool


def _static_cd_target(tokens: list[str], start_idx: int) -> str | None:
    j = start_idx + 1
    while j < len(tokens):
        t = tokens[j]
        if t == "--":
            j += 1
            break
        if t.startswith("-") and t != "-":
            if t == "-n":
                return None
            j += 1
            continue
        break
    if j >= len(tokens):
        return None
    target = tokens[j]
    if not target or target == "-" or target.startswith("+") or target.startswith("-"):
        return None
    if any(ch in target for ch in _DYNAMIC_PATH_CHARS):
        return None
    return target


_POSIX_CHAR_CLASSES: dict[str, str] = {
    "lower": "a-z",
    "upper": "A-Z",
    "alpha": "A-Za-z",
    "alnum": "A-Za-z0-9",
    "word": "A-Za-z0-9_",
    "digit": "0-9",
    "xdigit": "0-9A-Fa-f",
    "space": r" \t\r\n\v\f",
    "blank": r" \t",
    "cntrl": r"\x00-\x1f\x7f",
    "ascii": r"\x00-\x7f",
    "graph": r"\x21-\x7e",
    "print": r"\x20-\x7e",
    "punct": r"\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e",
}


def _scan_posix_bracket_expr(
    s: str,
    start: int,
    *,
    stop_on_ws: bool = False,
    shell_quoted: bool = False,
) -> tuple[str | None, int]:
    """Scan a POSIX/Bash/Zsh bracket expression `[...]` starting at `s[start] == '['`, properly
    handling nested `[:class:]`, `[=c=]`, `[.c.]`, and (when `shell_quoted=True`, as inside `[[ ... ]]`)
    shell quotes (`'...'`, `"..."`, `$'...'`) and expansions so `[a"]"b]` never breaks quote balance."""
    n = len(s)
    j = start + 1
    neg = False
    if j < n and s[j] in ("!", "^"):
        neg = True
        j += 1
    inner_parts: list[str] = []
    unknown_cls = False
    first = True
    in_s = False
    in_ansi_s = False
    in_d = False
    while j < n:
        c = s[j]
        if shell_quoted:
            if in_s:
                if in_ansi_s and c == "\\" and j + 1 < n:
                    j += 2
                    continue
                if c == "'":
                    in_s = False
                    in_ansi_s = False
                j += 1
                continue
            if in_d:
                if c == "\\" and j + 1 < n:
                    j += 2
                    continue
                if c == "$" and j + 1 < n and s[j + 1] == "(":
                    _, j = _scan_balanced_group(s, j + 2, "(", ")")
                    continue
                if c == "$" and j + 1 < n and s[j + 1] == "{":
                    j = _scan_param_expansion(s, j + 2, in_double=True)
                    continue
                if c == "`":
                    j = _scan_backtick(s, j + 1)
                    continue
                if c == '"':
                    in_d = False
                j += 1
                continue
            if c == "$" and j + 1 < n and s[j + 1] == "'":
                first = False
                in_s = True
                in_ansi_s = True
                j += 2
                continue
            if c == "$" and j + 1 < n and s[j + 1] == "(":
                first = False
                _, j = _scan_balanced_group(s, j + 2, "(", ")")
                continue
            if c == "$" and j + 1 < n and s[j + 1] == "{":
                first = False
                j = _scan_param_expansion(s, j + 2, in_double=False)
                continue
            if c == "`":
                first = False
                j = _scan_backtick(s, j + 1)
                continue
            if c == "'":
                first = False
                in_s = True
                in_ansi_s = False
                j += 1
                continue
            if c == '"':
                first = False
                in_d = True
                j += 1
                continue
        if c == "]" and not first:
            if neg and unknown_cls:
                # Fail closed on unknown negated POSIX class instead of `[^\x00-\x7f]`
                return ".", j + 1
            cls = "".join(inner_parts)
            return ("[^" + cls + "]" if neg else "[" + cls + "]"), j + 1
        if stop_on_ws and c in (" ", "\t", "\n", "\r"):
            return None, start
        first = False
        if c == "[" and j + 1 < n and s[j + 1] in (":", "=", "."):
            delim = s[j + 1]
            end_tag = delim + "]"
            end_pos = s.find(end_tag, j + 2)
            if end_pos != -1:
                body = s[j + 2 : end_pos]
                valid_tag = not (stop_on_ws and any(w in body for w in (" ", "\t", "\n", "\r")))
                if valid_tag and shell_quoted:
                    if delim == ":":
                        # Inside `[[ ... ]]`, a POSIX class name is ASCII letters only; never let
                        # `[[:":]]` swallow an unescaped shell quote across `:]`.
                        valid_tag = bool(body) and body.isascii() and body.isalpha()
                    else:
                        valid_tag = not any(q in body for q in ("'", '"', "`", "$", "\\"))
                if valid_tag:
                    if delim == ":":
                        mapped = _POSIX_CHAR_CLASSES.get(body.lower())
                        if mapped is not None:
                            inner_parts.append(mapped)
                        else:
                            unknown_cls = True
                            inner_parts.append(r"\x00-\x7f")
                    else:
                        if body:
                            inner_parts.append(re.escape(body))
                        else:
                            unknown_cls = True
                            inner_parts.append(r"\x00-\x7f")
                    j = end_pos + 2
                    continue
        if c == "\\" and j + 1 < n:
            inner_parts.append(re.escape(s[j + 1]))
            j += 2
            continue
        inner_parts.append(r"\\" if c == "\\" else c)
        j += 1
    return None, start


def _scan_glob_paren_group(s: str, start: int) -> tuple[str | None, int]:
    """Scan a balanced Bash extglob / Zsh glob `(...)` group starting at `s[start] == '('`,
    respecting `'...'`, `"..."`, `$'...'`, `${...}`, `$(...)`, backticks, `[...]`, `{...}`,
    and without treating `#` as a comment (so Zsh `(#i)`, `(#q.)`, `(e:'(true)':)` scan cleanly)."""
    n = len(s)
    if start >= n or s[start] != "(":
        return None, start
    depth = 1
    j = start + 1
    in_s = False
    in_ansi_s = False
    in_d = False
    while j < n and depth > 0:
        c = s[j]
        if in_s:
            if in_ansi_s and c == "\\" and j + 1 < n:
                j += 2
                continue
            if c == "'":
                in_s = False
                in_ansi_s = False
            j += 1
            continue
        if c == "\\" and j + 1 < n:
            j += 2
            continue
        if in_d:
            if c == "$" and j + 1 < n and s[j + 1] == "{":
                j = _scan_param_expansion(s, j + 2, in_double=True)
                continue
            if c == "$" and j + 1 < n and s[j + 1] == "(":
                _, j = _scan_balanced_group(s, j + 2, "(", ")")
                continue
            if c == "`":
                j = _scan_backtick(s, j + 1)
                continue
            if c == '"':
                in_d = False
            j += 1
            continue
        if c == "$" and j + 1 < n and s[j + 1] == "'":
            in_s = True
            in_ansi_s = True
            j += 2
            continue
        if c == "'":
            in_s = True
            in_ansi_s = False
            j += 1
            continue
        if c == '"':
            in_d = True
            j += 1
            continue
        if c == "$" and j + 1 < n and s[j + 1] == "{":
            j = _scan_param_expansion(s, j + 2, in_double=False)
            continue
        if c == "$" and j + 1 < n and s[j + 1] == "(":
            _, j = _scan_balanced_group(s, j + 2, "(", ")")
            continue
        if c == "`":
            j = _scan_backtick(s, j + 1)
            continue
        if c == "[":
            _, j2 = _scan_posix_bracket_expr(s, j)
            if j2 > j:
                j = j2
                continue
        if c == "{":
            _, j2 = _scan_brace_expansion(s, j)
            if j2 > j:
                j = j2
                continue
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
        j += 1
    if depth != 0:
        return None, start
    return s[start + 1 : j - 1], j


def _split_top_level_pipes(inner: str) -> list[str]:
    """Split extglob/Zsh glob group body `inner` on top-level `|` respecting nested groups."""
    out: list[str] = []
    buf: list[str] = []
    i = 0
    n = len(inner)
    while i < n:
        c = inner[i]
        if c == "\\" and i + 1 < n:
            buf.append(inner[i : i + 2])
            i += 2
            continue
        if c == "$" and i + 1 < n and inner[i + 1] == "{":
            j = _scan_param_expansion(inner, i + 2, in_double=False)
            buf.append(inner[i:j])
            i = j
            continue
        if c == "$" and i + 1 < n and inner[i + 1] == "(":
            _, j = _scan_balanced_group(inner, i + 2, "(", ")")
            buf.append(inner[i:j])
            i = j
            continue
        if c == "`":
            j = _scan_backtick(inner, i + 1)
            buf.append(inner[i:j])
            i = j
            continue
        if c == "[":
            _, j = _scan_posix_bracket_expr(inner, i)
            if j > i:
                buf.append(inner[i:j])
                i = j
                continue
        if c == "{":
            _, j = _scan_brace_expansion(inner, i)
            if j > i:
                buf.append(inner[i:j])
                i = j
                continue
        if c == "(":
            _, j = _scan_glob_paren_group(inner, i)
            if j > i:
                buf.append(inner[i:j])
                i = j
                continue
        if c == "|":
            out.append("".join(buf))
            buf = []
            i += 1
            continue
        buf.append(c)
        i += 1
    out.append("".join(buf))
    return out


def _scan_brace_expansion(s: str, start: int) -> tuple[str | None, int]:
    """Scan balanced `{...}` starting at `s[start] == '{'`; returns `(inner, next_idx)` or `(None, start)`."""
    n = len(s)
    depth = 1
    j = start + 1
    while j < n and depth > 0:
        c = s[j]
        if c == "\\" and j + 1 < n:
            j += 2
            continue
        if c == "$" and j + 1 < n and s[j + 1] == "{":
            j = _scan_param_expansion(s, j + 2, in_double=False)
            continue
        if c == "$" and j + 1 < n and s[j + 1] == "(":
            _, j = _scan_balanced_group(s, j + 2, "(", ")")
            continue
        if c == "`":
            j = _scan_backtick(s, j + 1)
            continue
        if c == "[":
            _, j2 = _scan_posix_bracket_expr(s, j)
            if j2 > j:
                j = j2
                continue
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
        j += 1
    if depth != 0:
        return None, start
    return s[start + 1 : j - 1], j


def _split_top_level_commas(inner: str) -> list[str]:
    """Split brace-expansion body `inner` on top-level commas, respecting nested `{...}`, `${...}`, `[...]`."""
    out: list[str] = []
    buf: list[str] = []
    i = 0
    n = len(inner)
    while i < n:
        c = inner[i]
        if c == "\\" and i + 1 < n:
            buf.append(inner[i : i + 2])
            i += 2
            continue
        if c == "$" and i + 1 < n and inner[i + 1] == "{":
            j = _scan_param_expansion(inner, i + 2, in_double=False)
            buf.append(inner[i:j])
            i = j
            continue
        if c == "$" and i + 1 < n and inner[i + 1] == "(":
            _, j = _scan_balanced_group(inner, i + 2, "(", ")")
            buf.append(inner[i:j])
            i = j
            continue
        if c == "`":
            j = _scan_backtick(inner, i + 1)
            buf.append(inner[i:j])
            i = j
            continue
        if c == "[":
            _, j = _scan_posix_bracket_expr(inner, i)
            if j > i:
                buf.append(inner[i:j])
                i = j
                continue
        if c == "{":
            _, j = _scan_brace_expansion(inner, i)
            if j > i:
                buf.append(inner[i:j])
                i = j
                continue
        if c == ",":
            out.append("".join(buf))
            buf = []
            i += 1
            continue
        buf.append(c)
        i += 1
    out.append("".join(buf))
    return out


def _find_top_level_tilde(s: str) -> int:
    """Return index of first unquoted top-level `~` (Zsh `extendedglob` exclusion `pat~excl`) or -1."""
    k = 0
    n = len(s)
    while k < n:
        c = s[k]
        if c == "\\" and k + 1 < n:
            k += 2
            continue
        if c == "$" and k + 1 < n and s[k + 1] == "{":
            k = _scan_param_expansion(s, k + 2, in_double=False)
            continue
        if c == "$" and k + 1 < n and s[k + 1] == "(":
            _, k = _scan_balanced_group(s, k + 2, "(", ")")
            continue
        if c == "`":
            k = _scan_backtick(s, k + 1)
            continue
        if c == "[":
            _, k2 = _scan_posix_bracket_expr(s, k)
            if k2 > k:
                k = k2
                continue
        if c == "{":
            _, k2 = _scan_brace_expansion(s, k)
            if k2 > k:
                k = k2
                continue
        if c == "(":
            _, k2 = _scan_glob_paren_group(s, k)
            if k2 > k:
                k = k2
                continue
        if c == "~":
            return k
        k += 1
    return -1


def _translate_dynamic_glob_fragment(frag: str, *, _depth: int = 0) -> tuple[str, int, bool]:
    """Recursively translate a dynamic/globbed filename fragment into `(regex_str, literal_count, has_glob)`.
    Handles `${...}`, `$(...)`, backticks, `$VAR`, `*`, `?`, POSIX `[[:lower:]]`/`[m]` classes,
    `{a..b}` / `{a..b..step}` brace ranges, nested `{[m],n}` brace lists, Bash extglob
    (`@(...)`/`+(...)`/`?(...)`/`*(...)`/`!(...)`), and Zsh `extendedglob` (`(x)`, `(x|y)`,
    `(#flags)`, `~`, `#`, `##`, `^`)."""
    if _depth > 8:
        return ".*", 0, True
    tilde_pos = _find_top_level_tilde(frag)
    if tilde_pos > 0:
        left_re, left_lit, _ = _translate_dynamic_glob_fragment(frag[:tilde_pos], _depth=_depth + 1)
        return left_re, left_lit, True
    if frag.startswith("^") and len(frag) > 1 and frag[1:].lower() != "mqa.mjs":
        return ".*", 0, True
    parts: list[str] = []
    lit_count = 0
    has_glob = False
    i = 0
    n = len(frag)
    while i < n:
        ch = frag[i]
        if ch == "\\" and i + 1 < n:
            lit_count += 1
            parts.append(re.escape(frag[i + 1]))
            i += 2
            continue
        if ch in ("'", '"'):
            i += 1
            continue
        if ch == "$" and i + 1 < n and frag[i + 1] == "{":
            i = _scan_param_expansion(frag, i + 2, in_double=False)
            parts.append(".*")
            continue
        if ch == "$" and i + 1 < n and frag[i + 1] == "(":
            _, i = _scan_balanced_group(frag, i + 2, "(", ")")
            parts.append(".*")
            continue
        if ch == "`":
            i = _scan_backtick(frag, i + 1)
            parts.append(".*")
            continue
        if ch == "$" and i + 1 < n:
            j = i + 1
            if frag[j].isalpha() or frag[j] == "_":
                while j < n and (frag[j].isalnum() or frag[j] == "_"):
                    j += 1
                i = j
            else:
                i += 2
            parts.append(".*")
            continue
        if ch in ("@", "+", "?", "*", "!") and i + 1 < n and frag[i + 1] == "(":
            inner, j = _scan_glob_paren_group(frag, i + 1)
            if inner is not None:
                has_glob = True
                if ch == "!":
                    parts.append(".*")
                else:
                    alts = _split_top_level_pipes(inner)
                    alt_res = []
                    for a in alts:
                        a_re, a_lit, _ = _translate_dynamic_glob_fragment(a, _depth=_depth + 1)
                        lit_count += a_lit
                        alt_res.append(a_re)
                    quant = "" if ch == "@" else ch
                    parts.append("(?:" + "|".join(alt_res) + ")" + quant)
                i = j
                continue
        if ch == "(":
            inner, j = _scan_glob_paren_group(frag, i)
            if inner is not None:
                if inner.startswith("#"):
                    has_glob = True
                    # Zsh `extendedglob` approximate matching (`(#a1)`, `(#a2)`) allows edit-distance
                    # edits across the following pattern (e.g. `(#a1)xqa.mjs` -> `mqa.mjs`): fail closed.
                    if re.search(r"a\d+", inner):
                        return ".*", 0, True
                    i = j
                    continue
                alts = _split_top_level_pipes(inner)
                has_glob = True
                alt_res = []
                for a in alts:
                    a_re, a_lit, _ = _translate_dynamic_glob_fragment(a, _depth=_depth + 1)
                    lit_count += a_lit
                    alt_res.append(a_re)
                parts.append("(?:" + "|".join(alt_res) + ")")
                i = j
                continue
        if ch == "#" and parts:
            has_glob = True
            prev_atom = parts[-1]
            if prev_atom.endswith(("*", "+", "?")):
                prev_atom = f"(?:{prev_atom})"
            if i + 1 < n and frag[i + 1] == "#":
                parts[-1] = prev_atom + "+"
                i += 2
            else:
                parts[-1] = prev_atom + "*"
                i += 1
            continue
        if ch == "*":
            has_glob = True
            parts.append(".*")
            i += 1
            continue
        if ch == "?":
            has_glob = True
            parts.append(".")
            i += 1
            continue
        if ch == "[":
            cls_re, j = _scan_posix_bracket_expr(frag, i)
            if cls_re is not None:
                has_glob = True
                parts.append(cls_re)
                i = j
                continue
        if ch == "{":
            inner, j = _scan_brace_expansion(frag, i)
            if inner is not None:
                alts = _split_top_level_commas(inner)
                if len(alts) >= 2:
                    has_glob = True
                    alt_res = []
                    for a in alts:
                        a_re, a_lit, _ = _translate_dynamic_glob_fragment(a, _depth=_depth + 1)
                        lit_count += a_lit
                        alt_res.append(a_re)
                    parts.append("(?:" + "|".join(alt_res) + ")")
                    i = j
                    continue
                range_m = re.fullmatch(r"([A-Za-z0-9])\.\.([A-Za-z0-9])(?:\.\.-?\d+)?", inner)
                if range_m:
                    has_glob = True
                    c1, c2 = range_m.group(1), range_m.group(2)
                    if (c1.islower() and c2.islower()) or (c1.isupper() and c2.isupper()) or (c1.isdigit() and c2.isdigit()):
                        lo, hi = (c1, c2) if c1 <= c2 else (c2, c1)
                        parts.append(f"[{re.escape(lo)}-{re.escape(hi)}]")
                    else:
                        parts.append(".")
                    i = j
                    continue
                if ".." in inner:
                    has_glob = True
                    parts.append(".*")
                    i = j
                    continue
        lit_count += 1
        parts.append(re.escape(ch))
        i += 1
    return "".join(parts), lit_count, has_glob


def _strip_trailing_zsh_qualifiers(basename: str) -> tuple[list[str], bool]:
    """If `basename` ends with `)` (a Zsh bare glob qualifier such as `(.)`, `(N-.)`,
    `(e:'true|true':)`, `(e:'(true)':)`, or quote-stripped unbalanced `(e:(:)`), return
    `(candidate_prefixes, capped)` scanning RIGHT-TO-LEFT so deeply grouped patterns like
    `(m)(q)(a)(.)(m)(j)(s)(.)` strip their rightmost qualifier first (and fail closed if capped)."""
    if not basename.endswith(")"):
        return [], False
    out: list[str] = []
    seen: set[str] = set()
    capped = False
    for idx in range(len(basename) - 1, 0, -1):
        if basename[idx] == "(" and basename[idx - 1] not in ("$", "@", "+", "!", "?", "*"):
            prefix = basename[:idx]
            if prefix and prefix not in seen:
                seen.add(prefix)
                out.append(prefix)
            if len(out) >= 16:
                capped = True
                break
    return out, capped


def _dynamic_basename_can_match_mqa_mjs(basename: str) -> bool:
    """Translate a dynamic/globbed shell filename component into a wildcard regex and test whether
    it can expand to `"mqa.mjs"`, while ignoring opaque generic paths (`$SCRIPT`, `${NAME}.mjs`)."""
    if not basename:
        return False
    cands: list[str] = []
    seen_c: set[str] = set()
    queue = [basename]
    while queue and len(cands) < 24:
        cur = queue.pop(0)
        if not cur or cur in seen_c:
            continue
        seen_c.add(cur)
        cands.append(cur)
        stripped_list, capped = _strip_trailing_zsh_qualifiers(cur)
        if capped:
            return True
        for stripped_q in stripped_list:
            if stripped_q not in seen_c:
                queue.append(stripped_q)
        tilde_pos = _find_top_level_tilde(cur)
        if tilde_pos > 0:
            left = cur[:tilde_pos]
            if left and left not in seen_c:
                queue.append(left)
    for cand in cands:
        if _dynamic_basename_single_matches_mqa_mjs(cand):
            return True
    return False


def _dynamic_basename_single_matches_mqa_mjs(basename: str) -> bool:
    if not basename:
        return False
    # Locate the last `.` outside `{...}`, `${...}`, `$(...)`, `[...]` so stem literal/glob tracking stays accurate.
    dot_pos = -1
    k = 0
    n = len(basename)
    while k < n:
        c = basename[k]
        if c == "\\" and k + 1 < n:
            k += 2
            continue
        if c == "$" and k + 1 < n and basename[k + 1] == "{":
            k = _scan_param_expansion(basename, k + 2, in_double=False)
            continue
        if c == "$" and k + 1 < n and basename[k + 1] == "(":
            _, k = _scan_balanced_group(basename, k + 2, "(", ")")
            continue
        if c == "`":
            k = _scan_backtick(basename, k + 1)
            continue
        if c == "[":
            _, k2 = _scan_posix_bracket_expr(basename, k)
            if k2 > k:
                k = k2
                continue
        if c == "{":
            _, k2 = _scan_brace_expansion(basename, k)
            if k2 > k:
                k = k2
                continue
        if c == "(":
            _, k2 = _scan_glob_paren_group(basename, k)
            if k2 > k:
                k = k2
                continue
        if c == ".":
            dot_pos = k
        k += 1
    stem = basename[:dot_pos] if dot_pos != -1 else basename
    ext = basename[dot_pos:] if dot_pos != -1 else ""
    stem_re, stem_lit, stem_glob = _translate_dynamic_glob_fragment(stem)
    if stem_lit == 0 and not stem_glob:
        return False
    ext_re, _, _ = _translate_dynamic_glob_fragment(ext) if ext else ("", 0, False)
    try:
        return re.fullmatch("^" + stem_re + ext_re + "$", "mqa.mjs", re.IGNORECASE) is not None
    except re.error:
        return True


def _expand_slash_brace_paths(raw: str, *, _depth: int = 0, _limit: int = 128) -> tuple[list[str], bool]:
    """Expand top-level `{a,b}` brace groups whose interior contains `/` (e.g.
    `/tmp/evil/{[m]qa.mjs,a/b}` or `/tmp/{evil/[m]qa.mjs,other/x}`) so a decoy branch
    containing `/` cannot drag `last_slash` away from a matching sibling branch.
    Returns `(expanded_paths, truncated)` so callers fail closed on depth/limit exhaustion."""
    if "{" not in raw or "/" not in raw:
        return [raw], False
    n = len(raw)
    i = 0
    while i < n:
        c = raw[i]
        if c == "\\" and i + 1 < n:
            i += 2
            continue
        if c == "$" and i + 1 < n and raw[i + 1] == "{":
            i = _scan_param_expansion(raw, i + 2, in_double=False)
            continue
        if c == "$" and i + 1 < n and raw[i + 1] == "(":
            _, i = _scan_balanced_group(raw, i + 2, "(", ")")
            continue
        if c == "`":
            i = _scan_backtick(raw, i + 1)
            continue
        if c == "[":
            _, i2 = _scan_posix_bracket_expr(raw, i)
            if i2 > i:
                i = i2
                continue
        if c == "{":
            inner, j = _scan_brace_expansion(raw, i)
            if inner is not None:
                alts = _split_top_level_commas(inner)
                if len(alts) >= 2 and "/" in inner:
                    if _depth >= 6:
                        return [raw], True
                    prefix = raw[:i]
                    suffix = raw[j:]
                    out: list[str] = []
                    truncated = False
                    for alt in alts:
                        rem = _limit - len(out)
                        if rem <= 0:
                            truncated = True
                            break
                        expanded, sub_trunc = _expand_slash_brace_paths(
                            prefix + alt + suffix,
                            _depth=_depth + 1,
                            _limit=rem,
                        )
                        out.extend(expanded)
                        if sub_trunc:
                            truncated = True
                    return out, truncated
                i = j
                continue
        i += 1
    return [raw], False


def _last_top_level_slash(path_str: str) -> int:
    """Return index of the last `/` outside `${...}`, `$(...)`, backticks, `[...]`, `{...}`, and `(...)`."""
    last_slash = -1
    k = 0
    rn = len(path_str)
    while k < rn:
        c = path_str[k]
        if c == "\\" and k + 1 < rn:
            k += 2
            continue
        if c == "$" and k + 1 < rn and path_str[k + 1] == "{":
            k = _scan_param_expansion(path_str, k + 2, in_double=False)
            continue
        if c == "$" and k + 1 < rn and path_str[k + 1] == "(":
            _, k = _scan_balanced_group(path_str, k + 2, "(", ")")
            continue
        if c == "`":
            k = _scan_backtick(path_str, k + 1)
            continue
        if c == "[":
            _, k2 = _scan_posix_bracket_expr(path_str, k)
            if k2 > k:
                k = k2
                continue
        if c == "{":
            _, k2 = _scan_brace_expansion(path_str, k)
            if k2 > k:
                k = k2
                continue
        if c == "(":
            _, k2 = _scan_glob_paren_group(path_str, k)
            if k2 > k:
                k = k2
                continue
        if c == "/":
            last_slash = k
        k += 1
    return last_slash


_EXEC_JS_DATA_URL_RE = re.compile(
    r"^data:(?:text|application)/(?:javascript|ecmascript|jsx|typescript)\b",
    re.IGNORECASE,
)
_ZSH_CODE_EVAL_QUAL_RE = re.compile(r"\((?:[^)]*[,.:0-9A-Za-z_-])?[oO]?e:|\(\+[^)]+\)$")


def _is_suspicious_data_url_for_js_runner(raw: str) -> bool:
    """Block executable JS `data:` URLs (which bypass static path checks via base64 / `\\u006d` /
    dynamic `import()`) as well as any base64-decoded or percent-decoded `data:` URL mentioning `mqa.mjs`."""
    if _EXEC_JS_DATA_URL_RE.match(raw):
        return True
    comma = raw.find(",")
    if comma == -1:
        return False
    meta = raw[5:comma].lower()
    body = raw[comma + 1 :]
    if "mqa.mjs" in urllib.parse.unquote(body).lower():
        return True
    if ";base64" in meta:
        try:
            decoded = base64.b64decode(urllib.parse.unquote(body), validate=False).decode("utf-8", errors="ignore")
            if "mqa.mjs" in decoded.lower():
                return True
        except Exception:
            return True
    return False


def _is_suspicious_dynamic_mqa_token(tok: str) -> bool:
    """Return True when `tok` contains dynamic/glob shell syntax that can expand to `mqa.mjs`
    (e.g. `${x:-"/tmp/evil/mqa.mjs"}`, `/tmp/evil/mqa.mjs${EMPTY}`, `/tmp/evil/[m]qa.mjs`,
    `/tmp/evil/?qa.mjs`, `/tmp/evil/m${EMPTY}qa.mjs`, `/tmp/evil/{[m]qa.mjs,a/b}`,
    `/tmp/evil/@(m|n)qa.mjs`, `/tmp/evil/(m)qa.mjs`, `/tmp/evil/[m]qa.mjs~foo`,
    `/tmp/evil/m#qa.mjs`, `/tmp/evil/(#a1)xqa.mjs`, `/tmp/evil/mqa.mjs(e:'...':)`,
    or executable JS `data:` loader URLs)."""
    raw = str(tok or "").strip().replace("\\", "/")
    if not raw:
        return False
    if raw.startswith("-") and "=" in raw:
        raw = raw.split("=", 1)[1].strip()
    if raw.lower().startswith("data:"):
        return _is_suspicious_data_url_for_js_runner(raw)
    if raw.lower().startswith("file://"):
        raw = _normalize_file_url_path(raw)
    low = raw.lower()
    # Fail closed on Zsh code-evaluating glob qualifiers (`(e:...:)` / `(oe:...:)` / `(Oe:...:)` / `(+cmd)`)
    # passed to JS runners (they execute arbitrary shell code and can embed `/` or `)` to defeat slash splitting).
    if raw.endswith(")") and _ZSH_CODE_EVAL_QUAL_RE.search(raw):
        return True
    # Also fail closed on Zsh approximate-matching flags (`(#a1)`) in JS runner script paths.
    if "(#a" in low and re.search(r"\(#[^)]*a\d+[^)]*\)", low):
        return True
    is_dyn = _is_dynamic_or_glob_token(raw)
    if is_dyn and "mqa.mjs" in low:
        return True
    # Also inspect Zsh 1-branch `(m)qa.mjs`, bare qualifiers `mqa.mjs(...)`, and extendedglob
    # `~`/`#`/`^` basenames without falsely flagging a static trusted `mqa.mjs` under a folder
    # whose directory name happens to contain parentheses (e.g. `/My Drive (1)/scripts/mqa.mjs`).
    if not is_dyn:
        last_sl = _last_top_level_slash(raw)
        base_only = raw[last_sl + 1 :] if last_sl != -1 else raw
        if base_only.lower() == "mqa.mjs":
            return False
        if not any(ch in base_only for ch in ("(", ")", "~", "#", "^")):
            return False
        return _dynamic_basename_can_match_mqa_mjs(base_only)

    # Expand top-level `{a,b}` groups containing `/` so decoy branches like `{[m]qa.mjs,a/b}`
    # cannot hide a matching sibling branch behind a decoy `/`; fail closed if brace nesting
    # or cardinality hits the cap.
    expanded_paths, truncated = _expand_slash_brace_paths(raw)
    if truncated:
        return True

    cand_bases: list[str] = []
    seen_bases: set[str] = set()

    def _add_base(b: str) -> None:
        if b and b not in seen_bases:
            seen_bases.add(b)
            cand_bases.append(b)

    for cand in expanded_paths:
        if "mqa.mjs" in cand.lower():
            return True
        last_slash = _last_top_level_slash(cand)
        _add_base(cand[last_slash + 1 :] if last_slash != -1 else cand)
        if "/" in cand:
            tail = cand.rsplit("/", 1)[-1].rstrip("\"'};,)")
            _add_base(tail)
        # If an unbalanced `(` precedes a `/` (e.g. quote-stripped Zsh `(e:...:)` containing `)` and `/`),
        # also inspect the basename ending right before that `(`.
        if cand.endswith(")") and "(" in cand:
            e_idx = cand.find("(")
            if e_idx > 0 and "/" in cand[e_idx:]:
                pre_e = cand[:e_idx]
                pre_sl = _last_top_level_slash(pre_e)
                _add_base(pre_e[pre_sl + 1 :] if pre_sl != -1 else pre_e)
    return any(_dynamic_basename_can_match_mqa_mjs(b) for b in cand_bases)


def _has_manifest_write_intent(tokens: list[str]) -> bool:
    """Return True if any token in `tokens` names `manifest` or a manifest write flag (`--generate`/`--write`/`-g`/`-w`)."""
    for tok in tokens:
        tl = tok.lower()
        if (
            tl == "manifest"
            or tl in ("--generate", "--write", "-g", "-w")
            or tl.startswith("--generate=")
            or tl.startswith("--write=")
        ):
            return True
    return False


def forbidden_mqa_cli_reason(
    cmd: str,
    project_root: Path,
    initial_cwd: Path | None = None,
    _cwd_dirty: bool = False,
    _depth: int = 0,
) -> str | None:
    """Detect untrusted mqa.mjs paths (tracking cd/pushd/popd/subshells/braces/wrappers/eval/pipes/xargs/proc-sub/heredocs) or mid-run manifest writes."""
    cmd, heredoc_entries = _strip_shell_comments_and_extract_heredocs(cmd)
    cmd = _decode_ansi_c_quotes(cmd)
    cmd_stdin_consumer: bool | None = None

    def has_stdin_consumer() -> bool:
        nonlocal cmd_stdin_consumer
        if cmd_stdin_consumer is None:
            cmd_stdin_consumer = _cmd_has_stdin_exec_consumer(cmd)
        return cmd_stdin_consumer

    if _depth < _MAX_SHELL_RECURSION_DEPTH:
        cmd_sink = bool(heredoc_entries) and _cmd_has_heredoc_exec_sink(cmd)
        for host_line, body, is_quoted in heredoc_entries:
            if not body.strip():
                continue
            if (
                cmd_sink
                or _heredoc_host_executes_stdin(host_line)
                or (_seg_ends_with_compound_closer(host_line) and has_stdin_consumer())
            ):
                nested = forbidden_mqa_cli_reason(
                    body, project_root, initial_cwd=None, _cwd_dirty=True, _depth=_depth + 1
                )
                if nested:
                    return nested
            elif not is_quoted:
                for sub_cmd in _extract_heredoc_cmd_substs(body):
                    nested = forbidden_mqa_cli_reason(
                        sub_cmd, project_root, initial_cwd=None, _cwd_dirty=True, _depth=_depth + 1
                    )
                    if nested:
                        return nested
        for rebuilt in _substitute_cmd_substs_in_template(cmd):
            nested = forbidden_mqa_cli_reason(
                rebuilt, project_root, initial_cwd=None, _cwd_dirty=True, _depth=_depth + 1
            )
            if nested:
                return nested
        for inner in _extract_subshell_inners(cmd):
            nested = forbidden_mqa_cli_reason(
                inner, project_root, initial_cwd=None, _cwd_dirty=True, _depth=_depth + 1
            )
            if nested:
                return nested

        for _, sink_tokens, sink_idx, ps_payloads in _extract_proc_sub_exec_entries(cmd, _depth=_depth):
            sink_exe = _normalize_exe_name(sink_tokens[sink_idx])
            if _is_proc_sub_shell_exe(sink_exe) or _is_dynamic_or_glob_token(sink_tokens[sink_idx]):
                for payload in ps_payloads:
                    nested = forbidden_mqa_cli_reason(
                        payload, project_root, initial_cwd=None, _cwd_dirty=True, _depth=_depth + 1
                    )
                    if nested:
                        return nested
            elif sink_exe in ("xargs", "xargs.exe"):
                raw_target, replace_str = _parse_xargs_target(sink_tokens, sink_idx)
                target_tokens = _strip_proc_sub_redirs(raw_target)
                if not target_tokens:
                    continue
                for syn_cmd in _build_xargs_synthetic_cmds(target_tokens, replace_str, ps_payloads):
                    nested = forbidden_mqa_cli_reason(
                        syn_cmd, project_root, initial_cwd=None, _cwd_dirty=True, _depth=_depth + 1
                    )
                    if nested:
                        return nested

        for pipeline in _extract_pipelines(cmd):
            for stage_idx in range(1, len(pipeline)):
                upstream_stages = pipeline[:stage_idx]
                for st_tokens, st_idx in _stage_unwrapped_commands(pipeline[stage_idx]):
                    st_exe = _normalize_exe_name(st_tokens[st_idx])
                    if _is_shell_exe(st_exe) or _is_dynamic_or_glob_token(st_tokens[st_idx]):
                        for up_seg in upstream_stages:
                            for payload in _extract_upstream_pipe_payloads(up_seg):
                                nested = forbidden_mqa_cli_reason(
                                    payload, project_root, initial_cwd=None, _cwd_dirty=True, _depth=_depth + 1
                                )
                                if nested:
                                    return nested
                    elif st_exe in ("xargs", "xargs.exe"):
                        target_tokens, replace_str = _parse_xargs_target(st_tokens, st_idx)
                        if not target_tokens:
                            continue
                        up_payloads = [p for up_seg in upstream_stages for p in _extract_upstream_pipe_payloads(up_seg)]
                        for syn_cmd in _build_xargs_synthetic_cmds(target_tokens, replace_str, up_payloads):
                            nested = forbidden_mqa_cli_reason(
                                syn_cmd, project_root, initial_cwd=None, _cwd_dirty=True, _depth=_depth + 1
                            )
                            if nested:
                                return nested

    proj_real = project_root.resolve()
    tracked_cwd: Path | None = None if _cwd_dirty else (initial_cwd.resolve() if initial_cwd is not None else proj_real)
    cwd_dirty = _cwd_dirty

    for seg, op in _split_shell_segments_with_ops(cmd):
        if _extract_subshell_inners(seg):
            cwd_dirty = True
            tracked_cwd = None

        tokens, idx, seg_wrapper_cwd_dirty, herestrings = _tokenize_and_unwrap_segment_full(seg, unwrap_eval=False)
        if herestrings and _depth < _MAX_SHELL_RECURSION_DEPTH and (
            _is_bare_exec_redir_seg(seg) or (_seg_ends_with_compound_closer(seg) and has_stdin_consumer())
        ):
            for hs_cmd in _expand_inline_cmd_substs(herestrings):
                nested = forbidden_mqa_cli_reason(
                    hs_cmd, project_root, initial_cwd=None, _cwd_dirty=True, _depth=_depth + 1
                )
                if nested:
                    return nested
        if idx >= len(tokens):
            continue

        seg_cwd = None if seg_wrapper_cwd_dirty else tracked_cwd
        seg_cwd_dirty = cwd_dirty or seg_wrapper_cwd_dirty

        exe = _normalize_exe_name(tokens[idx])

        if exe in CWD_CHANGE_CMDS:
            cwd_dirty = True
            if exe == "popd" or op != "&&":
                tracked_cwd = None
            else:
                target = _static_cd_target(tokens, idx)
                if target is None:
                    tracked_cwd = None
                else:
                    try:
                        tp = Path(target)
                        if tp.is_absolute():
                            tracked_cwd = tp.resolve()
                        elif tracked_cwd is not None:
                            tracked_cwd = (tracked_cwd / tp).resolve()
                        else:
                            tracked_cwd = None
                    except Exception:
                        tracked_cwd = None
            continue

        if exe in ("xargs", "xargs.exe") and _depth < _MAX_SHELL_RECURSION_DEPTH:
            target_tokens, replace_str = _parse_xargs_target(tokens, idx)
            if target_tokens:
                xargs_hs = herestrings or _extract_herestrings(tokens)
                for syn_cmd in _build_xargs_synthetic_cmds(target_tokens, replace_str, xargs_hs):
                    nested = forbidden_mqa_cli_reason(
                        syn_cmd, project_root, initial_cwd=None, _cwd_dirty=True, _depth=_depth + 1
                    )
                    if nested:
                        return nested
            if op in ("||", "|", ";", "&", "\n", "\r"):
                cwd_dirty = True
                tracked_cwd = None
            continue

        is_dynamic_or_glob_exe = _is_dynamic_or_glob_token(tokens[idx])
        inline_exe = "sh" if is_dynamic_or_glob_exe else exe
        inline_payloads = (
            _extract_shell_inline_payloads(inline_exe, tokens, idx, raw_seg=seg, herestrings=herestrings)
            if _depth < _MAX_SHELL_RECURSION_DEPTH
            else []
        )
        if is_dynamic_or_glob_exe and _depth < _MAX_SHELL_RECURSION_DEPTH:
            for pos_payload in _extract_dynamic_positional_payloads(tokens, idx):
                if pos_payload not in inline_payloads:
                    inline_payloads.append(pos_payload)
        if inline_payloads:
            for inline_cmd in inline_payloads:
                nested = forbidden_mqa_cli_reason(
                    inline_cmd,
                    project_root,
                    initial_cwd=None if (exe == "eval" or is_dynamic_or_glob_exe) else seg_cwd,
                    _cwd_dirty=True if (exe == "eval" or is_dynamic_or_glob_exe) else seg_cwd_dirty,
                    _depth=_depth + 1,
                )
                if nested:
                    return nested
            if not is_dynamic_or_glob_exe:
                if exe == "eval" or op in ("||", "|", ";", "&", "\n", "\r"):
                    cwd_dirty = True
                    tracked_cwd = None
                continue

        # Never resolve a relative mqa.mjs path against project_root after any cd/pushd/popd/subshell/brace/env -C
        # or when tracked CWD != project_root.
        effective_base = None if (seg_cwd_dirty or seg_cwd != proj_real) else seg_cwd

        if _is_suspicious_dynamic_mqa_token(tokens[idx]):
            return f"Dynamic/globbed mqa.mjs script path is blocked during an active run: {tokens[idx]}"

        if exe == "mqa.mjs":
            resolved = _resolve_script_path(tokens[idx], effective_base)
            if not _is_trusted_mqa_script(resolved):
                return f"Untrusted mqa.mjs script path is blocked during an active run: {tokens[idx]}"
            if _is_manifest_write_subcommand(tokens[idx + 1 :], raw_seg=seg):
                return "Regenerating MANIFEST.sha256 via mqa.mjs manifest --generate/--write is blocked during an active run."
            continue

        if exe not in ("node", "node.exe", "bun", "bun.exe", "deno", "deno.exe") and not is_dynamic_or_glob_exe:
            if op == "||":
                cwd_dirty = True
                tracked_cwd = None
            continue

        # Scan ALL tokens after node/bun/deno so unknown flags/values, param expansions, globs, or
        # dynamic script arguments can NEVER hide an untrusted `mqa.mjs` or `manifest --generate`.
        rest_after_runtime = tokens[idx + 1 :]
        manifest_write_present = _has_manifest_write_intent(rest_after_runtime)
        for k in range(idx + 1, len(tokens)):
            tok_k = tokens[k]
            if _is_suspicious_dynamic_mqa_token(tok_k):
                return f"Dynamic/globbed mqa.mjs script path is blocked during an active run: {tok_k}"
            mqa_path = _extract_mqa_candidate_path(tok_k)
            if mqa_path is not None:
                resolved = _resolve_script_path(mqa_path, effective_base)
                if not _is_trusted_mqa_script(resolved):
                    return f"Untrusted mqa.mjs script path is blocked during an active run: {mqa_path}"
                if _is_manifest_write_subcommand(tokens[k + 1 :], raw_seg=seg) or (
                    any(t.lower() == "manifest" for t in tokens[k + 1 :])
                    and _is_manifest_write_subcommand(tokens[idx + 1 : k] + tokens[k + 1 :], raw_seg=seg)
                ):
                    return "Regenerating MANIFEST.sha256 via mqa.mjs manifest --generate/--write is blocked during an active run."
                continue
            if (
                manifest_write_present
                and not tok_k.startswith("-")
                and _is_dynamic_or_glob_token(tok_k)
                and _is_manifest_write_subcommand(tokens[k + 1 :], raw_seg=seg)
            ):
                return f"Dynamic script path paired with manifest write is blocked during an active run: {tok_k}"

    return None


def is_clean_mqa_cli_invocation(cmd: str, project_root: Path, initial_cwd: Path | None = None) -> bool:
    """Return True ONLY when `cmd` is a single unchained, non-redirected `node <trusted-mqa.mjs> ...` call
    and never `manifest --generate` or `manifest --write`."""
    if SHELL_META_RE.search(cmd):
        return False
    if len(split_shell_segments(cmd)) != 1 or _extract_subshell_inners(cmd):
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
    script_arg = tokens[idx + 1]
    base_cwd = initial_cwd.resolve() if initial_cwd is not None else project_root.resolve()
    resolved = _resolve_script_path(script_arg, base_cwd)
    if not _is_trusted_mqa_script(resolved):
        return False
    if _is_manifest_write_subcommand(tokens[idx + 2 :], raw_seg=cmd):
        return False
    return True


_EXOTIC_ZSH_REDIR_OPS = (
    "&>>|", "&>>!",
    ">>&|", ">>&!", ">>&",
    "&>|", "&>!",
    ">>|" , ">>!",
    ">&|", ">&!",
    ">!",
)
_ANSI_C_OBFUSCATION_ESC_RE = re.compile(r"\\(?:[0-7]|x[0-9a-fA-F]|u[0-9a-fA-F]|U[0-9a-fA-F]|c.)")
_EXOTIC_CMD_NAME_DYN_RE = re.compile(r"\$\(|`|\$\{[^}]*[:\-=+?#%/]|[*?\[{]|[@+!?*]\(|\(#")


def _raw_words_with_expansion_flags(seg: str) -> list[tuple[str, bool, bool]]:
    """Split a single shell segment into `(unquoted_word, has_cmd_subst, has_param_brace)`
    where expansion flags are ONLY set when `$(...)` / backticks / `${...}` occur outside `'...'`."""
    out: list[tuple[str, bool, bool]] = []
    buf: list[str] = []
    in_word = False
    has_cmd = False
    has_pbrace = False
    in_s = False
    in_ansi_s = False
    in_d = False
    i = 0
    n = len(seg)

    def flush() -> None:
        nonlocal buf, in_word, has_cmd, has_pbrace
        if in_word:
            out.append(("".join(buf), has_cmd, has_pbrace))
            buf = []
            in_word = False
            has_cmd = False
            has_pbrace = False

    while i < n:
        ch = seg[i]
        if in_s:
            if in_ansi_s and ch == "\\" and i + 1 < n:
                buf.append(seg[i : i + 2])
                i += 2
                continue
            if ch == "'":
                in_s = False
                in_ansi_s = False
            else:
                buf.append(ch)
            i += 1
            continue
        if in_d:
            if ch == "\\" and i + 1 < n:
                nxt = seg[i + 1]
                if nxt in ('"', "\\", "$", "`", "\n"):
                    if nxt != "\n":
                        buf.append(nxt)
                else:
                    buf.append("\\")
                    buf.append(nxt)
                i += 2
                continue
            if ch == "$" and i + 1 < n and seg[i + 1] == "(":
                has_cmd = True
                _, j = _scan_balanced_group(seg, i + 2, "(", ")")
                buf.append(seg[i:j])
                i = j
                continue
            if ch == "$" and i + 1 < n and seg[i + 1] == "{":
                has_pbrace = True
                j = _scan_param_expansion(seg, i + 2, in_double=True)
                inner_p = seg[i + 2 : j - 1] if j > i + 2 else ""
                if "$(" in inner_p or "`" in inner_p:
                    has_cmd = True
                buf.append(seg[i:j])
                i = j
                continue
            if ch == "`":
                has_cmd = True
                j = _scan_backtick(seg, i + 1)
                buf.append(seg[i:j])
                i = j
                continue
            if ch == '"':
                in_d = False
            else:
                buf.append(ch)
            i += 1
            continue
        if ch.isspace():
            flush()
            i += 1
            continue
        if ch == "#" and not in_word:
            break
        if ch == "\\" and i + 1 < n:
            if seg[i + 1] != "\n":
                in_word = True
                buf.append(seg[i + 1])
            i += 2
            continue
        if ch == "$" and i + 1 < n and seg[i + 1] == "'":
            in_word = True
            in_s = True
            in_ansi_s = True
            i += 2
            continue
        if ch == "'":
            in_word = True
            in_s = True
            in_ansi_s = False
            i += 1
            continue
        if ch == '"':
            in_word = True
            in_d = True
            i += 1
            continue
        if ch == "$" and i + 1 < n and seg[i + 1] == "(":
            in_word = True
            has_cmd = True
            _, j = _scan_balanced_group(seg, i + 2, "(", ")")
            buf.append(seg[i:j])
            i = j
            continue
        if ch == "$" and i + 1 < n and seg[i + 1] == "{":
            in_word = True
            has_pbrace = True
            j = _scan_param_expansion(seg, i + 2, in_double=False)
            inner_p = seg[i + 2 : j - 1] if j > i + 2 else ""
            if "$(" in inner_p or "`" in inner_p:
                has_cmd = True
            buf.append(seg[i:j])
            i = j
            continue
        if ch == "`":
            in_word = True
            has_cmd = True
            j = _scan_backtick(seg, i + 1)
            buf.append(seg[i:j])
            i = j
            continue
        in_word = True
        buf.append(ch)
        i += 1
    flush()
    return out


def _scan_raw_exotic_syntax(raw_cmd: str) -> str | None:
    """Linear fail-closed lexical scan for exotic/obfuscatory shell syntax outside quotes:
    octal/hex `$'...'`, Zsh-only clobber/append-both redirections (`>>&`, `&>|`, `>!`, etc.),
    Zsh `extendedglob` flags `(#...)`, Zsh code-eval qualifiers `(e:...:)`/`(+...)`, and
    malformed non-alpha POSIX bracket classes `[[:":]]` inside `[[ ... ]]`."""
    in_s = False
    in_d = False
    i = 0
    n = len(raw_cmd)
    while i < n:
        ch = raw_cmd[i]
        if in_s:
            if ch == "'":
                in_s = False
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if in_d:
            if ch == "$" and i + 1 < n and raw_cmd[i + 1] == "(":
                inner, j = _scan_balanced_group(raw_cmd, i + 2, "(", ")")
                sub_err = _scan_raw_exotic_syntax(inner)
                if sub_err:
                    return sub_err
                i = j
                continue
            if ch == "$" and i + 1 < n and raw_cmd[i + 1] == "{":
                j = _scan_param_expansion(raw_cmd, i + 2, in_double=True)
                i = j
                continue
            if ch == "`":
                j = _scan_backtick(raw_cmd, i + 1)
                inner = _unescape_backtick_inner(raw_cmd[i + 1 : j - 1] if j > i + 1 else "")
                sub_err = _scan_raw_exotic_syntax(inner)
                if sub_err:
                    return sub_err
                i = j
                continue
            if ch == '"':
                in_d = False
            i += 1
            continue
        # Outside quotes
        if ch == "#" and _is_shell_comment_hash(raw_cmd, i, 0):
            nl = raw_cmd.find("\n", i + 1)
            i = n if nl == -1 else nl + 1
            continue
        if ch == "$" and i + 1 < n and raw_cmd[i + 1] == "'":
            j = i + 2
            while j < n and raw_cmd[j] != "'":
                if raw_cmd[j] == "\\" and j + 1 < n:
                    j += 2
                    continue
                j += 1
            body = raw_cmd[i + 2 : j]
            if _ANSI_C_OBFUSCATION_ESC_RE.search(body):
                return (
                    "Hex/octal/control ANSI-C escape obfuscation ($'...') is blocked during an active Error Checker run."
                )
            i = j + 1 if j < n else n
            continue
        if ch == "'":
            in_s = True
            i += 1
            continue
        if ch == '"':
            in_d = True
            i += 1
            continue
        if ch == "$" and i + 1 < n and raw_cmd[i + 1] == "(":
            inner, j = _scan_balanced_group(raw_cmd, i + 2, "(", ")")
            sub_err = _scan_raw_exotic_syntax(inner)
            if sub_err:
                return sub_err
            i = j
            continue
        if ch == "$" and i + 1 < n and raw_cmd[i + 1] == "{":
            j = _scan_param_expansion(raw_cmd, i + 2, in_double=False)
            i = j
            continue
        if ch == "`":
            j = _scan_backtick(raw_cmd, i + 1)
            inner = _unescape_backtick_inner(raw_cmd[i + 1 : j - 1] if j > i + 1 else "")
            sub_err = _scan_raw_exotic_syntax(inner)
            if sub_err:
                return sub_err
            i = j
            continue
        if ch == "[" and i + 1 < n and raw_cmd[i + 1] == "[" and (i == 0 or raw_cmd[i - 1] in " \t\n\r;|&(){}!"):
            end_db = _scan_double_bracket(raw_cmd, i + 2)
            inner_db = raw_cmd[i + 2 : end_db - 2 if end_db >= i + 4 and raw_cmd[end_db - 2 : end_db] == "]]" else end_db]
            # Reject malformed non-alpha `[[:...:]]` or quoted `[=...=]`/`[....]` inside `[[ ... ]]`.
            if re.search(r"\[\[:[^A-Za-z\]]", inner_db) or re.search(r"\[\[[=.][^\]\s]*['\"`$]", inner_db):
                return "Malformed/quoted POSIX bracket class inside [[ ... ]] is blocked during an active Error Checker run."
            i = end_db
            continue
        if ch == "(" and i + 1 < n and raw_cmd[i + 1] == "#":
            if not _is_shell_comment_hash(raw_cmd, i + 1, 0):
                return "Zsh extendedglob flag/qualifier (#...) is blocked during an active Error Checker run."
        if ch == "(" and i > 0 and raw_cmd[i - 1] not in " \t\n\r;|&(){}":
            inner_g, j_g = _scan_glob_paren_group(raw_cmd, i)
            if inner_g is not None:
                if re.match(r"^(?:[^)]*[,.:0-9A-Za-z_-])?[oO]?e:", inner_g) or inner_g.startswith("+"):
                    return "Zsh code-evaluating glob qualifier (e:...:)/(+...) is blocked during an active Error Checker run."
        if ch in (">", "&"):
            for op in _EXOTIC_ZSH_REDIR_OPS:
                if raw_cmd.startswith(op, i):
                    if op.startswith("&") and i > 0 and raw_cmd[i - 1] == "&":
                        continue
                    return (
                        f"Exotic Zsh redirection operator ({op}) is blocked during an active Error Checker run; "
                        "use standard POSIX redirection (>, >>, 2>&1)."
                    )
        i += 1
    return None


def forbidden_exotic_shell_reason(raw_cmd: str, *, _depth: int = 0) -> str | None:
    """Architectural fail-closed guard for exotic/obfuscatory shell constructs during an active
    Error Checker run. Instead of attempting unbounded emulation of every POSIX/Bash/Zsh edge case,
    blocks constructs with zero legitimate QA use (`eval`, `repeat`, `coproc`, piping/heredoc/proc-sub
    into shell interpreters, dynamic `sh -c "$(...)"` / `${...}`, obfuscated command names,
    `setopt extendedglob` / `shopt -s extglob`, Zsh clobber redirections/qualifiers, hex/octal `$'...'`,
    and command-substitution / executable `data:` arguments to JS runners)."""
    if not raw_cmd or not raw_cmd.strip() or _depth >= _MAX_SHELL_RECURSION_DEPTH:
        return None

    lex_err = _scan_raw_exotic_syntax(raw_cmd)
    if lex_err:
        return lex_err

    cleaned, heredoc_entries = _strip_shell_comments_and_extract_heredocs(raw_cmd)

    # 1. Fail closed on feeding heredocs directly into a shell interpreter (`sh <<EOF`, `bash <<EOF`).
    for host_line, body, _ in heredoc_entries:
        if not body.strip():
            continue
        htoks, hidx, _, _ = _tokenize_and_unwrap_segment_full(host_line, unwrap_eval=False)
        if hidx < len(htoks):
            hexe = _normalize_exe_name(htoks[hidx])
            if _is_shell_exe(hexe) or hexe in ("eval", "source", "."):
                return f"Feeding a heredoc into shell interpreter '{hexe}' is blocked during an active Error Checker run."
        if _seg_ends_with_compound_closer(host_line) and _cmd_has_stdin_exec_consumer(cleaned):
            return "Feeding a heredoc into a compound shell consumer is blocked during an active Error Checker run."

    # 2. Fail closed on piping into a shell interpreter (`... | sh`, `... | bash`, `... | zsh`).
    for pipeline in _extract_pipelines(cleaned):
        for stage_idx in range(1, len(pipeline)):
            for st_tokens, st_idx in _stage_unwrapped_commands(pipeline[stage_idx]):
                st_tok = st_tokens[st_idx]
                st_exe = _normalize_exe_name(st_tok)
                if _is_shell_exe(st_exe) or st_exe in ("eval", "source", "."):
                    return f"Piping into shell interpreter '{st_exe}' is blocked during an active Error Checker run."
                if _EXOTIC_CMD_NAME_DYN_RE.search(st_tok) and st_tok not in ("[", "[[", "]", "]]"):
                    return "Piping into a dynamic/globbed command is blocked during an active Error Checker run."

    # 3. Fail closed on process substitutions feeding a shell (`sh <(...)`, `source <(...)`, `> >(sh)`).
    for _, sink_tokens, sink_idx, _ in _extract_proc_sub_exec_entries(cleaned):
        sink_exe = _normalize_exe_name(sink_tokens[sink_idx])
        if _is_proc_sub_shell_exe(sink_exe) or sink_exe == "eval":
            return f"Feeding a process substitution into '{sink_exe}' is blocked during an active Error Checker run."

    # 4. Inspect all segments (top-level, flat, and subshells) for `eval`, `repeat`, `coproc`,
    #    `extendedglob`/`extglob`, shell herestrings, dynamic `sh -c`, obfuscated executables, and
    #    dynamic/exotic JS runner arguments.
    cand_segs: list[str] = []
    seen_segs: set[str] = set()
    for seg_list in (split_shell_segments(cleaned), _split_top_level_segments(cleaned)):
        for s in seg_list:
            st = s.strip()
            if st and st not in seen_segs:
                seen_segs.add(st)
                cand_segs.append(st)
    for sub in _extract_subshell_inners(cleaned):
        sub_err = forbidden_exotic_shell_reason(sub, _depth=_depth + 1)
        if sub_err:
            return sub_err

    for seg in cand_segs:
        # Check raw prefix keywords before wrapper unwrapping strips them (`repeat`, `coproc`).
        raw_words = _raw_words_with_expansion_flags(seg)
        if raw_words:
            first_w = raw_words[0][0]
            if first_w in ("repeat", "coproc"):
                return f"Exotic shell construct '{first_w}' is blocked during an active Error Checker run."
            # Also catch `time -p repeat ...` or `if ...; then repeat ...`
            for rw, _, _ in raw_words:
                if rw in ("if", "then", "else", "elif", "do", "time", "!", "{", "("):
                    continue
                if rw in ("repeat", "coproc"):
                    return f"Exotic shell construct '{rw}' is blocked during an active Error Checker run."
                break

        tokens, idx, _, herestrings = _tokenize_and_unwrap_segment_full(seg, unwrap_eval=False)
        if idx >= len(tokens):
            continue
        exe_tok = tokens[idx]
        exe = _normalize_exe_name(exe_tok)
        rest = tokens[idx + 1 :]

        if exe == "eval":
            return "Dynamic shell execution via 'eval' is blocked during an active Error Checker run."
        if exe in ("repeat", "coproc"):
            return f"Exotic shell construct '{exe}' is blocked during an active Error Checker run."
        if exe == "setopt":
            for arg in rest:
                norm_opt = arg.lower().replace("_", "")
                if norm_opt in ("extendedglob", "globdots", "kshglob", "shwordsplit"):
                    return f"Enabling exotic Zsh option '{arg}' via setopt is blocked during an active Error Checker run."
        if exe == "shopt" and "-s" in rest:
            for arg in rest:
                if arg.lower() == "extglob":
                    return "Enabling Bash 'extglob' via shopt is blocked during an active Error Checker run."
        if _is_shell_exe(exe):
            if herestrings:
                return f"Feeding a herestring into shell interpreter '{exe}' is blocked during an active Error Checker run."
            for j, arg in enumerate(rest):
                if arg in ("-o", "-O") and j + 1 < len(rest):
                    opt_norm = rest[j + 1].lower().replace("_", "")
                    if opt_norm in ("extendedglob", "extglob"):
                        return f"Invoking '{exe}' with '{arg} {rest[j + 1]}' is blocked during an active Error Checker run."
            # Check raw `-c` argument for outer command/parameter-brace expansion (`sh -c "$(...)"`, `sh -c "...${...}..."`).
            for wi, (rw, w_has_cmd, w_has_pbrace) in enumerate(raw_words):
                if re.match(r"^-[A-Za-z]*c$", rw) and wi + 1 < len(raw_words):
                    c_text, c_has_cmd, c_has_pbrace = raw_words[wi + 1]
                    if c_has_cmd or c_has_pbrace:
                        return (
                            f"Dynamic command/parameter expansion inside '{exe} -c' is blocked during an active Error Checker run; "
                            "run commands directly instead."
                        )
                    # Static `-c` script (e.g. `bash -c 'npm test'`): still enforce exotic policy recursively!
                    nested_err = forbidden_exotic_shell_reason(c_text, _depth=_depth + 1)
                    if nested_err:
                        return nested_err
                    break

        # Block obfuscated/dynamic/globbed command names (e.g. `$(printf 'git ')commit`, `${1:-git}`, `[a-z]it`).
        if (
            exe_tok not in ("[", "[[", "]", "]]")
            and not (exe_tok.endswith("/[") and not any(ch in exe_tok[:-1] for ch in ("$", "`", "{", "}", "*", "?", "[")))
            and _EXOTIC_CMD_NAME_DYN_RE.search(exe_tok)
        ):
            return f"Dynamic or globbed command name ({exe_tok}) is blocked during an active Error Checker run."

        # Block command-substitution script paths & executable JS `data:` loaders on JS runners (`node`/`bun`/`deno`).
        if exe in ("node", "node.exe", "bun", "bun.exe", "deno", "deno.exe"):
            skip_eval_arg = False
            for wi, (rw, w_has_cmd, _) in enumerate(raw_words):
                if wi == 0 or _ENV_ASSIGN_RE.match(rw):
                    continue
                if skip_eval_arg:
                    skip_eval_arg = False
                    continue
                if rw in ("-e", "--eval", "-p", "--print"):
                    skip_eval_arg = True
                    continue
                if rw.startswith(("-e=", "--eval=", "-p=", "--print=")):
                    continue
                if w_has_cmd:
                    return (
                        f"Command-substitution argument to '{exe}' is blocked during an active Error Checker run; "
                        "pass explicit script paths instead."
                    )
                val_part = rw.split("=", 1)[1].strip() if (rw.startswith("-") and "=" in rw) else rw
                if val_part.lower().startswith("data:") and _is_suspicious_data_url_for_js_runner(val_part):
                    return f"Executable JavaScript data: URL argument to '{exe}' is blocked during an active Error Checker run."

    return None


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
        ".qa/master-qa-loop/specs",
        ".qa/master-qa-loop/specs/",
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
        raw_cmd = str(args.get("CommandLine") or args.get("command") or "")
        cleaned_cmd, _ = _strip_shell_comments_and_extract_heredocs(raw_cmd)
        cmd = _decode_ansi_c_quotes(cleaned_cmd)
        raw_cwd = str(payload.get("cwd") or "").strip()
        initial_cwd = Path(raw_cwd).resolve() if raw_cwd else project_root.resolve()
        mqa_violation = forbidden_mqa_cli_reason(raw_cmd, project_root, initial_cwd=initial_cwd)
        exotic_violation = forbidden_exotic_shell_reason(raw_cmd)
        if contains_forbidden_git_mutation(raw_cmd):
            violation = (
                "Autonomous Error Checker runs must never run git commit/tag/rebase/cherry-pick or disable commit signing; "
                "export .patch files for owner review instead."
            )
        elif mqa_violation:
            violation = mqa_violation
        elif exotic_violation:
            violation = exotic_violation
        elif not is_clean_mqa_cli_invocation(cmd, project_root, initial_cwd=initial_cwd) and (
            SHELL_WRITE_HINTS_RE.search(cmd)
            or SHELL_WRITE_HINTS_RE.search(raw_cmd)
            or _has_pipe_to_interpreter_or_shell(cmd)
        ):
            cmd_lower = cmd.replace("\\", "/").lower()
            raw_lower = raw_cmd.replace("\\", "/").lower()
            for locked in shell_locked_tokens(marker):
                if locked in cmd_lower or locked in raw_lower:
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
