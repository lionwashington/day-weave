"""Managed foreground entry points and bounded, non-privileged probes."""

import fcntl
import json
import os
import signal
import subprocess as sp
import sys
import time
from http.client import HTTPConnection, HTTPException
from pathlib import Path


def atomic(path, value):
    import tempfile

    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as f:
        f.write(value)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)


def status(plan, role, pid, *, retry=0):
    """Never infer identity from a successful TCP connect."""
    if not pid:
        return "stopped"
    if role in ("serve", "mount"):
        args = [sys.executable, "-I", plan.ops / "copyparty-inbox.py", "check", role, str(pid)]
    elif role == "workshop":
        args = ["tmux", "-S", str(plan.socket), "display-message", "-p", "#{pid}"]
    else:
        conn = HTTPConnection("127.0.0.1", plan.port(role), timeout=2)
        try:
            conn.request("GET", "/api/status")
            response = conn.getresponse()
            body = json.loads(response.read(1024 * 1024))
            if response.status != 200 or body.get("pid") != pid:
                return "foreign"
            if role == "kb":
                return "ready" if body.get("ok") and body.get("ready") else "warming"
            if body.get("inbound_health") != "healthy" or not body.get("ok"):
                return (
                    body.get("inbound_health")
                    if body.get("inbound_health") in ("degraded", "starting", "stale")
                    else "unverified"
                )
            if "serve" in plan.jobs and not body.get("attachments", {}).get("ready"):
                if retry and body.get("attachments", {}).get("checking"):
                    conn.close()
                    time.sleep(0.5)
                    return status(plan, role, pid, retry=retry - 1)
                return "attachments-degraded"
            return "ready"
        except (OSError, HTTPException, ValueError, AttributeError):
            return "unresponsive"
        finally:
            conn.close()
    try:
        reply = sp.run(args, env=plan.env, capture_output=True, text=True, timeout=15)
        if not reply.returncode and (role != "workshop" or reply.stdout.strip() == str(pid)):
            return "ready"
    except (OSError, sp.TimeoutExpired):
        pass
    return "unverified"


def strike(previous, pid, health, now, grace):
    """A restart requires consecutive timeouts on the same manager-owned PID."""
    if not pid or previous.get("pid") != pid:
        previous = {"pid": pid, "since": now, "count": 0}
    failed = health == "unresponsive" and now - previous["since"] >= grace
    count = previous["count"] + 1 if failed else 0
    return dict(previous, count=count), count >= 3


def probe(plan, manager):
    file = plan.state / "service-deployment" / "strikes.json"
    old = json.loads(file.read_text()) if file.is_file() else {}
    report = {}
    for role, grace in [("kb", 3600), ("channel", 90)]:
        if role not in plan.jobs:
            continue
        pid = manager.pid(role)
        health = status(plan, role, pid)
        record, wedged = strike(old.get(role, {}), pid, health, int(time.time()), grace)
        report[role] = health
        if wedged and pid and pid > 1:
            # Signal only a verified manager-owned foreground process. Never
            # start a replacement, search by port or escalate from this job.
            if plan.backend == "systemd":
                fd = os.pidfd_open(pid)
                try:
                    if manager.pid(role) == pid:
                        signal.pidfd_send_signal(
                            fd, signal.SIGTERM if record["count"] == 3 else signal.SIGKILL
                        )
                finally:
                    os.close(fd)
            elif manager.pid(role) == pid:
                manager.signal(role, "SIGTERM" if record["count"] == 3 else "SIGKILL")
        old[role] = record
    atomic(file, json.dumps(old))
    atomic(file.with_name("last-probe.json"), json.dumps(dict(at=int(time.time()), health=report)))


def foreground(plan, manager, role):
    if role not in plan.jobs or os.getppid() != 1 or manager.pid(role) != os.getpid():
        raise ValueError("not running as registered job")
    if role in ("probe", "recover") or role.startswith("job."):
        directory = plan.state / "service-deployment"
        with (directory / "apply.lock").open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError:
                return
            if (directory / "pending.json").exists():
                return
            if role.startswith("job.") and os.environ.get(
                "KA_SCHEDULE_SIGNATURE"
            ) != plan.schedule_signature(role):
                raise ValueError("stale timer; review ka services apply")
            # Never pass the deployment lock to a background mate. The
            # manager tracks the running job for subsequent drain checks.
            return run_registered(plan, manager, role)
    return run_registered(plan, manager, role)


def run_registered(plan, manager, role):
    os.chdir(plan.root)
    os.environ.update(plan.env)
    if role in ("serve", "mount"):
        os.execv(sys.executable, [sys.executable, "-I", plan.ops / "copyparty-inbox.py", "native", role])
    if role == "channel":
        os.environ["KA_NATIVE_PYTHON"] = sys.executable
        os.execv("/bin/bash", ["bash", plan.root / "channels/ops/daemon.sh", "foreground"])
    if role == "kb":
        os.environ["KA_NATIVE_KB"] = "1"
        os.execv("/bin/bash", ["bash", plan.root / "kb/mcp/kb/daemon.sh"])
    if role == "workshop":
        sock = Path(plan.env["TMUX_TMPDIR"])
        sock.mkdir(parents=True, exist_ok=True, mode=0o700)
        if sock.is_symlink() or sock.stat().st_uid != os.getuid() or sock.stat().st_mode & 0o077:
            raise ValueError("unsafe tmux root")
        os.execvp("tmux", ["tmux", "-D", "-f", "/dev/null"])
    if role == "probe":
        probe(plan, manager)
    elif role == "recover":
        directory = plan.state / "service-deployment"
        if (directory / "pause-all").exists():
            return
        owner = manager.pid("workshop")
        if status(plan, "workshop", owner) != "ready":
            return
        health = status(plan, "channel", manager.pid("channel"))
        if health not in ("ready", "attachments-degraded"):
            return
        # A pane launched before FUSE is ready stays text-only until restart.
        # Give slow storage a bounded grace period on each Workshop boot.
        delay = directory / "waiting-for-storage.json"
        if health == "attachments-degraded" and "mount" in plan.jobs:
            now = int(time.time())
            prior = json.loads(delay.read_text()) if delay.is_file() else {}
            if not prior or prior["owner"] != owner or now < prior["since"]:
                atomic(delay, json.dumps(dict(owner=owner, since=now)))
                return
            if now - prior["since"] < 120:
                return
        else:
            delay.unlink(missing_ok=True)
        os.execv(plan.root / "shared/bin/ka", ["ka", "workshop", "restore-defaults"])
    elif role.startswith("job."):
        os.environ["KA_MANAGED_TASK"] = "1"
        os.execv("/bin/bash", ["bash", plan.root / "cron/ops/cron-run.sh", role[4:]])
    else:
        raise ValueError("invalid foreground role")
