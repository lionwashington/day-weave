"""Code-only, account-local release worker. Never run this module as root.

The operator builds from a clean main and streams one verified release. The
target UID owns the transaction; only the operator talks to the host broker.
"""
from contextlib import ExitStack
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import runpy
import secrets
import socket
import stat
import subprocess as sp
import sys
import tempfile
import time

from service_agent import (check, components, exchange, host_uid, lookup, rollback_guard, roster)
from service_agent_host import INSTANCE, ChannelWindow, endpoint, peer_uid
from service_deploy import Deployment, describe, lock_host
from service_host import DeploymentError, Manager
from service_plan import Plan, digest, quote
from service_runtime import atomic, status

MAX_BYTES = 2 * 1024**3
MAX_MANIFEST = 32 * 1024**2
KINDS = ("telegram", "whatsapp", "lark")
LARK_DENIAL = ("lark-authentication", "lark-permission")
SHA = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")
COMPONENT = runpy.run_path(str(Path(__file__).with_name("component-release.py")))


def address(instance, backend="systemd"):
    return endpoint(backend, instance).with_suffix(".release.sock")


def activation_key(instance):
    check(INSTANCE.fullmatch(instance))
    return "Release-" + instance


def export_units(plan, directory, instance, operator, agent):
    # PID 1 holds the release listener. No root worker or permanent helper.
    worker = plan.label("release")
    env = dict(plan.env, PATH=plan.service_path)
    if plan.backend == "launchd":
        name = worker + ".plist"
        job = dict(Label=worker, UserName=plan.user, Umask=0o077,
                   EnvironmentVariables=env, ThrottleInterval=1, ExitTimeOut=30,
                   ProgramArguments=[sys.executable, "-IB", str(plan.ops / "service-release-worker.py"),
                                     instance, str(operator)],
                   Sockets={activation_key(instance): dict(SockType="stream", SockPassive=True,
                                            SockPathName=str(address(instance, "launchd")),
                                            SockPathOwner=operator, SockPathMode=0o600)})
        atomic(directory / name, plistlib.dumps(job).decode())
        return {name:digest(directory/name)}
    check(plan.backend == "systemd")
    files = {}
    for name, path, accept in ((agent, endpoint("systemd", instance), False),
                               (worker, address(instance), True)):
        lines = ["[Unit]", "Description=Day Weave private control socket",
                 "[Socket]", "ListenStream=" + str(path), "SocketUser=" + str(operator),
                 "SocketMode=0600", "RemoveOnStop=yes"]
        if accept:
            lines += ["Accept=yes", "MaxConnections=2"]
        files[name + ".socket"] = lines + ["[Install]", "WantedBy=sockets.target"]
    files[worker + "@.service"] = [
        "[Unit]", "Description=Day Weave unprivileged component activation",
        "[Service]", "User=" + plan.user, "UMask=0077", "StandardInput=socket",
        "StandardOutput=socket", "StandardError=null", "NoNewPrivileges=yes",
        "ProtectSystem=strict", "PrivateTmp=yes", "RestrictAddressFamilies=AF_UNIX",
        "ReadWritePaths=" + quote(str(plan.root)), "RuntimeMaxSec=1800",
        *["Environment=" + quote(k + "=" + v) for k, v in env.items()],
        "ExecStart=:/usr/bin/python3 -IB " + quote(str(plan.ops / "service-release-worker.py"))
        + " " + instance + " " + str(operator)]
    for name, lines in files.items():
        atomic(directory / name, "\n".join(lines) + "\n")
    return {name:digest(directory/name) for name in files}


def send(stream, **data):
    stream.write(json.dumps(data, separators=(",", ":")).encode() + b"\n")
    stream.flush()


def recv(stream):
    line = stream.readline(2049)
    check(len(line) <= 2048 and line.endswith(b"\n"), "release connection lost; inspect target journal")
    value = json.loads(line)
    check(type(value) is dict)
    return value


def transfer(src, dst, length):
    while length:
        data = src.read(min(length, 1024**2))
        check(data, "truncated component")
        dst.write(data)
        length -= len(data)


def source(repo):
    result = sp.run(["/bin/bash", repo / "scripts/verify-production-source.sh", repo],
                    capture_output=True, text=True, timeout=30)
    check(not result.returncode and SHA.fullmatch(result.stdout.strip()), "run upgrade from clean local main")
    return result.stdout.strip()


