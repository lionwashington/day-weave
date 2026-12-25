"""Synthetic root only. No live credentials, scheduler or administrative calls."""

import fcntl
import io
import json
from datetime import datetime
import os
from contextlib import redirect_stdout
import plistlib
import shutil
import subprocess as sp
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SRC = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SRC / "shared/ops"))
sys.path.insert(0, str(SRC / "cron/ops"))
import managed  # noqa: E402
import cron_report  # noqa: E402
import config_routes as routes  # noqa: E402
import service_deploy as deploy  # noqa: E402
import service_plan as plan  # noqa: E402
from service_deploy import Deployment, changes, describe  # noqa: E402
from service_host import Manager  # noqa: E402
from service_runtime import strike  # noqa: E402


class FakeOS(Manager):
    def __init__(self, p):
        super().__init__(p)
        self.directory = p.root / "fake-os"
        self.directory.mkdir(exist_ok=True)
        self.running = set()
        self.events = []
        self.fail = None

    def command(self, *a, **kw):
        raise AssertionError("real OS operation forbidden")

    def check_legacy(self):
        pass

    def validate(self):
        pass

    def reload(self):
        pass

    def enable(self, *a):
        pass

    def pid(self, k):
        return None

    def active(self, k):
        return k in self.running

    def control(self, action, k):
        self.events.append((action, k))
        if self.fail == (action, k):
            self.fail = None
            raise ValueError("simulated control failure")
        if action == "stop":
            self.running.discard(k)
        else:
            self.running.add(k)

    def install(self, r, n, text):
        with self.file(r, n).open("x") as f:
            f.write(text)

    def remove(self, r, n):
        self.file(r, n).unlink()

    def verify(self, r, files):
        for n, h in files.items():
            if plan.digest(self.file(r, n)) != h:
                raise ValueError("foreign unit")

    def absent(self, r, files):
        if any(self.file(r, n).exists() for n in files):
            raise ValueError("foreign unit")


TASKS = """version: 1
jobs:
  - name: sample
    schedule: "daily 07:03"
    kind: shell
    command: "echo private-canary"
  - name: weekly
    schedule: "15 1 * * 7"
    kind: shell
    command: "true"
  - name: channel-daemon-keepalive
    schedule: "every 1m"
    kind: ka-cli
    command: "channel start"
  - name: disabled
    enabled: false
    schedule: "every 1m"
    kind: shell
    command: "true"
"""


