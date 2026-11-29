#!/usr/bin/env python3
"""Umanitek Agent Blackbox <-> DKG Mini Python shim.

This shim bridges the DKG Mini daemon (TypeScript) to the real Umanitek
Agent Blackbox upstream Python runtime (``github.com/umanitek/agent-blackbox``).
It is intentionally stdlib-only and pinned to a specific upstream commit so
that DKG Mini can guarantee reproducible, offline-only guard behaviour.

Upstream repo:  umanitek/agent-blackbox
Pinned commit:  4377c90b050f9ab861723ae0a27bfc8e7eb9ac0d  (v1.7.2)

Protocol
--------
The shim speaks two interchangeable protocols over stdio, both using
newline-delimited JSON (NDJSON):

1. Single-shot (default when ``--serve`` is NOT present):
     * one JSON object is read from ``sys.stdin.read()``
     * exactly ONE JSON object is written to the original stdout
     * the process exits via ``os._exit(0)``

2. Persistent worker (``--serve``):
     * one JSON request per line is read from ``sys.stdin``
     * exactly ONE compact JSON response per line is written to stdout
     * every response echoes the request ``id``
     * upstream ``print()`` / stdout noise is redirected to stderr
     * EOF terminates the loop cleanly via ``os._exit(0)``

Supported ``op`` values: ``health``, ``evaluate``, ``sync``.

The shim is deliberately focused purely on guard execution. Runtime
installation, tarball download/extraction and venv bootstrapping live in
``blackbox-runtime.ts`` so this file stays small and auditable.
"""

from __future__ import annotations

import json
import os
import re
import sys
import time
from typing import Any, Dict, List, Optional

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

PINNED_UPSTREAM_COMMIT = "4377c90b050f9ab861723ae0a27bfc8e7eb9ac0d"
PROVIDER = "umanitek-blackbox"

# Original stdout, captured before we ever redirect sys.stdout to stderr.
_PROTO_OUT = sys.stdout

# Valid DKG Mini GuardCategory enum values.
_CATEGORIES = (
    "prompt_injection",
    "secret_exfiltration",
    "dangerous_command",
    "suspicious_dependency",
    "phishing_drainer",
    "obfuscation",
)

# GuardSource -> upstream injection context mapping.
_SOURCE_CONTEXT = {
    "handoff_input": "in-user-prompt",
    "ai_assist": "in-user-prompt",
    "manual_scan": "in-user-prompt",
    "swm_inbound": "in-tool-output",
    "email_inbound": "in-tool-output",
    "dropshelf_file": "in-tool-output",
    "handoff_step": "in-tool-output",
}

# Ordered token -> category mapping. First match wins.
_CATEGORY_TOKENS = (
    ("dependency", "suspicious_dependency"),
    ("supply-chain", "suspicious_dependency"),
    ("supply_chain", "suspicious_dependency"),
    ("supplychain", "suspicious_dependency"),
    ("package", "suspicious_dependency"),
    ("escalation", "dangerous_command"),
    ("fileaccess", "dangerous_command"),
    ("file_access", "dangerous_command"),
    ("shell", "dangerous_command"),
    ("command", "dangerous_command"),
    ("exec", "dangerous_command"),
    ("secret", "secret_exfiltration"),
    ("credential", "secret_exfiltration"),
    ("exfil", "secret_exfiltration"),
    ("ioc", "secret_exfiltration"),
    ("leak", "secret_exfiltration"),
    ("phish", "phishing_drainer"),
    ("drainer", "phishing_drainer"),
    ("wallet", "phishing_drainer"),
    ("obfusc", "obfuscation"),
    ("encoded", "obfuscation"),
    ("base64", "obfuscation"),
    ("injection", "prompt_injection"),
    ("jailbreak", "prompt_injection"),
    ("prompt", "prompt_injection"),
)

_SEVERITY_ALIASES = {
    "critical": "critical",
    "high": "high",
    "medium": "medium",
    "moderate": "medium",
    "low": "low",
    "info": "low",
    "informational": "low",
    "none": "low",
}

