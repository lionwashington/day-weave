"""Unprivileged, opt-in controls for existing, explicitly enrolled v2 jobs."""
import fcntl
import hashlib
from http.client import HTTPException
import json
import os
from pathlib import Path
import plistlib
import re
import socket
import stat
import subprocess
import sys
import time

from local_http import Local
from service_agent_host import ACTIONS, EXEC, INSTANCE, ROLES, TASK, ChannelWindow, Policy, allowed_role, endpoint, peer_uid
from service_deploy import Deployment, changes, describe, lock_host
from service_host import DeploymentError, Manager, root_hidden
from service_plan import Plan, digest
from service_runtime import atomic, status


def check(ok, message="invalid agent operation"):
    if not ok:
        raise DeploymentError(message)


def export(plan, jobs, directory, roles, operator=None):
    # Only render. No calls to privileged tools, no path to the checkout in
    # the manager definition. The administrator installs and pins a reviewed copy.
    fleet = roles == "all"
    check(roles in ("channel", "kb", "channel,kb") or fleet)
    instance = plan.prefix.removeprefix("org.day-weave.").rstrip(".")
    operator = operator or str(os.getuid())
    pins = []
    if fleet:
        check(jobs and jobs == describe(plan), "reconcile the installed catalog first")
    for role in sorted(jobs) if fleet else roles.split(","):
        check(role in jobs and role in plan.jobs)
        name = plan.label(role) + (".service" if plan.backend == "systemd" else ".plist")
        pins.append(role + "=" + jobs[role]["files"][name])
        if fleet and TASK.fullmatch(role):
            timer = plan.label(role) + ".timer" if plan.backend == "systemd" else name
            pins.append("timer." + role + "=" + jobs[role]["files"][timer])
    policy = Policy(plan.backend, instance, operator, pins)
    folder = Path(directory)
    folder.mkdir(mode=0o700)
    src = Path(__file__).with_name("service_agent_host.py")
    data = src.read_bytes()
    sha = hashlib.sha256(data).hexdigest()
    filename = "day-weave-agent-" + sha + ".py"
    linux = policy.linux
    script = ("/etc/day-weave/" if linux else "/Library/DayWeave/") + filename
    atomic(folder / filename, data.decode())
    label = policy.label + ".agent"
    argv = [EXEC, "-ISB", script, instance, operator, *pins]
    if linux:
        text = "\n".join([
            "[Unit]", "Description=Day Weave scoped service control",
            "After=local-fs.target", "[Service]", "Type=exec", "User=root", "UMask=0077",
            "ExecStart=" + " ".join(argv), "Restart=on-failure", "RestartSec=10",
            "NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=yes",
            "ReadWritePaths=/run", "PrivateTmp=yes", "PrivateDevices=yes",
            "RestrictAddressFamilies=AF_UNIX", "CapabilityBoundingSet=CAP_CHOWN",
            "ProtectKernelTunables=yes", "ProtectControlGroups=yes", "RestrictSUIDSGID=yes",
            "[Install]", "WantedBy=multi-user.target", ""])
        definition = label + ".service"
    else:
        definition = label + ".plist"
        text = plistlib.dumps(dict(Label=label, UserName="root", ProgramArguments=argv,
                                    RunAtLoad=True, KeepAlive=True, ThrottleInterval=10, Umask=0o077)).decode()
    extra = {}
    if fleet:
        from service_release import export_units
        extra = export_units(plan, folder, instance, policy.operator, label)
        if linux:
            text = text.replace("After=local-fs.target", "After=local-fs.target\nRequires=" + label + ".socket")
            text = text.replace("ReadWritePaths=/run\n", "").replace("=CAP_CHOWN", "=")
    atomic(folder / definition, text)
    return dict(mode="export", instance=instance, operator_uid=int(operator), roles=list(policy.pins), extra=extra,
                executable=script, sha256=sha, definition=definition, unit_sha256=digest(folder / definition))


def host_uid(backend):
    root = 0
    if backend == "systemd" and root_hidden():
        # Only the containing host, not our own namespace, can create this
        # socket in /run. A mapped overflow UID alone is not proof of root.
        root = int(Path("/proc/sys/kernel/overflowuid").read_text())
        check(root != os.getuid())
    return root


