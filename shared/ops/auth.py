"""Explicit, offline enrollment; atomic online key rotation. No key output."""
from contextlib import ExitStack, contextmanager
import fcntl
import json
import os
from pathlib import Path
import secrets
import stat
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from local_http import Local, directory, exists, require
from auth_audit import inspect, locations, verify_readers, verify_component


class Refused(Exception):
    """Only fixed operator advice, never paths or private subprocess output."""


@contextmanager
def step(message):
    try:
        yield
    except Exception:
        raise Refused(message) from None


def drained(p, stack):
    channels = [p.root / "channels" / (kind + "-daemon") for kind in ("telegram", "lark", "whatsapp")]
    # A managed launcher may already be starting, before it can publish
    # its PID. Hold existing launcher locks through the key replacement.
    for component in [*channels, p.root / "kb/mcp/kb"]:
        lock = component / ".daemon.lock"
        if exists(lock):
            handle = stack.enter_context(open(lock, "rb", opener=lambda name, flags:
                os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK)))
            info = os.fstat(handle.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid())
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    # Legacy KB writes the PID next to its configured log, independently
    # of KA_STATE_DIR. Check both before creating either sticky marker.
    legacy = dict(locations(p)).get("state", "~/.knowledge-assistant/state")
    states = {p.state, p.root / "state", Path(legacy).expanduser()}
    require(all(path.is_absolute() for path in states))
    files = [d / "daemon.pid" for d in channels] + [d / "kb-retrieval.pid" for d in states]
    if os.environ.get("KA_DAEMON_DATA_DIR"):
        files.append(Path(os.environ["KA_DAEMON_DATA_DIR"]) / "daemon.pid")
    for pid in files:
        if exists(pid):
            info = pid.lstat()
            require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_size <= 32)
            n = int(pid.read_text().strip())
            require(n > 1)
            try:
                os.kill(n, 0)
            except ProcessLookupError:
                continue
            raise ValueError("reader still running")


def capable(p):
    # Refuse partial installs where one component will still start anonymously.
    import subprocess
    scripts = verify_readers(p)
    kind = subprocess.check_output(["/bin/bash", "-c",
        'source "$KA_HOME/shared/ops/common.sh" && ka_channel_kind'],
        text=True, stderr=subprocess.DEVNULL, timeout=5).strip()
    require(kind in ("telegram", "lark", "whatsapp"))
    verify_component(p.root / "channels" / (kind + "-daemon"), kind, scripts[kind])
    kb = p.root / "kb/mcp/kb"
    if not exists(p.config / "kb-disabled") and exists(kb):
        verify_component(kb, "kb", scripts["kb"])
    require((p.root / "shared/cli/dist/local-mcp.mjs").is_file())
    require((p.root / "shared/cli/dist/local-ws.mjs").is_file())


def replace_key(p):
    # No previous copy. Readers already in flight may finish, but every new
    # request reopens the file. Never overwrite a linked or foreign object.
    if exists(p.key):
        s = p.key.lstat()
        require(stat.S_ISREG(s.st_mode) and s.st_uid == os.getuid() and s.st_nlink == 1)
    fd, name = tempfile.mkstemp(prefix=".key-", dir=p.keys)
    try:
        with os.fdopen(fd, "w") as f:
            f.write("Authorization: Bearer " + secrets.token_hex(32) + "\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(name, p.key)
    finally:
        Path(name).unlink(missing_ok=True)


def main(action, *flags):
    from service_deploy import lock_host
    os.umask(0o077)
    p = Local()
    if action == "doctor":
        require(not flags or (len(flags) == 2 and flags[0] == "--path"))
        report = inspect(p, flags[1] if flags else None)
        try:
            p.check_endpoints()
        except ValueError:
            report["issues"].append("socket_path")
        try:
            capable(p)
        except Exception:
            report["issues"].append("reader_versions")
        try:
            if p.enabled():
                p.read()
        except Exception:
            report["issues"].append("credentials")
        return dict(mode="private" if p.enabled() else "legacy", ok=not report["issues"], **report)
    require(action in ("enable", "rotate", "status", "recover"))
    execute = "--execute" in flags
    require(not execute or action != "status" and os.environ.get("DRY_RUN") != "1")
    if action == "status":
        if p.enabled():
            with step("invalid or missing local key; inspect before recovery"):
                p.read()
        return dict(mode="private" if p.enabled() else "legacy", configured=p.enabled())
    if execute and action != "rotate" and not (action == "enable" and p.enabled()):
        if "--drained" not in flags:
            raise Refused("stop readers and confirm with --drained")
    with step("unsupported socket path; check ka auth doctor"):
        p.check_endpoints()
    for d in (p.root, p.config):
        directory(d, False)
    if exists(p.state):
        directory(p.state, False)
    else:
        require(action in ("enable", "recover") and p.state.parent == p.root)
        if execute:
            p.state.mkdir(mode=0o700)
    directory_path = p.state / "service-deployment"
    with ExitStack() as stack:
        if execute:
            lock_host(stack, directory_path)
        require(not exists(directory_path / "pending.json"))
        with step("upgrade CLI, readers and active daemons together; run ka auth doctor"):
            capable(p)
        if action in ("enable", "recover"):
            if inspect(p)["issues"]:
                raise Refused("unsafe or unverified data roots; run ka auth doctor")
        was_enabled = p.enabled()
        if was_enabled and action != "recover":
            with step("invalid or missing local key; inspect before recovery"):
                p.read()
        if action == "enable" and was_enabled:
            return dict(action=action, changed=False, mode="private")
        require(action == "enable" or was_enabled)
        if action == "recover":
            try:
                p.read()
            except (OSError, ValueError):
                pass
            else:
                raise Refused("healthy key; use rotate instead")
        if execute:
            if action != "rotate":
                require("--drained" in flags)
                with step("stop running readers before enrollment or recovery"):
                    drained(p, stack)
            for d in (p.keys, p.run):
                d.mkdir(mode=0o700, exist_ok=True)
                directory(d)
            with step("check key target, ownership and permissions"):
                replace_key(p)
                p.read()
        return dict(action=action, mode="execute" if execute else "preview",
                    changed=True, requires_drain=action != "rotate")


if __name__ == "__main__":
    try:
        result = main(*sys.argv[1:])
        print(json.dumps(result))
        if result.get("ok") is False:
            sys.exit(1)
    except Refused as error:
        sys.exit("ka auth: " + str(error))
    except Exception:
        sys.exit("ka auth: check configuration, permissions, socket length and deployment lock")
