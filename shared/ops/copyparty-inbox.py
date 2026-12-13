#!/usr/bin/env python3
"""Copyparty owns storage/index/expiry; rclone owns the shared read view."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import select
import signal
import socket
import stat
import subprocess
import sys
import time

os.umask(0o077)
HOME = Path(os.environ.get("KA_HOME", Path.home() / ".knowledge-assistant"))
CFG = Path(os.environ.get("KA_CONFIG_DIR", HOME / "config")) / "copyparty-inbox.json"
ROOT = Path(os.environ.get("KA_STATE_DIR", HOME / "state")) / "copyparty-inbox"
VAULT = ROOT / "private"
VIEW = ROOT / "view"
MAC = sys.platform == "darwin"
MOUNT = VIEW if MAC else VAULT / "mount"
NATIVE = CFG.parent / "native-services"
SPOOL = VAULT / "spool"
BIN = HOME / "lib" / "copyparty"
KEYS = VAULT / "accounts.conf"
# Pin the audited release and its matching official client. Never download at startup.
HASH = {
    "copyparty.py": "2adc153759cd50f83e0a5ffb4d027122271aa2a52bc0e930a339821fd1cd17d2",
    "u2c.py": "1bafa1963bae6f1613462cf6c0237e718a0f031f9ff59985324d4e944911bc24",
}


def require(ok):
    if not ok:
        raise ValueError("inbox precondition")


def private(p, directory=True):
    s = p.lstat()
    require((stat.S_ISDIR(s.st_mode) if directory else
             stat.S_ISREG(s.st_mode) and s.st_nlink == 1) and s.st_uid == os.getuid()
            and not s.st_mode & 0o077 and p.is_absolute() and p.resolve() == p)


def tool(name):
    path = BIN / name
    require(hashlib.sha256(path.read_bytes()).hexdigest() == HASH[name])
    return str(path)


def configuration():
    c = json.loads(CFG.read_text())
    require(set(c) == {"port", "max_file_mib", "max_volume_mib", "max_files",
                       "reserve_mib", "lifetime_seconds"})
    require(all(type(n) is int and n > 0 for n in c.values()))
    require(1024 <= c["port"] <= 65535 and c["max_file_mib"] <= c["max_volume_mib"])
    return c


def init():
    for path in (ROOT, VAULT, SPOOL, VIEW, VAULT / "data", VAULT / "locks"):
        if path == MOUNT and MOUNT.is_mount():
            continue
        path.mkdir(parents=True, exist_ok=True, mode=0o700)
        private(path)
    if not MOUNT.is_mount():
        MOUNT.mkdir(exist_ok=True)
        private(MOUNT)
    if not KEYS.exists():
        with KEYS.open("x") as f:
            f.write(f"[accounts]\n  ingress: {secrets.token_hex(32)}\n  mount: {secrets.token_hex(32)}\n")
    private(KEYS, False)


def minimal():
    path = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" if MAC else "/usr/bin:/bin"
    return dict(PATH=path, HOME=str(VAULT), LANG="en_US.UTF-8" if MAC else "C.UTF-8")


def serve(c):
    options = [f"sz=1-{c['max_file_mib']}m", f"vmaxb={c['max_volume_mib']}m",
               f"vmaxn={c['max_files']}", f"df={c['reserve_mib']}m",
               f"lifetime={c['lifetime_seconds']}"]
    os.execve(sys.executable, [sys.executable, "-I", tool("copyparty.py"), "-c", str(KEYS),
        "-i", "127.0.0.1", "-p", str(c["port"]), "--http-only", "--no-thumb", "--no-fastboot",
        "--dedup", "-e2dsa", "--no-idx", r"/\.inbox-anchor$", "-q", "-v", str(VAULT / "data") + "::rw,ingress:r,mount" +
        "".join(":c," + flag for flag in options)], minimal())

def mount(url, reader):
    private(MOUNT)
    require(not MOUNT.is_mount() and not any(MOUNT.iterdir()))
    env = minimal()
    pw = subprocess.check_output(["rclone", "obscure", "-"], input=reader.encode(), env=env).decode().strip()
    env.update(RCLONE_CONFIG_LAB_TYPE="webdav", RCLONE_CONFIG_LAB_URL=url,
               RCLONE_CONFIG_LAB_VENDOR="other", RCLONE_CONFIG_LAB_USER="mount",
               RCLONE_CONFIG_LAB_PASS=pw)
    os.execvpe("rclone", ["rclone", "--config", "/dev/null", "mount", "lab:", str(MOUNT),
        "--read-only", "--dir-perms", "0500", "--file-perms", "0400", "--vfs-cache-mode", "off",
        "--buffer-size", "0", "--dir-cache-time", "1s", "--exclude", "**/.inbox-anchor", "--attr-timeout", "1s"], env)


def scope(name):
    require(re.fullmatch("[a-z0-9_-]{1,64}", name) and name != "all")
    # Stable, ordinary directory in the indexed volume. No per-mate volumes or xlink.
    path = MOUNT / name
    require(MOUNT.is_mount() and os.statvfs(MOUNT).f_flag & os.ST_RDONLY)
    s = path.lstat()
    require(stat.S_ISDIR(s.st_mode) and s.st_dev == MOUNT.stat().st_dev)
    return path, VAULT / "locks" / f"{name}-{s.st_dev}-{s.st_ino}"


def profile_mounts(name, command):
    # A second unprivileged bwrap may be forbidden by the host. Compose only
    # the exact shipped ACP wrapper, never infer authority from filenames alone.
    folder = HOME / "workshop/ops/runtimes/antigravity/bin"
    own = CFG.parent / "antigravity-launch" / name
    peer = own / "peer"
    if (not command or Path(command[0]) != folder / "start-pane.sh"
            or os.environ.get("KA_AGY_BIN") != str(peer)
            or not peer.is_file() or peer.is_symlink()):
        return []
    template = folder / "profile-peer.sh"
    if peer.stat().st_size != template.stat().st_size or peer.read_bytes() != template.read_bytes():
        return []
    # A versioned launch directory may be selected by an atomic sibling
    # symlink. Resolve exactly as the original wrapper's pwd -P would.
    require(os.environ.get("KA_AGY_PROFILE") == str(own / "profile"))
    base = own.parent.resolve(strict=True)
    own = own.resolve(strict=True)
    require(own.parent == base and own.name != ".default")
    profile = own / "profile"
    view = profile / ".gemini"
    pinned = own / "settings.json"
    shared = own.parent / ".default"
    native = (shared / "profile/.gemini").resolve(strict=True)
    settings = "antigravity-cli/settings.json"
    require(os.access(peer, os.X_OK) and view.resolve() == view)
    require((own / "peer").samefile(peer))
    require((view / settings).samefile(pinned) and not pinned.is_symlink())
    require((native / settings).is_file() and (native / settings).resolve() == native / settings)
    require(os.access(shared / "peer", os.X_OK))
    # The ACP adapter always starts "acp" with GEMINI_HOME=<profile>/.gemini.
    # Host subscription preflight still checks the effective pinned settings.
    return ["--bind", str(native), str(view), "--ro-bind", str(pinned), str(view / settings),
            "--setenv", "KA_AGY_BIN", str(shared / "peer")]


def mac_launch(name, command, fd):
    # No bind mounts on Darwin. Deny the entire private tree and all views;
    # grant only this pane's read-only subtree. Never interpolate SBPL strings.
    profile = """(version 1)
        (allow default)
        (deny file-read* file-write* (subpath (param "PRIVATE")) (subpath (param "VIEWS")))
        (allow file-read-metadata (literal (param "VIEWS")))"""
    if fd is not None:
        profile += '\n(allow file-read* (subpath (param "OWN")))'
    else:
        print("Inbox unavailable; text only. Restart this mate after remount.", file=sys.stderr)
    os.execv("/usr/bin/sandbox-exec", ["sandbox-exec", "-D", f"PRIVATE={VAULT}",
        "-D", f"VIEWS={VIEW}", "-D", f"OWN={VIEW / name}", "-p", profile,
        sys.executable, "-I", __file__, "mac-check", name, str(fd or 0), *command])


def mac_check(name, lease, *command):
    # Fail closed if the host removed sandbox-exec or changed its semantics.
    require(MAC and os.environ.get("KA_INBOX_SCOPED") == "1")
    require(re.fullmatch("[a-z0-9_-]{1,64}", name) and name != "all")
    for path in (VAULT, VIEW):
        try:
            with os.scandir(path):
                raise RuntimeError("unscoped directory")
        except PermissionError:
            pass
    if int(lease):
        require(stat.S_ISREG(os.fstat(int(lease)).st_mode))
        os.set_inheritable(int(lease), True)
        require(os.statvfs(VIEW / name).f_flag & os.ST_RDONLY)
        with os.scandir(VIEW / name):
            pass
    os.execvp(command[0], command)


def launch(name, command):
    require(re.fullmatch("[a-z0-9_-]{1,64}", name) and name != "all")
    folder = VAULT / "data" / name
    folder.mkdir(mode=0o700, exist_ok=True)
    private(folder)
    # Copyparty prunes empty parents after TTL deletion. Keep this mount
    # root alive, excluded from both indexing and the read-only view.
    anchor = folder / ".inbox-anchor"
    os.close(os.open(anchor, os.O_RDONLY | os.O_NOFOLLOW | os.O_CREAT, 0o600))
    if not MAC:
        private(VIEW)
    lease = []
    path = VIEW
    for _ in range(30):
        try:
            path, lock = scope(name)
            fd = os.open(lock, os.O_CREAT | os.O_RDONLY | os.O_NOFOLLOW, 0o600)
            fcntl.flock(fd, fcntl.LOCK_SH)
            os.set_inheritable(fd, True)
            lease = ["--sync-fd", str(fd)]
            break
        except FileNotFoundError:
            time.sleep(.1)
        except (OSError, ValueError):
            break
    os.environ["KA_INBOX_SCOPED"] = "1"
    if MAC:
        require(not profile_mounts(name, command))  # Linux profile overlays are not portable.
        mac_launch(name, command, fd if lease else None)
    if not lease:
        print("Inbox unavailable; text only. Restart this mate after remount.", file=sys.stderr)
        path = VIEW
    # exec preserves our PID. bwrap supervises the inner shell, so only
    # advertise this PID if we already own the dedicated pane group.
    os.environ.pop("KA_INBOX_PANE_LEADER", None)
    codex = HOME / "workshop/ops/runtimes/codex/bin/start-pane.sh"
    if command and Path(command[0]) == codex and os.getpgrp() == os.getpid():
        os.environ["KA_INBOX_PANE_LEADER"] = str(os.getpid())
    os.execvp("bwrap", ["bwrap", "--die-with-parent", "--unshare-user", "--cap-drop", "ALL",
        "--dev-bind", "/", "/", "--ro-bind", str(path), str(VIEW), "--tmpfs", str(VAULT),
        *profile_mounts(name, command), *lease, "--", *command])


def active(name):
    path, lock = scope(name)
    with lock.open("rb") as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return path
        raise RuntimeError("no live view")


def checksum(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").digest()


def staged(f, c):
    p = Path(f)
    require(p.parent.parent == SPOOL and p.parent.name.startswith("in-"))
    private(p.parent)
    private(p, False)
    require(0 < p.stat().st_size <= c["max_file_mib"] * 1048576)
    return p


def publish(name, c, url, writer):
    files = json.load(sys.stdin)
    require(isinstance(files, list) and 0 < len(files) <= 20)
    sources = [staged(f, c) for f in files]
    names = [p.name for p in sources]
    require(len(set(names)) == len(names))
    path = active(name)
    with (VAULT / "ingest.lock").open("a") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        env = minimal()
        env["U2C_PW"] = writer
        subprocess.run([sys.executable, "-I", tool("u2c.py"), "-j", "1", "--t-hs", "1",
                        url + name + "/", *map(str, sources)], env=env,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       stdin=subprocess.DEVNULL, timeout=45, check=True)

        # A successful client exit is not proof of delivery. Re-open through
        # the exact FUSE view and reconcile the original bytes before handoff.
        for source in sources:
            dest = path / source.name
            for _ in range(25):
                if dest.is_file():
                    break
                time.sleep(.1)
            require(not dest.is_symlink() and checksum(dest) == checksum(source))
        require(active(name) == path)


# Called from "ka channel start" at boot, outside all mate namespaces.
# No root, background supervisor or dependency on the caller's environment.
def identity(pid):
    if MAC:
        proc = subprocess.run(["/bin/ps", "-p", str(pid), "-o", "uid=", "-o", "lstart="],
                              capture_output=True, text=True, env={"LC_ALL": "C"}, timeout=2)
        if proc.returncode == 1 and not proc.stdout.strip():
            return None
        require(proc.returncode == 0)
        user, born = proc.stdout.strip().split(None, 1)
        require(int(user) == os.getuid())
        return born
    proc = Path(f"/proc/{pid}")
    try:
        require(proc.stat().st_uid == os.getuid())
        return (proc / "stat").read_text().rsplit(")", 1)[1].split()[19]
    except FileNotFoundError:
        return None


def owned(role):
    record = VAULT / f"{role}.pid"
    if not record.exists():
        return None
    private(record, False)
    pid, born = json.loads(record.read_text())
    require(type(pid) is int and pid > 1)
    return pid if born and identity(pid) == born else None


def listening(pid, port):
    # Only allow the mount/client to authenticate to our own loopback listener.
    if MAC:
        found = subprocess.run(["/usr/sbin/lsof", "-nP", "-a", "-p", str(pid),
            f"-i4TCP:{port}", "-sTCP:LISTEN", "-Fn"], capture_output=True, text=True, timeout=2)
        lines = found.stdout.splitlines()
        return found.returncode == 0 and f"p{pid}" in lines and f"n127.0.0.1:{port}" in lines
    address = f"0100007F:{port:04X}"
    for line in Path("/proc/net/tcp").read_text().splitlines()[1:]:
        row = line.split()
        if row[1] == address and row[3] == "0A":
            inode = f"socket:[{row[9]}]"
            for fd in Path(f"/proc/{pid}/fd").iterdir():
                try:
                    if os.readlink(fd) == inode:
                        return True
                except FileNotFoundError:
                    pass
    return False


def ready(role, pid, port):
    if role == "serve":
        return listening(pid, port)
    return MOUNT.is_mount() and bool(os.statvfs(MOUNT).f_flag & os.ST_RDONLY)


def service(role, action, port):
    record = VAULT / f"{role}.pid"
    pid = owned(role)
    if action == "shutdown":
        if pid:
            fd = os.pidfd_open(pid)
            try:
                require(owned(role) == pid)
                signal.pidfd_send_signal(fd, signal.SIGTERM)
                poll = select.poll()
                poll.register(fd, select.POLLIN)
                require(poll.poll(10000))
            finally:
                os.close(fd)
        if role == "mount":
            require(not MOUNT.is_mount())
        record.unlink(missing_ok=True)
        return
    child = None
    if not pid and action == "ensure":
        if role == "serve":
            with socket.socket() as check:
                check.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                check.bind(("127.0.0.1", port))
        else:
            require(not MOUNT.is_mount())
        env = dict(minimal(), KA_HOME=str(HOME), KA_STATE_DIR=str(ROOT.parent),
                   KA_CONFIG_DIR=str(CFG.parent))
        child = subprocess.Popen([sys.executable, "-I", __file__, role], env=env, cwd=VAULT,
                                 start_new_session=True, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        pid = child.pid
        tmp = record.with_suffix(".new")
        tmp.write_text(json.dumps([pid, identity(pid)]))
        tmp.replace(record)
    require(pid)
    for _ in range(100 if action == "ensure" else 1):
        require(child is None or child.poll() is None)
        if ready(role, pid, port) and owned(role) == pid:
            print(f"{role} ready pid={pid}")
            return
        time.sleep(.1)
    raise TimeoutError(role)


def services(action, c):
    require(action == "status" or (not MAC and not NATIVE.exists() and not NATIVE.is_symlink()))
    with (VAULT / "startup.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        roles = ("mount", "serve") if action == "shutdown" else ("serve", "mount")
        for role in roles:
            service(role, action, c["port"])


def serving(port):
    pid = owned("serve")
    return bool(pid and listening(pid, port) and owned("serve") == pid)


def native(role, c, url, reader):
    require(role in ("serve", "mount") and os.getppid() == 1)
    manager = "launchd" if MAC else "systemd"
    marker = NATIVE.read_text().strip()
    require(marker in (manager, manager + ":v2"))
    # launchd makes no ordering guarantees. Authenticate only after verifying
    # that our own Copyparty process owns the loopback socket.
    if role == "mount":
        # Cold extraction may take longer than the v1 startup budget.
        # Never bypass the owner check, even when boot is very slow.
        for attempt in range(130 if marker.endswith(":v2") else 50):
            if serving(c["port"]):
                break
            time.sleep(.2 if attempt < 50 else 1)
        else:
            raise TimeoutError(role)
    with (VAULT / "startup.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        require(not owned(role))
        if role == "mount":
            require(not MOUNT.is_mount())
        record = VAULT / f"{role}.pid"
        tmp = record.with_suffix("." + secrets.token_hex(8))
        try:
            born = identity(os.getpid())
            require(born)
            with tmp.open("x") as f:
                json.dump([os.getpid(), born], f)
            tmp.replace(record)
        finally:
            tmp.unlink(missing_ok=True)
    if role == "serve":
        serve(c)
    else:
        mount(url, reader)


def health(names, c):
    require(isinstance(names, list))
    server = serving(c["port"])
    mounted = bool(owned("mount") and ready("mount", None, c["port"]))
    space = os.statvfs(SPOOL)
    capacity = space.f_bavail * space.f_frsize > c["reserve_mib"] * 1048576
    unavailable = []
    for name in names:
        try:
            require(mounted)
            active(name)
        except (OSError, RuntimeError, ValueError):
            unavailable.append(name)
    print(json.dumps(dict(ready=server and mounted and capacity and not unavailable,
                          server=server, mount=mounted, reserve_ok=capacity, unavailable=unavailable)))


def main(action, *args):
    if action == "mac-check":
        return mac_check(*args)
    require(not os.environ.get("KA_INBOX_SCOPED"))
    require(not VAULT.is_mount() or KEYS.is_file())
    if action == "host":
        return
    c = configuration()
    if action == "init":
        init()
        return
    for path in (ROOT, VAULT, SPOOL):
        private(path)
    private(KEYS, False)
    if action == "health":
        return health(json.load(sys.stdin), c)
    if action == "check":
        role, pid = args
        require(role in ("serve", "mount") and owned(role) == int(pid))
        require(ready(role, int(pid), c["port"]))
        return
    writer, reader = re.fullmatch(r"\[accounts\]\n  ingress: ([a-f0-9]+)\n  mount: ([a-f0-9]+)\n", KEYS.read_text()).groups()
    require(writer != reader and all(re.fullmatch("[a-f0-9]{64}", p) for p in (writer, reader)))
    url = f"http://127.0.0.1:{c['port']}/"
    if action == "native":
        native(args[0], c, url, reader)
    elif action in ("ensure", "status", "shutdown"):
        services(action, c)
    elif action == "serve":
        require(not NATIVE.exists() and not MAC)
        serve(c)
    elif action == "mount":
        require(not NATIVE.exists() and not MAC)
        mount(url, reader)
    elif action == "run":
        launch(args[0], args[1:])
    elif action == "put":
        if NATIVE.exists() or MAC:
            require(serving(c["port"]) and owned("mount"))
        publish(args[0], c, url, writer)
    else:
        raise ValueError("command")


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except Exception as error:
        print("Copyparty inbox unavailable:", type(error).__name__, file=sys.stderr)
        sys.exit(1)