def exchange(backend, instance, action, role, pid=0):
    check(action in ACTIONS and allowed_role(backend, role) and INSTANCE.fullmatch(instance))
    address = endpoint(backend, instance)
    root = host_uid(backend)
    with socket.socket(socket.AF_UNIX) as c:
        try:
            parent, info = address.parent.lstat(), address.lstat()
            check(stat.S_ISDIR(parent.st_mode) and parent.st_uid == root and not parent.st_mode & 0o022)
            check(stat.S_ISSOCK(info.st_mode) and info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o600)
            c.settimeout(65)
            c.connect(str(address))
            check(peer_uid(c) == root, "unexpected host agent identity")
        except OSError:
            raise DeploymentError("agent unavailable; check host enrollment and operator UID") from None
        try:
            c.sendall(f"v1 {action} {role} {pid}".encode("ascii"))
            c.shutdown(socket.SHUT_WR)
            with c.makefile("rb") as reply:
                result = reply.read(128)
        except OSError:
            raise DeploymentError("agent response lost; inspect status before retrying") from None
    if action == "status":
        match = re.fullmatch(rb"ok ([0-9]{1,10}) ([a-f0-9]{64})", result)
        check(match, "agent refused role or unit verification")
        return int(match[1]), match[2].decode()
    check(result == b"accepted", "agent control unconfirmed; inspect before retrying")


def roster(p, pid, idle=True, *, reserve=False, recovering=False):
    local = Local(p.root, p.config, p.state)
    conn = local.connection("channel", p.port("channel"), timeout=3)
    try:
        conn.request("GET", "/api/status")
        response = conn.getresponse()
        body = json.loads(response.read(1024 * 1024))
        check(response.status == 200 and isinstance(body,dict) and type(body.get("pid")) is int
              and body["pid"] == pid and type(body.get("ok")) is bool and (recovering or body["ok"])
              and isinstance(body.get("channel_alive"),dict)
              and all(type(v) is bool for v in body["channel_alive"].values())
              and (not local.enabled() or body.get("local_transport") == "ka-local-v1"),
              "channel identity not ready")
        names = {name for name, alive in body["channel_alive"].items() if alive}
        if idle:
            # Legacy daemons lack transfer counters but already report either
            # pending media groups (polling) or a message queue (Baileys).
            required = set()
            if p.kind in ("lark", "telegram"):
                required.add("pending_attachment_batches")
            if body.get("transport") == "baileys":
                required.add("pending_messages")
            if "restart_guard" in body:
                required.add("transfers_in_flight")
            for key in ("pending_messages", "pending_attachment_batches", "transfers_in_flight"):
                value = body.get(key, None if key in required else 0)
                check(type(value) is int and value == 0, "pending work or missing activity telemetry")
            check(not body.get("intake_paused") and isinstance(body.get("runtime_targets"), list)
                  and all(isinstance(t,dict) and t.get("busy") is False and t.get("holding",False) is False
                          for t in body["runtime_targets"]),
                  "busy or missing activity telemetry; wait or use host activation")
            if reserve and local.enabled() and p.kind in ("telegram", "lark") and "restart_guard" in body:
                check(body["restart_guard"] is True, "restart guard unavailable")
                conn.request("POST", "/api/prepare-restart", json.dumps(dict(pid=pid)),
                             {"Content-Type": "application/json"})
                reply = conn.getresponse()
                check(reply.status == 200 and json.loads(reply.read(1024)) == dict(ok=True, pid=pid),
                      "channel became busy; restart cancelled")
        return names
    except (HTTPException, UnicodeError, json.JSONDecodeError):
        raise DeploymentError("Channel telemetry incomplete; restart cancelled") from None
    finally:
        conn.close()


def rollback_guard(plan, pid, health):
    # Do not interrupt a live transfer on an otherwise unhealthy candidate.
    # A crashed or non-responding build cannot negotiate a pause.
    if health in ("stopped", "unresponsive"):
        return
    check(health != "foreign", "replacement identity unconfirmed; inspect pending.json")
    roster(plan, pid, reserve=True, recovering=True)


def lookup(backend, instance, role, sha=None):
    pid, actual = exchange(backend, instance, "status", role)
    check(not sha or actual == sha, "host pin mismatch; administrator review required")
    return pid


