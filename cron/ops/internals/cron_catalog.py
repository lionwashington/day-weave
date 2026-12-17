"""Shared cron.yaml subset for the shell runner, service compiler and managed CLI."""

import re
import sys
from pathlib import Path

KEY = r"([a-zA-Z_][a-zA-Z0-9_]*):\s*(.+)"
FIELDS = ("schedule", "kind", "command", "description", "mate", "target_pane", "enabled", "flock", "log_keep_mb")
TRUE = ("true", "yes", "1")
FALSE = ("false", "no", "0")


def uncomment(s):
    # Keep quoted shell fragments (including hashes) intact.
    s = s.rstrip()
    if s.lstrip().startswith("#"):
        return ""
    if s.startswith("    mate:"):
        # No hashes are legal in a name. Only whitespace introduces a comment.
        return re.split(r"\s+#", s, maxsplit=1)[0]
    if "#" in s:
        value = s.partition(":")[2].lstrip()
        if value.startswith(("'", '"')):
            end = value.rfind(value[0])
            if end > 0:
                tail = value[end + 1:]
                if not tail or tail.lstrip().startswith("#"):
                    return s[:len(s) - len(tail)]
        return s.split("#", 1)[0].rstrip()
    return s


def scalar(v):
    v = v.strip()
    if len(v) >= 2 and v[0] in "'\"" and v[-1] == v[0]:
        return v[1:-1]
    return v


class Catalog:
    def __init__(self, text, *, strict=False, only=None):
        self.lines = text.splitlines(keepends=True)
        self.version = 1
        self.defaults = {}
        self.jobs = []
        self.positions = {}
        self.header = None
        section = job = env = None
        seen = set()
        for i, raw in enumerate(self.lines):
            line = uncomment(raw)
            if not line.strip():
                continue
            if match := re.fullmatch(r"version:\s*(.+)", line):
                if scalar(match[1]) != "1" and strict:
                    raise ValueError("expected cron schema version 1")
                self.version = int(scalar(match[1]))
                continue
            if line == "defaults:":
                section = "defaults"
                continue
            if re.fullmatch(r"jobs:\s*(?:\[\])?", line):
                if strict and self.header is not None:
                    raise ValueError("multiple jobs sections")
                section, self.header = "jobs", i
                job = None
                continue
            if section == "defaults" and (match := re.fullmatch("  " + KEY, line)):
                if match[1] == "mate":
                    raise ValueError("mate is a job field, not a default")
                self.defaults[match[1]] = scalar(match[2])
                continue
            if section == "jobs":
                if match := re.fullmatch(r"  -\s+name:\s*(.+)", line):
                    name = scalar(match[1])
                    if strict and (not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", name)
                                   or name.lower() in seen):
                        raise ValueError("invalid or repeated task")
                    seen.add(name.lower())
                    job = {"name": name}
                    # The runner should not receive other jobs' environment
                    # or skip a backup because a different prompt has a typo.
                    if only is not None and name != only:
                        continue
                    self.jobs.append(job)
                    pos = self.positions[name] = {"name": i}
                    env = None
                    continue
                if job is not None:
                    if only is not None and job["name"] != only:
                        continue
                    if line == "    env:":
                        if strict and "env" in pos:
                            raise ValueError("duplicate env")
                        pos["env"] = i
                        env = job.setdefault("env", {})
                        continue
                    if env is not None and (match := re.fullmatch("      " + KEY, line)):
                        key = "env." + match[1]
                        if strict and key in pos:
                            raise ValueError("duplicate environment key")
                        pos[key] = i
                        env[match[1]] = scalar(match[2])
                        continue
                    if match := re.fullmatch("    " + KEY, line):
                        key = match[1]
                        if key == "mate" and (key in pos or not re.fullmatch(
                                r"[a-z0-9_-]{1,64}", scalar(match[2]))):
                            raise ValueError("invalid mate")
                        if strict and (key in pos or key not in FIELDS):
                            raise ValueError("duplicate or unsupported task field")
                        pos[key] = i
                        job[key] = scalar(match[2])
                        env = None
                        continue
            if strict:
                raise ValueError(f"unsupported cron.yaml layout at line {i+1}")
        for j in self.jobs:
            if "mate" in j and j.get("kind") != "inject-prompt":
                raise ValueError("mate must be a single registered name on an inject-prompt job")
        if strict:
            if self.header is None or ("[]" in uncomment(self.lines[self.header])) != (not self.jobs):
                raise ValueError("expected version 1, jobs: with entries or jobs: []")
            for j in self.jobs:
                if (not j.get("command") or not j.get("schedule")
                        or self.enabled(j) not in (*TRUE, *FALSE)
                        or j.get("kind", "shell") not in ("shell", "ka-cli", "inject-prompt")
                        or any(not s.isprintable() for s in [*j.get("env", {}).values(),
                               *(v for k, v in j.items() if k != "env")])):
                    raise ValueError("invalid task definition")

    def enabled(self, j):
        return j.get("enabled", self.defaults.get("enabled", "true")).lower()

    def is_scheduled(self, j, *, kb_disabled=False):
        return (self.enabled(j) in TRUE and not legacy_start(j)
                and not (kb_disabled and kb_task(j)))

    def schedules(self, *, kb_disabled=False):
        for j in self.jobs:
            enabled = self.is_scheduled(j, kb_disabled=kb_disabled)
            yield j["name"], "yes" if enabled else "no", j["schedule"]


def kb_task(job):
    return job["name"] in ("kb-distill", "kb-retrieval-keepalive") or (
        job.get("kind") == "ka-cli" and job.get("command", "").split()[:1] == ["kb"]
    )


def legacy_start(job):
    return job.get("kind") == "ka-cli" and job["command"].split() in (["kb", "start"], ["channel", "start"])


def emit(path, mode, name=None):
    cat = Catalog(Path(path).read_text(), strict=mode in ("--schedule-only", "--runner"),
                  only=name if mode == "--runner" else None)
    if mode == "--schedule-only":
        for name, enabled, schedule in cat.schedules(kb_disabled=Path(path).with_name("kb-disabled").is_file()):
            print(name, enabled, schedule, sep="\t")
        return
    print("version", cat.version, sep="\t")
    for key, value in cat.defaults.items():
        print("default", key, value, sep="\t")
    for job in cat.jobs:
        for field in FIELDS:
            if field in job:
                print("job", job["name"], field, job[field], sep="\t")
        for key, value in job.get("env", {}).items():
            print("job", job["name"], "env_" + key, value, sep="\t")


if __name__ == "__main__":
    try:
        emit(sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else None)
    except (OSError, TypeError, ValueError):
        sys.exit("invalid cron catalog")
