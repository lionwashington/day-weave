"""OS boundary. System jobs only. No privilege delegation from a pane or service."""

import hashlib
import os
import re
import shutil
import socket
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

from local_http import Local
from service_agent_host import launch_fields
from service_plan import JOB, ROLES, digest
from service_runtime import status


class DeploymentError(ValueError):
    """Fixed, public diagnostics only; never include arguments or subprocess output."""


def root_hidden():
    """A user namespace cannot attest the host's UID 0 itself."""
    rows = Path("/proc/self/uid_map").read_text().splitlines()
    return not any(row.split()[:2] == ["0", "0"] for row in rows)


def inventory(manager, jobs, *, host):
    """One systemd query for all files. Evidence for diagnostics, never control."""
    paths = {}
    fingerprint = hashlib.sha256()
    for role, job in sorted(jobs.items()):
        for name, expected in sorted(job["files"].items()):
            path = manager.file(role, name)
            info = path.lstat()
            if (path.is_symlink() or not path.is_file() or info.st_mode & 0o022
                    or (host and info.st_uid != 0) or digest(path) != expected):
                raise ValueError("cannot verify native unit: " + role)
            paths[name] = str(path)
            fingerprint.update(f"{name}:{expected}:{info.st_dev}:{info.st_ino}:{info.st_ctime_ns}\n".encode())
    probe = manager.p.label("probe") + ".service"
    if probe not in paths:
        raise ValueError("missing probe unit")
    raw = manager.command(manager.ctl, "show", "-p",
                          "Id,InvocationID,FragmentPath,DropInPaths,NeedDaemonReload", *paths)
    invocation = ""
    for block in raw.split("\n\n"):
        fields = dict(line.split("=", 1) for line in block.splitlines())
        name = fields.get("Id")
        if (name not in paths or paths.pop(name) != fields.get("FragmentPath")
                or fields.get("DropInPaths") != "" or fields.get("NeedDaemonReload") != "no"):
            raise ValueError("unexpected loaded native unit or override")
        if name == probe:
            invocation = fields.get("InvocationID", "")
    if paths or not re.fullmatch("[a-f0-9]{32}", invocation):
        raise ValueError("incomplete native unit evidence")
    return {"invocation": invocation, "units": fingerprint.hexdigest()}


