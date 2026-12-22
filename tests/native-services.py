"""Non-privileged native jobs: real manifests and processes, fake OS control."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import plistlib
import shutil
import socket
import subprocess as sp
import sys
import tempfile
import unittest
from unittest.mock import patch, Mock

SRC = Path(__file__).resolve().parents[1]


def load(name):
    spec = importlib.util.spec_from_file_location(name, SRC / f"shared/ops/{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Services(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="native test % ")
        self.addCleanup(tmp.cleanup)
        self.root = root = Path(tmp.name).resolve()
        (root / "shared").symlink_to(SRC / "shared")
        (root / "config").mkdir()
        shutil.copyfile(SRC / "config/copyparty-inbox.example.json", root / "config/copyparty-inbox.json")
        self.env = dict(KA_HOME=str(root), KA_CONFIG_DIR=str(root/"config"), KA_STATE_DIR=str(root/"state"),
                        PATH=os.environ["PATH"], FAKE_PRIVATE_VALUE="do-not-include")
        with patch.dict(os.environ, self.env):
            self.jobs = load("native-services")
            self.cp = load("copyparty-inbox")

    def test_systemd(self):
        jobs = self.jobs
        jobs.MANAGER = "systemd"
        units = []
        for role in jobs.roles():
            name, data = jobs.render(role, jobs.environment(), "testsvc")
            self.assertIn(b"User=testsvc", data)
            self.assertIn(b"Restart=always", data)
            self.assertNotIn(b"do-not-include", data)
            self.assertIn(b"%%", data)
            self.assertNotIn(b"Requires=", data)
            unit = self.root / name
            unit.write_bytes(data)
            units.append(unit)
        self.assertEqual(len(units), 3)
        if shutil.which("systemd-analyze"):
            sp.run(["systemd-analyze", "verify", *units], check=True, capture_output=True)

    def test_launchdaemon(self):
        jobs = self.jobs
        jobs.MANAGER = "launchd"
        for role in jobs.roles():
            name, data = jobs.render(role, jobs.environment(), "testsvc")
            item = plistlib.loads(data)
            self.assertEqual(item["Label"] + ".plist", name)
            self.assertEqual(item["UserName"], "testsvc")
            self.assertEqual(item["Umask"], 0o077)
            self.assertTrue(item["KeepAlive"] and item["RunAtLoad"])
            self.assertEqual(item["ProgramArguments"][-2:], ["run", role])
            self.assertNotIn(b"do-not-include", data)
            self.assertEqual(item["EnvironmentVariables"]["KA_HOME"], str(self.root))
            if sys.platform == "darwin":
                sp.run(["plutil", "-lint", "-"], input=data, check=True)
        with self.assertRaises(ValueError):
            jobs.render("channel", jobs.environment(), "root")

    def test_channel_only_and_no_overwrite(self):
        self.cp.CFG.unlink()
        self.assertEqual(self.jobs.roles(), ("channel",))
        out = self.root / "new"
        with contextlib.redirect_stdout(io.StringIO()):
            self.jobs.main("render", out)
        self.assertEqual(len(list(out.iterdir())), 1)
        with self.assertRaises(FileExistsError):
            self.jobs.main("render", out)
        self.assertFalse(self.jobs.MARKER.exists())

    def test_cli_refuses_before_stop(self):
        for entry in ["ops/daemon.sh", "telegram/start.sh", "lark/start.sh",
                      "telegram/stop.sh", "lark/stop.sh"]:
            result = sp.run(["/bin/bash", SRC/"channels"/entry, "restart"],
                            env=dict(self.env, KA_INBOX_SCOPED="1"), capture_output=True)
            self.assertEqual(result.returncode, 78, entry)

    def test_invalid_marker_never_falls_back(self):
        self.jobs.MARKER.write_text("invalid")
        for entry in ["ops/daemon.sh", "telegram/start.sh", "lark/stop.sh"]:
            result = sp.run(["/bin/bash", SRC/"channels"/entry, "restart"], env=self.env,
                            capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b"expected", result.stderr)

    def test_systemd_idempotent_and_denied(self):
        j = self.jobs
        j.MANAGER = "systemd"
        j.manager = Mock(return_value=sp.CompletedProcess([], 0, "413\n"))
        j.control("start", "channel")
        self.assertEqual(j.manager.call_count, 1)
        j.manager.return_value = sp.CompletedProcess([], 1, "private")
        with self.assertRaisesRegex(ValueError, "systemd refused"):
            j.control("restart", "channel")
        self.assertEqual(j.manager.call_args.args, (*j.SYSTEMCTL, "restart", j.label("channel")+".service"))

    def test_launchctl_system_domain(self):
        j = self.jobs
        j.MANAGER = "launchd"
        label = j.label("mount")
        running = sp.CompletedProcess([], 0, "\n\tpid = 191\n")
        j.manager = Mock(return_value=running)
        self.assertEqual(j.pid("mount"), 191)
        j.control("restart", "mount")
        j.manager.assert_called_with("/bin/launchctl", "kickstart", "-k", "system/"+label)
        j.control("stop", "mount")
        j.manager.assert_called_with("/bin/launchctl", "bootout", "system/"+label)
        j.manager.side_effect = [sp.CompletedProcess([], 113, ""), running]
        j.control("restart", "mount")
        j.manager.assert_called_with("/bin/launchctl", "bootstrap", "system",
                                     "/Library/LaunchDaemons/"+label+".plist")

    def test_no_second_supervisor(self):
        cp = self.cp
        cp.init()
        self.jobs.MARKER.write_text(self.jobs.MANAGER)
        for action in ("ensure", "shutdown", "serve", "mount"):
            with self.assertRaises(ValueError):
                cp.main(action)
        with self.assertRaises(ValueError):
            self.jobs.main("run", "serve")

    def test_ready_excludes_foreign_responders(self):
        j = self.jobs
        j.pid = Mock(return_value=777)
        response = Mock(status=200)
        response.read.return_value = b'{"pid":888}'
        with (patch.dict(os.environ, self.env, clear=True),
              patch.object(sys, "path", [str(j.OPS), *sys.path]),
              patch("local_http.Local.connection") as http):
            http.return_value.getresponse.return_value = response
            self.assertFalse(j.ready("channel"))
            response.read.return_value = b'{"pid":777}'
            self.assertTrue(j.ready("channel"))
            self.assertEqual(http.call_count, 2)
            self.assertEqual(http.call_args.args[0], "channel")
            self.assertEqual(http.return_value.close.call_count, 2)

    def test_mount_waits_for_owned_listener(self):
        cp = self.cp
        cp.init()
        self.jobs.MARKER.write_text(self.jobs.MANAGER)
        cp.serving = Mock(side_effect=[False, False, True])
        cp.mount = Mock()
        with patch.object(os, "getppid", return_value=1), patch.object(cp.time, "sleep"):
            cp.native("mount", cp.configuration(), "loopback", "synthetic")
        self.assertEqual(cp.serving.call_count, 3)
        cp.mount.assert_called_once_with("loopback", "synthetic")
        self.assertEqual(cp.owned("mount"), os.getpid())

    def test_timeout_never_hands_credentials_to_unknown_server(self):
        cp = self.cp
        cp.init()
        self.jobs.MARKER.write_text(self.jobs.MANAGER)
        cp.serving = Mock(return_value=False)
        cp.mount = Mock()
        with patch.object(os, "getppid", return_value=1), patch.object(cp.time, "sleep"):
            with self.assertRaises(TimeoutError):
                cp.native("mount", cp.configuration(), "loopback", "synthetic")
        cp.mount.assert_not_called()
        self.assertIsNone(cp.owned("mount"))

    def test_managed_mount_cold_start(self):
        cp=self.cp
        cp.init()
        self.jobs.MARKER.write_text(self.jobs.MANAGER+":v2")
        cp.serving=Mock(side_effect=[False]*65+[True])
        cp.mount=Mock()
        with patch.object(os, "getppid", return_value=1), patch.object(cp.time, "sleep"):
            cp.native("mount", cp.configuration(), "loopback", "synthetic")
        cp.mount.assert_called_once_with("loopback", "synthetic")

    def test_mac_process_and_socket_contract(self):
        cp = self.cp
        cp.MAC = True
        ps = sp.CompletedProcess([], 0, f"{os.getuid()} Tue Jun  2 10:00:00 2026\n")
        local = sp.CompletedProcess([], 0, "p123\nn127.0.0.1:12345\n")
        public = sp.CompletedProcess([], 0, "p123\nn*:12345\n")
        with patch.object(sp, "run", side_effect=[ps, local, public]):
            self.assertEqual(cp.identity(123), "Tue Jun  2 10:00:00 2026")
            self.assertTrue(cp.listening(123, 12345))
            self.assertFalse(cp.listening(123, 12345))

    def test_listener_ownership(self):
        cp = self.cp
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            sock.listen()
            port = sock.getsockname()[1]
            self.assertTrue(cp.listening(os.getpid(), port))
            self.assertFalse(cp.listening(os.getppid(), port))

    def test_mac_view_policy(self):
        cp = self.cp
        with patch.object(os, "execv") as execute:
            cp.mac_launch("alpha", ["probe"], 4)
            path, args = execute.call_args.args
        self.assertEqual(path, "/usr/bin/sandbox-exec")
        self.assertIn("OWN="+str(cp.VIEW / "alpha"), args)
        self.assertIn("mac-check", args)
        profile = args[args.index("-p")+1]
        self.assertIn("deny file-read* file-write*", profile)
        self.assertNotIn(str(cp.ROOT), profile)
        cp.MAC = True
        cp.init()
        with patch.dict(os.environ, KA_INBOX_SCOPED="1"):
            with self.assertRaisesRegex(RuntimeError, "unscoped"):
                cp.main("mac-check", "alpha", "0", "probe")

    @unittest.skipUnless(sys.platform == "darwin", "requires the macOS sandbox")
    def test_real_mac_scope(self):
        cp = self.cp
        cp.init()
        for name in ("alpha", "beta"):
            (cp.VIEW/name).mkdir()
            (cp.VIEW/name/"sample").write_text(name)
        with patch.object(os, "execv") as execute:
            cp.mac_launch("alpha", ["probe"], 4)
            path, args = execute.call_args.args
        policy = [path, *args[1:args.index("-p")+2]]
        sp.run([*policy, sys.executable, "-I", "-c", """
