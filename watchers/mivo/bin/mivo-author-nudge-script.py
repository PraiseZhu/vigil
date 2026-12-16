#!/usr/bin/env python3
"""Cindy script-mode patrol: nudge PR authors blocked by the Mivo format gate.

Runs mivo-author-nudge.mjs (read-only GitHub), hands each group-message request
to the teammate session that posts as the teammate, reports missing author-map
entries to the BUILD session, and writes dedupe state only after
sessions.dispatch confirms delivery.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
PROTOCOL_CANDIDATES = [
    HERE / "protocol.py",
]


def watcher_home() -> Path:
    explicit = os.environ.get("MIVO_WATCHER_HOME")
    if explicit:
        return Path(explicit).expanduser()
    return HERE.parent if HERE.name == "bin" else HERE


def checker_path() -> Path:
    root = watcher_home()
    direct = root / "mivo-author-nudge.mjs"
    nested = root / "bin" / "mivo-author-nudge.mjs"
    if direct.exists():
        return direct
    if nested.exists():
        return nested
    return HERE / "mivo-author-nudge.mjs"


def node_path() -> str:
    configured = os.environ.get("MIVO_NODE_BIN")
    if configured:
        return configured
    discovered = shutil.which("node")
    if discovered:
        return discovered
    raise RuntimeError("node executable not found; set MIVO_NODE_BIN")


def _import_client():
    for candidate in PROTOCOL_CANDIDATES:
        if candidate.exists():
            parent = str(candidate.parent)
            if parent not in sys.path:
                sys.path.insert(0, parent)
            break
    from protocol import DuplexClient  # type: ignore

    return DuplexClient()


def _receipt_matches_target(receipt: Any, target: str) -> bool:
    if not isinstance(receipt, dict):
        return False
    if receipt.get("ok") is False:
        return False
    returned = receipt.get("target_session_id")
    if returned is None:
        return receipt.get("ok") is True
    if not isinstance(returned, str) or not returned.strip():
        return False
    bare_target = target.split("::", 1)[1] if "::" in target else target
    return returned in {target, bare_target}


def _run_node_json(
    node: str,
    script: Path,
    args: list[str],
    env: dict[str, str],
    stdin_payload: dict[str, Any] | None = None,
) -> dict[str, Any]:
    result = subprocess.run(
        [node, str(script), *args],
        env=env,
        input=json.dumps(stdin_payload, ensure_ascii=False) if stdin_payload is not None else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    if result.stderr:
        sys.stderr.write(result.stderr)
        sys.stderr.flush()
    if result.returncode != 0:
        detail = result.stderr.strip() or f"mivo-author-nudge exited {result.returncode}"
        raise RuntimeError(detail)
    stdout = result.stdout.strip()
    if not stdout:
        raise RuntimeError("mivo-author-nudge produced empty output")
    try:
        parsed = json.loads(stdout.splitlines()[-1])
    except json.JSONDecodeError as error:
        raise RuntimeError(f"mivo-author-nudge produced invalid JSON: {error}") from error
    if not isinstance(parsed, dict):
        raise RuntimeError("mivo-author-nudge output must be a JSON object")
    return parsed


def _dispatch(client: Any, target: str, item: dict[str, Any], *, silent: bool) -> None:
    params: dict[str, Any] = {
        "target_session_id": target,
        "message": str(item.get("message") or ""),
    }
    key = item.get("idempotencyKey") or item.get("key")
    if isinstance(key, str) and key.strip():
        params["idempotency_key"] = key.strip()[:512]
    if silent:
        params["silent"] = True
    receipt = client.call("sessions.dispatch", params)
    if not _receipt_matches_target(receipt, target):
        raise RuntimeError(f"sessions.dispatch receipt did not confirm target session: {receipt!r}")


def _summary(plan: dict[str, Any], delivered: list[dict[str, Any]], dispatch_errors: list[dict[str, Any]]) -> dict[str, Any]:
    # 摘要只写 PR 号与计数，不写群号、成员 ID、会话地址或账号对照。
    return {
        "repo": plan.get("repo"),
        "scanned": plan.get("scanned"),
        "blocked": [item.get("pr") for item in (plan.get("blocked") or []) if isinstance(item, dict)],
        "plannedNudges": len(plan.get("nudges") or []),
        "plannedReports": len(plan.get("reports") or []),
        "delivered": [item.get("key") for item in delivered],
        "dispatchErrors": [{"key": err.get("key"), "error": err.get("error")} for err in dispatch_errors],
        "errors": plan.get("errors") or [],
    }


def run_patrol(client: Any, *, env: dict[str, str] | None = None, checker: Path | None = None, node: str | None = None) -> dict[str, Any]:
    if hasattr(client, "_ensure_started"):
        client._ensure_started()
    capabilities = client.call("host.capabilities", {})
    granted = capabilities.get("granted") if isinstance(capabilities, dict) else []
    if "sessions.dispatch" not in (granted or []):
        raise RuntimeError("sessions.dispatch not granted")

    run_env = dict(os.environ if env is None else env)
    if "MIVO_WATCHER_HOME" not in run_env:
        run_env["MIVO_WATCHER_HOME"] = str(watcher_home())
    script = checker if checker is not None else checker_path()
    if not script.exists():
        raise RuntimeError(f"author-nudge script not found: {script}")
    node_bin = node if node is not None else node_path()

    plan = _run_node_json(node_bin, script, ["check"], run_env)
    sender = str(plan.get("senderSession") or "").strip()
    build = str(plan.get("buildSession") or "").strip()
    if not sender:
        raise RuntimeError("mivo-author-nudge plan missing senderSession")
    if not build:
        raise RuntimeError("mivo-author-nudge plan missing buildSession")
    state_path = str(plan.get("statePath") or "").strip()
    nudges = plan.get("nudges") or []
    reports = plan.get("reports") or []
    if not isinstance(nudges, list) or not isinstance(reports, list):
        raise RuntimeError("mivo-author-nudge plan nudges/reports must be lists")

    delivered: list[dict[str, Any]] = []
    dispatch_errors: list[dict[str, Any]] = []
    queue = [(item, sender, True) for item in nudges] + [(item, build, False) for item in reports]

    for item, target, silent in queue:
        if not isinstance(item, dict):
            continue
        try:
            _dispatch(client, target, item, silent=silent)
        except Exception as error:
            dispatch_errors.append({"key": item.get("key"), "error": str(error)})
            continue
        record_args = ["record"]
        if state_path:
            record_args.extend(["--state", state_path])
        _run_node_json(node_bin, script, record_args, run_env, {"items": [item]})
        delivered.append(item)

    if dispatch_errors:
        raise RuntimeError(f"sessions.dispatch failed for {len(dispatch_errors)} item(s): {dispatch_errors[0]['error']}")
    errors = plan.get("errors") or []
    if errors:
        first = errors[0]
        detail = first.get("error") if isinstance(first, dict) else str(first)
        raise RuntimeError(f"GitHub read failed: {detail}")

    summary = _summary(plan, delivered, dispatch_errors)
    client.emit_complete(json.dumps(summary, ensure_ascii=False, separators=(",", ":")))
    return summary


def main() -> None:
    if os.environ.get("CINDY_SCRIPT_PROTOCOL") != "1" and os.environ.get("XDT_MAKER_SCRIPT_PROTOCOL") != "1":
        raise SystemExit("必须在 Cindy script 调度下运行，拒绝空跑")
    client = _import_client()
    try:
        run_patrol(client)
    except Exception as error:
        print(f"mivo-author-nudge-script: {error}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