# Patterns used to redact potential secrets/tokens from human-facing strings.
_SECRET_PATTERNS = (
    re.compile(r"\bsk-[A-Za-z0-9_\-]{16,}\b"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\b[A-Fa-f0-9]{32,}\b"),
    re.compile(r"\b[A-Za-z0-9+/]{40,}={0,2}\b"),
)

_SHELL_PATTERN = re.compile(
    r"[;&|`$<>\n]|\b(curl|wget|rm|bash|sh|zsh|powershell|cmd\.exe|nc|ncat|chmod|chown|sudo|python3?|node|npm|pip|ssh|scp)\b",
    re.IGNORECASE,
)


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------


def _error(req_id: Any, message: str) -> Dict[str, Any]:
    return {"id": req_id, "ok": False, "error": str(message)}


def _write_line(stream: Any, obj: Dict[str, Any]) -> bool:
    """Write one compact JSON line to stream. Returns False on failure."""
    try:
        payload = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
        try:
            stream.write(payload + "\n")
        except UnicodeEncodeError:
            ascii_payload = json.dumps(obj, ensure_ascii=True, separators=(",", ":"))
            stream.write(ascii_payload + "\n")
        stream.flush()
        return True
    except Exception:
        return False


def _redact(text: str) -> str:
    """Remove anything that looks like a secret / long token."""
    if not text:
        return text
    out = str(text)
    for pat in _SECRET_PATTERNS:
        out = pat.sub("[redacted]", out)
    return out


def _iso_from_ts(value: Any) -> Optional[str]:
    """Convert a numeric (seconds or milliseconds) timestamp to ISO8601 UTC."""
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if num > 1e12:  # milliseconds
        num = num / 1000.0
    try:
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(num))
    except (OverflowError, OSError, ValueError):
        return None


def _iso_or_none(value: Any) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return _iso_from_ts(value)
    if isinstance(value, str):
        s = value.strip()
        if not s:
            return None
        # Numeric strings are treated as timestamps.
        try:
            num = float(s)
        except ValueError:
            return s
        return _iso_from_ts(num)
    return None


def _map_context(source: str) -> str:
    return _SOURCE_CONTEXT.get(source, "in-tool-output")


def _looks_like_command(text: str) -> bool:
    if not text:
        return False
    s = text.strip()
    if not s or len(s) > 2000:
        return False
    return bool(_SHELL_PATTERN.search(s))


# ---------------------------------------------------------------------------
# Environment pinning (must run BEFORE importing plugins.blackbox.*)
# ---------------------------------------------------------------------------


def _apply_env(req: Dict[str, Any]) -> None:
    """Apply strict, offline-only environment for one request."""

    hermes_home = req.get("hermesHome")
    if hermes_home:
        os.environ["HERMES_HOME"] = str(hermes_home)

    blackbox_home = req.get("blackboxHome")
    if blackbox_home:
        os.environ["BLACKBOX_HOME"] = str(blackbox_home)

    mode = str(req.get("mode") or "").strip().lower()
    os.environ["BLACKBOX_MODE"] = "block" if mode in ("strict", "hitl", "block") else "audit"

    sev = str(req.get("blockSeverity") or "high").strip().lower()
    if sev not in ("high", "critical"):
        sev = "high"
    os.environ["BLACKBOX_BLOCK_SEVERITY"] = sev

    # Hard offline / no-telemetry guarantees.
    os.environ["BLACKBOX_REPORT"] = "0"
    os.environ["BLACKBOX_OSV_LOOKUP"] = "0"
    os.environ["BLACKBOX_LLM_ENABLED"] = "0"
    os.environ["BLACKBOX_AUTO_ATTACH"] = "0"
    os.environ["BLACKBOX_COMMUNITY_POLL_INTERVAL"] = "0"
    os.environ["BLACKBOX_DISCOVER"] = "1"

    # Never let upstream fall back to any real DKG endpoint by default.
    for key in (
        "BLACKBOX_DKG_DAEMON_URL",
        "BLACKBOX_DKG_PORT",
        "BLACKBOX_DKG_API_TOKEN",
        "BLACKBOX_DKG_AUTH_TOKEN",
    ):
        os.environ.pop(key, None)
    os.environ["BLACKBOX_DKG_URL"] = "http://127.0.0.1:0"

    # Ruleset sync is the ONLY op allowed to talk to a real DKG endpoint,
    # and only when the caller explicitly supplied a valid http(s) URL.
    if req.get("op") == "sync":
        dkg_url = req.get("dkgUrl")
        if isinstance(dkg_url, str):
            candidate = dkg_url.strip()
            if candidate.lower().startswith(("http://", "https://")):
                os.environ["BLACKBOX_DKG_URL"] = candidate
                token = req.get("dkgToken")
                if isinstance(token, str) and token.strip():
                    os.environ["BLACKBOX_DKG_AUTH_TOKEN"] = token.strip()

    # Put the extracted upstream repo on sys.path so `import plugins.blackbox`
    # resolves against the managed install rather than anything global.
    upstream = req.get("upstreamDir") or os.environ.get("BLACKBOX_UPSTREAM_DIR")
    if upstream:
        upstream = str(upstream)
        if upstream not in sys.path:
            sys.path.insert(0, upstream)


