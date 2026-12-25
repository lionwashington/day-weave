"""Managed status, isolated state, native owner doubles and a loopback Channel."""
import io
import hashlib
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "shared/ops"))
import service_deploy as deploy
import service_runtime as runtime
from service_host import Manager, inventory


class Health(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.file = root / "service-deployment/last-probe.json"
        self.data = dict(ok=True, pid=103, inbound_health="healthy",
                         attachments=dict(ready=True, server=True, mount=True, reserve_ok=True,
                                          unavailable=[]))
        class Channel(BaseHTTPRequestHandler):
            def do_GET(handler):
                if handler.path != "/api/status":
                    handler.send_error(404)
                    return
                handler.send_response(200)
                handler.end_headers()
                handler.wfile.write(json.dumps(self.data).encode())
            def log_message(self, *_):
                pass
        server = HTTPServer(("127.0.0.1", 0), Channel)
        self.addCleanup(server.server_close)
        t = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        t.start()
        self.addCleanup(t.join)
        self.addCleanup(server.shutdown)
        self.pids = dict(serve=101, mount=102, channel=103)
        self.plan = SimpleNamespace(root=root, config=root/"config", state=root, ops=root,
                                    env={}, backend="systemd", kind="lark",
                                    jobs=dict.fromkeys(self.pids), port=lambda _: server.server_port,
                                    load_schedules=Mock())
        self.manager = Mock()
        self.manager.pid.side_effect = self.pids.get
        self.manager.query.return_value = "a" * 32
        self.manager.active.return_value = True
        self.run = Mock(return_value=SimpleNamespace(returncode=0))
        with patch.object(runtime.sp, "run", self.run):
            runtime.probe(self.plan, self.manager)
        self.sample = json.loads(self.file.read_text())

    def report(self, role="mount", scope=True):
        with (patch.object(deploy, "Plan", return_value=self.plan),
              patch.object(deploy, "Manager", return_value=self.manager),
              patch.object(deploy, "Deployment") as dep,
              patch.object(runtime, "inbox_scope", return_value=scope),
              redirect_stdout(io.StringIO()) as out):
            dep.return_value.current.return_value = self.plan.jobs
            result = deploy.cli("systemd", ["status"] + ([role] if role else []))
            self.manager.control.assert_not_called()
            self.manager.authorize.assert_not_called()
            return result, out.getvalue()

    def test_host_proof_plus_live_channel(self):
        for name in ("serve", "mount", None):
            code, text = self.report(name)
            self.assertEqual(code, 0, text)
            self.assertIn("ready (host probe", text)
            self.assertNotIn("a" * 32, text)
        self.assertEqual(self.run.call_count, 2)
        self.assertEqual(self.sample["health"]["channel"], "ready")

    def test_expired_future_missing_and_invalid(self):
        for value in (None, [], {}, {"at": time.time()}, dict(self.sample, at=0),
                      dict(self.sample, at=time.time() + 500), dict(self.sample, at="bad")):
            self.file.write_text(json.dumps(value))
            self.assertNotEqual(self.report()[0], 0)
        self.file.unlink()
        self.assertNotEqual(self.report()[0], 0)

    def test_foreign_owner_and_restart(self):
        self.manager.query.return_value = "b" * 32
        self.assertNotEqual(self.report()[0], 0)
        self.manager.query.return_value = "a" * 32
        self.pids["mount"] += 1
        self.assertNotEqual(self.report()[0], 0)
        self.pids["mount"] = None
        self.assertIn("stopped", self.report()[1])

    def test_no_green_on_bad_channel(self):
        for changes in (dict(pid=200), dict(ok=False), dict(attachments=None),
                        dict(attachments=dict(ready=False)), dict(attachments=dict(ready="yes"))):
            with patch.dict(self.data, changes):
                self.assertNotEqual(self.report()[0], 0)

    def test_host_failure_is_not_overridden(self):
        with patch.object(runtime.sp, "run", return_value=SimpleNamespace(returncode=1)):
            self.assertNotEqual(self.report(scope=None)[0], 0)
            runtime.probe(self.plan, self.manager)
            self.assertNotEqual(self.report()[0], 0)

    def test_missing_pane_view(self):
        self.assertNotEqual(self.report(scope=False)[0], 0)

    def test_linux_scope_survives_filtered_environment(self):
        self.plan.state = Path("/synthetic space")
        root = r"/synthetic\040space/copyparty-inbox"
        mask = f"1 0 0:1 / {root}/private rw - tmpfs tmpfs rw\n"
        view = f"2 0 0:2 / {root}/view ro,nodev - fuse.rclone test rw\n"
        for info, expected in (("", None), (view, None), (mask, False),
                               (mask + view, True), (mask + view.replace(" ro,", " rw,"), False),
                               (mask + view.replace("fuse.rclone", "ext4"), False)):
            with patch.object(Path, "read_text", return_value=info), patch.dict(os.environ, {}, clear=True):
                self.assertIs(runtime.inbox_scope(self.plan), expected)

    def test_launchd_scope_and_process_start(self):
        self.plan.backend = "launchd"
        with patch.dict(os.environ, KA_INBOX_SCOPED="1"):
            with patch.object(os, "scandir", side_effect=PermissionError):
                self.assertTrue(runtime.inbox_scope(self.plan))
            self.assertIsNone(runtime.inbox_scope(self.plan))
        self.manager.command.return_value = "start-one"
        with patch.object(runtime.sp, "run", self.run):
            runtime.probe(self.plan, self.manager)
        self.assertEqual(self.report()[0], 0)
        self.manager.command.return_value = "start-two"
        self.assertNotEqual(self.report()[0], 0)

    def test_user_poll_denial_is_not_a_wedged_channel(self):
        self.data.update(ok=False, inbound_health="degraded", lark_poll_issues=["authentication"])
        for _ in range(4):
            with patch.object(runtime.sp, "run", self.run):
                runtime.probe(self.plan, self.manager)
            self.assertEqual(json.loads(self.file.read_text())["health"]["channel"],"lark-authentication")
        self.manager.signal.assert_not_called()
        self.data.update(ok=True, inbound_health="healthy", lark_poll_issues=[])
        self.assertEqual(runtime.status(self.plan,"channel",103),"ready")

    def test_channel_generation_race(self):
        self.manager.pid.side_effect = [103, 104]
        self.assertNotEqual(self.report()[0], 0)

    def test_doctor_still_checks_files(self):
        with (patch.object(deploy, "root_hidden", return_value=False),
              patch.object(deploy, "Plan", return_value=self.plan),
              patch.object(deploy, "Manager", return_value=self.manager),
              patch.object(deploy, "Deployment") as dep,
              patch.object(runtime, "inbox_scope", return_value=True),
              redirect_stdout(io.StringIO())):
            dep.return_value.current.return_value = {"mount": dict(files={})}
            self.manager.verify.side_effect = ValueError("foreign unit")
            with self.assertRaisesRegex(ValueError, "foreign"):
                deploy.cli("systemd", ["doctor", "mount"])
        self.manager.verify.assert_called_once_with("mount", {})
        self.manager.control.assert_not_called()

    def test_scoped_integrity_bound_to_files_and_invocation(self):
        uid = self.file.stat().st_uid
        self.assertNotEqual(uid, 0)
        name = "lab.probe.service"
        self.manager.p.label.return_value = "lab.probe"
        unit = self.file.parent / name
        unit.write_text("synthetic")
        unit.chmod(0o600)
        self.manager.file.return_value = unit
        receipt = dict(probe=dict(files={name:hashlib.sha256(unit.read_bytes()).hexdigest()}))
        good = (f"Id={name}\nInvocationID={'a'*32}\nFragmentPath={unit}\n"
                "DropInPaths=\nNeedDaemonReload=no")
        self.manager.command.return_value = good
        with self.assertRaises(ValueError):
            inventory(self.manager, receipt, host=True)
        evidence = inventory(self.manager, receipt, host=False)
        self.file.write_text(json.dumps(dict(integrity=evidence, at=int(time.time()))))
        def check():
            with redirect_stdout(io.StringIO()):
                deploy.verify_scoped(self.manager, receipt, self.file.parent)
        check()
        # A confined private edit uses evidence, not sudo or lifecycle calls;
        # stdout must remain a single machine-readable report from the caller.
        d = deploy.Deployment(self.plan, self.manager)
        commit = Mock()
        with patch.object(deploy, "root_hidden", return_value=True), redirect_stdout(io.StringIO()) as out:
            d.execute(receipt, receipt, commit=commit, local_only=True)
        self.assertEqual(out.getvalue(), "")
        commit.assert_called_once()
        self.manager.authorize.assert_not_called()
        self.manager.control.assert_not_called()
        for bad in ("",good.replace("a"*32,"b"*32),good+"\nDropInPaths=override",
                    good.replace("Reload=no","Reload=yes"),good.replace(str(unit),"/other")):
            self.manager.command.return_value = bad
            with self.assertRaises(ValueError):
                check()
        self.manager.command.return_value = good
        unit.write_text("changed")
        with self.assertRaises(ValueError):
            check()
        self.file.write_text(json.dumps(dict(integrity=evidence, at=0)))
        with self.assertRaisesRegex(ValueError, "stale"):
            check()
        with patch.object(deploy, "root_hidden", return_value=True), self.assertRaisesRegex(ValueError, "stale"):
            d.execute(receipt, receipt, commit=commit, local_only=True)
        commit.assert_called_once()

    def test_unknown_ownership_is_never_trusted(self):
        manager = Manager(self.plan)
        with patch.object(manager, "file", return_value=self.file):
            with self.assertRaisesRegex(ValueError, "cannot verify root ownership"):
                manager.verify("mount", {"test": "ignored"})

    def test_storage_and_inbound_are_separate(self):
        self.data["inbound_health"] = "stale"
        self.assertEqual(self.report()[0], 0)
        self.assertNotEqual(self.report(None)[0], 0)
        for key, value in (("unavailable", ["test"]), ("server", False),
                           ("mount", False), ("reserve_ok", False)):
            with patch.dict(self.data["attachments"], {key: value}):
                self.assertNotEqual(self.report()[0], 0)

    def test_slow_or_failed_storage_never_signals(self):
        with patch.object(runtime.sp, "run", side_effect=runtime.sp.TimeoutExpired("test", 1)):
            for _ in range(4):
                runtime.probe(self.plan, self.manager)
        self.manager.signal.assert_not_called()
        self.assertEqual(json.loads(self.file.read_text())["inbox"], {})
        self.assertEqual(json.loads(self.file.with_name("strikes.json").read_text())["channel"]["count"], 0)
        self.assertNotEqual(self.report()[0], 0)


if __name__ == "__main__":
    unittest.main()
