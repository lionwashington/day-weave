"""Synthetic calendar, receipts and foreground/scheduled cron paths only."""
import json
import os
import subprocess as sp
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

SRC = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SRC / "cron/ops"))
import cron_report as report

BACKUP = "openclaw-ws-backup"
SHA = "a" * 40
VERIFIED = json.dumps(dict(event="verified", head=SHA, remote_head=SHA))
STAGED = '{"event":"failed","reason":"preexisting_staged_changes_preserved"}'
DAY = [{"Hour": 3, "Minute": 0}]
NOW = datetime(2032, 2, 10, 7, 5)


class TestReport(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.root = Path(d.name).resolve()
        self.env = dict(PATH=os.environ["PATH"], KA_HOME=str(self.root), KA_CONFIG_DIR=str(self.root / "config"),
                        KA_STATE_DIR=str(self.root / "state"), KA_CRON_LOG_DIR=str(self.root), NVM_DIR=str(self.root))
        ctx = patch.dict(os.environ, {**self.env, "HOME": os.environ["HOME"]}, clear=True)
        ctx.start()
        self.addCleanup(ctx.stop)

    def event(self, stamp, body, rc=0, name=BACKUP, manual=False):
        tag = " manual" if manual else ""
        with (self.root / (name + ".log")).open("a") as log:
            print(f"=== {stamp}:01 start name={name} kind=shell{tag} ===", body, sep="\n", file=log)
            if rc is not None:
                print(f"=== {stamp}:09 exit={rc} name={name}{tag} ===", file=log)

    def read(self, name=BACKUP, schedule=DAY, now=NOW, running=False):
        return report.latest(name, schedule, report.runs(name, now), now, running)

    def test_missing_staged_and_catch_up(self):
        self.event("2032-02-09 03:00", VERIFIED)
        self.assertEqual(self.read()["status"], "missing")
        self.event("2032-02-10 03:00", STAGED, 1)
        self.assertEqual(self.read()["status"], "staged")
        self.event("2032-02-10 06:00", "", manual=True)
        self.assertEqual(self.read()["status"], "unverified")
        self.event("2032-02-10 06:30", "ka-result: ok", manual=True)
        self.assertTrue(self.read()["manual"])
        self.assertEqual(self.read()["status"], "ok")

    def test_unverified_and_incomplete(self):
        self.event("2032-02-10 03:00", VERIFIED.replace(SHA, "0"*40, 1))
        self.assertEqual(self.read()["status"], "unverified")
        self.event("2032-02-10 04:00", VERIFIED, 1)
        self.assertEqual(self.read()["status"], "failed")
        self.event("2032-02-10 05:00", VERIFIED, None)
        self.assertEqual(self.read()["status"], "incomplete")

    def test_brief_not_checking_its_own_delivery(self):
        name = "daily-brief"
        self.event("2032-02-09 07:00", "ka-result: ok", name=name)
        self.event("2032-02-10 07:00", "", None, name)
        self.assertEqual(self.read(name, [{"Hour": 7, "Minute": 0}], running=True)["status"], "ok")

    def test_half_hour_grace_then_missed(self):
        name = "kb-distill"
        schedule = [{"Minute": 0}, {"Minute": 30}]
        self.event("2032-02-10 06:30", "kb-distill: worker 12 finished with status=done", name=name)
        self.assertEqual(self.read(name, schedule, NOW.replace(minute=0, second=30))["status"], "ok")
        self.assertEqual(self.read(name, schedule)["status"], "missing")
        self.event("2032-02-10 07:00", "distill-bg: pid=1", name=name)
        self.assertEqual(self.read(name, schedule)["status"], "unverified")

    def test_rollout(self):
        row = dict(plans=[dict(fresh=True)], candidates=[], completed=[], deferred=[])
        check = lambda: report.outcome("runtime-rollout", [json.dumps(row)])
        self.assertEqual(check(), "ok")
        row["plans"][0]["fresh"] = False
        self.assertEqual(check(), "unverified")
        row["deferred"] = ["private-canary"]
        self.assertEqual(check(), "deferred")
        self.assertEqual(report.outcome("runtime-check", ['{"codex":{"error":"failed"}}']), "unverified")

    def test_capture_health(self):
        data = dict(mode="enabled", source="turns", mates=[dict(health="ok"), dict(health="ok")],
                    pending=1, deferred=0, warnings=[])
        self.assertEqual(report.check_capture(json.dumps(data))["status"], "ok")
        data["mates"][1]["health"] = "stale"
        self.assertEqual(report.check_capture(json.dumps(data))["status"], "stale")
        data["deferred"] = "private-canary"
        self.assertEqual(report.check_capture(json.dumps(data)), {"status": "unverified"})

    def test_unrelated_stdout_cannot_verify_backup(self):
        self.event("2032-02-10 03:00", "ka-result: ok")
        self.assertEqual(self.read()["status"], "unverified")

    def test_running_does_not_hide_overdue(self):
        self.event("2032-02-09 03:00", "", None)
        self.assertEqual(self.read(running=True)["status"], "missing")

    def test_manual_runner_retains_only_verdict(self):
        for part in ["shared", "cron"]:
            (self.root / part).symlink_to(SRC / part)
        cfg = self.root / "config"
        cfg.mkdir()
        (cfg / "native-services").write_text("systemd:v2\n")
        (cfg / "cron.yaml").write_text(f'jobs:\n  - name: {BACKUP}\n    kind: shell\n'
                                       '    schedule: "daily 03:00"\n    command: "bash synthetic.sh"\n')
        (self.root / "synthetic.sh").write_text("echo private-canary\necho '" + VERIFIED + "'\n")
        result = sp.run(["bash", SRC / "cron/ops/cron-run.sh", BACKUP, "--foreground"], cwd=self.root,
                        capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("private-canary", result.stdout)
        log = (self.root / (BACKUP + ".log")).read_text()
        self.assertNotIn("private-canary", log)
        self.assertNotIn(SHA, log)
        self.assertEqual(report.runs(BACKUP, datetime.now())[-1]["result"], "ok")


if __name__ == "__main__":
    unittest.main()