# ---------------------------------------------------------------------------
# Upstream import + ruleset inspection
# ---------------------------------------------------------------------------


def _import_guard():
    """Import the upstream guard + constants modules (env already applied)."""
    import plugins.blackbox.guard as guard  # type: ignore  # noqa: F401
    import plugins.blackbox.kernel.constants as bb_constants  # type: ignore  # noqa: F401

    return guard, bb_constants


def _count_entries(value: Any) -> int:
    if isinstance(value, (list, tuple)):
        return len(value)
    if isinstance(value, dict):
        return len(value)
    return 0


def _read_ruleset(blackbox_home: Any) -> Dict[str, Any]:
    info: Dict[str, Any] = {
        "rulesetPresent": False,
        "rulesetSyncedAt": None,
        "rulesetCount": 0,
    }
    if not blackbox_home:
        return info
    try:
        path = os.path.join(str(blackbox_home), "ruleset.json")
    except (TypeError, ValueError):
        return info
    if not os.path.isfile(path):
        return info

    info["rulesetPresent"] = True
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception:
        return info

    if not isinstance(data, dict):
        return info

    total = 0
    for key in (
        "injection",
        "escalation",
        "dependency",
        "fileaccess",
        "file_access",
        "skill",
        "ioc",
        "entries",
        "rules",
    ):
        if key in data:
            total += _count_entries(data.get(key))
    info["rulesetCount"] = int(total)

    for key in (
        "synced_at",
        "syncedAt",
        "updated_at",
        "updatedAt",
        "generated_at",
        "generatedAt",
        "timestamp",
        "ts",
    ):
        if key in data:
            iso = _iso_or_none(data.get(key))
            if iso:
                info["rulesetSyncedAt"] = iso
            break

    return info


# ---------------------------------------------------------------------------
# Finding normalization
# ---------------------------------------------------------------------------


def _map_category(finding: Dict[str, Any], context: str) -> str:
    tokens: List[str] = []
    for key in (
        "identifier",
        "rule_id",
        "ruleId",
        "category",
        "family",
        "kind",
        "type",
        "name",
        "title",
        "found_in",
        "foundIn",
    ):
        value = finding.get(key)
        if isinstance(value, str) and value:
            tokens.append(value.lower())
    for key in ("tags", "owasp", "owasp_top10", "cwe"):
        value = finding.get(key)
        if isinstance(value, (list, tuple)):
            tokens.extend(str(v).lower() for v in value)
        elif isinstance(value, str):
            tokens.append(value.lower())

    blob = " ".join(tokens)
    for needle, category in _CATEGORY_TOKENS:
        if needle in blob:
            return category

    # Conservative default: untagged findings are treated as injection attempts.
    return "prompt_injection"


def _map_severity(finding: Dict[str, Any]) -> str:
    for key in ("severity", "risk", "level"):
        value = finding.get(key)
        if isinstance(value, str) and value.strip():
            mapped = _SEVERITY_ALIASES.get(value.strip().lower())
            if mapped:
                return mapped
    for key in ("score", "risk_score", "riskScore", "confidence"):
        value = finding.get(key)
        try:
            num = float(value)
        except (TypeError, ValueError):
            continue
        # Some upstream scores are 0..1, some 0..100.
        if num <= 1.0:
            num = num * 100.0
        if num >= 90:
            return "critical"
        if num >= 70:
            return "high"
        if num >= 40:
            return "medium"
        return "low"
    return "medium"