def wait_for(backend, instance, role, action, previous, plan, sha, names, seconds=90):
    deadline = time.monotonic() + seconds
    while True:
        try:
            pid = lookup(backend, instance, role, sha)
            if action == "stop":
                if not pid:
                    return 0
            elif pid and pid != previous:
                if not plan:
                    return pid
                if status(plan, role, pid) == "ready" and (not names or names <= roster(plan, pid, idle=False)):
                    if lookup(backend, instance, role, sha) == pid:
                        return pid
        except (OSError, KeyError, ValueError):
            pass  # bounded readiness polling, never retry the action
        if time.monotonic() >= deadline:
            return None
        time.sleep(1)


def components(p, role):
    check(p.kind in ("telegram", "lark", "whatsapp"))
    if role == "channel":
        return p.root / "channels" / (p.kind + "-daemon"), "daemon.mjs", p.kind + "-daemon"
    return p.root / "kb/mcp/kb", "dist/daemon.mjs", "kb-mcp"


def activation(p, old, role, stack):
    import runpy
    component = runpy.run_path(str(p.ops / "component-release.py"))
    folder, entry, scope = components(p, role)
    check(folder.resolve() == folder and not (folder / ".releases").is_symlink())
    check(not (folder / ".install.lock").is_symlink())
    lock = stack.enter_context((folder / ".install.lock").open("a"))
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    retained = {".releases/" + path.name: None for path in (folder / ".releases").iterdir()
                if re.fullmatch("r-[a-f0-9]{24}", path.name) and not path.is_symlink()}
    link = os.readlink(folder / "current")
    check(link in retained)
    new = describe(p, alternate_releases={role: retained})
    delta = changes(old, new)
    if not delta:
        return None
    check(delta == [role] and old[role]["files"] == new[role]["files"],
          "not an isolated application update; use host apply")
    previous = [key for key, version in retained.items() if version == old[role]["version"]]
    check(len(previous) == 1, "no verified rollback generation or non-code change")
    prior = previous[0]
    verify = component["verify"]
    verify(folder / link)
    verify(folder / prior)
    def manifest(key):
        return json.loads((folder / key / "release-manifest.json").read_bytes())
    check(manifest(link)["entries"] == manifest(prior)["entries"], "incompatible release")
    receipt = p.root / "state/production-source.json"
    check(receipt.is_file() and not receipt.is_symlink() and receipt.stat().st_uid == os.getuid()
          and not receipt.stat().st_mode & 0o077, "missing private install history")
    original = receipt.read_bytes()
    history = json.loads(original)
    current, *older = history["installs"]
    key = str((folder / "current" / entry).relative_to(p.root))
    prior_row = next((x for x in older if key in x.get("checksums", {})), None)
    old_digest = prior_row["checksums"][key] if prior_row else None
    if role == "kb" and not old_digest:
        # A host may attest the existing, fully verified KB at first enrollment.
        # Never re-baseline a candidate or override an existing receipt.
        baseline = p.state / "service-deployment/agent-kb-baseline.json"
        check(baseline.is_file() and not baseline.is_symlink() and baseline.stat().st_uid == os.getuid()
              and not baseline.stat().st_mode & 0o077, "missing private KB baseline")
        record = json.loads(baseline.read_bytes())
        check(record["prefix"] == p.prefix and record["release"] == prior
              and record["version"] == old[role]["version"], "KB baseline mismatch")
        old_digest = record["sha256"]
    check(history["version"] == 1 and older and current["scope"] == scope
          and re.fullmatch("(?:[a-f0-9]{40}|[a-f0-9]{64})", current["sha"])
          and current["checksums"].get(key) == digest(folder / link / entry)
          and old_digest == digest(folder / prior / entry), "require targeted install and prior component receipt")

    # A targeted install may follow a fleet upgrade. The verified prior
    # component must also be the one recorded in fleet history, if present.
    history_path = p.state / "service-deployment" / ("release-" + role + ".json")
    check(not history_path.is_symlink(), "invalid release history")
    retained_history = history_path.read_bytes() if history_path.exists() else None
    if retained_history is not None:
        from service_release import snapshot
        active = json.loads(retained_history)["active"]
        check(active == snapshot(folder, prior, active["sha"]), "release history mismatch; review before applying")
        candidate = snapshot(folder, link, current["sha"])

    def record():
        if retained_history is not None:
            atomic(history_path, json.dumps(dict(active=candidate, previous=active, at=int(time.time()))))

    def unchanged():
        check(receipt.read_bytes() == original and os.readlink(folder / "current") == link
              and not history_path.is_symlink()
              and (history_path.read_bytes() if history_path.exists() else None) == retained_history
              and describe(p) == new, "concurrent change; inspect journal")

    def restore():
        unchanged()
        verify(folder / prior)
        component["switch"](folder, folder / prior)
        check(describe(p) == old, "rollback drift; inspect journal")
        atomic(receipt, json.dumps(dict(version=1, installs=older)) + "\n")

    return new, current["sha"], link, prior, unchanged, restore, record


