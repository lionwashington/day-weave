"""Opt-in macOS GUI-domain smoke test. No root, KA account, or business jobs."""
import os
from pathlib import Path
import plistlib
import runpy
import secrets
import socket
import stat
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace

OPS = Path(__file__).resolve().parents[2] / "shared/ops"
sys.path.insert(0, str(OPS))
from service_agent_host import peer_uid
from service_release import activation_key, export_units


def activated():
    # Exercise the actual worker including descriptor validation. Only the
    # expected socket path is different in this disposable GUI domain.
    receive = runpy.run_path(str(OPS/"service-release-worker.py"))["connection"]
    receive.__globals__["address"] = lambda *_: Path(sys.argv[2])
    with receive(sys.argv[3], "launchd") as conn:
        conn.settimeout(5)
        if peer_uid(conn) != os.getuid() or conn.recv(1) != b"?":
            raise ValueError("unexpected peer")
        conn.sendall(b"OK")


def check(folder):
    uid = os.getuid()
    instance = "u%d.%s" % (uid, secrets.token_hex(6))
    label = "org.day-weave.test." + instance + ".release"
    domain = "gui/" + str(uid)
    path = folder/"worker.sock"
    plan = SimpleNamespace(backend="launchd", label=lambda _: label, ops=OPS,
                           env={}, service_path="/usr/bin:/bin", user="fixture")
    export_units(plan, folder, instance, uid, "")
    file = folder / (label+".plist")
    job = plistlib.loads(file.read_bytes())
    # This temporary agent belongs to the current GUI user. Do not install a
    # system job or authorize a real operator. Keep the exported socket options.
    job.pop("UserName")
    errors = folder / "worker-errors.log"
    job["StandardErrorPath"] = str(errors)
    job["ProgramArguments"] = [sys.executable, "-IB", str(Path(__file__).resolve()), "--activated", str(path), instance]
    job["Sockets"][activation_key(instance)]["SockPathName"] = str(path)
    file.write_bytes(plistlib.dumps(job))
    subprocess.run(["/usr/bin/plutil", "-lint", file], check=True, capture_output=True)
    ctl = "/bin/launchctl"
    subprocess.run([ctl,"bootstrap",domain,file], check=True, timeout=15)
    try:
        deadline = time.monotonic() + 8
        while not path.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        info = path.lstat()
        if not (stat.S_ISSOCK(info.st_mode) and info.st_uid == uid and stat.S_IMODE(info.st_mode) == 0o600):
            raise ValueError("unexpected activation socket")
        for _ in range(2):
            with socket.socket(socket.AF_UNIX) as sock:
                sock.settimeout(20)
                sock.connect(str(path))
                if peer_uid(sock) not in (0,uid):
                    raise ValueError("unexpected listener identity")
                sock.sendall(b"?")
                try:
                    if sock.recv(2, socket.MSG_WAITALL) != b"OK":
                        raise ValueError("activation failed")
                except (OSError, ValueError):
                    if errors.is_file():
                        print(errors.read_text()[:1600], file=sys.stderr)
                    raise
    finally:
        subprocess.run([ctl,"bootout",domain+"/"+label], check=True, timeout=15)
    print("PASS: disposable login-domain listener, two activations, peer UID, mode and bootout")


if __name__ == "__main__":
    if sys.platform != "darwin" or not os.getuid():
        sys.exit("Requires an unprivileged user logged into a disposable Mac desktop")
    if len(sys.argv) == 4 and sys.argv[1] == "--activated":
        activated()
    elif sys.argv[1:] == ["--execute"]:
        with tempfile.TemporaryDirectory(dir="/private/tmp", prefix="ka-socket-") as tmp:
            check(Path(tmp))
    else:
        sys.exit("Pass --execute to bootstrap and remove one temporary GUI agent")