def build(stream, kind, role, sha):
    repo = Path.cwd()
    check(kind in KINDS and source(repo) == sha)
    scope = kind + "-daemon" if role == "channel" else "kb-mcp"
    # Native KB dependencies can exceed a sandbox's tmpfs quota. Keep the
    # private build on the operator state volume; never buffer a second archive.
    with tempfile.TemporaryDirectory(dir=Plan.state_root(), prefix=".build-") as tmp:
        root = Path(tmp).resolve()
        (root / "state").mkdir()
        (root / "state/require-published-main").touch()
        env = {k:v for k, v in os.environ.items() if k in ("HOME", "PATH", "LANG", "TMPDIR", "PNPM_HOME")}
        env["KA_HOME"] = str(root)
        env["TMPDIR"] = str(root)
        result = sp.run(["/bin/bash", repo/"install.sh", "--channel-kind", kind, "--only", scope],
                        stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL, env=env, timeout=850)
        check(not result.returncode and source(repo) == sha, "candidate build failed or main changed")
        row = json.loads((root/"state/production-source.json").read_bytes())["installs"][0]
        folder = root / ("channels/" + scope if role == "channel" else "kb/mcp/kb")
        path = (folder / "current").resolve(strict=True)
        check(path.parent == folder/".releases" and row["scope"] == scope and row["sha"] == sha)
        send_tree(stream, path, sha)


def send_tree(stream, path, sha):
    COMPONENT["verify"](path)
    manifest = (path/"release-manifest.json").read_bytes()
    check(0 < len(manifest) <= MAX_MANIFEST)
    send(stream, sha=sha, length=len(manifest), digest=hashlib.sha256(manifest).hexdigest())
    stream.write(manifest)
    total = 0
    for name, data in sorted(json.loads(manifest)["files"].items()):
        if "link" in data:
            continue
        with (path/name).open("rb") as src:
            length = os.fstat(src.fileno()).st_size
            total += length
            check(total <= MAX_BYTES)
            stream.write(length.to_bytes(8, "big"))
            transfer(src, stream, length)
    stream.flush()


def receive_tree(stream, path):
    # No archive extractor, absolute paths, special files or writes through
    # symlinks. Only internal, relative links, created after all regular files.
    header = recv(stream)
    length = header["length"]
    check(SHA.fullmatch(header["sha"]) and type(length) is int and 0 < length <= MAX_MANIFEST)
    raw = stream.read(length)
    check(len(raw) == length and hashlib.sha256(raw).hexdigest() == header["digest"])
    record = json.loads(raw)
    check(record["schema"] == 1 and 0 < len(record["files"]) <= 120000)
    total, links = 0, []
    for name, spec in sorted(record["files"].items()):
        dest = path / name
        check(name and len(name) < 4096 and name.isprintable()
              and name.partition("/")[0].casefold() != "release-manifest.json"
              and not name.startswith("/") and not set(name.split("/")) & {"", ".", ".."})
        dest.parent.mkdir(mode=0o700, exist_ok=True, parents=True)
        if "link" in spec:
            check(set(spec) == {"link"} and not os.path.isabs(spec["link"]))
            links.append((dest, spec["link"]))
            continue
        size = stream.read(8)
        check(len(size) == 8 and set(spec) == {"mode", "sha256"})
        size = int.from_bytes(size, "big")
        total += size
        check(total <= MAX_BYTES and type(spec["mode"]) is int and 0 <= spec["mode"] <= 0o777)
        with dest.open("xb") as out:
            transfer(stream, out, size)
        dest.chmod(spec["mode"])
    # Reserve the manifest before making links. Exclusive creation is also
    # necessary on case/normalization-insensitive filesystems.
    with (path/"release-manifest.json").open("xb") as manifest:
        manifest.write(raw)
    for dest, link in links:
        dest.symlink_to(link)
    COMPONENT["verify"](path)
    COMPONENT["sync_tree"](path)
    return header["sha"]


def check_release(folder, item):
    check(re.fullmatch(r"\.releases/r-[a-f0-9]{24}", item["link"]))
    path = folder/item["link"]
    check(path.resolve(strict=True) == path and (path/"release-manifest.json").is_file()
          and not (path/"release-manifest.json").is_symlink())
    check(digest(path/"release-manifest.json") == item["manifest"])
    COMPONENT["verify"](path)
    return json.loads((path/"release-manifest.json").read_bytes())["entries"]