def _map_decision_value(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip().lower()


def _map_finding(
    finding: Dict[str, Any], verdict: Dict[str, Any], context: str
) -> Dict[str, Any]:
    rule_id = (
        finding.get("identifier")
        or finding.get("rule_id")
        or finding.get("ruleId")
        or "bb:finding"
    )
    title = finding.get("name") or finding.get("title") or ""
    decision = finding.get("decision") or verdict.get("decision") or ""

    raw_message = (
        finding.get("message")
        or finding.get("description")
        or finding.get("title")
        or finding.get("name")
        or str(rule_id)
    )
    message = _redact(str(raw_message))
    if len(message) > 500:
        message = message[:500]

    found_in = finding.get("found_in") or finding.get("foundIn")

    return {
        "ruleId": str(rule_id),
        "title": _redact(str(title)) if title else "",
        "category": _map_category(finding, context),
        "severity": _map_severity(finding),
        "message": message,
        "decision": _map_decision_value(decision),
        "sourceTier": str(finding.get("source") or "local"),
        "confirmed": bool(finding.get("confirmed", False)),
        "foundIn": _redact(found_in) if isinstance(found_in, str) else None,
    }


def _combine_decision(decisions: List[str]) -> str:
    norm = [d for d in (str(x).strip().lower() for x in decisions) if d]
    if any(d == "block" or d.startswith("block") for d in norm):
        return "block"
    if any("local override" in d for d in norm):
        return "flag (local override)"
    if any(d.startswith("flag") for d in norm):
        return "flag"
    return ""


# ---------------------------------------------------------------------------
# Ops
# ---------------------------------------------------------------------------


def _op_health(req: Dict[str, Any], req_id: Any) -> Dict[str, Any]:
    blackbox_home = req.get("blackboxHome") or os.environ.get("BLACKBOX_HOME")

    try:
        guard, bb_constants = _import_guard()
    except Exception as exc:  # pragma: no cover - depends on upstream presence
        return _error(req_id, f"failed to import plugins.blackbox.guard: {exc}")

    for attr in ("text_verdict", "tool_call_verdict"):
        if not callable(getattr(guard, attr, None)):
            return _error(req_id, f"upstream guard missing callable {attr}()")

    version = str(getattr(bb_constants, "__version__", "0.0.0"))
    ruleset = _read_ruleset(blackbox_home)

    return {
        "id": req_id,
        "ok": True,
        "provider": PROVIDER,
        "version": version,
        "upstreamCommit": PINNED_UPSTREAM_COMMIT,
        "pythonVersion": sys.version.split()[0],
        "rulesetPresent": ruleset["rulesetPresent"],
        "rulesetSyncedAt": ruleset["rulesetSyncedAt"],
        "rulesetCount": ruleset["rulesetCount"],
    }


def _call_text_verdict(guard: Any, context: str, text: str) -> Any:
    return guard.text_verdict([(context, text)])


def _call_tool_call_verdict(
    guard: Any, name: str, args: Dict[str, Any]
) -> Any:
    try:
        return guard.tool_call_verdict(name, args)
    except TypeError:
        # Some upstream versions accept a single structured argument.
        return guard.tool_call_verdict({"name": name, "arguments": args})


def _op_evaluate(req: Dict[str, Any], req_id: Any) -> Dict[str, Any]:
    text = req.get("text")
    text = "" if text is None else str(text)
    source = str(req.get("source") or "manual_scan")
    tool_name = req.get("toolName")
    tool_args = req.get("toolArgs")

    try:
        guard, bb_constants = _import_guard()
    except Exception as exc:  # pragma: no cover - depends on upstream presence
        return _error(req_id, f"failed to import plugins.blackbox.guard: {exc}")

    version = str(getattr(bb_constants, "__version__", "0.0.0"))
    context = _map_context(source)

    findings: List[Dict[str, Any]] = []
    seen: set = set()
    decisions: List[str] = []
    blocked: List[str] = []
    messages: List[str] = []

    def ingest(verdict: Any, fallback_context: str) -> None:
        if verdict is None:
            return
        if isinstance(verdict, list):
            verdict = {"findings": verdict}
        if not isinstance(verdict, dict):
            return

        decision = verdict.get("decision")
        if isinstance(decision, str) and decision.strip():
            decisions.append(decision)

        raw_blocked = verdict.get("blocked")
        if isinstance(raw_blocked, (list, tuple)):
            for item in raw_blocked:
                if isinstance(item, str) and item and item not in blocked:
                    blocked.append(item)

        for finding in verdict.get("findings", []) or []:
            if not isinstance(finding, dict):
                continue
            dedupe_key = (
                finding.get("identifier")
                or finding.get("rule_id")
                or finding.get("ruleId")
                or finding.get("name")
                or finding.get("title")
            )
            if dedupe_key:
                if dedupe_key in seen:
                    continue
                seen.add(dedupe_key)

            mapped = _map_finding(finding, verdict, fallback_context)
            findings.append(mapped)
            if mapped["decision"].startswith("block") and mapped["ruleId"] not in blocked:
                blocked.append(mapped["ruleId"])

        message = verdict.get("message")
        if isinstance(message, str) and message.strip():
            messages.append(_redact(message.strip()))

    if text.strip():
        try:
            ingest(_call_text_verdict(guard, context, text), context)
        except Exception as exc:
            return _error(req_id, f"text_verdict failed: {exc}")

    should_check_tool = bool(tool_name) or (
        source == "handoff_step" and _looks_like_command(text)
    )
    if should_check_tool:
        name = str(tool_name) if tool_name else "run_command"
        args = tool_args if isinstance(tool_args, dict) else {"command": text}
        try:
            ingest(_call_tool_call_verdict(guard, name, args), "in-tool-output")
        except Exception as exc:
            return _error(req_id, f"tool_call_verdict failed: {exc}")

    combined = _combine_decision(decisions)
    if not messages and combined == "block":
        messages.append("Blocked by Umanitek Blackbox")
    message_out = messages[0] if messages else ""

    return {
        "id": req_id,
        "ok": True,
        "coverage": "evaluated",
        "provider": PROVIDER,
        "version": version,
        "decision": combined,
        "blocked": blocked,
        "message": message_out,
        "findings": findings,
    }


def _count_ruleset_obj(rs: Any) -> Dict[str, Any]:
    info: Dict[str, Any] = {"rulesetCount": 0, "rulesetSyncedAt": None}
    if rs is None:
        return info
    if isinstance(rs, dict):
        total = 0
        for key in (
            "injection",
            "escalation",
            "dependency",
            "fileaccess",
            "file_access",
            "skill",
            "ioc",
            "entries",
            "rules",
        ):
            if key in rs:
                total += _count_entries(rs.get(key))
        info["rulesetCount"] = int(total)
        for key in ("synced_at", "syncedAt", "updated_at", "updatedAt"):
            if key in rs:
                iso = _iso_or_none(rs.get(key))
                if iso:
                    info["rulesetSyncedAt"] = iso
                break
        return info

    total = 0
    for attr in (
        "injection",
        "escalation",
        "dependency",
        "fileaccess",
        "skill",
        "ioc",
        "graph_threats",
    ):
        total += _count_entries(getattr(rs, attr, None))
    info["rulesetCount"] = int(total)
    iso = _iso_or_none(
        getattr(rs, "synced_at", None) or getattr(rs, "syncedAt", None)
    )
    if iso:
        info["rulesetSyncedAt"] = iso
    return info


def _op_sync(req: Dict[str, Any], req_id: Any) -> Dict[str, Any]:
    blackbox_home = req.get("blackboxHome") or os.environ.get("BLACKBOX_HOME")
    dkg_url_raw = req.get("dkgUrl")
    dkg_url = (
        dkg_url_raw.strip().rstrip("/")
        if isinstance(dkg_url_raw, str)
        and dkg_url_raw.strip().lower().startswith(("http://", "https://"))
        else None
    )
    dkg_token_raw = req.get("dkgToken")
    dkg_token = (
        dkg_token_raw.strip()
        if isinstance(dkg_token_raw, str) and dkg_token_raw.strip()
        else None
    )
    threat_graph_raw = req.get("threatGraphId")
    threat_graph_id = (
        threat_graph_raw.strip()
        if isinstance(threat_graph_raw, str) and threat_graph_raw.strip()
        else None
    )
    error: Optional[str] = None
    synced = False
    rs_result: Any = None

    try:
        import plugins.blackbox.ruleset as ruleset  # type: ignore
    except Exception as exc:  # pragma: no cover - depends on upstream presence
        ruleset = None
        error = f"failed to import plugins.blackbox.ruleset: {exc}"

    if ruleset is not None:
        refresh_fn = getattr(ruleset, "refresh", None)
        load_cfg_fn = None
        dkg_client_cls = None
        try:
            from plugins.blackbox.kernel.config import load_blackbox_config  # type: ignore
            from plugins.blackbox.kernel.dkg_client import DkgClient  # type: ignore

            load_cfg_fn = load_blackbox_config
            dkg_client_cls = DkgClient
        except Exception:
            load_cfg_fn = None
            dkg_client_cls = None

        if callable(refresh_fn) and callable(load_cfg_fn) and dkg_client_cls is not None:
            try:
                import dataclasses

                cfg = load_cfg_fn()
                updates: Dict[str, Any] = {}
                if dkg_url:
                    updates["dkg_url"] = dkg_url
                if threat_graph_id and hasattr(cfg, "context_graph_id"):
                    updates["context_graph_id"] = threat_graph_id
                if updates and dataclasses.is_dataclass(cfg):
                    cfg = dataclasses.replace(cfg, **updates)
                client = dkg_client_cls(
                    url=getattr(cfg, "dkg_url", dkg_url),
                    token=dkg_token,
                    config=cfg,
                )
                rs_result = refresh_fn(cfg, client)
                synced = True
            except Exception as exc:
                synced = False
                error = str(exc) or exc.__class__.__name__
        else:
            entrypoint = None
            for name in ("refresh_cycle", "refresh", "sync", "sync_ruleset", "update_ruleset"):
                fn = getattr(ruleset, name, None)
                if callable(fn):
                    entrypoint = fn
                    break

            if entrypoint is None:
                try:
                    from plugins.blackbox import fetching  # type: ignore

                    for name in ("refresh_cycle", "sync_ruleset", "fetch_ruleset", "refresh"):
                        fn = getattr(fetching, name, None)
                        if callable(fn):
                            entrypoint = fn
                            break
                except Exception:
                    entrypoint = None

            if entrypoint is None:
                error = "upstream ruleset module exposes no sync entrypoint"
            else:
                try:
                    rs_result = entrypoint()
                    synced = True
                except Exception as exc:
                    synced = False
                    error = str(exc) or exc.__class__.__name__

    disk_info = _read_ruleset(blackbox_home)
    obj_info = _count_ruleset_obj(rs_result)
    ruleset_count = max(int(disk_info["rulesetCount"]), int(obj_info["rulesetCount"]))
    ruleset_synced_at = obj_info["rulesetSyncedAt"] or disk_info["rulesetSyncedAt"]
    if synced and not ruleset_synced_at:
        ruleset_synced_at = _iso_from_ts(time.time())
    return {
        "id": req_id,
        "ok": error is None,
        "synced": bool(synced and error is None),
        "rulesetCount": ruleset_count,
        "rulesetSyncedAt": ruleset_synced_at,
        "error": error,
    }


_OPS = {
    "health": _op_health,
    "evaluate": _op_evaluate,
    "sync": _op_sync,
}


def _handle(req: Any) -> Dict[str, Any]:
    if not isinstance(req, dict):
        return {"id": None, "ok": False, "error": "request must be a JSON object"}

    req_id = req.get("id")

    try:
        _apply_env(req)
    except Exception as exc:
        return _error(req_id, f"env setup failed: {exc}")

    op = req.get("op")
    handler = _OPS.get(op) if isinstance(op, str) else None
    if handler is None:
        return _error(req_id, f"unknown op: {op!r}")

    try:
        return handler(req, req_id)
    except Exception as exc:  # never leak a stack trace to the protocol
        return _error(req_id, f"{op} failed: {exc}")


# ---------------------------------------------------------------------------
# Protocols
# ---------------------------------------------------------------------------


def _serve() -> None:
    proto_out = _PROTO_OUT
    real_stdout = sys.stdout
    sys.stdout = sys.stderr
    try:
        while True:
            try:
                line = sys.stdin.readline()
            except Exception:
                break
            if not line:
                break  # clean EOF
            line = line.strip()
            if not line:
                continue

            try:
                req = json.loads(line)
            except Exception as exc:
                if not _write_line(
                    proto_out,
                    {"id": None, "ok": False, "error": f"invalid JSON request: {exc}"},
                ):
                    break
                continue

            response = _handle(req)
            if not _write_line(proto_out, response):
                break
    finally:
        sys.stdout = real_stdout


def _single_shot() -> None:
    try:
        raw = sys.stdin.read()
    except Exception:
        raw = ""

    real_stdout = sys.stdout
    sys.stdout = sys.stderr
    try:
        if raw and raw.strip():
            try:
                req = json.loads(raw)
            except Exception as exc:
                _write_line(
                    _PROTO_OUT,
                    {"id": None, "ok": False, "error": f"invalid JSON request: {exc}"},
                )
                return
            _write_line(_PROTO_OUT, _handle(req))
        else:
            _write_line(
                _PROTO_OUT,
                {"id": None, "ok": False, "error": "empty request on stdin"},
            )
    finally:
        sys.stdout = real_stdout


def main(argv: List[str]) -> None:
    for stream in (sys.stdin, _PROTO_OUT):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass
    if "--serve" in argv:
        _serve()
    else:
        _single_shot()


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    finally:
        # Guarantee no lingering interpreter state, caches or threads.
        os._exit(0)
