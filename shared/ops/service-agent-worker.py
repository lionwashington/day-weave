"""Unprivileged one-shot Channel activator; never invoked by the host broker."""
from contextlib import ExitStack
import fcntl
import json
import os
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from service_agent import check, lookup, operate, roster
from service_host import DeploymentError
from service_plan import Plan
from service_runtime import atomic


def work(candidate, fd):
    plan = Plan({"linux":"systemd", "darwin":"launchd"}[sys.platform], schedules=False)
    directory = plan.state / "service-deployment"
    check(os.path.samestat(os.fstat(fd), (directory / "agent-channel.lock").stat()))
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    path = directory / "agent-channel.json"
    preview = json.loads(path.read_bytes())
    check(preview["mode"] == "queued" and preview["candidate"] == candidate)
    result = dict(preview, mode="failed")
    try:
        deadline = time.monotonic() + 600
        samples = 0
        while time.monotonic() < deadline:
            time.sleep(2)
            pid = lookup(plan.backend, preview["instance"], "channel")
            check(pid == preview["pid"])
            try:
                if preview["action"] == "rollback":
                    roster(plan, pid, recovering=True)
                else:
                    roster(plan, pid)
            except DeploymentError:
                samples = 0
                continue
            samples += 1
            if samples >= 2:
                if preview["action"] == "apply":
                    with ExitStack() as stack:
                        report = operate(plan.backend, "apply", "channel", None, True, stack,
                                         queued=(candidate, preview["pid"]))
                    changed = report["changed"]
                else:
                    from service_release import release
                    report = release(plan.backend, preview["action"], "channel", None, True,
                                     queued=(candidate, preview["pid"]))
                    changed = report["outcome"] != "unchanged"
                result = dict(report, mode="activated" if changed else "unchanged")
                return
        result["mode"] = "expired"
    finally:
        result["at"] = int(time.time())
        atomic(path, json.dumps(result))


if __name__ == "__main__":
    work(sys.argv[1], int(sys.argv[2]))
