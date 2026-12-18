"""Read-only morning snapshot. Never return log lines, private IDs or job output."""

import json
import os
import re
import subprocess as sp
import sys
from datetime import datetime, timedelta
from pathlib import Path

JOBS = {
    "openclaw-ws-backup": "工作区备份",
    "kb-distill": "KB 蒸馏",
    "runtime-check": "版本检查",
    "runtime-rollout": "自动升级",
    "daily-brief": "上次晨报",
}
LABEL = {**JOBS, "capture": "KB 采集", "services": "系统服务"}
REASONS = {
    "ok": "正常",
    "missing": "缺少本期记录",
    "unverified": "未核验",
    "failed": "执行失败",
    "staged": "已有暂存修改，本次未备份",
    "timer": "调度未就绪",
    "incomplete": "未见完成回执",
    "pending": "有未完成的升级事务",
    "deferred": "有待处理项",
    "stale": "近期无新采集，待核实",
    "inactive": "采集未启用或已暂停",
    "unhealthy": "健康检查未通过",
}
MAX_BYTES = 1024 * 1024


def outcome(name, lines, *, manual=False):
    """Reduce one run to a fixed vocabulary, including foreground catch-ups."""
    verdict = "unverified"
    for line in lines:
        if line.startswith("ka-result: ") and (manual or name == "daily-brief"):
            code = line.removeprefix("ka-result: ")
            if code in REASONS:
                verdict = code
        elif name == "kb-distill" and re.fullmatch(r"kb-distill: worker \d+ finished with status=done", line):
            verdict = "ok"
        elif line.startswith("{"):
            try:
                row = json.loads(line)
            except (ValueError, RecursionError):
                continue
            if not isinstance(row, dict):
                continue
            if name == "openclaw-ws-backup":
                if row.get("event") == "failed":
                    verdict = "staged" if row.get("reason") == "preexisting_staged_changes_preserved" else "failed"
                if row.get("event") == "verified":
                    head = row.get("head")
                    valid = isinstance(head, str) and re.fullmatch(r"[a-f0-9]{40}(?:[a-f0-9]{24})?", head)
                    verdict = "ok" if valid and head == row.get("remote_head") else "unverified"
            elif name == "runtime-check" and row:
                if all(isinstance(r, dict) and not r.get("error") and isinstance(r.get("version"), str)
                       and r["version"] and type(r.get("checkedAt")) is int for r in row.values()):
                    verdict = "ok"
            elif name == "runtime-rollout":
                if row.get("recovered") is True:
                    verdict = "ok"
                elif all(isinstance(row.get(k), list) for k in ("plans", "candidates", "completed", "deferred")):
                    if row["deferred"] or row["candidates"] != row["completed"]:
                        verdict = "deferred"
                    elif all(isinstance(p, dict) and p.get("fresh") is True for p in row["plans"]):
                        verdict = "ok"
    return verdict


def runs(name, now):
    folder = Path(os.getenv("KA_CRON_LOG_DIR", Path.home() / "Library/Logs/knowledge-assistant/cron"))
    path = folder / (name + ".log")
    if path.is_symlink() or not path.is_file():
        return []
    with path.open("rb") as f:
        f.seek(max(0, os.fstat(f.fileno()).st_size - MAX_BYTES))
        lines = f.read(MAX_BYTES).decode(errors="replace").splitlines()
    marker = re.compile(r"=== (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) (start|exit=\d+) name="
                        + re.escape(name) + r"(?: kind=[a-z-]+)?( manual)? ===")
    rows, body = [], []
    active = None
    for line in lines:
        match = marker.fullmatch(line)
        if not match:
            if active:
                body.append(line)
            continue
        timestamp = datetime.fromisoformat(match[1])
        if timestamp > now:
            continue
        if match[2] == "start":
            active = dict(start=timestamp, manual=bool(match[3]), result="incomplete")
            rows.append(active)
            body = []
        elif active and active["manual"] == bool(match[3]) and timestamp >= active["start"]:
            result = outcome(name, body, manual=active["manual"])
            if match[2] != "exit=0" and result != "staged":
                result = "failed"
            active.update(end=timestamp, result=result)
            active = None
    return rows


def previous_due(schedule, cutoff):
    # Same compiled local calendar as both native schedulers; not a fixed 24h TTL.
    for offset in range(366 * 8):
        day = cutoff - timedelta(days=offset)
        latest = None
        for spec in schedule:
            if (spec.get("Month", day.month) != day.month or spec.get("Day", day.day) != day.day
                    or spec.get("Weekday", day.isoweekday() % 7) != day.isoweekday() % 7):
                continue
            for hour in [spec["Hour"]] if "Hour" in spec else range(23, -1, -1):
                at = day.replace(hour=hour, minute=spec["Minute"], second=0, microsecond=0)
                if at <= cutoff:
                    latest = max(at, latest or at)
                    break
        if latest:
            return latest
    raise ValueError("invalid calendar")


