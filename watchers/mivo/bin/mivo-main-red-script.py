#!/usr/bin/env python3
"""Cindy script-mode fallback patrol for Mivo main checks and nightly.

Checks main push checks and nightly via mivo-main-red.mjs (read-only),
dispatches alerts to the configured BUILD session via sessions.dispatch,
and writes dedupe state only after dispatch succeeds.

Night quiet window: MIVO_MAIN_RED_QUIET_HOURS (e.g. 00:00-08:30) and
MIVO_MAIN_RED_TZ (default Asia/Shanghai) are passed through unchanged to
mivo-main-red.mjs via the child environment. Inside the window the checker
returns no dispatchable alerts; this script records them as pending via
`record-quiet`, never calls sessions.dispatch, and marks the completion
receipt with quiet_window_suppressed=true. Without the variables the
receipt and behaviour stay exactly as before.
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
    direct = root / "mivo-main-red.mjs"
    nested = root / "bin" / "mivo-main-red.mjs"
    if direct.exists():
        return direct
    if nested.exists():
        return nested
    return HERE / "mivo-main-red.mjs"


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
        detail = result.stderr.strip() or f"mivo-main-red exited {result.returncode}"
        raise RuntimeError(detail)
    stdout = result.stdout.strip()
    if not stdout:
        raise RuntimeError("mivo-main-red produced empty output")
    try:
        parsed = json.loads(stdout.splitlines()[-1])
    except json.JSONDecodeError as error:
        raise RuntimeError(f"mivo-main-red produced invalid JSON: {error}") from error
    if not isinstance(parsed, dict):
        raise RuntimeError("mivo-main-red output must be a JSON object")
    return parsed


def _summary(plan: dict[str, Any], delivered: list[dict[str, Any]], dispatch_errors: list[dict[str, Any]]) -> dict[str, Any]:
    checks = plan.get("checks") if isinstance(plan.get("checks"), dict) else {}
    nightly = plan.get("nightly") if isinstance(plan.get("nightly"), dict) else {}
    summary = {
        "repo": plan.get("repo"),
        "branch": plan.get("branch"),
        "checks": {
            "status": checks.get("status"),
            "runId": checks.get("runId"),
            "attempt": checks.get("attempt"),
            "error": checks.get("error"),
        },
        "nightly": {
            "status": nightly.get("status"),
            "runId": nightly.get("runId"),
            "attempt": nightly.get("attempt"),
            "error": nightly.get("error"),
        },
        "planned": len(plan.get("alerts") or []),
        "delivered": [alert.get("key") for alert in delivered],
        "dispatchErrors": dispatch_errors,
        "errors": plan.get("errors") or [],
    }
    # 未配置静默窗且没有待派发记录时，plan 不带 quietWindow，回执保持原样。
    quiet = plan.get("quietWindow")
    if isinstance(quiet, dict):
        suppressed = [alert.get("key") for alert in _alert_list(plan.get("suppressedAlerts"))]
        summary["quiet_window_suppressed"] = bool(suppressed)
        summary["quietWindow"] = {
            "configured": quiet.get("configured"),
            "active": quiet.get("active"),
            "window": quiet.get("window"),
            "timeZone": quiet.get("timeZone"),
            "localTime": quiet.get("localTime"),
        }
        summary["suppressed"] = suppressed
        summary["quietPendingCleared"] = list(plan.get("quietPendingClear") or [])
        summary["deferredDelivered"] = [alert.get("key") for alert in delivered if alert.get("deferredFromQuiet")]
        summary["warnings"] = list(plan.get("warnings") or [])
    return summary


def _record_args(command: str, state_path: str) -> list[str]:
    args = [command]
    if state_path:
        args.extend(["--state", state_path])
    return args


def _alert_list(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return []
    return [item for item in value if isinstance(item, dict)]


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
        raise RuntimeError(f"main-red script not found: {script}")
    node_bin = node if node is not None else node_path()

    plan = _run_node_json(node_bin, script, ["check"], run_env)
    target = str(plan.get("buildSession") or "").strip()
    if not target:
        raise RuntimeError("mivo-main-red plan missing buildSession")
    state_path = str(plan.get("statePath") or "").strip()
    alerts = plan.get("alerts") or []
    if not isinstance(alerts, list):
        raise RuntimeError("mivo-main-red plan alerts must be a list")

    delivered: list[dict[str, Any]] = []
    dispatch_errors: list[dict[str, Any]] = []

    for warning in plan.get("warnings") or []:
        sys.stderr.write(f"mivo-main-red-script: {warning}\n")
        sys.stderr.flush()

    # 夜间静默窗内：check 已把告警全部挪进 suppressedAlerts、alerts 为空，这里只写待派发记录与告警摘要，
    # 不调用 sessions.dispatch，也不写 sentRedKeys / activeRed（不算已派发）。
    suppressed_alerts = _alert_list(plan.get("suppressedAlerts"))
    if suppressed_alerts:
        _run_node_json(node_bin, script, _record_args("record-quiet", state_path), run_env, {"suppressed": suppressed_alerts})
        quiet_summary = str(plan.get("quietSummary") or "")
        if quiet_summary:
            sys.stderr.write(f"mivo-main-red-script: {quiet_summary}\n")
            sys.stderr.flush()

    for alert in alerts:
        if not isinstance(alert, dict):
            continue
        message = str(alert.get("message") or "")
        try:
            receipt = client.call(
                "sessions.dispatch",
                {
                    "target_session_id": target,
                    "message": message,
                },
            )
            if not _receipt_matches_target(receipt, target):
                raise RuntimeError(f"sessions.dispatch receipt did not confirm target session: {receipt!r}")
        except Exception as error:
            dispatch_errors.append({"key": alert.get("key"), "error": str(error)})
            continue

        _run_node_json(node_bin, script, _record_args("record", state_path), run_env, {"alerts": [alert]})
        delivered.append(alert)

    if dispatch_errors:
        raise RuntimeError(f"sessions.dispatch failed for {len(dispatch_errors)} alert(s): {dispatch_errors[0]['error']}")
    # 窗外：之前被静默抑制、本轮已不需要派发（已转绿或已被新运行取代）的待派发记录清掉。
    quiet_clear = [str(key) for key in (plan.get("quietPendingClear") or []) if key]
    if quiet_clear:
        _run_node_json(node_bin, script, _record_args("record-quiet", state_path), run_env, {"clear": quiet_clear})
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
        print(f"mivo-main-red-script: {error}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
