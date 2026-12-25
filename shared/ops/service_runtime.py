"""Managed foreground entry points and bounded, non-privileged probes."""

import fcntl
import json
import os
import re
import signal
import subprocess as sp
import sys
import time
from http.client import HTTPException
from local_http import Local
from pathlib import Path

INBOX_READY = "ready (host probe + channel)"
# One missed 60-second tick plus time for the bounded storage checks.
INBOX_MAX_AGE = 150


def atomic(path, value):
    import tempfile

    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as f:
        f.write(value)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)


def status(plan, role, pid, *, retry=0, inbox_only=False):
    """Never infer identity from a successful TCP connect."""
    if not pid:
        return "stopped"
    if role in ("serve", "mount"):
        args = [sys.executable, "-I", plan.ops / "copyparty-inbox.py", "check", role, str(pid)]
    elif role == "workshop":
        args = ["tmux", "-S", str(plan.socket), "display-message", "-p", "#{pid}"]
    else:
        local = Local(plan.root, plan.config, plan.state)
        conn = local.connection(role, plan.port(role), timeout=2)
        try:
            conn.request("GET", "/api/status")
            response = conn.getresponse()
            body = json.loads(response.read(1024 * 1024))
            if response.status != 200 or body.get("pid") != pid:
                return "foreign"
            if local.enabled() and body.get("local_transport") != "ka-local-v1":
                return "foreign"
            if role == "kb":
                return "ready" if body.get("ok") and body.get("ready") else "warming"
            # A live daemon and a working user credential are different checks.
            # Never turn a provider rejection into a watchdog timeout or echo
            # subprocess output. Readiness requires an actual good group poll.
            if not inbox_only and getattr(plan, "kind", None) == "lark":
                issues = body.get("lark_poll_issues")
                if isinstance(issues, list):
                    if "authentication" in issues:
                        return "lark-authentication"
                    if "permission" in issues:
                        return "lark-permission"
            if not inbox_only and (body.get("inbound_health") != "healthy" or not body.get("ok")):
                return (
                    body.get("inbound_health")
                    if body.get("inbound_health") in ("degraded", "starting", "stale")
                    else "unverified"
                )
            inbox = body.get("attachments")
            if "serve" in plan.jobs and (not isinstance(inbox, dict) or inbox.get("ready") is not True):
                if retry and isinstance(inbox, dict) and inbox.get("checking") is True:
                    conn.close()
                    time.sleep(0.5)
                    return status(plan, role, pid, retry=retry - 1, inbox_only=inbox_only)
                return "attachments-degraded"
            if inbox_only and not (
                body.get("ok") is True
                and isinstance(inbox, dict)
                and all(inbox.get(k) is True for k in ("ready", "server", "mount", "reserve_ok"))
                and inbox.get("unavailable") == []
            ):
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


def inbox_scope(plan):
    """None: host. True/False: confined pane with/without a read-only inbox."""
    root = plan.state / "copyparty-inbox"
    if plan.backend == "launchd":
        # The macOS seatbelt denies even directory enumeration of the vault.
        try:
            with os.scandir(root / "private"):
                return None
        except PermissionError:
            return True if os.environ.get("KA_INBOX_SCOPED") == "1" else None
        except OSError:
            return None
    # Some runtime shells discard the marker. Inspect the actual namespace
    # without touching private files or issuing a potentially blocking FUSE op.
    mounts = {}
    for line in Path("/proc/self/mountinfo").read_text(errors="surrogateescape").splitlines():
        left, _, right = line.partition(" - ")
        fields = left.split()
        path = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), fields[4])
        mounts[path] = (right.split()[0], "ro" in fields[5].split(","))
    if mounts.get(str(root / "private"), (None,))[0] != "tmpfs":
        return None
    return mounts.get(str(root / "view")) == ("fuse.rclone", True)


def inbox_owner(plan, manager, role, pid):
    if not pid:
        return None
    if plan.backend == "systemd":
        generation = manager.query(role, "InvocationID")
        if not generation or not re.fullmatch("[0-9a-f]{32}", generation):
            return None
    else:
        generation = manager.command("/bin/ps", "-p", pid, "-o", "lstart=", optional=True)
        if not generation:
            return None
    return [pid, generation]


def inbox_report(plan, manager, roles):
    """Read-only pane diagnostics. Never used to authorize or control jobs."""
    try:
        scoped = inbox_scope(plan)
        if scoped is None:
            return {}
        if not scoped:
            return dict.fromkeys(roles, "pane-inbox-unavailable")
        file = plan.state / "service-deployment/last-probe.json"
        sample = json.loads(file.read_text())
        owners = sample["inbox"]
        channel_pid = manager.pid("channel")
        if ("serve" not in plan.jobs
                or status(plan, "channel", channel_pid, retry=10, inbox_only=True) != "ready"
                or manager.pid("channel") != channel_pid):
            return dict.fromkeys(roles, "unverified (channel)")
        age = int(time.time()) - sample["at"]
        if not 0 <= age <= INBOX_MAX_AGE:
            return dict.fromkeys(roles, "unverified (stale probe)")
        result = {}
        for role in roles:
            pid = manager.pid(role)
            owner = inbox_owner(plan, manager, role, pid)
            if not pid:
                result[role] = "stopped"
            elif owner and owners.get(role) == owner:
                result[role] = INBOX_READY
            else:
                result[role] = "unverified (host probe)"
        return result
    except (OSError, ValueError, AttributeError, TypeError, KeyError, sp.TimeoutExpired):
        return dict.fromkeys(roles, "unverified (host probe)")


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
    sample = dict(at=int(time.time()), health=report)
    if plan.backend == "systemd" and (file.parent / "installed.json").is_file():
        # Capture after acquiring the shared deployment lock. An integrity
        # failure invalidates this sample but must not take down the probes.
        from service_deploy import Deployment
        from service_host import inventory
        try:
            sample["integrity"] = inventory(manager, Deployment(plan, manager).current(), host=True)
        except (OSError, ValueError, KeyError, AttributeError, TypeError, sp.TimeoutExpired):
            sample["integrity"] = None
    if "serve" in plan.jobs:
        # Scope-aware diagnostics only. No strikes or restarts for storage.
        sample["inbox"] = {}
        for role in ("serve", "mount"):
            try:
                pid = manager.pid(role)
                owner = inbox_owner(plan, manager, role, pid)
                if owner and status(plan, role, pid) == "ready":
                    sample["inbox"][role] = owner
            except (OSError, ValueError, sp.TimeoutExpired):
                continue
    atomic(file.with_name("last-probe.json"), json.dumps(sample))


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
