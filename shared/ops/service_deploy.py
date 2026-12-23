"""Single-owner service deployment. All state outside the code tree."""

import fcntl
import hashlib
import json
import os
import subprocess as sp
import time
from contextlib import ExitStack
from pathlib import Path

from service_host import DeploymentError, Manager, inventory, root_hidden
from service_plan import ROLES, Plan, digest
from service_runtime import INBOX_MAX_AGE, INBOX_READY, atomic, foreground, inbox_report, status


def describe(plan, *, routing_config=None, alternate_releases=None):
    """Fingerprint code entry points, not mutable state, task bodies or credentials."""
    jobs = {}
    for role in plan.jobs:
        files = {
            name: hashlib.sha256(text.encode()).hexdigest() for name, text in plan.files(role).items()
        }
        code = []
        paths = []
        release_index = None
        if role in ("kb", "channel"):
            root = plan.root / ("kb/mcp/kb" if role == "kb" else "channels/" + plan.kind + "-daemon")
            code.extend([role if role == "kb" else plan.kind, str(plan.port(role))])
            paths.append(root / "daemon.sh")
            if (root / "current").is_symlink():
                release_index = len(code)
                code.append(os.readlink(root / "current"))
            else:
                paths.append(root / ("dist/daemon.mjs" if role == "kb" else "daemon.mjs"))
            if role == "channel":
                paths.append(plan.ops / "copyparty-inbox.py")
            if (plan.config / "config.yaml").is_file():
                # Only component-specific public configuration affects its restart.
                key = "retrieval:" if role == "kb" else "channels:"
                select = False
                source = routing_config if routing_config is not None else (plan.config / "config.yaml").read_text()
                if role == "kb" and "kb" in source and ("path" in source or "retrieval" in source):
                    # Old top-level retrieval keeps its previous fingerprint. The
                    # new layout hashes only daemon inputs, not the whole KB block.
                    probe = sp.run(["node", plan.ops / "kb-service.mjs", "stamp"], env=plan.env,
                                   input=source.encode(), capture_output=True, timeout=10)
                    if probe.returncode:
                        raise ValueError("cannot resolve KB service configuration")
                    if probe.stdout.strip():
                        code.append(probe.stdout.decode().strip())
                for line in source.splitlines():
                    if line and not line[0].isspace() and not line.startswith("#"):
                        select = line.startswith(key)
                    if select:
                        code.append(line)
        elif role in ("serve", "mount"):
            paths.extend([plan.ops / "copyparty-inbox.py", plan.config / "copyparty-inbox.json"])
        elif role == "workshop":
            code.append("tmux-foreground-1")
        for path in paths:
            code.append(digest(path) if path.is_file() else "missing")
        jobs[role] = dict(files=files, version=hashlib.sha256(json.dumps(code).encode()).hexdigest())
        # Evaluate retained versions with precisely the same settings and
        # wrappers. A match proves the release link is the only changed input.
        if release_index is not None and alternate_releases and role in alternate_releases:
            for link in alternate_releases[role]:
                code[release_index] = link
                alternate_releases[role][link] = hashlib.sha256(json.dumps(code).encode()).hexdigest()
    return jobs


def changes(old, new):
    return [role for role in dict.fromkeys([*old, *new]) if old.get(role) != new.get(role)]


def check_drain(plan, manager, changed):
    if set(changed).intersection(("workshop", "serve", "mount")) and (
        plan.socket.exists() or manager.pid("workshop")
    ):
        p = sp.run(
            ["tmux", "-S", str(plan.socket), "list-panes", "-a", "-F", "#{pane_id}"],
            capture_output=True,
            env=plan.env,
            timeout=5,
        )
        if p.stdout or (p.returncode and manager.pid("workshop")):
            raise ValueError("drain Workshop from the host before changing storage or tmux")
    for role in changed:
        if role not in ROLES and manager.pid(role):
            raise ValueError("a scheduled job is running; retry when idle")