def readiness(plan, role, manager, original, names, timeout=90):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        pid = manager.pid(role)
        if pid and pid != original and status(plan, role, pid) == "ready":
            try:
                if not names or names <= roster(plan, pid, idle=False):
                    return pid
            except (OSError, ValueError, KeyError):
                pass
        time.sleep(1)
    return None


def control(stream, pid):
    # This worker cannot control a service. The operator enforces instance,
    # role, action, original PID and a maximum of one rollback.
    send(stream, switch=pid)
    check(recv(stream) == {"accepted":True}, "unconfirmed activation; inspect pending.json")


def snapshot(folder, link, sha=None):
    check(re.fullmatch(r"\.releases/r-[a-f0-9]{24}", link))
    return dict(link=link, sha=sha, manifest=digest(folder/link/"release-manifest.json"))


def receipts(plan, folder, entry, scope, active, candidate):
    # Preserve provenance on checkouts which already track production-source.
    # A delegated installation without a checkout must not inherit operator paths.
    # The installer and agent apply keep this with the installation, even
    # when sockets, locks and service state use a separate KA_STATE_DIR.
    path = plan.root / "state/production-source.json"
    if not os.path.lexists(path):
        return lambda: None
    info = path.lstat()
    check(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and
          info.st_nlink == 1 and not info.st_mode & 0o077 and info.st_size <= 1024**2)
    before = path.read_bytes()
    doc = json.loads(before)
    rows = doc["installs"]
    check(doc["version"] == 1 and rows)
    key = str((folder / "current" / entry).relative_to(plan.root))
    prior = next((r for r in rows if key in r.get("checksums", {})), None)
    if prior:
        check(prior["checksums"][key] == digest(folder / "current" / entry), "receipt drift")
        active["sha"] = active["sha"] or prior["sha"]
    if not candidate["sha"]:
        # The original installation may not have recorded this component.
        # Resolve the exact matching install BEFORE switching, even if other
        # components have since been upgraded from the same main.
        index = next((i for i, row in enumerate(rows) if row.get("fleet") and
                      row["scope"] == scope and row["sha"] == active["sha"]), None)
        check(index is not None and len(rows) > 1, "no reversible receipt")
        for row in rows[:index]:
            row.get("checksums", {}).pop(key, None)
        doc["installs"] = rows[:index] + rows[index+1:]

    def record():
        check(path.read_bytes() == before, "concurrent publication; inspect journal")
        if candidate["sha"]:
            checksums = dict(rows[0].get("checksums", {})) if rows[0]["sha"] == candidate["sha"] else {}
            checksums[key] = digest(folder/"current"/entry)
            item = dict(scope=scope, at=datetime.now(timezone.utc).isoformat(), sha=candidate["sha"],
                        repo=rows[0].get("repo"), checksums=checksums, fleet=True)
            doc["installs"] = [item, *rows[:29]]
        atomic(path, json.dumps(doc) + "\n")
    return record


def release_block(role, action, health):
    if health in LARK_DENIAL:
        return health
    if health == "ready":
        return None
    # A reachable, identified Channel may need a rollback precisely because
    # polling is unhealthy. This exception never bypasses the idle reservation.
    if role == "channel" and action == "rollback" and health in ("degraded", "stale"):
        return None
    return "target-not-ready"


