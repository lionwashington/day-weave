"""Generate real service files with synthetic users. No launchctl/systemctl calls."""
import os
import plistlib
import pwd
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "shared/ops"))
from service_plan import Plan


def fixture(root, i, kind):
    cfg = root / "config"
    cfg.mkdir(parents=True)
    for folder in ("shared", "cron"):
        (root / folder).symlink_to(REPO / folder)
    (root / "kb/mcp/kb").mkdir(parents=True)
    (root / "kb/mcp/kb/daemon.sh").touch()
    (cfg / "workshop.yaml").touch()
    (cfg / "copyparty-inbox.json").write_text('{"port":%d}' % (18500 + i))
    (cfg / "config.yaml").write_text(f"""channel_kind: {kind}
channels:
  {kind}:
    port: {16500+i}
kb:
  path: {root}/memory
  retrieval:
    daemon:
      port: {17500+i}
""")
    (cfg / "cron.yaml").write_text("""version: 1
jobs:
  - name: kb-distill
    schedule: "every 30m"
    kind: ka-cli
    command: "kb distill --background"
""")
    return cfg


def render(root, i, backend):
    uid = 21000 + i
    identity = SimpleNamespace(pw_name=f"lab{i}", pw_dir=str(root.parent))
    env = dict(KA_HOME=str(root), HOME=str(root.parent), PATH=os.environ["PATH"],
               LOCAL_LAB_PRIVATE="do-not-export")
    with patch.dict(os.environ, env, clear=True), patch.object(os, "getuid", return_value=uid), \
            patch.object(pwd, "getpwuid", return_value=identity):
        plan = Plan(backend)
        files = {k: v for job in plan.jobs for k, v in plan.files(job).items()}
        assert plan.port("channel") == 16500 + i
        assert plan.port("kb") == 17500 + i
        return plan, files


class Services(unittest.TestCase):
    def matrix(self, backend):
        with tempfile.TemporaryDirectory(prefix="ka-", dir="/tmp") as tmp:
            names, sockets = set(), set()
            for i, kind in enumerate(("telegram", "telegram", "lark", "whatsapp")):
                root = Path(tmp).resolve() / str(i) / "ka"
                fixture(root, i, kind)
                plan, files = render(root, i, backend)
                self.assertEqual(plan.kind, kind)
                self.assertTrue(names.isdisjoint(files))
                names.update(files)
                self.assertNotIn(plan.socket, sockets)
                sockets.add(plan.socket)
                for role in ("serve", "mount", "channel", "workshop", "kb", "job.kb-distill"):
                    self.assertIn(role, plan.jobs)
                for path, text in files.items():
                    self.assertNotIn("do-not-export", text)
                    if path.endswith(".plist"):
                        p = plistlib.loads(text.encode())
                        self.assertEqual(p["UserName"], f"lab{i}")
                        self.assertEqual(p["Umask"], 0o077)
                        self.assertEqual(p["EnvironmentVariables"]["HOME"], str(root.parent))
                        self.assertEqual(p["WorkingDirectory"], str(root))
                    elif path.endswith(".service"):
                        self.assertIn(f"User=lab{i}", text.splitlines())
                        self.assertIn("UMask=0077", text.splitlines())
                        self.assertIn("WorkingDirectory=" + str(root), text.splitlines())

    def test_systemd(self):
        self.matrix("systemd")

    def test_launchd(self):
        self.matrix("launchd")


if __name__ == "__main__":
    unittest.main()
