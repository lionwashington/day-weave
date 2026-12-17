"""Compile one host-local service catalog; never export a job body or inherited env."""

import hashlib
import os
import plistlib
import pwd
import re
import shlex
import shutil
import subprocess as sp
import sys
from pathlib import Path

ROLES = ("serve", "mount", "kb", "channel", "workshop")
KEEPALIVES = {"kb-retrieval-keepalive", "channel-daemon-keepalive"}
JOB = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
WEEK = ("Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat")


def read_command(*args, env=None):
    result = sp.run(args, capture_output=True, text=True, timeout=10, env=env)
    if result.returncode:
        raise ValueError("configuration or schedule rejected")
    return result.stdout.strip()


def intervals(root, schedule):
    parts = schedule.split()
    if len(parts) == 5 and parts[2] != "*" and parts[4] != "*":
        raise ValueError("split simultaneous day-of-month and weekday restrictions")
    lines = read_command("/bin/bash", root / "cron/ops/internals/schedule-parser.sh", schedule)
    if not lines:
        raise ValueError("empty schedule")
    return [
        {k: int(v) for k, v in (f.split("=") for f in line.split(";"))} for line in lines.splitlines()
    ]


def tasks(root, path):
    if not path.is_file():
        return {}
    rows = read_command("/bin/bash", root / "cron/ops/internals/parse-yaml.sh", path, "--schedule-only")
    return compile_tasks(root, (line.split("\t") for line in rows.splitlines()))


def compile_tasks(root, rows):
    result = {}
    seen = set()
    for key, enabled, when in rows:
        if not JOB.fullmatch(key) or key.lower() in seen:
            raise ValueError("invalid or repeated task")
        seen.add(key.lower())
        if enabled == "yes" and key not in KEEPALIVES:
            result["job." + key] = intervals(root, when)
    return result


def calendar(item):
    def num(k):
        return format(item[k], "02d") if k in item else "*"

    prefix = WEEK[item["Weekday"]] + " " if "Weekday" in item else ""
    return prefix + f"*-{num('Month')}-{num('Day')} {num('Hour')}:{num('Minute')}:00"


def quote(s):
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%") + '"'


def digest(path):
    with path.open("rb") as src:
        return hashlib.file_digest(src, "sha256").hexdigest()