def transact(plan, deploy, role, pid, stream, stage, expected):
    folder, entry, scope = components(plan, role)
    history = deploy.directory / ("release-" + role + ".json")
    with ExitStack() as stack:
        lock_host(stack, deploy.directory)
        check(folder.resolve() == folder and not (folder/".install.lock").is_symlink())
        lock = stack.enter_context((folder/".install.lock").open("a+"))
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        old = deploy.current()
        check(old == describe(plan) and old[role]["version"] == expected, "deployment drift")
        current = os.readlink(folder/"current")
        previous = json.loads(history.read_bytes()) if history.exists() else {}
        active = previous.get("active") or snapshot(folder, current)
        check(active["link"] == current, "release history mismatch")
        entries = check_release(folder, active)
        if stage is None:
            candidate = previous.get("previous")
            check(candidate and candidate["link"] != current, "no verified rollback")
            next_entries = check_release(folder, candidate)
        else:
            path, sha = stage
            manifest = path / "release-manifest.json"
            next_entries = json.loads(manifest.read_bytes())["entries"]
            candidate = dict(link=".releases/r-" + secrets.token_hex(12), sha=sha, manifest=digest(manifest))
        check(next_entries == entries and entry in entries, "entrypoint change")
        if candidate["manifest"] == active["manifest"]:
            return dict(outcome="unchanged", pid=pid)
        record = receipts(plan, folder, entry, scope, active, candidate)
        check(deploy.m.pid(role) == pid)
        health = status(plan, role, pid)
        action = "upgrade" if stage else "rollback"
        blocked = release_block(role, action, health)
        if blocked:
            return dict(blocked=blocked)
        check(os.readlink(folder/"current") == current and describe(plan) == old)
        if stage is not None:
            staged_dir = path.lstat()
            path.rename(folder/candidate["link"])
            check_release(folder, candidate)

        def return_stage():
            # Only the directory received by THIS worker can go back to its
            # TemporaryDirectory. An explicit rollback uses a retained version.
            if stage is None:
                return
            target = folder/candidate["link"]
            check(os.readlink(folder/"current") == current and current != candidate["link"]
                  and os.path.samestat(staged_dir, target.lstat()) and not os.path.lexists(path),
                  "staged generation changed; inspect release store")
            target.rename(path)
        # Only freeze the poll cursor after slow staging and validation. A
        # busy refusal must not retain an orphan release on every retry.
        window = ChannelWindow(role)
        try:
            names = roster(plan, pid, reserve=True, recovering=health != "ready") if role == "channel" else set()
            window.check()
        except (ValueError, OSError, KeyError):
            return_stage()
            return dict(blocked="channel-not-idle")
        journal = dict(action=action, role=role, pid=pid, prior=active, candidate=candidate)
        atomic(deploy.journal, json.dumps(journal))
        COMPONENT["switch"](folder, folder/candidate["link"])
        new = describe(plan)
        check(new[role]["files"] == old[role]["files"] and dict(old, **{role:new[role]}) == new)
        window.check()
        control(stream, pid)
        live = readiness(plan, role, deploy.m, pid, names)
        check(describe(plan) == new and os.readlink(folder/"current") == candidate["link"])
        if live:
            check(deploy.m.pid(role) == live)
            record()
            deploy.publish(new)
            atomic(history, json.dumps(dict(active=candidate, previous=active, at=int(time.time()))))
            deploy.journal.unlink()
            return dict(outcome="ready", pid=live)
        failed = deploy.m.pid(role) or 0
        check(failed != pid, "replacement unconfirmed; inspect pending.json")
        check_release(folder, active)
        problem = None
        window = ChannelWindow(role)
        if role == "channel" and failed:
            problem = status(plan, role, failed)
            try:
                rollback_guard(plan, failed, problem)
                window.check()
            except (ValueError, OSError, KeyError):
                return dict(blocked="rollback-unsafe")
        COMPONENT["switch"](folder, folder/current)
        check(describe(plan) == old)
        window.check()
        control(stream, failed)
        live = readiness(plan, role, deploy.m, failed, names)
        if not live and problem in LARK_DENIAL:
            return dict(blocked="lark-recovery")
        check(live and deploy.m.pid(role) == live, "rollback unconfirmed; inspect pending.json")
        # No failed, unreferenced copy on every retry. Leave both generations
        # intact whenever recovery is ambiguous or its manifest has changed.
        if stage is not None:
            check_release(folder, candidate)
            return_stage()
        deploy.journal.unlink()
        return dict(outcome="restored", pid=live, **({"reason":problem} if problem in LARK_DENIAL else {}))


def worker(stream, instance, plan):
    deploy = Deployment(plan, Manager(plan))
    req = recv(stream)
    role, pid, action = req["role"], req["pid"], req["action"]
    check(req["instance"] == instance and "org.day-weave." + instance + "." == plan.prefix)
    check(role in ("kb","channel") and action in ("upgrade","rollback") and type(req["execute"]) is bool)
    check(type(pid) is int and pid > 1 and plan.kind in KINDS)
    old = deploy.current()
    check(role in old and old == describe(plan), "reconcile service definitions")
    unit = plan.label(role) + ".plist" if plan.backend == "launchd" else plan.unit(role)
    check(old[role]["files"][unit] == req["pin"])
    check(deploy.m.pid(role) == pid)
    health = status(plan, role, pid)
    blocked = release_block(role, action, health)
    if blocked:
        send(stream, blocked=blocked)
        return
    folder, _, _ = components(plan, role)
    releases = folder/".releases"
    check(releases.resolve(strict=True) == releases and (folder/"current").is_symlink())
    if action == "rollback":
        history = json.loads((deploy.directory / ("release-"+role+".json")).read_bytes())
        check(history["active"]["link"] == os.readlink(folder/"current"))
        check_release(folder, history["previous"])
    send(stream, kind=plan.kind, role=role, pid=pid)
    if not req["execute"]:
        return
    with ExitStack() as stack:
        stage = None
        if action == "upgrade":
            path = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=releases, prefix=".receive-")))
            stage = (path, receive_tree(stream, path))
        result = transact(plan, deploy, role, pid, stream, stage, old[role]["version"])
    send(stream, **result)


