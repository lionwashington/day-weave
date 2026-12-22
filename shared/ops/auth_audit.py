"""Read-only per-installation boundary checks. No paths or file contents in reports."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import stat
import subprocess
import sys

from local_http import exists, require


def verify_readers(p):
    manifest = json.loads((p.root / "shared/cli/dist/local-contract.json").read_bytes())
    files = manifest["files"]
    require(manifest["protocol"] == "ka-local-v1" and all(name in files for name in (
        "shared/cli/dist/local-mcp.mjs", "workshop/ops/runtimes/codex/bin/start-pane.sh",
        "channels/ops/daemon.sh", "cron/ops/cron-run.sh", "kb/ops/kb-reindex.sh")))
    for name, expected in files.items():
        require(not Path(name).is_absolute() and ".." not in Path(name).parts)
        require(hashlib.sha256((p.root / name).read_bytes()).hexdigest() == expected)
    return manifest["components"]


def verify_component(root, kind, expected):
    # Published components have a stable wrapper and a mutable "current"
    # pointer. Older flat installations have only the actual scripts.
    current = root / "current"
    published = exists(current)
    release = current.resolve(strict=True) if published else root
    scripts = {"daemon.sh", "start.sh", "stop.sh", "status.sh"}
    if kind == "kb":
        scripts.add("daemon-process.sh")
    require(set(expected) == scripts)
    if published:
        wrapper = runpy.run_path(str(Path(__file__).with_name("component-release.py")))["shell_wrapper"]
    for name in scripts:
        require(hashlib.sha256((release / name).read_bytes()).hexdigest() == expected[name])
        if published and name != "daemon-process.sh":
            require((root / name).read_bytes() == wrapper(name).encode())
    bundle = release / ("dist/daemon.mjs" if kind == "kb" else "daemon.mjs")
    require(b"ka-local-v1" in bundle.read_bytes())

def has_acl(path):
    if sys.platform == "darwin":
        report = subprocess.check_output(["/bin/ls", "-lde", str(path)],
                                         stderr=subprocess.DEVNULL, timeout=3)
        return len(report.splitlines()) > 1
    if sys.platform == "linux":
        return any("acl" in name.lower() for name in os.listxattr(path))
    return True


def private_tree(path):
    # Prove a traversal barrier, not the permissions of each historical file.
    # Resolve deployment links (e.g. external runtime profiles) independently.
    uid = os.getuid()
    home = Path.home().resolve()
    real = path.resolve(strict=True)
    require(real.is_dir() and real.stat().st_uid == uid)
    barrier = False
    for item in (real, *real.parents):
        info = item.stat()
        # Reject a writable parent even above a private directory. A sticky
        # system temp directory may contain independently owned test homes.
        system = info.st_uid == 0 or (item in (Path("/"),Path("/tmp"),Path("/var"),Path("/var/tmp"),Path("/home"))
                                      and info.st_uid == Path("/").stat().st_uid)
        sticky = system and bool(info.st_mode & stat.S_ISVTX)
        require((system or info.st_uid == uid) and (sticky or not info.st_mode & 0o022))
        if not barrier and info.st_uid == uid and not info.st_mode & 0o077:
            if not has_acl(item):
                barrier = True
        if item == home:
            require(barrier)
    require(barrier)


LOCATIONS = """
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
const {privateRoots} = await import(pathToFileURL(process.argv[1]))
const [config,workshop] = process.argv.slice(2)
process.stdout.write(JSON.stringify(privateRoots(
  readFileSync(config,'utf8'),workshop ? readFileSync(workshop,'utf8') : '')))
"""


def locations(p):
    ws = Path(os.environ.get("OPS_CONFIG", p.config / "workshop.yaml"))
    cfg = Path(os.environ.get("KA_CONFIG", p.config / "config.yaml"))
    require(cfg == p.config / "config.yaml" and ws == p.config / "workshop.yaml")
    out = subprocess.check_output(["node", "--input-type=module", "-e", LOCATIONS,
        p.root / "shared/cli/dist/routing.mjs", cfg, ws if exists(ws) else ""],
        stderr=subprocess.DEVNULL, timeout=15)
    return json.loads(out)


def inspect(p, extra=None):
    """No recursive walk of active data, mounts or symlink forests."""
    failures = set()
    checked = set()
    def check(label, value, required=False):
        try:
            path = Path(value).expanduser()
            require(path.is_absolute())
            if not exists(path):
                require(not required)
                return
            checked.add(label)
            private_tree(path)
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
            failures.add(label)

    check("installation", p.root, True)
    check("config", p.config, True)
    check("state", p.state)
    check("attachments", p.state / "copyparty-inbox")
    if os.environ.get("KA_DAEMON_DATA_DIR"):
        check("attachments", os.environ["KA_DAEMON_DATA_DIR"])
    for kind in ("telegram", "lark", "whatsapp"):
        check("attachments", p.root / "channels" / (kind + "-daemon") / "attachments")
    for name in ("backup", "backups", "config-backup", "raw"):
        check(name, p.root / name)
    for label, env, default in (("codex", "CODEX_HOME", ".codex"),
                                ("claude", "CLAUDE_CONFIG_DIR", ".claude"),
                                ("antigravity", "KA_AGY_PROFILE", ".gemini")):
        base = Path(os.environ.get(env, Path.home() / default))
        check(label, base)
        for leaf in ("sessions", "projects", "archived_sessions"):
            check(label, base / leaf)
    for profile in (p.config / "antigravity-launch").glob("*/profile"):
        check("antigravity", profile, True)
    if extra is not None:
        check("additional", extra, True)
    try:
        secret = p.config / "secrets.yaml"
        if exists(secret):
            checked.add("secrets")
            st = secret.lstat()
            require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid == os.getuid()
                    and stat.S_IMODE(st.st_mode) == 0o600)
    except (OSError, ValueError):
        failures.add("secrets")
    try:
        for label, value in locations(p):
            check(label, value, required=label.startswith("workspace:"))
    except Exception:
        failures.add("configured_roots")
    return {"issues": sorted(failures), "checked": sorted(checked)}
