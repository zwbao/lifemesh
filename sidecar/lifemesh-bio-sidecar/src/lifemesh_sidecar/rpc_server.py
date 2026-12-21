"""JSON-RPC 2.0 over NDJSON on a 0600 Unix domain socket (docs/05 §3).

One request per line, one response per line. Every file-consuming method takes
a loopback range-proxy URL plus a one-time bearer token instead of file bytes;
the sidecar streams exactly the ranges it needs and never writes plaintext to
disk. Long operations emit ``progress`` notifications tied to the request id.
"""
from __future__ import annotations

import argparse
import importlib
import importlib.util
import json
import math
import logging
import os
import socket
import socketserver
import sys
import threading
import traceback
from typing import Any, Callable

VERSION = "1.0.0"
LOG = logging.getLogger("lifemesh.sidecar")

RPC_PARSE_ERROR = -32700
RPC_INVALID_REQUEST = -32600
RPC_METHOD_NOT_FOUND = -32601
RPC_INVALID_PARAMS = -32602
RPC_INTERNAL_ERROR = -32603

METHODS: dict[str, Callable[..., Any]] = {}
SCHEMAS: dict[str, dict[str, Any]] = {}
CURRENT_PROGRESS: threading.local = threading.local()


class InvalidParams(Exception):
    """Raised by handlers for malformed parameters (JSON-RPC -32602)."""


class Unavailable(RuntimeError):
    """Raised when an optional engine is not installed; reported as a structured error."""


def method(name: str, *, schema: dict[str, Any] | None = None) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    def decorate(fn: Callable[..., Any]) -> Callable[..., Any]:
        METHODS[name] = fn
        if schema:
            SCHEMAS[name] = schema
        return fn

    return decorate


def validate_params(name: str, params: dict[str, Any]) -> None:
    schema = SCHEMAS.get(name)
    if not schema:
        return
    try:
        import jsonschema
    except ImportError:  # pragma: no cover
        return
    errors = sorted(jsonschema.Draft202012Validator(schema).iter_errors(params), key=str)
    if errors:
        raise InvalidParams("; ".join(f"{'/'.join(map(str, e.absolute_path)) or '<root>'}: {e.message}" for e in errors[:5]))


def emit_progress(progress: float, message: str = "") -> None:
    """Report progress for the request currently being served (if the client is listening)."""
    sender = getattr(CURRENT_PROGRESS, "send", None)
    if sender:
        try:
            sender({"jsonrpc": "2.0", "method": "progress", "params": {"id": CURRENT_PROGRESS.id, "progress": round(max(0.0, min(1.0, progress)), 4), "message": message}})
        except Exception:  # pragma: no cover - progress is best effort
            pass


def _capabilities() -> dict[str, Any]:
    def has(mod: str) -> bool:
        try:
            # Inventory is an availability hint, not a warm-up request. Some
            # optional numerical/NLP libraries take minutes on a cold machine.
            return importlib.util.find_spec(mod) is not None
        except Exception:
            return False

    def tool(name: str) -> bool:
        from shutil import which

        return which(name) is not None

    tools: dict[str, Any] = {"bcftools": tool("bcftools"), "samtools": tool("samtools"), "java": tool("java")}
    jar = os.environ.get("LIFEMESH_PHARMCAT_JAR")
    if jar and os.path.exists(jar):
        tools["pharmcatJar"] = jar
    return {
        "python": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
        "version": VERSION,
        "engines": {
            "pdfplumber": has("pdfplumber"),
            "docling": has("docling"),
            "paddleocr": has("paddleocr"),
            "presidio": has("presidio_analyzer"),
            "presidioZhModel": has("presidio_analyzer") and _zh_model_available(),
            "presidioEnModel": has("spacy") and (_spacy_model_available("en_core_web_lg") or _spacy_model_available("en_core_web_sm")),
            "pysam": has("pysam"),
            "tiledb": has("tiledb"),
            "tiledbvcf": has("tiledbvcf"),
            "pymc": has("pymc"),
            "opendp": has("opendp"),
            "anndata": has("anndata"),
            "pyopenms": has("pyopenms"),
            "scikitBio": has("skbio"),
            "openCravat": has("open_cravat"),
            "polarsBio": has("polars_bio"),
            "pyhanko": has("pyhanko"),
            "liftover": has("pyliftover"),
        },
        "tools": tools,
    }


