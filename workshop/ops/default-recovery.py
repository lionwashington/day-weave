"""Boot recovery. Selection belongs to workshop.sh's normal build_entries()."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.request import ProxyHandler, build_opener


def panes(tmux, session):
    p = subprocess.run([tmux, "list-panes", "-s", "-t", "=" + session + ":", "-F",
                        "#{@ka_channel}|#{pane_dead}|#{@ka_runtime}|#{@ka_codex_tui_state}"],
                       text=True, capture_output=True, env={**os.environ, "LC_ALL": "C"})
    if p.returncode:
        msg = p.stderr.strip()
        if msg == "no current target":
            # An empty foreground (-D) server has a socket but no default
            # target. Never infer absence from an ambiguous selection error.
            sessions = subprocess.run([tmux, "list-sessions", "-F", "#{session_name}"],
                                      text=True, capture_output=True, timeout=5,
                                      env={**os.environ, "LC_ALL": "C"})
            if not sessions.returncode and not sessions.stdout.strip():
                return []
        if (msg == "can't find session: " + session or msg == "no sessions" or
            msg.startswith("no server running on ") or
            (msg.startswith("error connecting to ") and msg.endswith("(No such file or directory)"))):
            return []
        raise ValueError("cannot inspect tmux session safely")
    return [line.split("|") for line in p.stdout.splitlines()]


def probe(mate, session, port, tmux, state):
    name, channel, runtime = mate
    rows = [p for p in panes(tmux, session) if p[0] == channel]
    # Never route private daemon status through a configured HTTP proxy.
    with build_opener(ProxyHandler({})).open(f"http://127.0.0.1:{port}/api/status", timeout=3) as r:
        status = json.load(r)
    if status.get("ok") is not True or not all(isinstance(status.get(k), dict) for k in ("channels_online", "channel_alive")):
        raise ValueError("invalid channel status; no launch attempted")
    targets = [t for t in status.get("runtime_targets", []) if t.get("name") == channel and t.get("alive")]
    online = status["channels_online"].get(channel, 0)
    alive = status["channel_alive"].get(channel)
    if not rows:
        return "orphan channel/target" if online or alive or targets else "missing"
    if len(rows) != 1 or len(rows[0]) != 4 or rows[0][1:3] != ["0", runtime]:
        return "duplicate, dead or wrong-runtime pane"
    if online != 1 or alive is not True:
        return "channel not ready"
    if runtime != "cc" and [t.get("runtime") for t in targets] != [runtime]:
        return "runtime registration mismatch"
    if runtime == "codex":
        if rows[0][3] != "running":
            return "Codex TUI not running"
        binding = state / "codex-app-servers" / (channel + ".thread")
        if not binding.is_file() or not binding.read_text().strip():
            return "missing Codex thread binding"
    if runtime == "antigravity":
        binding = state / "antigravity" / (channel + ".antigravity.json")
        record = json.loads(binding.read_text()) if binding.is_file() else {}
        if record.get("mate") != channel or record.get("runtime") != runtime or not record.get("id"):
            return "missing Antigravity session binding"
    return "ready"


def main(mode, session, port, tmux, *fields):
    mates = list(zip(fields[::3], fields[1::3], fields[2::3]))
    if (len(fields) % 3 or mode not in ("startup-plan", "check-defaults", "restore-defaults")
            or not re.fullmatch(r"[A-Za-z0-9_-]+", session) or not 0 < int(port) <= 65535
            or any(not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_-]*", s) for m in mates for s in m[:2])
            or any(m[2] not in ("cc", "codex", "antigravity") for m in mates)
            or len({m[1] for m in mates}) != len(mates) or len({m[0] for m in mates}) != len(mates)):
        raise ValueError("invalid or ambiguous default-mate plan")
    if mode == "startup-plan":
        print(json.dumps(dict(session=session, mates=[dict(name=n, channel=c, runtime=r) for n,c,r in mates])))
        return 0
    state = Path(os.environ["KA_STATE_DIR"])
    marker = Path(os.environ.get("KA_CONFIG_DIR", state.parent / "config")) / "native-services"
    managed = marker.is_file() and marker.read_text().strip().endswith(":v2")
    failed = False
    for mate in mates:
        name = mate[0]
        inspect = lambda: probe(mate, session, int(port), tmux, state)
        result = inspect()
        if managed and result == "missing" and any(
                (state/"service-deployment"/f"pause-{part}").exists() for part in ("all", "mate-"+name)):
            print(f"{name} [{mate[2]}]: paused", flush=True)
            continue
        if result == "missing" and mode == "restore-defaults":
            if os.environ.get("DRY_RUN") == "1":
                raise ValueError("use startup-plan to preview recovery")
            subprocess.run([str(Path(__file__).with_name("workshop.sh")), "start", name],
                           check=True, env={**os.environ, "KA_DEFAULT_RECOVERY":"1"})
            deadline = time.monotonic() + 1200
            while (result := inspect()) != "ready" and time.monotonic() < deadline:
                time.sleep(5)
        print(f"{name} [{mate[2]}]: {result}", flush=True)
        if result != "ready":
            failed = True
            if mode == "restore-defaults":
                break  # never restart an existing pane or proceed past a failed barrier
    print(f"default mates: {len(mates)}", flush=True)
    return int(failed)


if __name__ == "__main__":
    try:
        sys.exit(main(*sys.argv[1:]))
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        sys.exit(f"Workshop default recovery failed: {exc}")
