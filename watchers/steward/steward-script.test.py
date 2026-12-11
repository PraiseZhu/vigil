from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


HERE = Path(__file__).resolve().parent
PROTOCOL = "cindy-script/1"
TARGET = "example-companion"


def frame(kind, **fields):
    return json.dumps({"protocol": PROTOCOL, "type": kind, **fields}) + "\n"


class StewardScriptTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="vigil-steward-")
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.state = self.home / "state"
        self.outbox = self.state / "outbox"
        config = self.home / "profile.json"
        config.write_text(json.dumps({
            "authors": ["ExampleUser"],
            "repos": ["example-org/example-repo"],
            "stateDir": "state",
        }), encoding="utf-8")
        fake_gh = self.home / "gh"
        shutil.copyfile(HERE / "fixtures/script/fake-gh.sh", fake_gh)
        fake_gh.chmod(0o700)
        self.env = {
            "PATH": str(self.home) + os.pathsep + os.environ["PATH"],
            "HOME": str(self.home),
            "STEWARD_PROFILE": str(config),
            "CINDY_SCRIPT_PROTOCOL": "1",
        }

    def seed(self, count=3, types=None):
        directory = self.outbox / "orders"
        directory.mkdir(parents=True)
        ids = []
        for number in range(count, 0, -1):
            order_id = hashlib.sha256(str(number).encode()).hexdigest()
            ids.append(order_id)
            (directory / f"{order_id}.json").write_text(json.dumps({
                "id": order_id, "type": types[number - 1] if types else "ensure_follower",
                "pr": f"example-org/example-repo#{number}", "head": "a" * 40,
                "reason": "需要跟进", "created_at": "2026-01-01T00:00:00Z",
                "attempts": 0, "delivered": False, "payload": {},
            }), encoding="utf-8")
        return ids

    def run_host(self, ok=True, target=TARGET, reply_target=TARGET):
        wire = frame("start", context={"targetSessionId": target} if target else {})
        fields = {"result": {"target_session_id": reply_target, "wake_kind": "queued"}} if ok else {
            "error": {"code": "FIXTURE_FAILURE", "message": "fixture dispatch rejected"},
        }
        wire += frame("call_result", id="py-1", ok=ok, **fields)
        result = subprocess.run(
            [sys.executable, "-B", str(HERE / "bin/steward-script.py")],
            cwd=self.home, env=self.env, input=wire, capture_output=True,
            encoding="utf-8", timeout=15,
        )
        frames = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertTrue(all(item["protocol"] == PROTOCOL for item in frames))
        return result, frames

    def assert_delivery(self, ids, delivered):
        for order_id in ids:
            original = json.loads((self.outbox / "orders" / f"{order_id}.json").read_text())
            self.assertIs(original["delivered"], delivered)
            self.assertEqual(original["attempts"], int(delivered))
            mark = self.outbox / "deliveries" / f"{order_id}.json"
            self.assertEqual(mark.exists(), delivered)
            if delivered:
                audit = json.loads(mark.read_text())
                self.assertGreater(audit["delivered_at"], original["created_at"])

    def test_sc1_empty_outbox_does_not_dispatch(self):
        result, frames = self.run_host()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([item["type"] for item in frames], ["complete"])
        scan = json.loads((self.state / "last-scan.json").read_text())
        self.assertTrue(scan["scanned_at"])
        self.assertEqual(scan["prs"], [])
        self.assertEqual(scan["discoveryErrors"], [])

    def test_sc2_batches_three_orders_and_marks_only_on_success(self):
        ids = self.seed()
        result, frames = self.run_host()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([item["type"] for item in frames], ["call", "complete"])
        self.assertEqual(frames[0]["method"], "sessions.dispatch")
        params = frames[0]["params"]
        self.assertEqual(params["target_session_id"], TARGET)
        for order_id in ids:
            self.assertIn(f"--order {order_id}", params["message"])
        self.assertIn("https://github.com/example-org/example-repo/pull/1", params["message"])
        self.assert_delivery(ids, True)
        result, frames = self.run_host()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([item["type"] for item in frames], ["complete"])
        self.assert_delivery(ids, True)

    def test_sc2_sc3_dispatch_failure_keeps_state_and_retry_key(self):
        ids = self.seed()
        result, frames = self.run_host(ok=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("FIXTURE_FAILURE", result.stderr)
        self.assertEqual([item["type"] for item in frames], ["call"])
        self.assert_delivery(ids, False)
        expected = hashlib.sha256(json.dumps(sorted(ids), separators=(",", ":")).encode()).hexdigest()
        self.assertEqual(frames[0]["params"]["idempotency_key"], expected)
        retry, frames = self.run_host()
        self.assertEqual(retry.returncode, 0, retry.stderr)
        self.assertEqual(frames[0]["params"]["idempotency_key"], expected)
        self.assert_delivery(ids, True)

    def test_no_success_for_unconfirmed_target(self):
        ids = self.seed()
        result, frames = self.run_host(reply_target="another-session")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("未确认目标会话", result.stderr)
        self.assertEqual([item["type"] for item in frames], ["call"])
        self.assert_delivery(ids, False)

    def test_halted_dispatches_legacy_stop_but_not_retired_or_repair_orders(self):
        standby, stop, *legacy = self.seed(count=4, types=["checkpoint", "swap", "stop_and_notify", "nudge"])
        pr = "example-org/example-repo#1"
        for order_id in [standby, stop, *legacy]:
            order_file = self.outbox / "orders" / f"{order_id}.json"
            order = json.loads(order_file.read_text())
            order_file.write_text(json.dumps({**order, "pr": pr}), encoding="utf-8")
        pr_dir = self.state / "prs"
        pr_dir.mkdir()
        pr_key = hashlib.sha256(pr.encode()).hexdigest()
        (pr_dir / f"{pr_key}.json").write_text(json.dumps({
            "pr": pr, "head": "a" * 40, "classification": "要修", "halted": True,
        }), encoding="utf-8")
        result, frames = self.run_host()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([item["type"] for item in frames], ["call", "complete"])
        message = frames[0]["params"]["message"]
        self.assertIn(stop, message)
        for order_id in [standby, *legacy]:
            self.assertNotIn(order_id, message)
        self.assert_delivery([stop], True)
        self.assert_delivery([standby, *legacy], False)

    def test_confirmed_merge_is_dispatched_despite_a_discovery_error(self):
        config = Path(self.env["STEWARD_PROFILE"])
        profile = json.loads(config.read_text())
        profile["repos"].append("unavailable-org/example-repo")
        config.write_text(json.dumps(profile), encoding="utf-8")
        self.env["STEWARD_FIXTURE_PULL_MERGED"] = "1"
        pr = "example-org/example-repo#7"
        directory = self.state / "followers"
        directory.mkdir(parents=True)
        key = hashlib.sha256(pr.encode()).hexdigest()
        (directory / f"{key}.json").write_text(json.dumps({
            "pr": pr, "device": "ExampleDevice", "session": "example-session",
            "kind": "dedicated", "takeover": False,
        }), encoding="utf-8")

        result, frames = self.run_host()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([item["type"] for item in frames], ["call", "complete"])
        scan = json.loads((self.state / "last-scan.json").read_text())
        self.assertEqual(scan["discoveryErrors"], [
            {"scope": "unavailable-org/example-repo", "reason": "listOpenPulls: GitHub request failed (HTTP 403)"},
        ])
        order_file, = (self.outbox / "orders").glob("*.json")
        order = json.loads(order_file.read_text())
        self.assertEqual((order["pr"], order["type"]), (pr, "archive_follower"))
        self.assertIn(f"指令 {order['id']} / archive_follower", frames[0]["params"]["message"])
        self.assert_delivery([order["id"]], True)
        self.assertTrue((directory / f"{key}.json").exists())

    def test_archive_redelivery_uses_same_order_and_stops_after_timeout(self):
        order_id, = self.seed(count=1, types=["archive_follower"])
        order_file = self.outbox / "orders" / f"{order_id}.json"

        def set_age(minutes):
            order = json.loads(order_file.read_text())
            order["created_at"] = (datetime.now(timezone.utc) - timedelta(minutes=minutes)).isoformat()
            order_file.write_text(json.dumps(order), encoding="utf-8")

        set_age(1)
        first, frames = self.run_host()
        self.assertEqual(first.returncode, 0, first.stderr)
        first_key = frames[0]["params"]["idempotency_key"]
        self.assertIn(f"指令 {order_id} / archive_follower", frames[0]["params"]["message"])
        self.assert_delivery([order_id], True)
        _, frames = self.run_host()
        self.assertEqual([item["type"] for item in frames], ["complete"])

        set_age(11)
        retried, frames = self.run_host()
        self.assertEqual(retried.returncode, 0, retried.stderr)
        self.assertNotEqual(frames[0]["params"]["idempotency_key"], first_key)
        self.assertIn(f"指令 {order_id} / archive_follower", frames[0]["params"]["message"])
        self.assertEqual(json.loads(order_file.read_text())["attempts"], 2)

        set_age(31)
        expired, frames = self.run_host()
        self.assertEqual(expired.returncode, 0, expired.stderr)
        self.assertEqual([item["type"] for item in frames], ["complete"])
        self.assertEqual(len(list((self.outbox / "orders").iterdir())), 1)

    def test_sc4_tick_failure_uses_stderr_only_and_never_dispatches(self):
        ids = self.seed()
        self.env.pop("STEWARD_PROFILE")
        result, frames = self.run_host()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("STEWARD_PROFILE", result.stderr)
        self.assertEqual(frames, [])
        self.assert_delivery(ids, False)
        self.assertFalse((self.state / "last-scan.json").exists())

    def test_unbound_schedule_never_dispatches_or_mutates_state(self):
        ids = self.seed()
        result, frames = self.run_host(target=None)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("必须绑定", result.stderr)
        self.assertEqual(frames, [])
        self.assert_delivery(ids, False)
        self.assertFalse((self.state / "last-scan.json").exists())

    def test_525_takeover_action_forbids_pr_url_in_alarm_and_binds_schedule_directly(self):
        order_id, = self.seed(count=1, types=["takeover"])
        result, frames = self.run_host()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([item["type"] for item in frames], ["call", "complete"])
        message = frames[0]["params"]["message"]
        self.assertIn(f"指令 {order_id} / takeover", message)
        self.assertIn("不含 PR 链接的按秒辅助闹钟", message)
        self.assertIn("直接绑定跟进定时任务", message)
        self.assertIn("删除该辅助闹钟", message)


if __name__ == "__main__":
    unittest.main()