class Lab(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(
            prefix="test % ", dir="/tmp" if sys.platform == "darwin" else None
        )
        self.addCleanup(tmp.cleanup)
        self.root = root = Path(tmp.name).resolve()
        self.cfg = root / "config"
        self.cfg.mkdir()
        for folder in ["shared", "workshop", "cron"]:
            (root / folder).symlink_to(SRC / folder)
        (root / "kb/mcp/kb").mkdir(parents=True)
        (root / "kb/mcp/kb/daemon.sh").touch(mode=0o700)
        for k in ("telegram", "lark"):
            folder = root / "channels" / (k + "-daemon")
            folder.mkdir(parents=True)
            (folder / "daemon.sh").touch(mode=0o700)
        (self.cfg / "cron.yaml").write_text(TASKS)
        (self.cfg / "workshop.yaml").write_text("session: lab\n")
        (self.cfg / "copyparty-inbox.json").write_text("{}")
        self.env = dict(
            PATH=os.environ["PATH"],
            KA_HOME=str(root),
            KA_CONFIG_DIR=str(self.cfg),
            KA_STATE_DIR=str(root / "state"),
            SYNTHETIC="private-canary",
        )
        ctx = patch.dict(os.environ, self.env, clear=True)
        ctx.start()
        self.addCleanup(ctx.stop)
        # Model an ordinary host by default even in a namespaced CI runner.
        visibility = patch.object(deploy, "root_hidden", return_value=False)
        visibility.start()
        self.addCleanup(visibility.stop)
        self.channel("telegram")

    def channel(self, kind):
        (self.cfg / "config.yaml").write_text("channel_kind: " + kind + "\n")


    def cron_fixture(self, backend):
        p = plan.Plan(backend)
        m = FakeOS(p)
        d = Deployment(p, m)
        d.execute({}, describe(p))
        m.events.clear()
        os.environ.update(HOME=str(self.root), KA_CRON_LOG_DIR=str(self.root / "logs"))
        return m, d

    def run_cron(self, m, *args, busy=False):
        out = io.StringIO()
        with (patch.object(managed, "Manager", return_value=m),
              patch.object(m, "authorize"),
              patch.object(m, "pid", return_value=321 if busy else None),
              redirect_stdout(out)):
            rc = managed.main(m.p.backend, list(args))
        self.assertNotIn("private-canary", out.getvalue())
        return rc, out.getvalue()

    def route_fixture(self, kind, backend):
        self.channel(kind)
        reader = self.root / "kb/core/dist/config-cli.js"
        reader.parent.mkdir(parents=True, exist_ok=True)
        reader.write_text("console.log('kb.capture.mates:duplicate')")
        path = self.cfg / "config.yaml"
        initial = path.read_text() + (
            "kb:\n  capture:\n    mates: [alpha, beta]\n"
            "channels:\n  capture:\n    - beta\n    - alpha\n"
            "  inject: [other]\n  " + kind + ":\n    port: 1111\n")
        path.write_text(initial)
        m, d = self.cron_fixture(backend)
        return m, d, path, initial

    def upgrade(self, manager, *, execute=True, ready="ready"):
        with (patch.object(routes, "Manager", return_value=manager),
              patch.object(manager, "authorize") as auth,
              patch.object(routes, "status", return_value=ready),
              patch.object(routes.time, "sleep")):
            result = routes.migrate(shutil.which("node"), manager.p.backend,
                                    execute=execute, reloaded=True)
            self.assertEqual(auth.call_count, int(execute and result["requires_host"]))
            return result

    def test_maintenance_lock_waits_and_rechecks_before_write(self):
        m, d, path, old = self.route_fixture("telegram", "systemd")
        with (d.directory / "apply.lock").open("a") as other:
            fcntl.flock(other, fcntl.LOCK_SH)
            def release(_):
                path.write_text(old + "# concurrent edit\n")
                fcntl.flock(other, fcntl.LOCK_UN)
            with (patch.object(deploy, "time", wraps=deploy.time) as clock,
                  patch.object(m, "authorize") as auth, patch.object(routes, "Manager", return_value=m),
                  self.assertRaisesRegex(ValueError, "private inputs changed")):
                clock.sleep.side_effect = release
                routes.migrate(shutil.which("node"), "systemd", execute=True, reloaded=True)
            clock.sleep.assert_called_once()
            auth.assert_not_called()
        self.assertFalse(m.events)
        self.assertFalse(d.journal.exists())
        self.assertEqual(path.read_text(), old + "# concurrent edit\n")

    def test_cli_lock_diagnostic_and_recovery(self):
        path = self.cfg / "config.yaml"
        old = "memory: {frozen_snapshot: true}\nother: private-canary\n"
        path.write_text(old)
        directory = self.root / "state/service-deployment"
        directory.mkdir(parents=True)
        def run():
            return sp.run([self.root / "shared/bin/ka", "config", "migrate", "--readers-reloaded", "--execute"],
                          stdin=sp.DEVNULL, capture_output=True, text=True, timeout=25)
        with (directory / "apply.lock").open("a") as other:
            fcntl.flock(other, fcntl.LOCK_SH)
            busy = run()
        self.assertNotEqual(busy.returncode, 0)
        self.assertIn("deployment lock busy", busy.stderr)
        self.assertNotIn("authorization", busy.stderr)
        self.assertNotIn("private-canary", busy.stderr + busy.stdout)
        self.assertEqual(path.read_text(), old)
        self.assertFalse(list(self.root.glob("state/routing-*")))
        retry = run()
        self.assertEqual(retry.returncode, 0, retry.stderr)
        self.assertIn('"requires_host": false', retry.stdout)
        self.assertEqual(path.read_text(), "other: private-canary\n")
        self.assertEqual(len(list(self.root.glob("state/routing-*"))), 1)

    def test_host_auth_error_has_no_command_output(self):
        p = plan.Plan("systemd")
        m = Manager(p)
        with (patch.dict(os.environ, self.env, clear=True), patch.object(sys.stdin, "isatty", return_value=True),
              patch.object(sys.stdout, "isatty", return_value=True), patch("service_host.os.getppid", return_value=2),
              patch.object(m, "command", side_effect=ValueError("private-canary")) as sudo,
              self.assertRaisesRegex(ValueError, "sudo -v") as denied):
            m.authorize()
        sudo.assert_called_once_with("/usr/bin/sudo", "-n", "-v")
        self.assertNotIn("private-canary", str(denied.exception))
        self.assertFalse(m.admin)

    def test_local_apply_never_controls_services(self):
        m, d = self.cron_fixture("systemd")
        current = d.current()
        with (patch.object(deploy, "Manager", return_value=m),
              patch.object(m, "authorize", side_effect=ValueError("need host")) as auth,
              redirect_stdout(io.StringIO()) as out):
            with (d.directory / "apply.lock").open("a") as other:
                fcntl.flock(other, fcntl.LOCK_SH)
                with patch.object(deploy, "time", wraps=deploy.time) as clock:
                    clock.sleep.side_effect = lambda _: fcntl.flock(other, fcntl.LOCK_UN)
                    deploy.cli("systemd", ["apply", "--execute"])
                clock.sleep.assert_called_once()
            self.assertIn('"requires_host": false', out.getvalue())
            auth.assert_not_called()
            self.channel("lark")
            with self.assertRaisesRegex(ValueError, "need host"):
                deploy.cli("systemd", ["apply", "--execute"])
            auth.assert_called_once()
            with self.assertRaisesRegex(ValueError, "local operation"):
                d.execute(current, {}, local_only=True)
        self.assertFalse(m.events)
        self.assertEqual(current, d.current())

    def test_private_preview_fails_closed_on_policy_changes(self):
        edit = routes.RoutingEdit.__new__(routes.RoutingEdit)
        edit.plan = dict(capture="none", inject=False, removed=["memory.frozen_snapshot"], fields=[])
        self.assertTrue(edit.private_only())
        for extra in (dict(capture="duplicate"), dict(inject=True), dict(fields=["kb.path"]),
                      dict(fields=["kb.retrieval"]), dict(removed=["future.key"])):
            with patch.dict(edit.plan, extra):
                self.assertFalse(edit.private_only())

    def test_cron_description_only_is_local_not_command_or_recipient(self):
        m, d = self.cron_fixture("launchd")
        with (patch.object(managed, "Manager", return_value=m), redirect_stdout(io.StringIO()),
              patch.object(m, "authorize", side_effect=ValueError("need host")) as auth):
            def run(*args):
                managed.main("launchd", ["update", "sample", *args, "--execute"])
            run("--description", "label")
            auth.assert_not_called()
            saved = (self.cfg / "cron.yaml").read_text()
            self.assertIn("label", saved)
            for args in (["--command", "echo changed"], ["--description", "label", "--kind", "inject-prompt",
                         "--mate", "different"], ["--schedule", "daily 08:00"]):
                with self.assertRaisesRegex(ValueError, "need host"):
                    run(*args)
            self.assertEqual(auth.call_count, 3)
            self.assertEqual((self.cfg / "cron.yaml").read_text(), saved)
        self.assertFalse(m.events)

    def test_routing_snapshot_only_keeps_managed_services_running(self):
        for backend in ("systemd", "launchd"):
            with self.subTest(backend=backend):
                path = self.cfg / "config.yaml"
                base = ("channel_kind: telegram\nchannels:\n  telegram:\n    port: 12345\n\n"
                        "kb: {capture: {mates: [first]}, path: /tmp/synthetic}\n")
                original = base.replace("kb:", "memory:\n  frozen_snapshot: true\n\nkb:")
                path.write_text(original)
                m, d = self.cron_fixture(backend)
                before = d.current()
                preview = self.upgrade(m, execute=False)
                self.assertEqual(preview["removed"], ["memory.frozen_snapshot"])
                self.assertEqual(preview["services"], [])
                self.assertFalse(preview["requires_host"])
                self.assertEqual(path.read_text(), original)
                report = self.upgrade(m)
                self.assertEqual(path.read_text(), base)
                self.assertEqual((m.p.state / report["backup"]).read_text(), original)
                self.assertEqual(before, describe(m.p))
                self.assertFalse(self.upgrade(m)["changed"])
                self.assertFalse(m.events)
                d.execute(d.current(), {})

    def test_routing_kb_services_and_distill_only(self):
        reader = self.root / "kb/core/dist/config-cli.js"
        reader.parent.mkdir(parents=True, exist_ok=True)
        reader.write_text("console.log(process.argv[2] === 'check-upgrade' ? 'equivalent' : 'channels.capture:none')")
        path = self.cfg / "config.yaml"
        for backend in ("systemd", "launchd"):
            for scope in ("distill", "kb", "both", "adjacent"):
                with self.subTest(backend=backend, scope=scope):
                    old = "channel_kind: lark\ndistiller: {runtime: codex, parallelism: 3}\n"
                    if scope != "distill":
                        old += "knowledge_base_path: /tmp/synthetic\nretrieval:\n  daemon:\n    port: 18081\n"
                    if scope == "both":
                        old += "channels:\n  capture: [first]\n  lark:\n    port: 19222\n"
                    if scope == "adjacent":
                        old = ("channel_kind: lark\nknowledge_base_path: /tmp/synthetic\n"
                               "kb: {capture: {mates: []}}\n\nchannels:\n  lark:\n    port: 19222\n\n"
                               "distiller: {parallelism: 3}\n\nretrieval: {daemon: {port: 18081}}\n\nmemory: {}\n")
                    path.write_text(old)
                    m, d = self.cron_fixture(backend)
                    before = d.current()
                    expected = {"distill": [], "kb": ["kb"], "both": ["kb", "channel"], "adjacent": ["kb"]}[scope]
                    if expected:
                        m.fail = ("start", expected[-1])
                        with self.assertRaisesRegex(ValueError, "restored"):
                            self.upgrade(m)
                        self.assertEqual(path.read_text(), old)
                        self.assertEqual(d.current(), before)
                        self.assertEqual(m.running, set(before))
                        m.events.clear()
                    report = self.upgrade(m)
                    self.assertEqual(report["services"], expected)
                    self.assertEqual(report["requires_host"], bool(expected))
                    self.assertEqual(m.events, [("stop", role) for role in reversed(expected)] +
                                     [("start", role) for role in expected])
                    self.assertEqual(d.current(), describe(m.p))
                    self.assertEqual(m.p.port("kb"), 18081 if expected else 7705)
                    self.assertFalse(self.upgrade(m)["changed"])
                    path.write_text(path.read_text().replace("parallelism: 3", "parallelism: 1"))
                    self.assertEqual(d.current(), describe(m.p))
                    d.execute(d.current(), {})

    def test_routing_native_matrix(self):
        for backend in ("systemd", "launchd"):
            for kind in ("telegram", "lark"):
                with self.subTest(backend=backend, kind=kind):
                    m, d, path, old = self.route_fixture(kind, backend)
                    jobs = (self.cfg / "cron.yaml").read_bytes()
                    original = d.current()
                    self.assertEqual(self.upgrade(m, execute=False)["services"], ["channel"])
                    self.assertFalse(m.events)
                    self.assertEqual(path.read_text(), old)
                    if kind == "lark":
                        m.running.discard("channel")
                    report = self.upgrade(m)
                    self.assertEqual(report["capture"], "duplicate")
                    self.assertEqual((m.p.state / report["backup"]).read_text(), old)
                    self.assertEqual(changes(original, d.current()), ["channel"])
                    self.assertEqual(d.current(), describe(m.p))
                    self.assertIn("mates: [alpha, beta]", path.read_text())
                    self.assertNotIn("inject:", path.read_text())
                    self.assertEqual((self.cfg / "cron.yaml").read_bytes(), jobs)
                    self.assertFalse(self.upgrade(m)["changed"])
                    self.assertEqual(m.events, [("stop", "channel")] +
                                     ([("start", "channel")] if kind == "telegram" else []))
                    d.execute(d.current(), {})

    def test_routing_restore_before_restart(self):
        m, d, path, old = self.route_fixture("telegram", "systemd")
        original = d.current()
        observed = []
        control = m.control

        def inspect(action, key):
            if action == "start":
                observed.append(path.read_text())
            control(action, key)

        with patch.object(m, "control", inspect):
            for failure in ("startup", "degraded"):
                if failure == "startup":
                    m.fail = ("start", "channel")
                with self.assertRaisesRegex(ValueError, "restored"):
                    self.upgrade(m, ready=failure)
                self.assertNotIn("inject:", observed[-2])
                self.assertEqual(observed[-1], old)
                self.assertEqual(path.read_text(), old)
                self.assertEqual(d.current(), original)
                self.assertEqual(m.running, set(original))
                self.assertFalse(d.journal.exists())

    def test_routing_guard_drift_lock_and_concurrent_writer(self):
        m, d, path, old = self.route_fixture("lark", "launchd")
        with (d.directory / "apply.lock").open("a") as other:
            fcntl.flock(other, fcntl.LOCK_EX)
            with patch.object(deploy, "LOCK_WAIT_SECONDS", 0), self.assertRaisesRegex(ValueError, "in progress"):
                self.upgrade(m)
        with patch.object(routes, "Manager", return_value=m), self.assertRaisesRegex(ValueError, "host terminal"):
            with patch.dict(os.environ, {"TMUX": "synthetic"}):
                routes.migrate(shutil.which("node"), "launchd", execute=True, reloaded=True)
        path.write_text(old + "retrieval:\n  mode: fts5\n")
        # This fixture originally simulates a capture-only reader. Reject it
        # before deployment, then exercise drift with an upgraded reader.
        with self.assertRaisesRegex(ValueError, "KB reader outdated"):
            self.upgrade(m)
        (self.root / "kb/core/dist/config-cli.js").write_text(
            "console.log(process.argv[2] === 'check-upgrade' ? 'equivalent' : 'kb.capture.mates:duplicate')")
        with self.assertRaisesRegex(ValueError, "drift"):
            self.upgrade(m)
        self.assertFalse(m.events)
        path.write_text(old)
        edited = old + "# operator edit\n"
        with patch.object(m, "validate", side_effect=lambda: path.write_text(edited)):
            with self.assertRaisesRegex(ValueError, "restored"):
                self.upgrade(m)
        self.assertEqual(path.read_text(), edited)
        self.assertTrue(m.active("channel"))

    def test_routing_interrupted_after_write_does_not_claim_noop(self):
        m, d, path, old = self.route_fixture("telegram", "systemd")
        edited = "channel_kind: telegram\n# concurrent change\n"
        def edit_during_start(*args):
            path.write_text(edited)
            return "ready"
        with (patch.object(routes, "Manager", return_value=m),
              patch.object(m, "authorize"),
              patch.object(routes, "status", side_effect=edit_during_start)):
            with self.assertRaisesRegex(ValueError, "recovery incomplete"):
                routes.migrate(shutil.which("node"), "systemd", execute=True, reloaded=True)
        self.assertTrue(d.journal.exists())
        self.assertEqual(path.read_text(), edited)
        self.assertEqual(next(m.p.state.glob("routing-*/config.yaml")).read_text(), old)
        with self.assertRaisesRegex(ValueError, "unfinished deployment"):
            self.upgrade(m, execute=False)

    def test_routing_rejects_unsafe_files_and_legacy_native(self):
        path = self.cfg / "config.yaml"
        target = self.root / "outside"
        path.rename(target)
        path.symlink_to(target)
        with self.assertRaisesRegex(ValueError, "without links"):
            routes.migrate(shutil.which("node"), "systemd")
        self.assertEqual(target.read_text(), "channel_kind: telegram\n")
        (self.cfg / "native-services").write_text("systemd\n")
        with self.assertRaisesRegex(ValueError, "require v2"):
            routes.migrate(shutil.which("node"), "systemd")

    def test_cron_business_only_lifecycle(self):
        path = self.cfg / "cron.yaml"
        for backend in ("systemd", "launchd"):
            with self.subTest(backend=backend):
                path.write_text(TASKS)
                m, d = self.cron_fixture(backend)
                old = d.current()
                action = ["add", "--name", "sample2", "--schedule", "every 2h", "--disabled",
                          "--command", 'echo "# private-canary"', "--env", "NOTE=private-canary"]
                self.assertIn("preview", self.run_cron(m, *action)[1])
                self.assertEqual(path.read_text(), TASKS)
                self.run_cron(m, *action, "--execute")
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                self.assertFalse(m.events)
                self.assertIn("disabled", self.run_cron(m, "status", "sample2")[1])
                self.run_cron(m, "enable", "sample2", "--execute")
                self.assertEqual(m.events, [("start", "job.sample2")])
                self.run_cron(m, "update", "sample2", "--schedule", "daily 08:30", "--execute")
                self.assertEqual(m.events[-2:], [("stop", "job.sample2"), ("start", "job.sample2")])
                self.assertIn("daily 08:30", self.run_cron(m, "list")[1])
                self.assertNotIn("keepalive", self.run_cron(m, "list")[1])
                self.assertNotIn("private-canary", d.receipt.read_text())
                for file in m.directory.iterdir():
                    self.assertNotIn("private-canary", file.read_text())
                self.assertEqual(d.current(), describe(plan.Plan(backend)))
                m.events.clear()
                self.run_cron(m, "update", "sample2", "--command", "echo ok", "--execute")
                self.assertIn("NOTE: 'private-canary'", path.read_text())
                self.run_cron(m, "enable", "sample2", "--execute")
                self.assertFalse(m.events)
                self.run_cron(m, "disable", "sample2", "--execute")
                self.run_cron(m, "remove", "sample2", "--execute")
                self.assertEqual(m.events, [("stop", "job.sample2")])
                self.assertEqual(path.read_text(), TASKS)
                self.assertEqual(d.current(), old)
                d.execute(old, {})

    def test_prompt_mate_changes_do_not_replace_timers(self):
        path = self.cfg / "cron.yaml"
        for backend in ("systemd", "launchd"):
            with self.subTest(backend=backend):
                path.write_text(TASKS)
                m, d = self.cron_fixture(backend)
                with self.assertRaisesRegex(ValueError, "mate"):
                    self.run_cron(m, "add", "--name", "brief", "--schedule", "daily 07:00",
                                  "--kind", "inject-prompt", "--command", "private-canary", "--execute")
                with self.assertRaisesRegex(ValueError, "mate"):
                    self.run_cron(m, "update", "sample", "--kind", "inject-prompt", "--execute")
                self.assertEqual(path.read_text(), TASKS)
                self.assertFalse(m.events)
                self.run_cron(m, "add", "--name", "brief", "--schedule", "daily 07:00",
                              "--kind", "inject-prompt", "--mate", "alpha",
                              "--command", "private-canary", "--execute")
                self.assertIn("inject-prompt\talpha\t", self.run_cron(m, "list")[1])
                before = path.read_bytes()
                m.events.clear()
                change = ("update", "brief", "--mate", "beta")
                self.assertIn('"mate": "beta"', self.run_cron(m, *change)[1])
                for job, bad in (("sample", "beta"), ("brief", "../x"), ("brief", "alpha,beta")):
                    with self.assertRaisesRegex(ValueError, "mate"):
                        self.run_cron(m, "update", job, "--mate", bad, "--execute")
                self.assertEqual(path.read_bytes(), before)
                self.run_cron(m, *change, "--execute")
                self.assertIn("inject-prompt\tbeta\t", self.run_cron(m, "status", "brief")[1])
                self.run_cron(m, "update", "brief", "--kind", "shell", "--command", "true", "--execute")
                self.assertNotIn("mate:", path.read_text())
                self.assertFalse(m.events)
                self.run_cron(m, "remove", "brief", "--execute")
                self.assertEqual(path.read_text(), TASKS)
                d.execute(d.current(), {})

    def test_reenable_needs_mate_and_migration_drops_obsolete_pane(self):
        path = self.cfg / "cron.yaml"
        old = TASKS + """  - name: brief
    kind: inject-prompt
    schedule: "daily 07:00"
    command: "private-canary"
    target_pane: discarded
    enabled: false
"""
        path.write_text(old)
        m, d = self.cron_fixture("systemd")
        with self.assertRaisesRegex(ValueError, "mate"):
            self.run_cron(m, "enable", "brief", "--execute")
        self.assertEqual(path.read_text(), old)
        self.run_cron(m, "update", "brief", "--mate", "alpha", "--execute")
        self.assertNotIn("target_pane:", path.read_text())
        self.assertIn("inject-prompt\talpha\t", self.run_cron(m, "list")[1])
        self.assertFalse(m.events)
        self.run_cron(m, "enable", "brief", "--execute")
        self.assertEqual(m.events, [("start", "job.brief")])
        d.execute(d.current(), {})

    def test_cron_edit_rollback(self):
        path = self.cfg / "cron.yaml"
        for backend in ("systemd", "launchd"):
            m, d = self.cron_fixture(backend)
            base = d.current()
            args = ("update", "sample", "--schedule", "daily 23:30", "--execute")
            with self.assertRaisesRegex(ValueError, "running"):
                self.run_cron(m, *args, busy=True)
            self.assertFalse(m.events)
            m.fail = ("start", "job.sample")
            with self.assertRaisesRegex(ValueError, "restored"):
                self.run_cron(m, *args)
            with patch.object(managed, "atomic", side_effect=PermissionError):
                with self.assertRaisesRegex(ValueError, "restored"):
                    self.run_cron(m, *args)
            self.assertEqual(d.current(), base)
            self.assertEqual(m.running, set(base))
            self.assertEqual(path.read_text(), TASKS)
            self.assertFalse(d.journal.exists())
            d.execute(base, {})

    def test_cron_no_cross_job_mutation(self):
        m, d = self.cron_fixture("systemd")
        path = self.cfg / "cron.yaml"
        with (d.directory / "apply.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with patch.object(deploy, "LOCK_WAIT_SECONDS", 0), self.assertRaisesRegex(ValueError, "in progress"):
                self.run_cron(m, "disable", "sample", "--execute")
        for args in [
            ["disable", "channel-daemon-keepalive"], ["remove", "../unsafe"],
            ["add", "--name", "SAMPLE", "--command", "true", "--schedule", "every 2h"],
            ["update", "sample", "--schedule", "daily 30:00"],
            ["update", "sample", "--command", "a\n  - name: bad"],
            ["update", "sample", "--kind", "ka-cli", "--command", "channel start"],
            ["update", "weekly"], ["remove", "absent"],
        ]:
            with self.subTest(args=args), self.assertRaises(ValueError):
                self.run_cron(m, *args, "--execute")
        self.assertFalse(m.events)
        self.assertEqual(path.read_text(), TASKS)
        path.write_text(TASKS.replace("weekly", "elsewhere"))
        self.run_cron(m, "disable", "sample", "--execute")
        self.assertEqual(m.events, [("stop", "job.sample")])
        self.assertIn("job.weekly", d.current())
        self.assertIn("apply-required", self.run_cron(m, "list")[1])

    def test_brief_report_both_schedulers(self):
        for backend in ("systemd", "launchd"):
            with self.subTest(backend=backend), patch.object(cron_report, "sp") as mock:
                mock.SubprocessError = sp.SubprocessError
                mock.CalledProcessError = sp.CalledProcessError
                mock.run.return_value.stdout = b'{"mode":"enabled","source":"turns","mates":[{"health":"ok"}],"pending":0,"deferred":0,"warnings":[]}'
                (self.cfg / "cron.yaml").write_text(
                    TASKS.replace("name: sample\n", "name: runtime-rollout\n"))
                m, d = self.cron_fixture(backend)
                logs = Path(os.environ["KA_CRON_LOG_DIR"])
                logs.mkdir(exist_ok=True)
                now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                (logs / "runtime-rollout.log").write_text(
                    f"=== {now} start name=runtime-rollout kind=ka-cli ===\n"
                    'private-canary\n{"plans":[{"fresh":true}],"completed":[],"candidates":[],"deferred":[]}\n'
                    f"=== {now} exit=0 name=runtime-rollout ===\n")
                rc, output = self.run_cron(m, "report", "--json")
                self.assertEqual(rc, 0)
                self.assertTrue(json.loads(output)["ok"], output)
                pending = m.p.state / "workshop-updates/pending.json"
                pending.parent.mkdir(exist_ok=True)
                pending.write_text("private-canary")
                self.assertIn("未完成的升级事务", self.run_cron(m, "report")[1])
                pending.unlink()
                m.running.discard("job.runtime-rollout")
                self.assertIn("调度未就绪", self.run_cron(m, "report")[1])
                self.assertFalse(m.events)
                d.execute(d.current(), {})

    def test_cron_cli_and_history(self):
        backend = "launchd" if sys.platform == "darwin" else "systemd"
        m, d = self.cron_fixture(backend)
        path = self.cfg / "cron.yaml"
        cli = self.root / "shared/bin/ka"

        def call(*args):
            return sp.run([cli, "cron", *args], capture_output=True, text=True,
                          stdin=sp.DEVNULL, timeout=20)

        help_text = call("help").stdout
        self.assertIn("history", help_text)
        self.assertNotIn("uninstall", help_text)
        preview = call("disable", "sample")
        self.assertEqual(preview.returncode, 0, preview.stderr)
        self.assertIn('"mode": "preview"', preview.stdout)
        denied = call("disable", "sample", "--execute")
        self.assertIn("interactive host terminal", denied.stderr)
        self.assertNotEqual(denied.returncode, 0)
        self.assertEqual(path.read_text(), TASKS)
        self.assertNotEqual(call("install").returncode, 0)
        self.assertNotEqual(call("run", "disabled").returncode, 0)
        self.assertNotEqual(call("run", "channel-daemon-keepalive").returncode, 0)

        # Real runner, synthetic shell job. Manual output must not enter history.
        result = call("run", "sample")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("private-canary", result.stdout)
        output = call("history", "sample")
        self.assertEqual(output.returncode, 0)
        self.assertIn("manual exit=0", output.stdout)
        self.assertNotIn("private-canary", output.stdout)
        self.assertIn("unknown", self.run_cron(m, "status", "sample")[1])
        (self.root / "logs/sample.log").write_text(
            "=== 2001-02-01 00:00:00 start name=sample kind=shell ===\n"
            "private-canary\n=== 2001-02-01 00:00:01 exit=5 name=sample ===\n"
        )
        self.assertEqual(call("run", "sample").returncode, 0)
        rc, report = self.run_cron(m, "status", "sample")
        self.assertEqual(rc, 1)
        self.assertIn("scheduled", report)
        self.assertIn("exit=5", report)
        self.assertIn("scheduled exit=5", call("history", "sample").stdout)
        self.assertNotIn("private-canary", call("history", "sample").stdout)

    def test_cron_empty_catalog_and_nested_fields(self):
        path = self.cfg / "cron.yaml"
        path.unlink()
        m, d = self.cron_fixture("launchd")
        self.run_cron(m, "add", "--name", "one", "--schedule", "hourly :08",
                      "--command", "true", "--execute")
        self.run_cron(m, "remove", "one", "--execute")
        self.assertNotIn("job.one", plan.Plan("launchd").jobs)
        self.run_cron(m, "add", "--name", "one", "--schedule", "hourly :08",
                      "--command", "true", "--execute")
        path.write_text(path.read_text().replace("    command: 'true'", "    command: 'true' # keep")
                        + "    env:\n      enabled: 'no'\n# keep this too\n")
        self.run_cron(m, "update", "one", "--command", "echo ok", "--execute")
        self.assertIn("command: 'echo ok' # keep", path.read_text())
        self.assertIn("      enabled: 'no'", path.read_text())
        self.run_cron(m, "remove", "one", "--execute")
        self.assertIn("# keep this too", path.read_text())

    def test_distill_schedule_is_independent_of_legacy_interval(self):
        for backend in ("systemd", "launchd"):
            with self.subTest(backend=backend):
                config = self.cfg / "config.yaml"
                config.write_text("channel_kind: telegram\ndistiller:\n  interval: 1h\n")
                catalog = self.cfg / "cron.yaml"
                catalog.write_text(TASKS + """
  - name: kb-distill
    schedule: "every 2h"
    kind: ka-cli
    command: "kb distill --background"
""")
                m, d = self.cron_fixture(backend)
                action = ("update", "kb-distill", "--schedule", "every 30m")
                self.assertIn("preview", self.run_cron(m, *action)[1])
                self.assertFalse(m.events)
                self.run_cron(m, *action, "--execute")
                self.assertEqual(m.events, [("stop", "job.kb-distill"), ("start", "job.kb-distill")])
                self.assertIn("every 30m", self.run_cron(m, "status", "kb-distill")[1])
                files = plan.Plan(backend).files("job.kb-distill")
                if backend == "systemd":
                    timer = next(v for k, v in files.items() if k.endswith(".timer"))
                    self.assertEqual([s for s in timer.splitlines() if s.startswith("OnCalendar=")],
                                     ["OnCalendar=*-*-* *:00:00", "OnCalendar=*-*-* *:30:00"])
                else:
                    plist = plistlib.loads(next(iter(files.values())).encode())
                    self.assertEqual(plist["StartCalendarInterval"], [{"Minute": 0}, {"Minute": 30}])
                config.write_text("channel_kind: telegram\n")
                self.assertEqual(plan.Plan(backend).files("job.kb-distill"), files)
                d.execute(d.current(), {})

    def test_cron_timing(self):
        from datetime import datetime
        start = datetime(2024, 2, 28, 23, 59)
        for expr, expected in [("0 7 29 2 *", "2024-02-29 07:00"),
                               ("every 1m", "2024-02-29 00:00"),
                               ("0 3 * * 7", "2024-03-03 03:00")]:
            self.assertEqual(managed.next_plan(plan.intervals(self.root, expr), start), expected)

    def test_matrix(self):
        for backend in ["systemd", "launchd"]:
            for kind in ["telegram", "lark"]:
                self.channel(kind)
                p = plan.Plan(backend)
                self.assertEqual(p.kind, kind)
                self.assertEqual(
                    set(p.jobs),
                    {
                        "serve",
                        "mount",
                        "kb",
                        "workshop",
                        "channel",
                        "probe",
                        "recover",
                        "job.sample",
                        "job.weekly",
                    },
                )
                out = self.root / (backend + kind)
                p.export(out)
                files = list(out.iterdir())
                for path in files:
                    raw = path.read_bytes()
                    self.assertNotIn(b"private-canary", raw)
                    if backend == "launchd":
                        data = plistlib.loads(raw)
                        self.assertEqual(path.name, data["Label"] + ".plist")
                        self.assertNotEqual(data["UserName"], "root")
                        self.assertEqual(
                            bool(data.get("KeepAlive")),
                            not any(k in data for k in ["StartInterval", "StartCalendarInterval"]),
                        )
                        if ".job.weekly." in path.name:
                            self.assertEqual(
                                data["StartCalendarInterval"], [dict(Weekday=0, Hour=1, Minute=15)]
                            )
                        if sys.platform == "darwin":
                            sp.run(["plutil", "-lint", path], check=True)
                    elif ".job.weekly.timer" in path.name:
                        self.assertIn(b"OnCalendar=Sun *-*-* 01:15:00", raw)
                if backend == "systemd" and shutil.which("systemd-analyze"):
                    sp.run(["systemd-analyze", "verify", *files], check=True, capture_output=True)
                self.assertFalse((self.cfg / "native-services").exists())

    def test_bad_inputs(self):
        for value in ["every 0m", "*/0 * * * *", "0 2 1 * 2", "61 5 * * *", "1 2 3 4 6-1", "not a time"]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                plan.intervals(self.root, value)
        for text in (TASKS.replace("weekly", "sample"), TASKS.replace("weekly", "../x")):
            (self.cfg / "cron.yaml").write_text(text)
            with self.assertRaises(ValueError):
                plan.Plan("systemd")
        (self.cfg / "cron.yaml").unlink()
        self.channel("unknown")
        with self.assertRaises(ValueError):
            plan.Plan("systemd")

    def test_minimal(self):
        for f in ("cron.yaml", "workshop.yaml", "copyparty-inbox.json"):
            (self.cfg / f).unlink()
        (self.root / "kb/mcp/kb/daemon.sh").unlink()
        self.assertEqual(set(plan.Plan("launchd").jobs), {"channel", "probe"})

    def test_host_path_is_pinned_without_importing_it_into_the_caller(self):
        for backend in ("systemd", "launchd"):
            p = plan.Plan(backend)
            m = FakeOS(p)
            d = Deployment(p, m)
            base = describe(p)
            d.execute({}, base)
            other = plan.Plan(backend)
            other.env["PATH"] = other.service_path = "/synthetic/tools:/bin"
            self.assertTrue(changes(base, describe(other)))
            current = Deployment(other, m).current()
            self.assertEqual(changes(current, describe(other)), [])
            self.assertEqual(other.env["PATH"], "/synthetic/tools:/bin")
            self.assertEqual(other.service_path, p.env["PATH"])
            other.env["LANG"] = "C"
            self.assertIn("channel", changes(current, describe(other)))
            d.execute(base, {})

    def test_no_kb_profile_preserves_catalog_and_other_services(self):
        catalog = self.cfg / "cron.yaml"
        catalog.write_text(TASKS + """
  - name: kb-distill
    schedule: "every 2h"
    kind: ka-cli
    command: "kb distill --background"
  - name: renamed
    kind: ka-cli
    schedule: "daily 11:00"
    command: "kb reindex"
""")
        before = catalog.read_bytes()
        marker = self.cfg / "kb-disabled"
        for backend in ("systemd", "launchd"):
            for kind in ("telegram", "lark"):
                self.channel(kind)
                p = plan.Plan(backend)
                self.assertIn("job.kb-distill", p.jobs)
                marker.touch()
                disabled = plan.Plan(backend)
                self.assertEqual(set(p.jobs) - set(disabled.jobs),
                                 {"kb", "job.kb-distill", "job.renamed"})
                self.assertIn("job.sample", disabled.jobs)
                self.assertNotIn(disabled.label("kb"), str(disabled.files("workshop")))
                self.assertNotIn("kb", describe(disabled))
                m = FakeOS(disabled)
                d = Deployment(disabled, m)
                d.execute({}, describe(disabled))
                self.assertIn("disabled", self.run_cron(m, "status", "kb-distill")[1])
                with self.assertRaises(ValueError):
                    self.run_cron(m, "run", "renamed")
                with self.assertRaises(ValueError):
                    self.run_cron(m, "enable", "kb-distill")
                self.assertIn("scheduled", self.run_cron(m, "status", "sample")[1])
                d.execute(d.current(), {})
                marker.unlink()
                self.assertEqual(catalog.read_bytes(), before)
                self.assertEqual(p.jobs, plan.Plan(backend).jobs)

    def test_timer_dispatch_health(self):
        m = Manager(plan.Plan("systemd"))
        cases = [
            ("", "", "scheduled"),                  # new timer
            ("@99", "", "scheduled"),               # before this activation
            ("@960", "", "scheduled"),              # waiting on a dependency
            ("@940", "", "triggered-no-start"),     # never reached ExecStart
            ("@800", "@200", "triggered-no-start"), # previous run was successful
            ("@500", "@500", "scheduled"),          # a long running job
            ("@600", "@604", "scheduled"),
            ("invalid", "", "trigger-unverified"),
        ]
        for fired, started, expected in cases:
            raw = (
                f"LoadState=loaded\nActiveEnterTimestamp=@100\nLastTriggerUSec={fired}\n\n"
                f"LoadState=loaded\nActiveEnterTimestamp=\nExecMainStartTimestamp={started}"
            )
            with (self.subTest(fired=fired, started=started),
                  patch.object(m, "command", return_value=raw) as cmd,
                  patch("service_host.time.time", return_value=1000)):
                self.assertEqual(m.schedule_health("job.sample"), expected)
                self.assertEqual(cmd.call_args.args[-2:], (
                    m.p.label("job.sample") + ".timer", m.p.label("job.sample") + ".service"))
        for raw in (None, "", "LoadState=not-found", "garbage"):
            with patch.object(m, "command", return_value=raw):
                self.assertEqual(m.schedule_health("probe"), "trigger-unverified")
        other = Manager(plan.Plan("launchd"))
        with patch.object(other, "command", side_effect=AssertionError):
            self.assertEqual(other.schedule_health("job.sample"), "scheduled")

    def test_doctor_flags_missed_dispatch_but_status_only_checks_registration(self):
        m, _ = self.cron_fixture("systemd")
        m.running.add("job.sample")
        with (patch.object(deploy, "Manager", return_value=m),
              patch.object(m, "schedule_health", return_value="triggered-no-start") as check):
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(deploy.cli("systemd", ["status", "job.sample"]), 0)
                check.assert_not_called()
                self.assertEqual(deploy.cli("systemd", ["doctor", "job.sample"]), 1)
                check.assert_called_once_with("job.sample")
            self.assertIn("systemd job.sample: scheduled", out.getvalue())
            self.assertIn("systemd job.sample: triggered-no-start", out.getvalue())
            self.assertEqual(m.events, [])

    def test_health_counter(self):
        last = {}
        for t in (1, 60, 120, 3601, 3661, 3721):
            last, act = strike(last, 44, "unresponsive", t, 3600)
            self.assertEqual(act, t == 3721)
        for state in ["ready", "stopped", "foreign", "degraded", "stale", "attachments-degraded"]:
            self.assertFalse(strike(last, 44, state, 3800, 0)[1])
        self.assertFalse(strike(last, 45, "unresponsive", 3800, 0)[1])

    def test_deploy_rollback_and_selective_update(self):
        for system in ["systemd", "launchd"]:
            self.channel("telegram")
            p = plan.Plan(system)
            m = FakeOS(p)
            d = Deployment(p, m)
            base = describe(p)
            d.execute({}, base)
            self.assertEqual(m.running, set(base))
            self.assertEqual(d.current(), base)
            self.assertNotIn("private-canary", d.receipt.read_text())
            m.events.clear()
            d.execute(d.current(), base)
            self.assertFalse(m.events)
            self.channel("lark")
            p = plan.Plan(system)
            d = Deployment(p, m)
            update = describe(p)
            self.assertEqual(changes(base, update), ["channel"])
            m.fail = ("start", "channel")
            with self.assertRaisesRegex(ValueError, "restored"):
                d.execute(base, update)
            self.assertEqual(m.running, set(base))
            self.assertEqual(d.current(), base)
            self.assertFalse(d.journal.exists())
            m.events.clear()
            d.execute(base, update)
            self.assertEqual(m.events, [("stop", "channel"), ("start", "channel")])
            self.assertEqual(d.current(), update)
            d.execute(update, {})
            self.assertFalse(m.running or p.marker.exists() or list(m.directory.iterdir()))
            self.assertTrue((self.cfg / "cron.yaml").exists())

    def test_failure_during_first_install(self):
        p = plan.Plan("systemd")
        m = FakeOS(p)
        d = Deployment(p, m)
        for key in p.jobs:
            m.fail = ("start", key)
            with self.assertRaisesRegex(ValueError, "restored"):
                d.execute({}, describe(p))
            self.assertFalse(m.running or list(m.directory.iterdir()) or p.marker.exists())
        d.journal.write_text("{}")
        with self.assertRaisesRegex(ValueError, "unfinished"):
            d.current()

    def test_denied_first_write_does_not_request_privileged_rollback(self):
        p = plan.Plan("systemd")
        m = FakeOS(p)
        d = Deployment(p, m)
        with patch.object(m, "install", side_effect=PermissionError), patch.object(m, "reload") as reload:
            with self.assertRaisesRegex(ValueError, "no changes"):
                d.execute({}, describe(p))
            reload.assert_not_called()
        self.assertFalse(m.events or d.journal.exists() or p.marker.exists())

    def test_foreign_file_refusal(self):
        p = plan.Plan("launchd")
        m = FakeOS(p)
        f = m.directory / next(iter(p.files("channel")))
        f.write_text("foreign")
        with self.assertRaisesRegex(ValueError, "foreign"):
            Deployment(p, m).execute({}, describe(p))
        self.assertEqual(f.read_text(), "foreign")
        self.assertFalse(m.events)

    def test_cli_preview_and_denial(self):
        ka = self.root / "shared/bin/ka"

        def call(*args):
            return sp.run(
                [ka, "services", *args], stdin=sp.DEVNULL, capture_output=True, text=True, timeout=12
            )

        preview = call("install")
        self.assertEqual(preview.returncode, 0, preview.stderr)
        self.assertIn('"mode": "preview"', preview.stdout)
        self.assertNotIn("private-canary", preview.stdout + preview.stderr)
        self.assertNotEqual(call("install", "--execute").returncode, 0)
        self.assertFalse((self.cfg / "native-services").exists())
        out = self.root / "preview"
        self.assertEqual(call("export", out).returncode, 0)
        self.assertTrue(list(out.iterdir()))
        (self.cfg / "native-services").write_text("invalid:v2")
        self.assertNotEqual(call("start", "kb").returncode, 0)
        self.assertNotEqual(call("start", "channel").returncode, 0)
        self.assertNotEqual(call("run", "probe").returncode, 0)

    def test_schedule_update_no_storage_churn(self):
        p = plan.Plan("systemd")
        m = FakeOS(p)
        d = Deployment(p, m)
        d.execute({}, describe(p))
        m.events.clear()
        (self.cfg / "cron.yaml").write_text(TASKS.replace("07:03", "07:09").replace("weekly", "monthly"))
        p = plan.Plan("systemd")
        d = Deployment(p, m)
        d.execute(d.current(), describe(p))
        self.assertEqual(
            m.events,
            [
                ("stop", "job.weekly"),
                ("stop", "job.sample"),
                ("start", "job.sample"),
                ("start", "job.monthly"),
            ],
        )
        self.assertFalse(any("weekly" in x.name for x in m.directory.iterdir()))

    def test_foreground_entry_protected(self):
        from service_runtime import foreground

        p = plan.Plan("launchd")
        m = FakeOS(p)
        for key in p.jobs:
            with self.assertRaisesRegex(ValueError, "registered job"):
                foreground(p, m, key)

    def test_noop_must_still_detect_drift(self):
        p = plan.Plan("systemd")
        m = FakeOS(p)
        d = Deployment(p, m)
        snapshot = describe(p)
        d.execute({}, snapshot)
        m.events.clear()
        m.file("channel", next(iter(p.files("channel")))).write_text("foreign")
        with self.assertRaisesRegex(ValueError, "foreign"):
            d.execute(d.current(), snapshot)
        self.assertFalse(m.events)

    def test_launchd_identity_ignores_nested_pid_and_rejects_uncertain_state(self):
        p = plan.Plan("launchd")
        m = Manager(p)
        file = m.directory / (p.label("channel") + ".plist")
        raw = f"system/job = {{\n\tpath = {file}\n\tenvironment = {{\n\t\tpid = 333\n\t}}\n"
        with patch.object(m, "command") as ctl:
            ctl.return_value = raw + "\tstate = waiting\n}"
            self.assertTrue(m.active("channel"))
            self.assertIsNone(m.pid("channel"))
            ctl.return_value = raw + "\tstate = running\n\tpid = 215\n}"
            self.assertEqual(m.pid("channel"), 215)
            for bad in (raw + "\tstate = running\n}", raw + "\tpid = 23\n\tpid = 25\n}",
                        raw.replace(".plist", ".other") + "\tpid = 23\n}"):
                ctl.return_value = bad
                with self.assertRaises(ValueError):
                    m.pid("channel")
        with patch("service_host.sp.run") as run:
            run.return_value.returncode = 113
            self.assertFalse(m.active("channel"))
            run.return_value.returncode = 1
            with self.assertRaises(ValueError):
                m.active("channel")

    def test_native_control_contract(self):
        for backend in ("systemd", "launchd"):
            p = plan.Plan(backend)
            m = Manager(p)
            with patch.object(m, "command") as ctl:
                for role in ["channel", "job.sample"]:
                    file = m.directory / (p.label(role) + ".plist")
                    ctl.return_value = "215" if m.linux else f"system/job = {{\n\tpath = {file}\n\tpid = 215\n}}"
                    self.assertEqual(m.pid(role), 215)
                    self.assertIn(
                        p.label(role) + ".service" if m.linux else "system/" + p.label(role),
                        ctl.call_args.args,
                    )
                with patch.object(m, "active", side_effect=[False, True]):
                    m.control("start", "job.sample")
                    if m.linux:
                        ctl.assert_called_with(
                            m.ctl, "--no-ask-password", "start", p.unit("job.sample"), change=True
                        )
                    else:
                        ctl.assert_called_with(
                            m.ctl,
                            "bootstrap",
                            "system",
                            m.directory / (p.label("job.sample") + ".plist"),
                            change=True,
                        )
                with (
                    patch.object(m, "active", side_effect=[False] if m.linux else [True, False]),
                    patch.object(m, "pid", return_value=None),
                ):
                    m.control("stop", "channel")
                    self.assertIn("stop" if m.linux else "bootout", ctl.call_args.args)
                ctl.reset_mock()
                with self.assertRaises(ValueError):
                    m.file("job.../escape", "forbidden")
                ctl.assert_not_called()

    def test_active_job_blocks_update(self):
        p = plan.Plan("systemd")
        m = FakeOS(p)
        d = Deployment(p, m)
        old = describe(p)
        d.execute({}, old)
        m.events.clear()
        with patch.object(m, "pid", side_effect=lambda role: 231 if role == "job.sample" else None):
            with self.assertRaisesRegex(ValueError, "scheduled job"):
                d.execute(old, {})
        self.assertFalse(d.journal.exists() or m.events)

    def test_slow_mount_defers_panes_not_text_forever(self):
        from service_runtime import run_registered

        p = plan.Plan("systemd")
        m = FakeOS(p)
        with (
            patch("os.chdir"),
            patch("os.execv") as launch,
            patch("service_runtime.time.time") as clock,
            patch(
                "service_runtime.status",
                side_effect=lambda p, r, pid: "ready" if r == "workshop" else "attachments-degraded",
            ),
        ):
            for now in (0, 60, 119):
                clock.return_value = now
                run_registered(p, m, "recover")
            launch.assert_not_called()
            clock.return_value = 121
            run_registered(p, m, "recover")
            launch.assert_called_once()

    def test_schedules_wait_during_transaction(self):
        from service_runtime import foreground

        p = plan.Plan("launchd")
        m = FakeOS(p)
        d = Deployment(p, m)
        d.directory.mkdir(parents=True)
        d.journal.write_text("{}")
        with (
            patch("os.getppid", return_value=1),
            patch.object(m, "pid", return_value=os.getpid()),
            patch("os.execv") as launch,
            patch("service_runtime.probe") as probe,
            patch("os.chdir"),
        ):
            for key in ("probe", "recover", "job.sample"):
                foreground(p, m, key)
            launch.assert_not_called()
            probe.assert_not_called()

    def test_malformed_trigger_refused(self):
        for bad in [
            TASKS.replace("  - name: weekly", "   - name: weekly"),
            TASKS.replace("jobs:", "items:"),
            TASKS.replace("weekly", ""),
        ]:
            (self.cfg / "cron.yaml").write_text(bad)
            with self.assertRaises(ValueError):
                plan.Plan("systemd")

    def test_stale_scheduler_does_not_dispatch(self):
        from service_runtime import foreground

        p = plan.Plan("launchd")
        key = "job.sample"
        m = FakeOS(p)
        d = Deployment(p, m)
        d.directory.mkdir(parents=True)
        env = plistlib.loads(next(iter(p.files(key).values())).encode())["EnvironmentVariables"]
        (self.cfg / "cron.yaml").write_text(TASKS.replace("07:03", "08:30"))
        newer = plan.Plan("launchd")
        with (
            patch.dict(os.environ, env),
            patch("os.getppid", return_value=1),
            patch.object(m, "pid", return_value=os.getpid()),
            patch("service_runtime.run_registered") as dispatch,
        ):
            with self.assertRaisesRegex(ValueError, "stale timer"):
                foreground(newer, m, key)
            dispatch.assert_not_called()
            foreground(p, m, key)
            dispatch.assert_called_once()
        (self.cfg / "cron.yaml").write_text(TASKS.replace("weekly", "SAMPLE"))
        with self.assertRaises(ValueError):
            plan.Plan("launchd")


if __name__ == "__main__":
    unittest.main()
