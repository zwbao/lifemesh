"""Research runners (docs/02 §3): PharmCAT / OpenCRAVAT / PGS, Bayesian N-of-1, power
analysis, cross-modal association and the static audit every generated script
passes before it may run in the sandbox. JSON in, JSON out — no file paths
except the optional PGS Catalog scoring file inside the data directory."""
from __future__ import annotations

import ast
import re
from typing import Any

from .research_pgx import run_opencravat, run_pharmcat, run_pgs
from .rpc_server import InvalidParams, method

# Modules a sandboxed script may never touch: network, processes, dynamic code, the wider filesystem.
FORBIDDEN_MODULES: dict[str, str] = {
    "socket": "network", "ssl": "network", "select": "network", "selectors": "network", "asyncore": "network",
    "urllib": "network", "http": "network", "ftplib": "network", "smtplib": "network", "imaplib": "network", "poplib": "network",
    "telnetlib": "network", "xmlrpc": "network", "webbrowser": "network", "requests": "network", "httpx": "network", "aiohttp": "network",
    "websocket": "network", "paramiko": "network", "paho": "network", "dns": "network",
    "subprocess": "process", "ctypes": "process", "cffi": "process", "pty": "process", "tty": "process", "resource": "process",
    "importlib": "dynamic-code", "runpy": "dynamic-code", "code": "dynamic-code", "codeop": "dynamic-code",
    "pickle": "dynamic-code", "marshal": "dynamic-code", "shelve": "dynamic-code",
}
FORBIDDEN_CALLS: dict[str, str] = {
    "eval": "dynamic-code", "exec": "dynamic-code", "compile": "dynamic-code", "__import__": "dynamic-code",
    "system": "process", "popen": "process", "fork": "process", "execv": "process", "execve": "process", "spawn": "process", "kill": "process",
    "rmtree": "filesystem", "rename": "filesystem", "move": "filesystem", "chmod": "filesystem", "symlink": "filesystem",
}
FORBIDDEN_QUALIFIED: dict[tuple[str, str], str] = {
    ("os", "system"): "process", ("os", "popen"): "process", ("os", "remove"): "filesystem", ("os", "unlink"): "filesystem", ("os", "rename"): "filesystem",
    ("os", "rmdir"): "filesystem", ("os", "removedirs"): "filesystem", ("os", "chmod"): "filesystem", ("os", "chown"): "filesystem", ("os", "symlink"): "filesystem",
    ("os", "link"): "filesystem", ("os", "execv"): "process", ("os", "execve"): "process", ("os", "spawnl"): "process", ("os", "spawnv"): "process",
    ("os", "kill"): "process", ("os", "fork"): "process", ("os", "posix_spawn"): "process",
    ("subprocess", "run"): "process", ("subprocess", "call"): "process", ("subprocess", "Popen"): "process", ("subprocess", "check_output"): "process", ("subprocess", "check_call"): "process",
    ("pickle", "load"): "dynamic-code", ("pickle", "loads"): "dynamic-code", ("marshal", "load"): "dynamic-code", ("marshal", "loads"): "dynamic-code", ("shelve", "open"): "dynamic-code",
    ("shutil", "rmtree"): "filesystem", ("shutil", "move"): "filesystem", ("shutil", "copytree"): "filesystem",
    ("builtins", "eval"): "dynamic-code", ("builtins", "exec"): "dynamic-code", ("builtins", "__import__"): "dynamic-code", ("builtins", "compile"): "dynamic-code",
    ("importlib", "import_module"): "dynamic-code", ("importlib", "reload"): "dynamic-code", ("importlib.util", "spec_from_file_location"): "dynamic-code",
    ("ctypes", "CDLL"): "process", ("ctypes", "LoadLibrary"): "process",
    ("sys", "exit"): "process", ("sys", "settrace"): "process",
}
WRITE_MODES = set("wax+")
READ_PATHS = {"input/data.json", "input/sidecar.json"}


# `os.path`-style builders whose result is only as safe as their literal arguments.
PATH_WRAPPERS = {"join", "expanduser", "abspath", "realpath", "normpath", "dirname", "basename", "expandvars"}


def _literal_path(value: ast.AST) -> str | None:
    """The path a call argument names, when it is a literal or a path builder applied to literals
    (`os.path.join("input", "data.json")`, `os.path.expanduser("~/.ssh/id")`, `Path("out/result.json")`)."""
    if isinstance(value, ast.Constant) and isinstance(value.value, str):
        return value.value
    if isinstance(value, ast.Call):
        named = isinstance(value.func, ast.Attribute) and value.func.attr in PATH_WRAPPERS or isinstance(value.func, ast.Name) and value.func.id == "Path"
        if named and value.args:
            parts = [part for part in (_literal_path(a) for a in value.args) if part is not None]
            if len(parts) == len(value.args):
                return None if any(p.startswith("/") for p in parts[1:]) else "/".join(parts)
    return None


def _outside_view(target: str, writing: bool) -> bool:
    norm = re.sub(r"^(\./)+", "", target)
    if writing:
        return not norm.startswith("out/") or any(part in {"", ".", ".."} for part in norm.split("/"))
    return norm not in READ_PATHS