def apply_release(p, deploy, role, instance, pin, pid, names, prepared, window):
    new, sha, link, prior, unchanged, restore, record = prepared
    journal = dict(action="agent-apply", role=role, candidate=link, prior=prior, sha=sha, pid=pid)
    unchanged()
    window.check()
    atomic(deploy.journal, json.dumps(journal))
    # From here onward, an ambiguous control reply leaves the journal in
    # place. A human must reconcile a transport failure or interrupted apply.
    window.check()
    exchange(p.backend, instance, "restart", role, pid)
    active = wait_for(p.backend, instance, role, "restart", pid, p, pin, names)
    if active:
        unchanged()
        deploy.publish(new)
        record()
        deploy.journal.unlink()
        return dict(pid=active, ready=True, sha=sha)
    failed = lookup(p.backend, instance, role, pin)
    check(failed != pid, "replacement not confirmed; inspect pending.json")
    window = ChannelWindow(role)
    if role == "channel" and failed:
        rollback_guard(p, failed, status(p, role, failed))
    window.check()
    restore()
    action = "restart" if failed else "start"
    window.check()
    exchange(p.backend, instance, action, role, failed)
    check(wait_for(p.backend, instance, role, action, failed, p, pin, names),
          "rollback health unconfirmed; inspect pending.json")
    deploy.journal.unlink()
    raise DeploymentError("new release not ready; previous release and receipt restored")