class Plan:
    @staticmethod
    def state_root():
        root = Path(os.environ.get("KA_HOME", Path.home() / ".knowledge-assistant"))
        state = Path(os.environ.get("KA_STATE_DIR", root / "state"))
        if not os.getuid() or not state.is_absolute() or state.resolve() != state or not str(state).isprintable():
            raise ValueError("use an unprivileged account and canonical state directory")
        return state

    def __init__(self, backend, *, schedules=True):
        if backend not in ("launchd", "systemd") or not os.getuid():
            raise ValueError("use the unprivileged service account on Linux or macOS")
        self.backend = backend
        self.root = root = Path(os.environ.get("KA_HOME", Path.home() / ".knowledge-assistant"))
        self.config = cfg = Path(os.environ.get("KA_CONFIG_DIR", root / "config"))
        self.state = self.state_root()
        self.marker = cfg / "native-services"
        self.socket = self.state / "service-tmux" / f"tmux-{os.getuid()}" / "default"
        self.ops = root / "shared/ops"
        self.user = pwd.getpwuid(os.getuid()).pw_name
        if not re.fullmatch("[A-Za-z_][A-Za-z0-9_.-]*", self.user):
            raise ValueError("invalid service user")
        for p in (root, cfg, self.state):
            if not p.is_absolute() or p.resolve() != p or not str(p).isprintable():
                raise ValueError("use printable canonical absolute directories")
        self.prefix = "org.day-weave.u%d.%s." % (
            os.getuid(),
            hashlib.sha256(os.fsencode(root)).hexdigest()[:12],
        )
        bins = [str(Path(sys.executable).parent)]
        for name in ("node", "tmux", "codex", "claude", "rclone", "lark-cli"):
            path = shutil.which(name)
            if path and Path(path).is_absolute():
                bins.append(str(Path(path).parent))
        bins.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])
        self.env = dict(
            HOME=pwd.getpwuid(os.getuid()).pw_dir,
            PATH=":".join(dict.fromkeys(bins)),
            KA_HOME=str(root),
            KA_CONFIG_DIR=str(cfg),
            KA_STATE_DIR=str(self.state),
        )
        # Render separately from the caller's own subprocess environment.
        self.service_path = self.env["PATH"]
        if not all(v.isprintable() and v.startswith("/") for v in self.env.values()):
            raise ValueError("invalid environment path")
        self.env["LANG"] = "C.UTF-8" if backend == "systemd" else "en_US.UTF-8"
        if os.environ.get("KA_CONFIG", str(cfg / "config.yaml")) != str(
            cfg / "config.yaml"
        ) or os.environ.get("KA_CRON_CONFIG", str(cfg / "cron.yaml")) != str(cfg / "cron.yaml"):
            raise ValueError("use standard configuration filenames for managed deployment")
        self.kind = self.setting("ka_channel_kind")
        self.jobs = {}
        if (cfg / "copyparty-inbox.json").is_file():
            self.jobs.update(serve=None, mount=None)
        self.kb_disabled = (cfg / "kb-disabled").is_file()
        if not self.kb_disabled and (root / "kb/mcp/kb/daemon.sh").is_file():
            self.jobs["kb"] = None
        self.jobs["channel"] = None
        if (cfg / "workshop.yaml").is_file():
            self.jobs["workshop"] = None
            self.env["TMUX_TMPDIR"] = str(self.state / "service-tmux")
            if len(os.fsencode(self.socket)) >= 104:
                raise ValueError("managed tmux socket path too long")
        self.jobs["probe"] = 60
        if "workshop" in self.jobs:
            self.jobs["recover"] = 60
        if schedules:
            self.load_schedules()

    def load_schedules(self):
        self.jobs.update(tasks(self.root, self.config / "cron.yaml"))

    def pin_service_path(self, path, checksum):
        """Use the installed generation's PATH, never a pane's transient tool lookup."""
        if path.is_symlink() or not path.is_file():
            return
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != checksum:
            return  # doctor/preflight must still reject the changed definition
        if self.backend == "launchd":
            value = plistlib.loads(data)["EnvironmentVariables"]["PATH"]
        else:
            entries = [line for line in data.decode().splitlines() if line.startswith('Environment="PATH=')]
            if len(entries) != 1:
                raise ValueError("ambiguous installed service PATH")
            value = shlex.split(entries[0])[0].split("=", 2)[2].replace("%%", "%")
        if not value.isprintable() or not all(part.startswith("/") for part in value.split(":")):
            raise ValueError("invalid installed service PATH")
        self.service_path = value

    def setting(self, function):
        return read_command(
            "/bin/bash", "-c", 'source "$KA_HOME/shared/ops/common.sh" && ' + function, env=self.env
        )

    def port(self, role):
        return int(self.setting("ka_channel_port" if role == "channel" else "ka_kb_retrieval_port"))

    def label(self, role):
        return self.prefix + role

    def unit(self, role):
        return self.label(role) + (".service" if role in ROLES else ".timer")

    def files(self, role):
        name, schedule = self.label(role), self.jobs[role]
        args = [sys.executable, "-I", str(self.ops / "native-services.py"), "run", role]
        env = dict(self.env, PATH=self.service_path)
        if role.startswith("job."):
            env["KA_SCHEDULE_SIGNATURE"] = self.schedule_signature(role)
        if self.backend == "launchd":
            job = dict(
                Label=name,
                UserName=self.user,
                ProgramArguments=args,
                WorkingDirectory=str(self.root),
                EnvironmentVariables=env,
                Umask=0o077,
                ThrottleInterval=10,
                ExitTimeOut=30,
            )
            if not schedule:
                job.update(RunAtLoad=True, KeepAlive=True)
            elif isinstance(schedule, int):
                job.update(StartInterval=schedule, RunAtLoad=True)
            else:
                job.update(StartCalendarInterval=schedule)
            return {name + ".plist": plistlib.dumps(job).decode()}

        deps = {"mount": ["serve"], "channel": ["mount"], "workshop": ["channel", "kb"]}
        lines = ["[Unit]", "Description=Day Weave " + role, "After=network.target"]
        for dep in deps.get(role, []):
            if dep in self.jobs:
                lines += ["Wants=" + self.unit(dep), "After=" + self.unit(dep)]
        lines += [
            "[Service]",
            "User=" + self.user,
            "UMask=0077",
            "WorkingDirectory=" + str(self.root).replace("%", "%%"),
            "StandardOutput=null",
            "StandardError=null",
        ]
        lines += ["Environment=" + quote(k + "=" + v) for k, v in env.items()]
        lines += ["ExecStart=:" + " ".join(map(quote, args))]
        if not schedule:
            lines += [
                "Type=exec",
                "Restart=always",
                "RestartSec=10",
                "TimeoutStopSec=30",
                "[Install]",
                "WantedBy=multi-user.target",
            ]
            return {name + ".service": "\n".join(lines) + "\n"}
        lines += ["Type=oneshot", "TimeoutStartSec=infinity"]
        timer = ["[Unit]", "Description=Day Weave schedule " + role, "[Timer]", "AccuracySec=1s"]
        if isinstance(schedule, int):
            timer += ["OnActiveSec=5s", "OnUnitInactiveSec=" + str(schedule) + "s"]
        else:
            timer += ["OnCalendar=" + calendar(i) for i in schedule]
        timer += ["[Install]", "WantedBy=timers.target"]
        return {name + ".service": "\n".join(lines) + "\n", name + ".timer": "\n".join(timer) + "\n"}

    def schedule_signature(self, role):
        # Keep stale timers from dispatching changed jobs before apply.
        return hashlib.sha256(plistlib.dumps(self.jobs[role])).hexdigest()

    def export(self, target):
        target.mkdir(mode=0o700)
        for role in self.jobs:
            for name, content in self.files(role).items():
                with (target / name).open("x") as f:
                    f.write(content)