import os, sys
from pathlib import Path
vault, view = map(Path, sys.argv[1:])
assert (view/'alpha/sample').read_text() == 'alpha'
for action in (lambda: os.listdir(view), lambda: os.listdir(vault),
               lambda: (view/'beta/sample').read_bytes(),
               lambda: (view/'alpha/sample').write_text('wrong')):
    try:
        action()
    except PermissionError:
        continue
    raise AssertionError("access should have been denied")
""", cp.VAULT, cp.VIEW], check=True, timeout=10)

    @unittest.skipUnless(sys.platform == "linux" and os.environ.get("KA_TEST_INBOX_TOOLS"),
                         "set KA_TEST_INBOX_TOOLS to a verified disposable tool directory")
    def test_real_loopback_copyparty(self):
        cp = self.cp
        tools = Path(os.environ["KA_TEST_INBOX_TOOLS"]).resolve(strict=True)
        cp.BIN.parent.mkdir()
        cp.BIN.symlink_to(tools)
        cp.tool("copyparty.py")
        cfg = cp.configuration()
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            cfg["port"] = sock.getsockname()[1]
        cp.CFG.write_text(json.dumps(cfg))
        cp.init()
        # Retain the child handle until shutdown so the test reaps its child.
        popen = sp.Popen
        children = []
        def start(*args, **kwargs):
            child = popen(*args, **kwargs)
            children.append(child)
            return child
        try:
            with contextlib.redirect_stdout(io.StringIO()), patch.object(sp, "Popen", start):
                cp.service("serve", "ensure", cfg["port"])
                process = cp.owned("serve")
                cp.service("serve", "ensure", cfg["port"])
                cp.main("check", "serve", str(process))
                with self.assertRaises(ValueError):
                    cp.main("check", "serve", str(os.getpid()))
                self.assertTrue(cp.serving(cfg["port"]))
        finally:
            cp.service("serve", "shutdown", cfg["port"])
            for child in children:
                child.wait(timeout=5)

    def test_degraded_health_no_paths(self):
        cp = self.cp
        cp.init()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            cp.health(["alpha"], cp.configuration())
        self.assertFalse(json.loads(out.getvalue())["ready"])
        self.assertEqual(json.loads(out.getvalue())["unavailable"], ["alpha"])
        self.assertNotIn(str(self.root), out.getvalue())

    def test_stale_lease_after_remount(self):
        cp = self.cp
        cp.init()
        cp.serving = Mock(return_value=True)
        cp.owned = Mock(return_value=301)
        cp.ready = Mock(return_value=True)
        cp.scope = Mock(return_value=(cp.VIEW, cp.VAULT/"locks/alpha-1"))
        with (cp.VAULT/"locks/alpha-1").open("w") as lock:
            cp.fcntl.flock(lock, cp.fcntl.LOCK_SH)
            self.assertEqual(cp.active("alpha"), cp.VIEW)
            cp.scope.return_value = cp.VIEW, cp.VAULT/"locks/alpha-2"
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                cp.health(["alpha"], cp.configuration())
            stale = json.loads(out.getvalue())
            self.assertTrue(stale["mount"])
            self.assertEqual(stale["unavailable"], ["alpha"])
            self.assertFalse(stale["ready"])


if __name__ == "__main__":
    unittest.main()