class Deployment:
    def __init__(self, plan, manager):
        self.p, self.m = plan, manager
        self.directory = plan.state / "service-deployment"
        self.receipt = self.directory / "installed.json"
        self.journal = self.directory / "pending.json"
        self.tag = plan.backend + ":v2"

    def current(self):
        if self.journal.exists():
            raise ValueError("unfinished transaction: inspect pending.json before proceeding")
        if not os.path.lexists(self.p.marker) and not self.receipt.exists():
            return {}
        if self.p.marker.is_symlink() or self.p.marker.read_text().strip() != self.tag:
            raise ValueError("legacy or invalid marker; migration required")
        data = json.loads(self.receipt.read_text())
        if data["prefix"] != self.p.prefix or data["manager"] != self.tag:
            raise ValueError("deployment identity mismatch")
        if not data["jobs"] or "channel" not in data["jobs"]:
            raise ValueError("incomplete deployment receipt")
        for role, item in data["jobs"].items():
            if not item["files"]:
                raise ValueError("empty job receipt")
            for name in item["files"]:
                self.m.file(role, name)
        channel = self.p.label("channel") + (".service" if self.p.backend == "systemd" else ".plist")
        self.p.pin_service_path(self.m.file("channel", channel), data["jobs"]["channel"]["files"][channel])
        return data["jobs"]

    def publish(self, jobs):
        if jobs:
            atomic(self.receipt, json.dumps(dict(prefix=self.p.prefix, manager=self.tag, jobs=jobs)))
            atomic(self.p.marker, self.tag + "\n")
        else:
            self.receipt.unlink(missing_ok=True)
            self.p.marker.unlink(missing_ok=True)

    def preflight(self, old, new, changed):
        if not old:
            self.m.check_legacy()
        if new:
            self.m.validate()
        for role, item in old.items():
            self.m.verify(role, item["files"])
        for role in new.keys() - old.keys():
            self.m.absent(role, new[role]["files"])
        if old:
            check_drain(self.p, self.m, changed)

    def execute(self, old, new, *, commit=None, routing=None, local_only=False):
        """Caller holds apply.lock. Publish a private edit only after activation."""
        changed = changes(old, new)
        if local_only and changed:
            raise DeploymentError("local operation cannot change native services; preview again")
        if routing is not None and (not set(changed) <= {"kb", "channel"} or commit is not None):
            raise ValueError("unexpected migration impact")
        if not changed:
            if local_only and self.p.backend == "systemd" and root_hidden():
                # Same-account corroboration for private edits only. Never use
                # this evidence to authorize lifecycle or unit operations.
                try:
                    verify_scoped(self.m, old, self.directory)
                except (OSError, ValueError, AttributeError, TypeError, sp.SubprocessError):
                    raise DeploymentError("host integrity evidence stale or invalid; check ka services doctor") from None
            else:
                for role, item in old.items():
                    self.m.verify(role, item["files"])
            if routing is not None:
                routing.activate()
            if commit:
                commit()
            return
        self.preflight(old, new, changed)
        before = {}
        states = {}
        for role, item in old.items():
            if role not in changed:
                continue
            states[role] = self.m.active(role)
            for name in item["files"]:
                before[name] = self.m.file(role, name).read_text()
        atomic(self.journal, json.dumps(dict(old=old, new=new, active=states)))
        stopped = []
        touched = []
        activated = []
        try:
            for role in reversed(old):
                if role not in changed:
                    continue
                stopped.append(role)
                # Cancel pending auto-restart even for an inactive job.
                self.m.control("stop", role)
                if role not in new:
                    self.m.enable(role, False)
                for name in old[role]["files"]:
                    touched.append((role, name))
                    self.m.remove(role, name)
            for role in new:
                if role not in changed:
                    continue
                for name, body in self.p.files(role).items():
                    if role not in old:
                        touched.append((role, name))
                    self.m.install(role, name, body)
            self.m.reload()
            for role in changed:
                if role in new:
                    self.m.verify(role, new[role]["files"])
            # Readers must see the new config at launch, unlike catalog-only edits.
            if routing is not None:
                routing.activate()
            if new:
                self.publish(new)
            for role in new:
                if role not in changed:
                    continue
                activated.append(role)
                self.m.enable(role, True)
                if states.get(role, True):
                    self.m.control("start", role)
            if routing is not None:
                routing.verify(self.p, self.m, states)
            if not new:
                self.publish({})
            if commit:
                commit()
        except BaseException:
            # Never guess at incomplete rollback: the journal blocks subsequent
            # operations and the marker gates detached launchers.
            if not stopped and not activated and len(touched) == 1:
                target = self.m.file(*touched[0])
                staged = target.with_name("." + target.name + ".staged")
                if not os.path.lexists(target) and not os.path.lexists(staged):
                    # E.g. admin authorization expired before install(1).
                    # No system state changed; a second privileged request
                    # would mask the denial and leave a spurious journal.
                    self.journal.unlink()
                    raise ValueError("first write refused; no changes made") from None
            try:
                for role in reversed(activated):
                    self.m.control("stop", role)
                    if role not in old:
                        self.m.enable(role, False)
                if routing is not None:
                    routing.rollback()
                for role, name in reversed(touched):
                    path = self.m.file(role, name)
                    if os.path.lexists(path.with_name("." + name + ".staged")):
                        raise ValueError("review incomplete staging file")
                    if path.exists():
                        h = digest(path)
                        if h == old.get(role, {}).get("files", {}).get(name):
                            continue
                        if h != new.get(role, {}).get("files", {}).get(name):
                            raise ValueError("unexpected file during recovery")
                        self.m.remove(role, name)
                    if name in before:
                        self.m.install(role, name, before[name])
                self.m.reload()
                for role in stopped:
                    self.m.verify(role, old[role]["files"])
                self.publish(old)
                for role in reversed(stopped):
                    self.m.enable(role, True)
                    if states[role]:
                        self.m.control("start", role)
                self.journal.unlink()
            except BaseException:
                raise ValueError("recovery incomplete; inspect private deployment journal") from None
            raise ValueError("activation failed; previous job definitions restored") from None
        # The private catalog and native definitions are now consistent. If
        # cleanup fails, leave the journal blocking further changes; don't
        # roll back just the native half of a committed edit.
        self.journal.unlink()


