"""Retire global routing keys; use the same catalog, lock and service owner as ka cron."""
import json
import os
import stat
import subprocess as sp
import sys
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path

OPS = Path(__file__).resolve().parent
sys.path[:0] = [str(OPS), str(OPS.parents[1] / "cron/ops/internals")]
from cron_catalog import Catalog
from service_deploy import Deployment, changes, describe, lock_host
from service_host import DeploymentError, Manager
from service_plan import Plan
from service_runtime import atomic, status


class Refused(ValueError):
    """Only constant, public diagnostics may escape this process."""


def snapshot(path):
    try:
        s = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_uid != os.getuid():
        raise Refused("expected an owned regular file without links")
    return path.read_bytes().decode("utf-8")


# The worker is a library in the installed CLI bundle. Private input and output
# travel on anonymous pipes only, never in argv or inherited terminal streams.
WORKER = """
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
const { routes } = await import(pathToFileURL(process.argv[1]))
process.stdout.write(JSON.stringify(routes(readFileSync(0, 'utf8'))))
"""


class RoutingEdit:
    def __init__(self, node, config, state):
        self.path = config / "config.yaml"
        self.catalog = config / "cron.yaml"
        self.state = state
        self.installed = False
        self.backup = None
        self.before = snapshot(self.path)
        if self.before is None or os.path.lexists(config / "config.yml"):
            raise Refused("expected a single config.yaml; review configuration paths")
        worker = OPS.parent / "cli/dist/routing.mjs"
        proc = sp.run([node, "--input-type=module", "-e", WORKER, worker],
                      input=self.before.encode(), capture_output=True, timeout=10)
        if proc.returncode:
            raise Refused("unsupported YAML or invalid routing policy; check config and CLI installation")
        self.plan = json.loads(proc.stdout)
        if self.plan.get("conflict"):
            raise Refused("KB configuration conflict: review old and new values; no automatic merge")
        self.after = self.plan.pop("candidate")
        self.jobs = snapshot(self.catalog)
        try:
            catalog = Catalog(self.jobs, strict=True).jobs if self.jobs is not None else []
        except ValueError:
            raise Refused("invalid cron catalog; review it first") from None
        prompts = [j for j in catalog if j.get("kind") == "inject-prompt"]
        self.plan["prompt_jobs"] = len(prompts)
        if self.plan["inject"] and any(not j.get("mate") for j in prompts):
            raise Refused("assign a mate to every prompt first, including disabled jobs")

    def check(self):
        if snapshot(self.path) != self.before or snapshot(self.catalog) != self.jobs:
            raise Refused("private inputs changed; preview again")

    def private_only(self):
        # No inference from an empty unit delta alone: consent and routing
        # changes can affect jobs even if nothing would restart.
        return (self.plan["capture"] == "none" and self.plan["inject"] is False
                and self.plan.get("removed", []) in ([], ["memory.frozen_snapshot"])
                and self.plan["fields"] in ([], ["kb.distill"])
                and bool(self.plan.get("removed") or self.plan["fields"]))

    def check_reader(self, node, root):
        action = self.plan["capture"]
        if (self.path.parent / "kb-disabled").is_file():
            return
        reader = root / "kb/core/dist/config-cli.js"
        if self.plan["fields"]:
            check = sp.run([node, reader, "check-upgrade"], input=self.after.encode(),
                           env=dict(os.environ, KA_CONFIG=str(self.path)), capture_output=True, timeout=10)
            if check.returncode or check.stdout.strip() != b"equivalent":
                raise Refused("KB reader outdated or settings differ; check core-cli and configuration")
        if action == "none":
            return
        expected = "channels.capture:none" if action == "move" else "kb.capture.mates:duplicate"
        probe = sp.run([node, reader, "capture-policy"], stdin=sp.DEVNULL,
                       env=dict(os.environ, KA_CONFIG=str(self.path)),
                       capture_output=True, timeout=10)
        if probe.returncode or probe.stdout.strip() != expected.encode():
            raise Refused("KB policy reader missing, outdated or inconsistent; upgrade core-cli and hooks first")

    def activate(self):
        self.check()
        folder = Path(tempfile.mkdtemp(prefix="routing-", dir=self.state))
        self.backup = folder / "config.yaml"
        atomic(self.backup, self.before)
        self.check()
        atomic(self.path, self.after)
        self.installed = True

    def rollback(self):
        if self.installed:
            if snapshot(self.path) != self.after:
                raise Refused("config changed during activation; inspect private journal")
            atomic(self.path, self.before)

    def verify(self, plan, manager, states):
        for role, active in states.items():
            if not active:
                continue
            for _ in range(30):
                if status(plan, role, manager.pid(role)) == "ready":
                    break
                time.sleep(0.5)
            else:
                raise Refused("service failed readiness")
        if snapshot(self.path) != self.after or snapshot(self.catalog) != self.jobs:
            raise Refused("configuration changed during activation")