def audit_python(code: str) -> dict[str, Any]:
    """Static audit (sandbox safety): no network, no processes, no dynamic code, literal paths inside the run view."""
    if not code or len(code.encode("utf-8")) > 128 * 1024:
        return {"ok": False, "violations": [{"rule": "invalid_script_size", "line": 1, "col": 1, "snippet": "", "severity": "error"}], "imports": []}
    violations: list[dict[str, Any]] = []
    imports: set[str] = set()
    try:
        tree = ast.parse(code)
    except (ValueError, RecursionError):
        return {"ok": False, "violations": [{"rule": "syntax_error", "line": 1, "col": 1, "snippet": "", "severity": "error"}], "imports": []}
    except SyntaxError as exc:
        return {"ok": False, "violations": [{"rule": "syntax_error", "line": exc.lineno or 1, "col": exc.offset or 1, "snippet": str(exc.msg)[:160], "severity": "error"}], "imports": []}

    lines = code.splitlines()

    def flag(node: ast.AST, rule: str, severity: str) -> None:
        snippet = lines[node.lineno - 1].strip()
        violations.append({"rule": rule, "line": getattr(node, "lineno", 1), "col": getattr(node, "col_offset", 1) + 1, "snippet": snippet[:160], "severity": severity})

    for node in ast.walk(tree):
        if len(violations) >= 64:
            break
        if isinstance(node, ast.Import):
            for alias in node.names:
                root = alias.name.split(".")[0]
                imports.add(alias.name)
                if root in FORBIDDEN_MODULES:
                    flag(node, f"forbidden:{FORBIDDEN_MODULES[root]}", "error")
        elif isinstance(node, ast.ImportFrom):
            root = (node.module or "").split(".")[0]
            if node.module:
                imports.add(node.module)
            if root in FORBIDDEN_MODULES:
                flag(node, f"forbidden:{FORBIDDEN_MODULES[root]}", "error")
            elif node.level > 0:
                flag(node, "relative_import", "error")
        elif isinstance(node, ast.Call):
            func = node.func
            if isinstance(func, ast.Name):
                if func.id in FORBIDDEN_CALLS:
                    flag(node, f"forbidden:{FORBIDDEN_CALLS[func.id]}", "error")
                elif func.id == "open":
                    args = {kw.arg: kw.value for kw in node.keywords}
                    mode_arg = node.args[1] if len(node.args) > 1 else args.get("mode", ast.Constant("r"))
                    if not isinstance(mode_arg, ast.Constant) or not isinstance(mode_arg.value, str):
                        flag(node, "dynamic_mode", "error")
                        continue
                    writing = any(c in WRITE_MODES for c in mode_arg.value)
                    target = _literal_path(node.args[0] if node.args else args.get("file"))
                    if target is None:
                        flag(node, "dynamic_path", "error")
                    elif _outside_view(target, writing):
                        flag(node, "write_outside_out_dir" if writing else "read_outside_view", "error")
            elif isinstance(func, ast.Attribute):
                owner = func.value.id if isinstance(func.value, ast.Name) else ""
                rule = FORBIDDEN_QUALIFIED.get((owner, func.attr))
                if rule:
                    flag(node, f"forbidden:{rule}", "error")
                elif func.attr in ("expanduser", "expandvars") or (owner == "Path" and func.attr == "home"):
                    flag(node, "forbidden:path_escape", "error")
                elif func.attr in ("write_text", "write_bytes", "mkdir", "touch", "read_text", "read_bytes", "open"):
                    writing = func.attr in ("write_text", "write_bytes", "mkdir", "touch")
                    target = _literal_path(func.value)
                    if target is None or func.attr == "open":
                        flag(node, "dynamic_write_path" if writing else "dynamic_path", "error")
                    elif _outside_view(target, writing):
                        flag(node, "write_outside_out_dir" if writing else "read_outside_view", "error")
    errors = [v for v in violations if v["severity"] == "error"]
    return {"ok": not errors, "violations": violations, "imports": sorted(imports)}


@method("research.audit_script")
def audit_script(p: dict[str, Any]) -> dict[str, Any]:
    language = str(p.get("language") or "python").lower()
    if language != "python":
        raise InvalidParams("only python scripts can be audited and executed in the sandbox")
    return audit_python(str(p.get("code") or ""))


@method("research.run_pharmcat")
def _run_pharmcat(p: dict[str, Any]) -> dict[str, Any]:
    try:
        return run_pharmcat(p)
    except ValueError as exc:
        raise InvalidParams(str(exc)) from exc


@method("research.run_opencravat")
def _run_opencravat(p: dict[str, Any]) -> dict[str, Any]:
    try:
        return run_opencravat(p)
    except ValueError as exc:
        raise InvalidParams(str(exc)) from exc


@method("research.run_pgs")
def _run_pgs(p: dict[str, Any]) -> dict[str, Any]:
    try:
        return run_pgs(p)
    except (ValueError, OSError) as exc:
        raise InvalidParams(str(exc)) from exc


@method("research.fit_bayesian_nof1")
def _fit_bayesian_nof1(p: dict[str, Any]) -> dict[str, Any]:
    from .research_stats import fit_bayesian_nof1

    return fit_bayesian_nof1(p)


@method("research.power_analysis")
def _power_analysis(p: dict[str, Any]) -> dict[str, Any]:
    from .research_stats import power_analysis

    try:
        return power_analysis(p)
    except (KeyError, ValueError) as exc:
        raise InvalidParams(f"power analysis needs positive baseline_sd and mcid: {exc}") from exc


@method("research.paired_ranks")
def _paired_ranks(p: dict[str, Any]) -> dict[str, Any]:
    from .research_stats import paired_ranks

    try:
        return paired_ranks(p)
    except (TypeError, ValueError, KeyError) as exc:
        raise InvalidParams("invalid paired observations") from exc


@method("research.cross_modal_association")
def _cross_modal_association(p: dict[str, Any]) -> dict[str, Any]:
    from .research_stats import cross_modal_association

    try:
        return cross_modal_association(p)
    except (ValueError, KeyError) as exc:
        raise InvalidParams(str(exc)) from exc
