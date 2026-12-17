"""Edit only the requested fields. Preserve other jobs, comments, and nested env."""

import re

from cron_catalog import Catalog, legacy_start, uncomment
from service_plan import JOB, KEEPALIVES, intervals


def business(job):
    return job["name"].lower() not in KEEPALIVES and not legacy_start(job)


def validate_name(name):
    if not JOB.fullmatch(name) or name.lower() in KEEPALIVES:
        raise ValueError("invalid or reserved job name")


def quoted(value):
    if not value.isprintable() or not value.strip():
        raise ValueError("expected a non-empty single-line value")
    # The common parser treats quoted strings literally (no escape expansion).
    if "'" not in value:
        return "'" + value + "'"
    if '"' not in value and "\\" not in value:
        return '"' + value + '"'
    raise ValueError("use a wrapper script for complex quoting")


def edit(root, original, args):
    cat = Catalog(original, strict=True)
    name = args.name
    validate_name(name)
    jobs = {j["name"]: j for j in cat.jobs}
    job = jobs.get(name)
    change = args.action
    lines = cat.lines
    if change == "add":
        if job:
            raise ValueError("job already exists; use update")
        if not jobs:
            lines[cat.header] = lines[cat.header].replace("[]", "", 1).replace("jobs: \n", "jobs:\n")
        index = max((max(p.values()) for p in cat.positions.values()), default=cat.header) + 1
        lines[index-1] = lines[index-1].rstrip("\r\n") + "\n"
        lines.insert(index, f"  - name: {name}\n")
        pos = {"name": index}
    elif not job or not business(job):
        raise ValueError("unknown business job")
    else:
        pos = cat.positions[name]

    if change == "remove":
        for idx in sorted(pos.values(), reverse=True):
            del lines[idx]
        if len(jobs) == 1:
            lines[cat.header] = lines[cat.header].replace("jobs:", "jobs: []", 1)
    else:
        fields = {}
        if change in ("enable", "disable"):
            fields["enabled"] = "true" if change == "enable" else "false"
        else:
            for key in ("schedule", "kind", "command", "description", "mate"):
                value = getattr(args, key)
                if value is not None:
                    fields[key] = quoted(value)
            if change == "add":
                fields["enabled"] = "false" if args.disabled else "true"
        env = {}
        for item in getattr(args, "env", []):
            k, sep, v = item.partition("=")
            if not sep or not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", k) or k in env:
                raise ValueError("expected unique --env KEY=VALUE")
            env[k] = quoted(v)
        if not fields and not env:
            raise ValueError("update requires at least one field")
        if ("mate" in pos and "kind" in fields and args.kind != "inject-prompt"
                and "mate" not in fields):
            lines[pos["mate"]] = ""
        if "mate" in fields and "target_pane" in pos:
            lines[pos["target_pane"]] = ""
        extra = []
        for key, value in fields.items():
            if key in pos:
                old = lines[pos[key]]
                comment = old[len(uncomment(old)):]
                lines[pos[key]] = f"    {key}: {value}" + (comment or "\n")
            else:
                extra.append(f"    {key}: {value}\n")
        if env:
            extra.append("    env:\n")
            extra.extend(f"      {k}: {v}\n" for k, v in env.items())
        lines[pos["name"]] = lines[pos["name"]].rstrip("\r\n") + "\n"
        lines[pos["name"]+1:pos["name"]+1] = extra
    candidate = "".join(lines)
    updated = Catalog(candidate, strict=True)
    def other(c):
        return [j for j in c.jobs if j["name"] != name]

    if other(updated) != other(cat) or updated.defaults != cat.defaults:
        raise ValueError("edit would affect another job")
    if change != "remove":
        target = next(j for j in updated.jobs if j["name"] == name)
        if not business(target):
            raise ValueError("service keepalives belong to ka services")
        if (target.get("kind") == "inject-prompt" and not target.get("mate") and
                (change in ("add", "enable") or job.get("kind") != "inject-prompt")):
            raise ValueError("set --mate on a prompt job before enabling it")
        if "schedule" in fields:
            intervals(root, target["schedule"])
        if change in ("add", "update"):
            for key in ("schedule", "kind", "command", "description", "mate"):
                if key in fields and target.get(key) != getattr(args, key):
                    raise ValueError("field cannot be represented safely")
    return candidate, updated