def migrate(node, backend, *, execute=False, reloaded=False):
    root = Path(os.environ["KA_HOME"])
    config = Path(os.environ.get("KA_CONFIG_DIR", root / "config"))
    state = Path(os.environ.get("KA_STATE_DIR", root / "state"))
    for key, file in (("KA_CONFIG", "config.yaml"), ("KA_CRON_CONFIG", "cron.yaml")):
        if os.environ.get(key, str(config / file)) != str(config / file):
            raise Refused("use standard configuration filenames")
    marker = config / "native-services"
    directory = state / "service-deployment"
    if config.is_symlink() or state.is_symlink() or directory.is_symlink():
        raise Refused("unexpected directory link")
    if os.path.lexists(directory / "pending.json"):
        raise Refused("unfinished deployment; inspect private journal before migration")
    managed = os.path.lexists(marker)
    if managed:
        if marker.is_symlink() or marker.read_text().strip() != backend + ":v2":
            raise Refused("review native service profile; managed upgrades require v2")
    elif os.path.lexists(directory / "installed.json"):
        raise Refused("incomplete service state; inspect deployment first")

    change = RoutingEdit(node, config, state)
    report = dict(mode="execute" if execute else "preview", changed=change.before != change.after,
                  manager=backend if managed else "standalone", services=[], requires_host=False, **change.plan)
    if not report["changed"]:
        return report
    change.check_reader(node, root)
    if execute and (not reloaded or os.environ.get("DRY_RUN") == "1"):
        raise Refused("upgrade and drain readers first; need --readers-reloaded outside dry-run")
    with ExitStack() as stack:
        if execute:
            lock_host(stack, directory)
            change.check()
            change.check_reader(node, root)
            if (managed != os.path.lexists(marker) or os.path.lexists(directory / "pending.json")
                    or (not managed and os.path.lexists(directory / "installed.json"))):
                raise Refused("deployment changed; preview again")
        if managed:
            plan = Plan(backend)
            manager = Manager(plan)
            deployment = Deployment(plan, manager)
            old = deployment.current()
            if changes(old, describe(plan)):
                raise Refused("existing service drift; review ka services plan first")
            new = describe(plan, routing_config=change.after)
            report["services"] = changes(old, new)
            allowed = set()
            if report["capture"] != "none" or report["inject"]:
                allowed.add("channel")
            if set(report["fields"]).intersection(("kb.path", "kb.retrieval")):
                allowed.add("kb")
            if not set(report["services"]) <= allowed:
                raise Refused("unexpected service impact; review manually")
            report["requires_host"] = bool(report["services"]) or not change.private_only()
            if execute:
                if report["requires_host"]:
                    manager.authorize()
                if report["fields"] and manager.pid("job.kb-distill"):
                    raise Refused("distillation is running; drain it before upgrading")
                deployment.execute(old, new, routing=change, local_only=not report["requires_host"])
        elif execute:
            change.activate()
        if change.backup:
            report["backup"] = str(change.backup.relative_to(state))
    return report


if __name__ == "__main__":
    os.umask(0o077)
    try:
        node, *flags = sys.argv[1:]
        if set(flags) - {"--readers-reloaded", "--execute"}:
            raise Refused("invalid arguments")
        platform = {"linux": "systemd", "darwin": "launchd"}[sys.platform]
        print(json.dumps(migrate(node, platform, execute="--execute" in flags,
                                 reloaded="--readers-reloaded" in flags)))
    except (Refused, DeploymentError) as exc:
        sys.exit("ka config migrate: " + str(exc))
    except PermissionError:
        sys.exit("ka config migrate: file access denied; check ownership of private config and state")
    except sp.TimeoutExpired:
        sys.exit("ka config migrate: reader or service check timed out; inspect ka services doctor")
    except OSError:
        sys.exit("ka config migrate: filesystem or launcher error; check installation and private state")
    except (KeyError, TypeError, ValueError, sp.SubprocessError):
        sys.exit("ka config migrate: configuration or deployment verification failed; check ka services doctor and private journal")
