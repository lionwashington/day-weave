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


ROLES = ("channel", "kb")
ACTIONS = ("status", "restart", "start", "stop")
INSTANCE = re.compile(r"u([1-9][0-9]{0,9})\.[a-f0-9]{12}")
DIGEST = re.compile("[0-9a-f]{64}")
EXEC = "/usr/bin/python3"
ENV = {"LANG": "C", "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "SYSTEMD_COLORS": "0"}


def require(condition):
    if not condition:
        raise ValueError("agent policy rejected request")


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
    return Path("/run" if backend == "systemd" else "/private/var/run") / ("day-weave." + instance + ".sock")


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
            require(role in ROLES and role not in self.pins and DIGEST.fullmatch(sha))
            self.pins[role] = sha
        require(self.pins)

    def identity(self, role):
        require(role in self.pins)
        label = self.label + "." + role
        file = self.dir / (label + (".service" if self.linux else ".plist"))
        blob = trusted(file)
        require(hashlib.sha256(blob).hexdigest() == self.pins[role])
        user = pwd.getpwuid(self.uid).pw_name
        require(pwd.getpwnam(user).pw_uid == self.uid)
        if self.linux:
            name = file.name
            raw = native("/usr/bin/systemctl", "--system", "--no-ask-password", "show", "--all",
                         "-p", "Id,User,LoadState,FragmentPath,DropInPaths,NeedDaemonReload,MainPID,ActiveState", name)
            props = dict(line.split("=", 1) for line in raw.splitlines())
            expected = dict(Id=name, User=user, LoadState="loaded", FragmentPath=str(file),
                            DropInPaths="", NeedDaemonReload="no")
            require(all(props.get(k) == v for k, v in expected.items()))
            pid = int(props["MainPID"])
            require((pid > 1 and props["ActiveState"] == "active") or
                    (pid == 0 and props["ActiveState"] in ("inactive", "failed")))
        else:
            job = plistlib.loads(blob)
            require(job["Label"] == label and job["UserName"] == user)
            name = "system/" + label
            # bootout removes the job. Only ESRCH (service not found) is
            # absence. Never enumerate the manager's other jobs or their env.
            try:
                info = native("/bin/launchctl", "print", name)
            except subprocess.CalledProcessError as error:
                if error.returncode == 113:
                    return name, file, 0
                raise
            require(re.search(r"(?m)^\s*path = " + re.escape(str(file)) + r"$", info))
            current = re.search(r"(?m)^\s*pid = ([0-9]+)$", info)
            require(current)
            pid = int(current[1])
            require(pid > 1 and int(native("/bin/ps", "-p", str(pid), "-o", "uid=")) == self.uid)
        return name, file, pid

    def dispatch(self, uid, packet):
        require(uid == self.operator)
        version, action, role, expected = packet.decode("ascii").split(" ")
        require(version == "v1" and action in ACTIONS and role in self.pins and
                re.fullmatch(r"0|[1-9][0-9]{0,9}", expected))
        name, file, pid = self.identity(role)
        if action == "status":
            return f"ok {pid} {self.pins[role]}".encode()
        require(pid == int(expected) and (action == "start") == (pid == 0))
        print(f"operator={uid} role={role} action={action} from_pid={pid}", flush=True)
        if self.linux:
            native("/usr/bin/systemctl", "--system", "--no-ask-password", action, name)
        elif action == "stop":
            native("/bin/launchctl", "bootout", name)
        elif action == "start":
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
                chunk = conn.recv(65)
                if not chunk:
                    break
                data.extend(chunk)
                require(len(data) <= 64 and time.monotonic() < deadline)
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
        for role in self.pins:
            self.identity(role)
        # Bind only in the OS-owned runtime directory. Never follow a link.
        parent = self.address.parent
        require(parent.resolve() == parent and parent.stat().st_uid == 0 and not parent.stat().st_mode & 0o022)
        os.umask(0o177)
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