class Manager:
    def __init__(self, plan):
        self.p = plan
        self.linux = plan.backend == "systemd"
        self.directory = Path("/etc/systemd/system" if self.linux else "/Library/LaunchDaemons")
        self.ctl = "/usr/bin/systemctl" if self.linux else "/bin/launchctl"
        self.admin = False

    def command(self, *args, change=False, optional=False, env=None):
        cmd = list(map(str, args))
        if change and self.admin:
            cmd = ["/usr/bin/sudo", "-n", *cmd]
        proc = sp.run(
            cmd,
            capture_output=True,
            timeout=90,
            env=env or {"PATH": "/usr/bin:/bin:/sbin:/usr/sbin", "LC_ALL": "C"},
        )
        if proc.returncode:
            # An inaccessible launchd job is not an unloaded job.
            if optional and (self.linux or args[:2] != (self.ctl, "print") or proc.returncode == 113):
                return None
            raise ValueError("operation refused or failed: " + Path(args[0]).name)
        return proc.stdout.decode(errors="replace").strip()

    def authorize(self):
        if (
            os.environ.get("TMUX")
            or os.environ.get("KA_INBOX_SCOPED")
            or not sys.stdin.isatty()
            or not sys.stdout.isatty()
            or os.getppid() == 1
        ):
            raise DeploymentError("host authorization required; use an interactive host terminal outside Workshop")
        try:
            self.command("/usr/bin/sudo", "-n", "-v")
        except (OSError, ValueError, sp.SubprocessError):
            raise DeploymentError("host authorization unavailable; run sudo -v in the same host terminal") from None
        self.admin = True

    def query(self, role, field):
        if self.linux:
            unit = self.p.label(role) + ".service" if field == "MainPID" else self.p.unit(role)
            return self.command(self.ctl, "show", "--value", "-p", field, unit, optional=True)
        reply = self.command(self.ctl, "print", "system/" + self.p.label(role), optional=True)
        if reply is None:
            return None
        props = launch_fields(reply, self.directory / (self.p.label(role) + ".plist"))
        if field == "ActiveState":
            return "active"
        return props.get("pid")

    def pid(self, role):
        value = self.query(role, "MainPID")
        return int(value) if value and value.isdecimal() and int(value) > 1 else None

    def active(self, role):
        return self.query(role, "ActiveState") == "active"

    def schedule_health(self, role):
        """A timer can stay active even if Depends/After prevented ExecStart."""
        if not self.linux:
            return "scheduled"
        raw = self.command(
            self.ctl, "--timestamp=unix", "show", "--all",
            "--property=LoadState,LastTriggerUSec,ActiveEnterTimestamp,ExecMainStartTimestamp",
            self.p.unit(role), self.p.label(role) + ".service", optional=True,
        )
        try:
            timer, service = [
                dict(line.split("=", 1) for line in block.splitlines())
                for block in (raw or "").split("\n\n")
            ]
            if timer["LoadState"] != "loaded" or service["LoadState"] != "loaded":
                return "trigger-unverified"

            def epoch(value):
                if not value:
                    return 0
                if not re.fullmatch(r"@[0-9]+", value):
                    raise ValueError("invalid timestamp")
                return int(value[1:])

            fired = epoch(timer["LastTriggerUSec"])
            enabled = epoch(timer["ActiveEnterTimestamp"])
            started = epoch(service["ExecMainStartTimestamp"])
        except (KeyError, ValueError):
            return "trigger-unverified"
        # Ignore persistent timestamps from before activation. Allow dependencies
        # to settle; this is a start check, never a timeout on the running task.
        if fired >= enabled and fired > started and time.time() - fired >= 60:
            return "triggered-no-start"
        return "scheduled"

    def signal(self, role, sig):
        self.command(self.ctl, "kill", sig, "system/" + self.p.label(role))

    def control(self, action, role):
        if action == "start" and self.active(role):
            if role not in ROLES or status(self.p, role, self.pid(role)) in (
                "ready",
                "starting",
                "warming",
                "attachments-degraded",
            ):
                return
            raise ValueError("existing job is degraded; check health before restarting")
        if self.linux:
            self.command(self.ctl, "--no-ask-password", action, self.p.unit(role), change=True)
        else:
            target = "system/" + self.p.label(role)
            if action == "stop":
                if self.active(role):
                    self.command(self.ctl, "bootout", target, change=True)
            else:
                # Never kill an owner registered concurrently with start.
                self.command(
                    self.ctl,
                    "bootstrap",
                    "system",
                    self.directory / (self.p.label(role) + ".plist"),
                    change=True,
                )
        for _ in range(60):
            if action == "stop":
                if not self.active(role) and not self.pid(role):
                    return
            elif role not in ROLES:
                if self.active(role):
                    return
            elif status(self.p, role, self.pid(role)) in (
                "ready",
                "starting",
                "warming",
                "attachments-degraded",
            ):
                return
            time.sleep(0.5)
        raise ValueError("manager did not reach requested state: " + role)

    def check_legacy(self):
        if self.linux:
            if shutil.which("crontab"):
                p = sp.run(
                    ["crontab", "-l"],
                    env=dict(self.p.env, LC_ALL="C"),
                    capture_output=True,
                    text=True,
                    timeout=8,
                )
                if (p.returncode and "no crontab for" not in p.stderr) or any(
                    ("# ka-cron:" in line or "cron-run.sh" in line) and not line.lstrip().startswith("#")
                    for line in p.stdout.splitlines()
                ):
                    raise ValueError("verify and retire legacy cron jobs before install")
            for field in ("is-enabled", "is-active"):
                if self.command(self.ctl, field, "ka-migrated.service", optional=True):
                    raise ValueError("retire legacy boot owner and retain site prerequisites first")
        else:
            if any(
                (Path.home() / "Library/LaunchAgents").glob("com.knowledge-assistant.ka.cron.*.plist")
            ):
                raise ValueError("retire legacy LaunchAgents first")
        transport = Local(self.p.root, self.p.config, self.p.state)
        if transport.enabled():
            transport.read()
        for role in ("channel", "kb"):
            if role in self.p.jobs and not transport.enabled():
                with socket.socket() as sock:
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                    sock.bind(("127.0.0.1", self.p.port(role)))
        if "serve" in self.p.jobs:
            self.command(sys.executable, "-I", self.p.ops / "copyparty-inbox.py", "host", env=self.p.env)
            vault = self.p.state / "copyparty-inbox/private"
            if any((vault / f"{role}.pid").exists() for role in ("serve", "mount")):
                raise ValueError("review existing inbox owners first")

    def validate(self):
        if not self.p.config.joinpath("config.yaml").is_file():
            raise ValueError("missing channel configuration")
        if not os.access(self.p.root / ("channels/" + self.p.kind + "-daemon/daemon.sh"), os.X_OK):
            raise ValueError("deploy the configured channel first")
        if "workshop" in self.p.jobs and not shutil.which("tmux"):
            raise ValueError("tmux required for managed Workshop")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "units"
            self.p.export(path)
            if self.linux:
                self.command("/usr/bin/systemd-analyze", "verify", *path.iterdir())
            else:
                for item in path.iterdir():
                    self.command("/usr/bin/plutil", "-lint", item)

    def file(self, role, name):
        if role not in (*ROLES, "probe", "recover") and not (
            role.startswith("job.") and JOB.fullmatch(role[4:])
        ):
            raise ValueError("invalid job key")
        suffixes = (
            [".plist"] if not self.linux else ([".service"] if role in ROLES else [".timer", ".service"])
        )
        if name not in [self.p.label(role) + s for s in suffixes]:
            raise ValueError("invalid job filename")
        return self.directory / name

    def verify(self, role, files):
        for name, expected in files.items():
            path = self.file(role, name)
            if path.is_symlink() or not path.is_file():
                raise ValueError("foreign or modified job: " + role)
            info = path.stat()
            if info.st_uid != 0:
                # A confined user namespace can map host root to the overflow
                # UID. It cannot establish host ownership, even for a matching hash.
                raise ValueError("cannot verify root ownership: " + role + "; check on the host outside Workshop")
            if info.st_mode & 0o022 or digest(path) != expected:
                raise ValueError("foreign or modified job: " + role)
            if self.linux:
                if self.command(self.ctl, "show", name, "-p", "FragmentPath", "--value") != str(path):
                    raise ValueError("unexpected loaded unit path: " + role)
                if self.command(self.ctl, "show", name, "-p", "DropInPaths", "--value"):
                    raise ValueError("review additional unit overrides: " + role)

    def absent(self, role, files):
        for name in files:
            if os.path.lexists(self.file(role, name)):
                raise ValueError("refusing to replace existing file: " + role)
            if (
                self.linux
                and self.command(self.ctl, "show", name, "-p", "LoadState", "--value") != "not-found"
            ):
                raise ValueError("job already registered: " + role)
        if not self.linux and self.active(role):
            raise ValueError("job already loaded: " + role)

    def install(self, role, name, text):
        path = self.file(role, name)
        # BSD install requires a regular file. Check a root-owned, non-loadable
        # staging copy before giving it a job suffix. Never overwrite a foreign job.
        staged = path.with_name("." + name + ".staged")
        if os.path.lexists(path) or os.path.lexists(staged):
            raise ValueError("unexpected destination: " + role)
        with tempfile.NamedTemporaryFile() as f:
            f.write(text.encode())
            f.flush()
            self.command(
                "/usr/bin/install",
                "-o",
                "root",
                "-g",
                "root" if self.linux else "wheel",
                "-m",
                "0644",
                f.name,
                staged,
                change=True,
            )
        if (
            staged.is_symlink()
            or staged.stat().st_uid != 0
            or staged.stat().st_mode & 0o022
            or digest(staged) != hashlib.sha256(text.encode()).hexdigest()
        ):
            raise ValueError("staged job verification failed: " + role)
        self.command("/bin/mv", "-n", staged, path, change=True)
        if staged.exists():
            raise ValueError("destination changed: " + role)

    def remove(self, role, name):
        self.command("/bin/rm", "--", self.file(role, name), change=True)

    def enable(self, role, enable):
        if self.linux:
            self.command(self.ctl, "enable" if enable else "disable", self.p.unit(role), change=True)

    def reload(self):
        if self.linux:
            self.command(self.ctl, "daemon-reload", change=True)
