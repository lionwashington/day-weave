"""Managed v2 business tasks. No independent OS scheduler or privilege path."""

import argparse
import hashlib
import json
import os
import plistlib
import re
import subprocess
import sys
from contextlib import ExitStack
from datetime import datetime, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE / "internals"), str(HERE.parents[1] / "shared/ops")]
from cron_catalog import Catalog, TRUE, kb_task
from cron_edit import business, edit, validate_name
from service_deploy import Deployment, describe, lock_host
from service_host import DeploymentError, Manager
from service_plan import Plan, compile_tasks
from service_runtime import atomic


class Parser(argparse.ArgumentParser):
    def error(self, message):
        # argparse's diagnostic can echo arbitrary private command arguments.
        self.exit(2, f"{self.prog}: invalid arguments; see --help\n")


def parse(argv):
    cli = Parser(prog="ka cron", description="Managed business jobs only. See ka services for system jobs.",
                 epilog="Edits preview by default. Check requires_host before appending --execute.")
    sub = cli.add_subparsers(dest="action", required=True)
    for key, help_text in {
        "list": "business schedules and last scheduled results",
        "status": "check one job or all; nonzero for scheduling errors or failed runs",
        "history": "recent manual and scheduled results, without job output",
        "report": "current brief: latest due outcomes and unresolved issues",
        "run": "execute an enabled job now (not a preview)",
        "add": "create a job; defaults to enabled shell",
        "update": "change specified fields only",
        "enable": "schedule a job",
        "disable": "unschedule but retain the job",
        "remove": "remove the job; keep its history",
    }.items():
        p = sub.add_parser(key, allow_abbrev=False, help=help_text)
        if key == "add":
            p.add_argument("--name", required=True)
            p.add_argument("--disabled", action="store_true")
            p.add_argument("--env", action="append", default=[], metavar="KEY=VALUE")
        elif key == "report":
            p.add_argument("--json", action="store_true")
        elif key != "list":
            p.add_argument("name", nargs="?" if key == "status" else None)
        if key in ("add", "update"):
            p.add_argument("--schedule", required=key == "add")
            p.add_argument("--command", required=key == "add")
            p.add_argument("--description")
            p.add_argument("--mate")
            p.add_argument("--kind", choices=["shell", "ka-cli", "inject-prompt"],
                           default="shell" if key == "add" else None)
        if key == "history":
            p.add_argument("--limit", type=int, default=10)
        if key not in ("list", "status", "history", "report", "run"):
            p.add_argument("--execute", action="store_true", help="commit the edit and apply only this job")
    return cli.parse_args(["--help"] if argv == ["help"] else argv)


def history(name, limit):
    """Read a bounded log tail; never echo arbitrary job output."""
    if not 1 <= limit <= 100:
        raise ValueError("limit must be 1..100")
    folder = Path(os.getenv("KA_CRON_LOG_DIR", Path.home() / "Library/Logs/knowledge-assistant/cron"))
    path = folder / (name + ".log")
    if not path.is_file() or path.is_symlink():
        return []
    with path.open("rb") as f:
        f.seek(max(0, os.fstat(f.fileno()).st_size - 1024 * 1024))
        lines = f.read().decode(errors="replace").splitlines()
    pattern = re.compile(r"=== (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) (start|exit=\d+) name="
                         + re.escape(name) + r"(?: kind=[a-z-]+)?( manual)? ===")
    rows = []
    ended = set()
    for line in reversed(lines):
        if match := pattern.fullmatch(line):
            mode = "manual" if match[3] else "scheduled"
            if match[2] == "start":
                if mode in ended:
                    ended.remove(mode)
                    continue
                result = "no-exit"
            else:
                result = match[2]
                ended.add(mode)
            rows.append((match[1], mode, result))
            if len(rows) == limit:
                break
    return rows


def next_plan(schedule, now):
    """Local wall-clock projection, not a guarantee of native delivery."""
    for days in range(366 * 8):
        day = now + timedelta(days=days)
        choices = []
        for spec in schedule:
            if (spec.get("Month", day.month) != day.month or spec.get("Day", day.day) != day.day
                    or spec.get("Weekday", day.isoweekday() % 7) != day.isoweekday() % 7):
                continue
            for hour in [spec["Hour"]] if "Hour" in spec else range(24):
                at = day.replace(hour=hour, minute=spec["Minute"], second=0, microsecond=0)
                if at > now:
                    choices.append(at)
                    break
        if choices:
            return min(choices).strftime("%Y-%m-%d %H:%M")
    return "none"


def matches(p, m, role, receipt):
    # Ignore CALLER PATH differences: only compare the scheduler definition.
    if p.backend == "systemd":
        name = p.unit(role)
        return receipt["files"][name] == hashlib.sha256(p.files(role)[name].encode()).hexdigest()
    name = p.label(role) + ".plist"
    data = m.file(role, name).read_bytes()
    return (hashlib.sha256(data).hexdigest() == receipt["files"][name]
            and plistlib.loads(data).get("StartCalendarInterval") == p.jobs[role])


def timer_state(p, m, old, role):
    if role not in old:
        return "missing" if role in p.jobs else "disabled"
    if role not in p.jobs or not matches(p, m, role, old[role]):
        return "apply-required"
    return "scheduled" if m.active(role) else "stopped"