def operate(backend, action, role, instance, execute, stack, queued=None):
    check(allowed_role(backend, role) and action in (*ACTIONS, "apply"))
    if action == "apply":
        check(role in ("channel","kb"))
    if action == "reset-failed":
        check(backend == "systemd")
    task = TASK.fullmatch(role)
    timer = role.startswith("timer.")
    check(not task or action != "restart", "stop one invocation first; start again explicitly")
    job = role.removeprefix("timer.")
    root = os.environ.get("KA_HOME", str(Path.home() / ".knowledge-assistant"))
    own = "u%d.%s" % (os.getuid(), hashlib.sha256(os.fsencode(root)).hexdigest()[:12])
    instance = instance or own
    local = own == instance
    check(local or action != "apply", "release activation requires the service account")
    mode = "execute" if execute else "preview"
    report = dict(action=action, mode=mode, role=role, instance=instance)
    pin = p = prepared = None
    if local:
        if execute and not (task or timer):
            lock_host(stack, Plan.state_root() / "service-deployment")
        p = Plan(backend, schedules=action not in ("status", "reset-failed"))
        deploy = Deployment(p, Manager(p))
        old = deploy.current()
        check(job in old and (job in p.jobs or (action in ("status","reset-failed") and (task or timer))),
              "role not installed")
        filename = p.label(job) + (".plist" if backend == "launchd" else ".timer" if timer else ".service")
        pin = old[job]["files"][filename]
    pid = lookup(backend, instance, role, pin)
    if timer or task:
        if timer:
            report.update(scheduled=bool(pid))
        else:
            report.update(pid=pid, running=bool(pid))
        if action == "status":
            return report
        if backend == "launchd":
            # A launchd task and its schedule share a single registration.
            # Refuse destructive timer operations even in a preview.
            if timer:
                check(action != "restart", "use explicit stop and start for a launchd schedule")
                if action == "stop":
                    check(not lookup(backend, instance, job, pin), "scheduled job is running; wait until idle")
            elif action == "start":
                check(lookup(backend, instance, "timer." + job, pin),
                      "launchd schedule not loaded; explicitly start the timer first")
    if action == "reset-failed":
        check(not pid, "only inactive units")
        if execute:
            exchange(backend, instance, action, role, pid)
        return report
    if action == "status":
        result = dict(report, pid=pid, health=status(p, role, pid) if local else "native-only")
        if p:
            history = deploy.directory / ("agent-" + role + ".json")
            if history.exists():
                result["deferred"] = json.loads(history.read_bytes())
        return result
    check((action == "start") == (pid == 0), "unexpected native state")
    if action == "apply":
        prepared = activation(p, old, role, stack)
        if not prepared:
            return dict(report, changed=False, pid=pid)
        report.update(changed=True, sha=prepared[1], candidate=prepared[2])
        if role == "channel" and p.kind == "lark":
            check(status(p, role, pid) == "ready", "check Lark user polls with ka doctor before applying")
    elif local:
        check(not changes(old, describe(p)), "service drift; review apply before control")
    if not execute:
        return report if timer else dict(report, pid=pid)
    if queued:
        check(prepared and (prepared[2], pid) == queued and role == "channel", "deferred candidate changed")
    window = ChannelWindow(role)
    names = roster(p, pid, reserve=True) if local and role == "channel" and pid else set()
    if prepared:
        return dict(report, **apply_release(p, deploy, role, instance, pin, pid, names, prepared, window))
    window.check()
    exchange(backend, instance, action, role, pid)
    if task and action == "start":
        return dict(report, submitted=True, running=None, pid=None)
    if timer:
        active = lookup(backend, instance, role, pin)
        check(bool(active) == (action != "stop"), "timer outcome unconfirmed")
        return dict(report, scheduled=bool(active))
    newpid = wait_for(backend, instance, role, action, pid, p, pin, names)
    check(newpid is not None, "native outcome unconfirmed; inspect before retrying")
    if task:
        return dict(report, pid=newpid, running=False)
    return dict(report, pid=newpid, verified="readiness" if p and newpid else "native-only")


def cli(backend, args, stack):
    check(os.getuid() and backend in ("systemd", "launchd") and args)
    action = args.pop(0)
    if action == "export":
        check(len(args) in (2, 3))
        plan = Plan(backend)
        result = export(plan, Deployment(plan, Manager(plan)).current(), *args)
    else:
        execute = args[-1:] == ["--execute"]
        if execute:
            args.pop()
        deferred = args[-1:] == ["--when-idle"]
        if deferred:
            args.pop()
            check(action in ("apply","upgrade","rollback") and args == ["channel"],
                  "deferred activation is for own Channel only")
        check(len(args) in (1, 2) and not (execute and action == "status"))
        instance = args[1] if len(args) == 2 else None
        if action in ("upgrade", "rollback"):
            from service_release import release
            result = release(backend, action, args[0], instance, execute and not deferred)
        else:
            result = operate(backend, action, args[0], instance, execute and not deferred, stack)
        if deferred and execute and result.get("changed", True):
            result = queue_activation(result)
    print(json.dumps(result))
    return 0


def queue_activation(preview):
    p = Plan("systemd" if sys.platform == "linux" else "launchd", schedules=False)
    directory = p.state / "service-deployment"
    # This is a bounded, one-shot unprivileged waiter. It never inherits a
    # deployment lock, terminal, sudo state or the Channel's response pipe.
    with (directory / "agent-channel.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        candidate = preview.get("candidate") or preview.get("sha") or "rollback"
        result = dict(preview, candidate=candidate, mode="queued", at=int(time.time()))
        atomic(directory / "agent-channel.json", json.dumps(result))
        repo = preview["action"] == "upgrade"
        subprocess.Popen([sys.executable, "-IB", str(p.ops / "service-agent-worker.py"),
                          candidate, str(lock.fileno())], cwd=Path.cwd() if repo else p.root,
                         env=dict(p.env, PATH=os.environ["PATH"]) if repo else p.env,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         pass_fds=(lock.fileno(),), start_new_session=True)
        return result