def _spacy_model_available(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except Exception:
        return False


def _zh_model_available() -> bool:
    return bool(os.environ.get("LIFEMESH_PRESIDIO_ZH_MODEL")) and os.path.isdir(os.environ["LIFEMESH_PRESIDIO_ZH_MODEL"])


def register_modules() -> None:
    """Import every handler module so their @method decorators run. Import errors degrade, never crash."""
    for mod in ("omics_engine", "provenance", "ocr", "pii", "research", "dp", "documents"):
        try:
            importlib.import_module(f"lifemesh_sidecar.{mod}")
        except Exception as exc:  # pragma: no cover - defensive
            LOG.warning("module %s unavailable: %s", mod, exc)


@method("system.ping")
def _ping(_params: dict[str, Any]) -> dict[str, Any]:
    return {"pong": True, "version": VERSION, "python": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}"}


@method("system.capabilities")
def _caps(_params: dict[str, Any]) -> dict[str, Any]:
    return _capabilities()


def dispatch(msg: dict[str, Any]) -> dict[str, Any] | None:
    """Serve one parsed message; returns the response line or None for notifications."""
    request_id = msg.get("id")
    is_notification = "id" not in msg
    if msg.get("jsonrpc") != "2.0" or not isinstance(msg.get("method"), str):
        if is_notification:
            return None
        return {"jsonrpc": "2.0", "id": request_id, "error": {"code": RPC_INVALID_REQUEST, "message": "invalid JSON-RPC 2.0 request"}}
    method_name = msg["method"]
    if is_notification:
        return None
    params = msg.get("params") or {}
    if isinstance(params, list):
        params = {k: v for k, v in enumerate(params)}
    if not isinstance(params, dict):
        return {"jsonrpc": "2.0", "id": request_id, "error": {"code": RPC_INVALID_PARAMS, "message": "params must be an object"}}
    handler = METHODS.get(method_name)
    if handler is None:
        return {"jsonrpc": "2.0", "id": request_id, "error": {"code": RPC_METHOD_NOT_FOUND, "message": f"method not found: {method_name}"}}
    try:
        validate_params(method_name, params)
        result = handler(params)
        payload: Any = result
        return {"jsonrpc": "2.0", "id": request_id, "result": payload}
    except InvalidParams as exc:
        return {"jsonrpc": "2.0", "id": request_id, "error": {"code": RPC_INVALID_PARAMS, "message": str(exc)}}
    except Unavailable as exc:
        return {"jsonrpc": "2.0", "id": request_id, "error": {"code": RPC_INTERNAL_ERROR, "message": str(exc), "data": {"type": "unavailable"}}}
    except Exception as exc:  # noqa: BLE001 - every handler error becomes a structured RPC error
        LOG.exception("method %s failed", method_name)
        return {
            "jsonrpc": "2.0",
            "id": request_id,
            "error": {"code": RPC_INTERNAL_ERROR, "message": f"{type(exc).__name__}: {exc}", "data": {"type": type(exc).__name__, "traceback": traceback.format_exc(limit=8)}},
        }


class _Handler(socketserver.StreamRequestHandler):
    def handle(self) -> None:
        current = threading.current_thread()
        CURRENT_PROGRESS.send = self._send_line
        while True:
            try:
                line = self.rfile.readline()
            except (ConnectionResetError, OSError):
                return
            if not line:
                return
            if not line.strip():
                continue
            try:
                msg = json.loads(line.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                self._send_line({"jsonrpc": "2.0", "id": None, "error": {"code": RPC_PARSE_ERROR, "message": f"parse error: {exc}"}})
                continue
            if isinstance(msg, list):
                for item in msg:
                    response = dispatch(item) if isinstance(item, dict) else {"jsonrpc": "2.0", "id": None, "error": {"code": RPC_INVALID_REQUEST, "message": "invalid request"}}
                    if response:
                        self._send_line(response)
                continue
            if isinstance(msg, dict):
                CURRENT_PROGRESS.id = msg.get("id")
                response = dispatch(msg)
                if response:
                    self._send_line(response)

    def _send_line(self, payload: dict[str, Any]) -> None:
        try:
            # Strict JSON only: NaN/Infinity would be rejected by every strict client, so they travel as null.
            self.wfile.write((json.dumps(_json_safe(payload), ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8"))
            self.wfile.flush()
        except (BrokenPipeError, OSError):
            pass


def _json_safe(value: Any) -> Any:
    """Wire-safe copy of a result: numpy scalars/arrays and bytes via `_json_default`, non-finite floats as null."""
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {str(key): _json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(item) for item in value]
    converted = _json_default(value)
    return converted if converted is value else _json_safe(converted)


def _json_default(value: Any) -> Any:
    # Arrays expose `.item()` too, so `.tolist()` must come first or a multi-element array raises.
    if isinstance(value, (bytes, bytearray)):
        return value.hex()
    if hasattr(value, "tolist"):
        return value.tolist()
    if hasattr(value, "item"):
        return value.item()
    return str(value)


class _Server(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True
    allow_reuse_address = True


def serve(socket_path: str, data_dir: str | None = None) -> _Server:
    if os.path.exists(socket_path):
        os.unlink(socket_path)
    os.makedirs(os.path.dirname(socket_path), mode=0o700, exist_ok=True)
    server = _Server(socket_path, _Handler)
    os.chmod(socket_path, 0o600)
    if data_dir:
        os.environ.setdefault("LIFEMESH_DATA_DIR", data_dir)
    return server


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="lifemesh-sidecar")
    parser.add_argument("--socket", required=True)
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--log-level", default=os.environ.get("LIFEMESH_SIDECAR_LOG", "INFO"))
    args = parser.parse_args(argv)
    os.umask(0o077)
    logging.basicConfig(stream=sys.stderr, level=getattr(logging, args.log_level.upper(), logging.INFO), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    register_modules()
    server = serve(args.socket, args.data_dir)
    LOG.info("LifeMesh sidecar %s ready on %s (%d methods)", VERSION, args.socket, len(METHODS))
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        try:
            os.unlink(args.socket)
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    # Run via `python -m lifemesh_sidecar.rpc_server`: this file executes as __main__, while the
    # handler modules import `lifemesh_sidecar.rpc_server` (a second module object) and register
    # there. Delegate to that canonical instance so dispatch sees every registered method.
    from lifemesh_sidecar.rpc_server import main as _canonical_main

    sys.exit(_canonical_main())
