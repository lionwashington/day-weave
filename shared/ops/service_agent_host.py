"""Standalone host broker. Run only an administrator-installed, pinned copy with -ISB.

No KA imports, dynamic commands, release files, workspace reads or shell.
"""
import hashlib
import os
from pathlib import Path
import plistlib
import pwd
import re
import socket
import stat
import struct
import subprocess
import sys
import time


ROLES = ("channel", "kb", "workshop", "serve", "mount")
ACTIONS = ("status", "restart", "start", "stop", "reset-failed")
TASK = re.compile(r"(?:probe|recover|job\.[A-Za-z0-9][A-Za-z0-9_-]{0,63})")


def allowed_role(backend, role):
    return backend in ("systemd", "launchd") and (
        role in ROLES or bool(TASK.fullmatch(role.removeprefix("timer."))))


INSTANCE = re.compile(r"u([1-9][0-9]{0,9})\.[a-f0-9]{12}")
DIGEST = re.compile("[0-9a-f]{64}")
EXEC = "/usr/bin/python3"
ENV = {"LANG": "C", "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "SYSTEMD_COLORS": "0"}


def require(condition):
    if not condition:
        raise ValueError("agent policy rejected request")


class ChannelWindow:
    """Fail closed on slow handoffs before issuing a Channel stop/restart.

    Reserve up to 8s each for staging after the idle check, operator pin
    lookup and final native identity validation during the 30s intake pause.
    These are submission budgets, not deadlines for service initialization.
    """
    def __init__(self, role):
        self.until = time.monotonic() + 8 if role == "channel" else None

    def check(self):
        if self.until is not None and time.monotonic() >= self.until:
            raise ValueError("Channel idle check expired; inspect service status and journal")


def launch_fields(raw, file):
    """Read only the named job's fields, not its environment or subjobs."""
    lines = raw.splitlines()
    if lines and lines[0].rstrip().endswith(" = {"):
        lines = lines[1:]
    assignments = [line for line in lines if " = " in line]
    require(assignments)
    first = min(assignments, key=lambda line: len(line) - len(line.lstrip(" \t")))
    indent = first[:len(first) - len(first.lstrip(" \t"))]
    props = {}
    for line in assignments:
        key, _, value = line.partition(" = ")
        if key in (indent + "path", indent + "state", indent + "pid"):
            field = key[len(indent):]
            require(field not in props)
            props[field] = value
    require(props.get("path") == str(file))
    if "pid" in props:
        require(re.fullmatch(r"[0-9]+", props["pid"]) and int(props["pid"]) > 1)
    else:
        require(props.get("state") in ("not running", "waiting", "exited", "spawn scheduled"))
    return props


def peer_uid(conn):
    if sys.platform == "linux":
        return struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1]
    require(sys.platform == "darwin")
    import ctypes as c
    uid, gid = c.c_uint(), c.c_uint()
    require(c.CDLL(None).getpeereid(conn.fileno(), c.byref(uid), c.byref(gid)) == 0)
    return uid.value


def endpoint(backend, instance):
    require(INSTANCE.fullmatch(instance))
    # Darwin's /private/var/run may be group-writable. Keep both launchd
    # endpoints in the same administrator-owned directory as the pinned broker.
    return Path("/run" if backend == "systemd" else "/Library/DayWeave") / ("day-weave." + instance + ".sock")


def trusted(path):
    require(path.is_absolute() and path.resolve(strict=True) == path)
    for p in (path, *path.parents):
        info = p.lstat()
        require(info.st_uid == 0 and not info.st_mode & 0o022 and
                (stat.S_ISREG(info.st_mode) if p == path else stat.S_ISDIR(info.st_mode)))
    require(path.stat().st_nlink == 1 and path.stat().st_size <= 1024 * 1024)
    return path.read_bytes()


def native(*args):
    return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, timeout=50, check=True, cwd="/",
                          env=ENV, text=True).stdout