def latest(name, schedule, rows, now, running):
    # Give a new tick 60s to reach the runner. A started run uses the current
    # slot. When this report is itself the 07:00 run, inspect the preceding one.
    due = previous_due(schedule, now)
    last = rows[-1] if rows else None
    active = bool(running and last and not last["manual"] and "end" not in last)
    if active and last["start"] >= due:
        rows = rows[:-1]
        due = previous_due(schedule, due - timedelta(seconds=1))
    elif now - due < timedelta(minutes=1) and (not last or last["start"] < due):
        due = previous_due(schedule, due - timedelta(seconds=1))
    item = rows[-1] if rows else None
    previous = next((r for r in reversed(rows) if r["result"] == "ok"), None)
    result = item["result"] if item and item["start"] >= due else "missing"
    return dict(status=result, due=due.isoformat(timespec="minutes"),
                last_success=previous["end"].isoformat(timespec="seconds") if previous else None,
                running=active, manual=bool(item and item["manual"] and item["start"] >= due))


def check_capture(raw):
    data = json.loads(raw)
    if data["mode"] != "enabled":
        return {"status": "inactive"}
    mates = data["mates"]
    if (data["source"] != "turns" or not isinstance(mates, list) or not mates
            or any(type(data.get(k)) is not int for k in ("pending", "deferred"))
            or not 0 <= data["deferred"] <= data["pending"]):
        return {"status": "unverified"}
    health = {m["health"] for m in mates}
    if health <= {"ok", "stale", "unseen"}:
        state = "ok" if health == {"ok"} and not data["warnings"] else "stale"
    else:
        state = "unverified"
    # A just-captured turn waiting for the next scheduled pass is not a failure.
    return dict(status=state, pending=data["pending"], deferred=data["deferred"])


def snapshot(plan, manager, old, timer_state, now):
    checks = {}
    for name in JOBS:
        role = "job." + name
        if role not in plan.jobs and role not in old:
            continue
        try:
            if timer_state(plan, manager, old, role) != "scheduled":
                checks[name] = {"status": "timer"}
                continue
            running = bool(manager.pid(role))
            item = latest(name, plan.jobs[role], runs(name, now), now, running)
            if name == "runtime-rollout" and not running:
                folder = plan.state / "workshop-updates"
                if any((folder / f).exists() for f in ("controller.json", "pending.json")):
                    item["status"] = "pending"
            checks[name] = item
        except (KeyError, TypeError, OSError, ValueError, sp.SubprocessError):
            checks[name] = {"status": "unverified"}

    def ka(*args):
        return sp.run([plan.root / "shared/bin/ka", *args], stdin=sp.DEVNULL,
                      stdout=sp.PIPE, stderr=sp.DEVNULL, check=True, timeout=25).stdout

    if not plan.kb_disabled and ("kb" in plan.jobs or "kb-distill" in checks):
        try:
            capture = checks["capture"] = check_capture(ka("kb", "capture", "status", "--json"))
            worker = checks.get("kb-distill")
            if capture.get("deferred", 0) > 0 and worker and worker["status"] == "ok":
                worker["status"] = "deferred"
        except (OSError, KeyError, ValueError, TypeError, sp.SubprocessError):
            checks["capture"] = {"status": "unverified"}
    try:
        ka("services", "doctor")
        checks["services"] = {"status": "ok"}
    except sp.CalledProcessError:
        checks["services"] = {"status": "unhealthy"}
    except (OSError, sp.SubprocessError):
        checks["services"] = {"status": "unverified"}
    return checks


def summarize(plan, manager, old, timer_state):
    now = datetime.now()
    checks = snapshot(plan, manager, old, timer_state, now)
    problems = []
    for name, item in checks.items():
        state = item["status"]
        if state == "ok":
            continue
        message = LABEL[name] + "：" + REASONS[state]
        if item.get("last_success"):
            message += "（上次成功 " + item["last_success"][:16].replace("T", " ") + "）"
        problems.append(message)
    brief = "；".join(problems) if problems else "后台任务及系统服务正常"
    return dict(as_of=now.isoformat(timespec="seconds"), ok=not problems, checks=checks,
                brief="系统运行：" + brief + "。")


if __name__ == "__main__":
    # Manual runs traditionally log only start/exit markers. Preserve terminal
    # output byte-for-byte; store only a classified verdict on the private fd.
    tail = bytearray()
    while chunk := sys.stdin.buffer.read1(65536):
        sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()
        tail.extend(chunk)
        del tail[:-MAX_BYTES]
    code = outcome(sys.argv[1], tail.decode(errors="replace").splitlines())
    os.write(3, ("ka-result: " + code + "\n").encode())
