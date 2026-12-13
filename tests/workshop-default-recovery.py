"""Integration tests: real Workshop resolver/CLI, private tmux socket, local fake channel."""
import http.server
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
CONFIG = """session: test-boot
runtime: codex
mates:
  - name: editor
    cwd: /tmp
    main: true
    runtime: antigravity
  - name: spare
    cwd: /tmp
    default: false
  - name: analyst
    cwd: /tmp
    default: true
"""


class Recovery(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = self.root = Path(tmp.name)
        ops = root / "workshop/ops"
        ops.mkdir(parents=True)
        (root / "shared").symlink_to(ROOT / "shared")
        for name in ("yaml-parse.sh", "tmux-helpers.sh", "runtimes", "default-recovery.py", "workshop-actions.sh"):
            (ops / name).symlink_to(ROOT / "workshop/ops" / name)
        self.entry = ops / "workshop-real.sh"
        self.entry.symlink_to(ROOT / "workshop/ops/workshop.sh")
        # Only substitute the provider launch, never the selection or probes.
        launcher = ops / "workshop.sh"
        launcher.write_text('''#!/bin/bash
set -eu
[[ "$1" == start ]]
mate=$2; channel=$mate; rt=codex
[[ "$mate" != editor ]] || { channel=main; rt=antigravity; }
printf '%s\\n' "$mate" >> "$KA_HOME/launches"
t="$TMUX_BIN"
if "$t" has-session -t '=test-boot' 2>/dev/null; then
  pane=$("$t" new-window -d -P -F '#{pane_id}' -t '=test-boot:' 'sleep 180')
else
  pane=$("$t" new-session -d -P -F '#{pane_id}' -s test-boot 'sleep 180')
fi
"$t" set-option -p -t "$pane" @ka_channel "$channel"
"$t" set-option -p -t "$pane" @ka_runtime "$rt"
if [[ "$rt" == codex ]]; then
  "$t" set-option -p -t "$pane" @ka_codex_tui_state running
  printf 'synthetic' > "$KA_STATE_DIR/codex-app-servers/$channel.thread"
else
  printf '{"mate":"main","runtime":"antigravity","id":"synthetic"}' > "$KA_STATE_DIR/antigravity/main.antigravity.json"
fi
printf '%s' "$rt" > "$KA_HOME/registry/$channel"
''')
        launcher.chmod(0o700)
        (root / "registry").mkdir()
        (root / "state/codex-app-servers").mkdir(parents=True)
        (root / "state/antigravity").mkdir()
        self.api_ok = True
        self.delay_main = False
        self.seen = []
        owner = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                assert self.path == "/api/status"
                reg = {p.name: p.read_text() for p in (root/"registry").iterdir()}
                owner.seen.append(tuple(sorted(reg)))
                d = dict(ok=owner.api_ok, channels_online={k: 1 for k in reg},
                         channel_alive={k: True for k in reg},
                         runtime_targets=[dict(name=k, runtime=v, alive=True) for k,v in reg.items()])
                if owner.delay_main and "main" in reg and owner.seen.count(("main",)) <= 1:
                    d["channel_alive"]["main"] = False
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(d).encode())

            def log_message(self, *_): pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        server.timeout = 0.1
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        (root/"config").mkdir()
        self.cfg = root/"config/workshop.yaml"
        self.cfg.write_text(CONFIG)
        (root/"config/config.yaml").write_text("channel_kind: telegram\nchannels:\n  telegram:\n    port: %d\n" % server.server_port)
        tmux = root/"tmux"
        tmux.write_text('#!/bin/sh\nexec '+shutil.which("tmux")+' -f /dev/null -S "$KA_HOME/sock" "$@"\n')
        tmux.chmod(0o700)
        self.env = dict(PATH=os.environ["PATH"], HOME=str(root), KA_HOME=str(root), TMUX_BIN=str(tmux))
        self.addCleanup(subprocess.run, [str(tmux), "kill-server"], env=self.env, capture_output=True)

    def call(self, *args, ok=True, **env):
        p = subprocess.run([str(self.entry), *args], env={**self.env, **env}, capture_output=True, text=True, timeout=15)
        self.assertEqual(p.returncode == 0, ok, p.stderr+p.stdout)
        return p.stdout

    def test_serial_and_idempotent(self):
        plan = json.loads(self.call("startup-plan"))
        self.assertEqual([(m["channel"], m["runtime"]) for m in plan["mates"]],
                         [("main","antigravity"),("analyst","codex")])
        self.call("check-defaults", ok=False)
        self.assertFalse((self.root/"launches").exists())
        self.call("restore-defaults")
        self.assertIn(("main",), self.seen)
        self.call("restore-defaults")
        self.call("check-defaults")
        self.cfg.write_text(CONFIG.replace("default: false","default: true").replace("name: analyst","name: renamed"))
        self.call("restore-defaults")
        self.call("check-defaults")
        self.assertEqual((self.root/"launches").read_text().splitlines(), ["editor","analyst","spare","renamed"])
        self.assertTrue((self.root/"registry/analyst").is_file())  # extra live mate left alone

    def test_managed_foreground_socket_and_intentional_pauses(self):
        # Real managed socket layout, deliberately no interactive login.
        backend = "launchd" if sys.platform == "darwin" else "systemd"
        (self.root/"config/native-services").write_text(backend+":v2")
        state = self.root/"state/service-deployment"
        state.mkdir()
        socket = self.root/"state/service-tmux"/f"tmux-{os.getuid()}"/"default"
        socket.parent.mkdir(mode=0o700, parents=True)
        self.env.update(TMUX_BIN=shutil.which("tmux"),
                        LANG="en_US.UTF-8" if sys.platform=="darwin" else "C.UTF-8")
        self.call("restore-defaults",ok=False)
        self.assertFalse(socket.exists())
        server = subprocess.Popen([self.env["TMUX_BIN"],"-D","-f","/dev/null","-S",str(socket)],env=self.env)
        self.addCleanup(server.wait,timeout=8)
        self.addCleanup(server.terminate)
        for _ in range(100):
            if socket.is_socket():break
            time.sleep(.03)
        self.assertTrue(socket.is_socket())
        paused = state/"pause-mate-editor"
        paused.touch()
        self.assertIn("paused",self.call("restore-defaults"))
        self.assertEqual((self.root/"launches").read_text().splitlines(),["analyst"])
        self.call("check-defaults")
        paused.unlink()
        self.call("restore-defaults")
        self.call("restore-defaults")
        self.assertEqual((self.root/"launches").read_text().splitlines(),["analyst","editor"])
        self.assertIsNone(server.poll())

    def test_ambiguous_or_unhealthy(self):
        self.call("restore-defaults")
        original = (self.root/"launches").read_text()
        (self.root/"registry/main").write_text("codex")
        self.call("restore-defaults", ok=False)
        (self.root/"registry/main").write_text("antigravity")
        (self.root/"state/antigravity/main.antigravity.json").unlink()
        self.call("check-defaults", ok=False)
        self.call("restore-defaults", ok=False)
        self.assertEqual((self.root/"launches").read_text(), original)

    def test_cold_start_waits_for_first_runtime(self):
        self.delay_main = True
        self.call("restore-defaults")
        # post-launch not ready, ready, then next mate's pre-launch guard. The
        # second launch must not get ahead of the first runtime's readiness.
        self.assertGreaterEqual(self.seen[:self.seen.index(("analyst","main"))].count(("main",)), 3)

    def test_duplicate_pane_and_missing_codex_binding(self):
        self.call("restore-defaults")
        (self.root/"state/codex-app-servers/analyst.thread").unlink()
        self.assertIn("missing Codex thread", self.call("check-defaults", ok=False))
        tmux = str(self.root/"tmux")
        pane = subprocess.check_output([tmux,"new-window","-d","-P","-F","#{pane_id}","-t","=test-boot:","sleep 180"],
                                       text=True, env=self.env).strip()
        subprocess.run([tmux,"set-option","-p","-t",pane,"@ka_channel","main"], env=self.env, check=True)
        self.assertIn("duplicate", self.call("restore-defaults", ok=False))
        self.assertEqual((self.root/"launches").read_text().splitlines(), ["editor","analyst"])

    def test_fail_closed(self):
        self.api_ok = False
        self.call("restore-defaults", ok=False)
        self.api_ok = True
        (self.root/"registry/main").write_text("antigravity")  # orphan registration
        self.call("restore-defaults", ok=False)
        self.call("startup-plan", "--all", ok=False)
        self.call("startup-plan", ok=False, OPS_CONFIG=str(self.root/"absent"))
        self.cfg.write_text(CONFIG.replace("name: spare", "name: main"))
        self.call("restore-defaults", ok=False)
        self.cfg.write_text("unparseable config")
        self.call("restore-defaults", ok=False)
        # A later invalid entry must not leave an actionable prefix of mates.
        self.cfg.write_text(CONFIG + "  - name: invalid-without-workdir\n")
        self.call("startup-plan", ok=False)
        self.assertFalse((self.root/"launches").exists())

    def test_no_defaults(self):
        self.cfg.write_text(CONFIG.replace("main: true", "main: true\n    default: false").replace("default: true", "default: false"))
        self.assertEqual(json.loads(self.call("startup-plan"))["mates"], [])
        self.call("restore-defaults")
        self.call("check-defaults")
        self.assertEqual(self.seen, [])


if __name__ == "__main__":
    unittest.main()