class Policy:
    def __init__(self, backend, instance, operator, pins):
        match = INSTANCE.fullmatch(instance)
        require(backend in ("systemd", "launchd") and match and
                re.fullmatch("[1-9][0-9]{0,9}", operator))
        self.operator = int(operator)
        self.uid = int(match[1])
        require(all(i < 2**31 and i not in (65534, 65535) for i in (self.uid, self.operator)))
        self.instance = instance
        self.linux = backend == "systemd"
        self.label = "org.day-weave." + instance
        self.address = endpoint(backend, instance)
        self.dir = Path("/etc/systemd/system" if self.linux else "/Library/LaunchDaemons")
        self.pins = {}
        for pin in pins:
            role, sha = pin.split("=")
            require(allowed_role(backend, role) and role not in self.pins and DIGEST.fullmatch(sha))
            self.pins[role] = sha
        require(self.pins)
        for role in self.pins:
            if role.startswith("timer."):
                require(role[6:] in self.pins)
                if not self.linux:
                    require(self.pins[role] == self.pins[role[6:]])
            if not self.linux and TASK.fullmatch(role):
                require("timer." + role in self.pins)

    def identity(self, role, action="status"):
        require(role in self.pins)
        timer = role.startswith("timer.")
        label = self.label + "." + role.removeprefix("timer.")
        suffix = ".plist" if not self.linux else ".timer" if timer else ".service"
        file = self.dir / (label + suffix)
        blob = trusted(file)
        require(hashlib.sha256(blob).hexdigest() == self.pins[role])
        user = pwd.getpwuid(self.uid).pw_name
        require(pwd.getpwnam(user).pw_uid == self.uid)
        if self.linux:
            name = file.name
            fields = "Id,LoadState,FragmentPath,DropInPaths,NeedDaemonReload,ActiveState,"
            raw = native("/usr/bin/systemctl", "--system", "--no-ask-password", "show", "--all",
                         "-p", fields + ("Unit" if timer else "User,MainPID"), name)
            props = dict(line.split("=", 1) for line in raw.splitlines())
            expected = dict(Id=name, LoadState="loaded", FragmentPath=str(file),
                            DropInPaths="", NeedDaemonReload="no")
            require(all(props.get(k) == v for k, v in expected.items()))
            if timer:
                require(props["Unit"] == label + ".service" and
                        props["ActiveState"] in ("inactive", "active", "failed"))
                self.identity(role[6:])  # require BOTH pins before arming the timer
                return name, file, int(props["ActiveState"] == "active")
            require(props["User"] == user)
            pid = int(props["MainPID"])
            require((pid > 1 and (props["ActiveState"] == "active" or
                     (TASK.fullmatch(role) and props["ActiveState"] == "activating"))) or
                    (pid == 0 and props["ActiveState"] in ("inactive", "failed")))
        else:
            job = plistlib.loads(blob)
            require(job["Label"] == label and job["UserName"] == user)
            task = TASK.fullmatch(role.removeprefix("timer."))
            if task:
                require(not job.get("KeepAlive") and
                        bool(job.get("StartInterval") or job.get("StartCalendarInterval")))
                if role.removeprefix("timer.").startswith("job."):
                    require(not job.get("RunAtLoad"))
            name = "system/" + label
            # bootout removes the job. Only ESRCH (service not found) is
            # absence. Never enumerate the manager's other jobs or their env.
            try:
                info = native("/bin/launchctl", "print", name)
            except subprocess.CalledProcessError as error:
                if error.returncode == 113:
                    require(not task or timer or action == "status")
                    return name, file, 0
                raise
            props = launch_fields(info, file)
            pid = int(props.get("pid", 0))
            if pid:
                require(int(native("/bin/ps", "-p", str(pid), "-o", "uid=")) == self.uid)
            if timer:
                require(action == "status" or (action == "stop" and not pid and
                        props["state"] in ("not running", "waiting", "exited")))
                pid = 1  # loaded schedule, not an invocation PID
            elif not task and not pid:
                # KeepAlive can leave a loaded service between processes.
                file = None
        return name, file, pid

    def dispatch(self, uid, packet):
        require(uid == self.operator)
        version, action, role, expected = packet.decode("ascii").split(" ")
        require(version == "v1" and action in ACTIONS and role in self.pins and
                re.fullmatch(r"0|[1-9][0-9]{0,9}", expected))
        window = ChannelWindow(role)
        name, file, pid = self.identity(role, action)
        if action == "status":
            return f"ok {pid} {self.pins[role]}".encode()
        require(pid == int(expected))
        if action == "reset-failed":
            require(self.linux and not pid)
        else:
            require((action == "start") == (pid == 0))
        require(not TASK.fullmatch(role) or action != "restart")
        require(self.linux or not role.startswith("timer.") or action in ("start","stop"))
        if action in ("restart","stop"):
            window.check()
        print(f"operator={uid} role={role} action={action} from_pid={pid}", flush=True)
        if self.linux:
            flags = ["--no-block"] if TASK.fullmatch(role) and action == "start" else []
            native("/usr/bin/systemctl", "--system", "--no-ask-password", *flags, action, name)
        elif TASK.fullmatch(role):
            # Never boot out the schedule to stop just one invocation.
            # Plain kickstart does not kill a concurrently started job.
            if action == "stop":
                native("/bin/launchctl", "kill", "SIGTERM", name)
            else:
                native("/bin/launchctl", "kickstart", name)
        elif action == "stop":
            native("/bin/launchctl", "bootout", name)
        elif action == "start":
            if file is None:
                native("/bin/launchctl", "kickstart", name)
            else:
                native("/bin/launchctl", "bootstrap", "system", str(file))
        else:
            native("/bin/launchctl", "kickstart", "-k", name)
        return b"accepted"

    def handle(self, conn):
        try:
            conn.settimeout(2)
            uid = peer_uid(conn)
            require(uid == self.operator)
            data = bytearray()
            deadline = time.monotonic() + 2
            while True:
                chunk = conn.recv(129)
                if not chunk:
                    break
                data.extend(chunk)
                require(len(data) <= 128 and time.monotonic() < deadline)
            result = self.dispatch(uid, data)
        except Exception:
            # Even a failed manager command can have changed state.
            print("request rejected or outcome unconfirmed", flush=True)
            result = b"error"
        try:
            conn.sendall(result)
        except OSError:
            pass

    def serve(self):
        require(os.getuid() == os.geteuid() == 0 and sys.flags.isolated and sys.flags.no_site)
        script = Path(__file__)
        require(script.name == "day-weave-agent-" + hashlib.sha256(trusted(script)).hexdigest() + ".py")
        pwd.getpwuid(self.operator)
        # Bind only in the OS-owned runtime directory. Never follow a link.
        parent = self.address.parent
        require(parent.resolve() == parent and parent.stat().st_uid == 0 and not parent.stat().st_mode & 0o022)
        os.umask(0o177)
        if self.linux and os.environ.get("LISTEN_PID") == str(os.getpid()):
            require(os.environ["LISTEN_FDS"] == "1")
            with socket.socket(fileno=3) as listener:
                require(listener.family == socket.AF_UNIX and listener.getsockname() == str(self.address))
                self.listen(listener)
            return
        with socket.socket(socket.AF_UNIX) as listener:
            if os.path.lexists(self.address):
                require(stat.S_ISSOCK(self.address.lstat().st_mode))
                with socket.socket(socket.AF_UNIX) as probe:
                    probe.settimeout(1)
                    try:
                        probe.connect(str(self.address))
                    except ConnectionRefusedError:
                        self.address.unlink()
                    else:
                        raise ValueError("already running")
            listener.bind(str(self.address))
            os.chmod(self.address, 0o600)
            os.chown(self.address, self.operator, -1)
            listener.listen(8)
            self.listen(listener)

    def listen(self, listener):
        # Failure/drift of one enrolled job must not disable unrelated recovery.
        # identity() still verifies the selected file and live unit on every RPC.
        while True:
            conn, _ = listener.accept()
            with conn:
                self.handle(conn)


if __name__ == "__main__":
    try:
        Policy({"darwin":"launchd", "linux":"systemd"}[sys.platform],
               sys.argv[1], sys.argv[2], sys.argv[3:]).serve()
    except Exception:
        sys.exit("host agent unavailable: verify enrollment and unit state")