def check_blocked(data, turn):
    # The target worker runs under another UID. Never surface arbitrary text.
    if set(data) != {"blocked"}:
        return
    code = data["blocked"]
    if turn == 0 and code in LARK_DENIAL:
        raise DeploymentError("Lark user poll not authorized; check ka doctor under the service account")
    if turn == 0 and code == "target-not-ready":
        raise DeploymentError("target health not eligible for this action; no switch attempted")
    if turn == 0 and code == "channel-not-idle":
        raise DeploymentError("Channel busy or idle state unverified; no switch attempted")
    if turn == 1 and code == "rollback-unsafe":
        raise DeploymentError("rollback paused: replacement may be active; inspect pending.json")
    if turn == 2 and code == "lark-recovery":
        raise DeploymentError("Lark poll authorization issue; rollback unconfirmed; check ka doctor and pending.json")
    raise DeploymentError("unexpected release refusal")


def controller(stream, instance, action, role, execute, pid, pin, queued=None, *, backend="systemd"):
    send(stream, instance=instance, action=action, role=role, execute=execute, pid=pid, pin=pin)
    hello = recv(stream)
    check_blocked(hello, 0)
    check(hello.get("kind") in KINDS and hello == dict(kind=hello["kind"], role=role, pid=pid),
          "target not ready or no retained rollback")
    report = dict(instance=instance, action=action, role=role, mode="execute" if execute else "preview")
    if action == "upgrade":
        report["sha"] = source(Path.cwd())
    if queued:
        check(queued == (report.get("sha", "rollback"), pid), "queued generation changed")
    if not execute:
        return dict(report, pid=pid)
    if action == "upgrade":
        build(stream, hello["kind"], role, report["sha"])
    for turn in range(3):
        data = recv(stream)
        check_blocked(data, turn)
        if "switch" not in data:
            if turn == 2 and data.get("reason") in LARK_DENIAL:
                check(data == dict(outcome="restored", reason=data["reason"], pid=lookup(backend,instance,role,pin)))
                raise DeploymentError("Lark user poll authorization failed; previous generation restored")
            check(set(data) == {"outcome","pid"} and type(data["pid"]) is int)
            check(data["outcome"] == ("unchanged","ready","restored")[turn], "unexpected release outcome")
            check(data["pid"] == lookup(backend,instance,role,pin))
            check(turn != 2, "activation failed; previous generation restored")
            return dict(report, **data)
        check(turn < 2 and set(data)=={"switch"} and type(data["switch"]) is int)
        expected = data["switch"]
        window = ChannelWindow(role)
        check((expected == pid if turn == 0 else expected != pid) and
              expected == lookup(backend,instance,role,pin), "generation changed")
        window.check()
        exchange(backend, instance, "restart" if expected else "start", role, expected)
        send(stream, accepted=True)


def release(backend, action, role, instance, execute, queued=None):
    check(backend in ("systemd","launchd") and role in ("channel", "kb")
          and action in ("upgrade","rollback"))
    if not instance:
        instance = Plan(backend, schedules=False).prefix.split("weave.",1)[1].rstrip(".")
    check(INSTANCE.fullmatch(instance))
    with socket.socket(socket.AF_UNIX) as sock:
        path = address(instance, backend)
        root = host_uid(backend)
        parent = path.parent.lstat()
        check(stat.S_ISDIR(parent.st_mode) and parent.st_uid == root and not parent.st_mode & 0o022)
        check(path.exists(), "release socket absent; check full catalog enrollment")
        info = path.lstat()
        check(stat.S_ISSOCK(info.st_mode) and info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode)==0o600)
        pid, pin = exchange(backend, instance, "status", role)
        check(pid > 1, "start service before upgrading")
        sock.settimeout(1100)
        sock.connect(str(path))
        check(peer_uid(sock) == root, "expected system socket activation")
        with sock.makefile("rwb") as stream:
            return controller(stream, instance, action, role, execute, pid, pin, queued=queued, backend=backend)