def report(p, m, old, cat, name):
    p.jobs.update(compile_tasks(p.root, cat.schedules(kb_disabled=p.kb_disabled)))
    jobs = {j["name"]: j for j in cat.jobs if business(j)}
    names = list(dict.fromkeys([*jobs, *(k[4:] for k in old if k.startswith("job."))]))
    if name and name not in names:
        raise ValueError("unknown business job")
    print("NAME\tSCHEDULE\tKIND\tMATE\tTIMER\tNEXT PLAN\tLAST SCHEDULED RESULT")
    bad = False
    now = datetime.now()
    for key in [name] if name else names:
        job = jobs.get(key, {})
        role = "job." + key
        state = timer_state(p, m, old, role)
        upcoming = next_plan(p.jobs[role], now) if state == "scheduled" else "-"
        last = next((r for r in history(key, 100) if r[1] == "scheduled"), None)
        result = last[0] + " " + last[2] if last else "unknown"
        if state == "scheduled" and m.pid(role):
            result = "running"
        bad |= state not in ("disabled", "scheduled") or (
            state == "scheduled" and result not in ("running", "unknown") and last[2] != "exit=0"
        )
        mate = job.get("mate", "(legacy)") if job.get("kind") == "inject-prompt" else "-"
        print(key, job.get("schedule", "-"), job.get("kind", "shell"), mate, state, upcoming, result, sep="\t")
    return int(bad)


def snapshot(path):
    if path.is_symlink():
        raise ValueError("refusing symlinked catalog")
    return path.read_bytes() if path.exists() else None


def mutate(p, m, deploy, old, path, raw, args):
    role = "job." + args.name
    text = raw.decode() if raw is not None else "version: 1\njobs: []\n"
    candidate, catalog = edit(p.root, text, args)
    p.jobs.update(compile_tasks(p.root, catalog.schedules(kb_disabled=p.kb_disabled)))
    # Do not reconcile other pending config or caller-environment differences.
    new = old.copy()
    if role not in p.jobs:
        new.pop(role, None)
    elif role not in old or not matches(p, m, role, old[role]):
        new[role] = describe(p)[role]
    job = next((j for j in catalog.jobs if j["name"] == args.name), None)
    if job and p.kb_disabled and kb_task(job) and catalog.enabled(job) in TRUE:
        raise ValueError("KB disabled by host profile; cannot enable a KB schedule")
    # A task body or recipient is authority-bearing even without timer drift.
    metadata = (args.action == "update" and args.description is not None
                and all(getattr(args, key) is None for key in ("command", "kind", "schedule", "mate")))
    requires_host = old != new or (candidate != text and not metadata)
    print(json.dumps(dict(mode="execute" if args.execute else "preview", action=args.action,
                          name=args.name, catalog_changed=candidate != text, requires_host=requires_host,
                          mate=job.get("mate") if job else None,
                          schedule=job["schedule"] if job else None, enabled=role in p.jobs,
                          changed=[role] if old != new else [])))
    if not args.execute:
        return
    if requires_host:
        m.authorize()
    if m.pid(role):
        raise ValueError("scheduled job is running; retry when idle")

    def commit():
        if snapshot(path) != raw:
            raise ValueError("catalog changed concurrently")
        if candidate != text:
            atomic(path, candidate)

    deploy.execute(old, new, commit=commit, local_only=not requires_host)
    print("Applied:", args.name)


def main(backend, argv):
    os.umask(0o077)
    args = parse(argv)
    name = getattr(args, "name", None)
    if name:
        validate_name(name)
    with ExitStack() as stack:
        if getattr(args, "execute", False):
            lock_host(stack, Plan.state_root() / "service-deployment")
        p = Plan(backend, schedules=False)
        m = Manager(p)
        deploy = Deployment(p, m)
        path = p.config / "cron.yaml"
        old = deploy.current()
        if not old:
            raise ValueError("managed services not installed")
        if args.action == "history":
            for row in history(name, args.limit):
                print(*row)
            return
        raw = snapshot(path)
        if args.action not in ("list", "status", "report", "run"):
            return mutate(p, m, deploy, old, path, raw, args)
        cat = Catalog(raw.decode() if raw is not None else "jobs: []", strict=True)
        if args.action == "report":
            from cron_report import summarize
            p.jobs.update(compile_tasks(p.root, cat.schedules(kb_disabled=p.kb_disabled)))
            result = summarize(p, m, old, timer_state)
            print(json.dumps(result, ensure_ascii=False) if args.json else result["brief"])
            return 0
        if args.action == "run":
            job = next((j for j in cat.jobs if j["name"] == name and business(j)), None)
            if not job or cat.enabled(job) not in TRUE:
                raise ValueError("unknown or disabled business job")
            if p.kb_disabled and kb_task(job):
                raise ValueError("KB disabled by host profile")
            os.execv("/bin/bash", ["bash", HERE / "cron-run.sh", name, "--foreground"])
        rc = report(p, m, old, cat, name)
        return rc if args.action == "status" else 0


if __name__ == "__main__":
    try:
        sys.exit(main({"linux": "systemd", "darwin": "launchd"}.get(sys.platform), sys.argv[1:]))
    except (KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError) as exc:
        print("ka cron:", str(exc) if type(exc) in (ValueError, DeploymentError) else type(exc).__name__, file=sys.stderr)
        sys.exit(1)