LOCK_WAIT_SECONDS = 8


def lock_host(stack, directory):
    """Wait out short probe/recovery readers. Never retry a deployment."""
    directory.mkdir(mode=0o700, exist_ok=True, parents=True)
    lock = stack.enter_context((directory / "apply.lock").open("a"))
    deadline = time.monotonic() + LOCK_WAIT_SECONDS
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise DeploymentError("deployment lock busy: maintenance or another deployment is in progress; retry later") from None
            time.sleep(min(0.2, remaining))


def cli(backend, args):
    with ExitStack() as stack:
        return dispatch(backend, args, stack)


def verify_scoped(manager, current, directory):
    sample = json.loads((directory / "last-probe.json").read_text())
    if (not isinstance(sample, dict) or type(sample.get("at")) is not int
            or not 0 <= time.time() - sample["at"] <= INBOX_MAX_AGE
            or not sample.get("integrity")
            or sample["integrity"] != inventory(manager, current, host=False)):
        raise ValueError("host integrity evidence unavailable or stale; check on the host")


def dispatch(backend, args, stack):
    os.umask(0o077)
    args = list(args)
    action = args.pop(0) if args else "status"
    if action == "agent":
        from service_agent import cli as agent_cli
        return agent_cli(backend, args, stack)
    execute = args[-1:] == ["--execute"]
    if execute:
        args.pop()
    role = args[0] if args else None
    # A malformed future schedule must not prevent a running Channel or KB
    # from recovering, reporting status, or being deliberately stopped.
    if action in ("start", "stop", "restart") or (
        execute and action in ("install", "apply", "uninstall")
    ):
        lock_host(stack, Plan.state_root() / "service-deployment")
    p = Plan(backend, schedules=False)
    m = Manager(p)
    deploy = Deployment(p, m)
    if execute and action in ("install", "uninstall", "start", "stop", "restart"):
        m.authorize()
    # A concurrent cron edit must not be overwritten by a pre-lock snapshot.
    if action in ("install", "apply", "plan", "export", "doctor") or (
        action == "run" and role and role.startswith("job.")
    ):
        p.load_schedules()
    if action == "export" and len(args) == 1:
        if deploy.receipt.exists():
            deploy.current()
        p.export(Path(role))
        return
    if action == "run" and len(args) == 1 and not execute:
        if p.marker.is_symlink() or p.marker.read_text().strip() != deploy.tag:
            raise ValueError("wrong manager marker")
        return foreground(p, m, role)
    if action in ("plan", "install", "uninstall", "apply") and not args:
        if action == "plan" and execute:
            raise ValueError("plan is read-only")
        old = deploy.current()
        if action == "install" and old and old != describe(p):
            raise ValueError("already installed; review apply")
        if action == "apply" and not old:
            raise ValueError("install first")
        new = {} if action == "uninstall" else describe(p)
        delta = changes(old, new)
        requires_host = bool(delta) or action in ("install", "uninstall")
        if execute and action == "apply" and requires_host:
            m.authorize()
        print(
            json.dumps(
                dict(
                    manager=backend,
                    kind=p.kind,
                    jobs=list(new),
                    changed=delta,
                    requires_host=requires_host,
                    mode="execute" if execute else "preview",
                )
            )
        )
        if execute:
            deploy.execute(old, new, local_only=not requires_host)
        return
    if action not in ("status", "doctor", "start", "stop", "restart") or len(args) > 1:
        raise ValueError(
            "expected plan|export DIR|install|apply|uninstall|status|doctor|start|stop|restart [role]"
        )
    current = deploy.current()
    if not current or (role and role not in current):
        raise ValueError("job not installed")
    if action in ("doctor", "status"):
        if execute:
            raise ValueError("read-only command")
        bad = False
        selected = [role] if role else list(current)
        storage = [key for key in selected if key in ("serve", "mount")]
        inbox = inbox_report(p, m, storage) if storage else {}
        scoped = action == "doctor" and backend == "systemd" and root_hidden()
        for key in selected:
            if key in inbox:
                verdict = inbox[key]
            elif key in ROLES:
                verdict = status(p, key, m.pid(key), retry=10)
            else:
                verdict = "scheduled" if m.active(key) else "stopped"
                if action == "doctor" and verdict == "scheduled":
                    verdict = m.schedule_health(key)
            if key == "workshop" and verdict == "ready":
                result = sp.run(
                    [p.root / "shared/bin/ka", "workshop", "check-defaults"],
                    env=p.env,
                    capture_output=True,
                    timeout=60,
                )
                if result.returncode:
                    verdict = "mates-degraded"
            print(f"{backend} {key}: {verdict}")
            bad |= verdict not in ("ready", "scheduled", INBOX_READY)
            if action == "doctor" and not scoped:
                m.verify(key, current[key]["files"])
        if action == "doctor":
            if scoped:
                verify_scoped(m, current, deploy.directory)
                print("systemd integrity: verified (host probe + current units)")
            drift = changes(current, describe(p))
            if drift:
                print("apply required:", ", ".join(drift))
            bad |= bool(drift)
        return int(bad)
    selected = [role] if role else list(current)
    for key in selected:
        m.verify(key, current[key]["files"])
    if action in ("stop", "restart"):
        check_drain(p, m, selected)
        for key in reversed(selected):
            m.control("stop", key)
    if action in ("restart", "start"):
        for key in selected:
            m.control("start", key)
