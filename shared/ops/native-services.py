"""V1 compatibility and explicit V2 service management entrypoint."""
import hashlib
import json
import os
from pathlib import Path
import plistlib
import pwd
import re
import shutil
import subprocess
import sys
import time
from http.client import HTTPConnection

ROOT = Path(os.environ.get("KA_HOME", Path.home() / ".knowledge-assistant"))
CONFIG = Path(os.environ.get("KA_CONFIG_DIR", ROOT / "config"))
STATE = Path(os.environ.get("KA_STATE_DIR", ROOT / "state"))
MARKER = CONFIG / "native-services"
OPS = ROOT / "shared/ops"
MANAGER = {"linux": "systemd", "darwin": "launchd"}.get(sys.platform)
SYSTEMCTL = ["/usr/bin/systemctl", "--system", "--no-ask-password"]
LAUNCHCTL = "/bin/launchctl"


def roles():
    return ("serve", "mount", "channel") if (CONFIG / "copyparty-inbox.json").is_file() else ("channel",)


def label(role):
    digest = hashlib.sha256(os.fsencode(ROOT)).hexdigest()[:12]
    return f"org.day-weave.u{os.getuid()}.{digest}.{role}"


def environment():
    # No inherited shell, auth or arbitrary environment in privileged manifest files.
    bins = [Path(sys.executable).parent]
    for tool in ("node", "rclone", "lark-cli"):
        binary = shutil.which(tool)
        if binary and Path(binary).is_absolute():
            bins.append(Path(binary).parent)
    path = [str(p) for p in bins] + ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    env = dict(HOME=pwd.getpwuid(os.getuid()).pw_dir, PATH=":".join(dict.fromkeys(path)),
               KA_HOME=str(ROOT), KA_CONFIG_DIR=str(CONFIG), KA_STATE_DIR=str(STATE))
    if "KA_CONFIG" in os.environ:
        env["KA_CONFIG"] = os.environ["KA_CONFIG"]
    if any(not v.startswith("/") or not v.isprintable() for v in env.values()):
        raise ValueError("use absolute paths without control characters")
    return env


def render(role, env, user):
    if not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_.-]*", user) or user == "root":
        raise ValueError("render as the unprivileged service account")
    name = label(role)
    args = [sys.executable, "-I", str(OPS / "native-services.py"), "run", role]
    if MANAGER == "launchd":
        return name + ".plist", plistlib.dumps(dict(
            Label=name, UserName=user, ProgramArguments=args, WorkingDirectory=str(ROOT),
            EnvironmentVariables=env, Umask=0o077, RunAtLoad=True, KeepAlive=True,
            ThrottleInterval=10, ExitTimeOut=30))

    def quote(value):
        return '"' + value.replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%') + '"'

    wants = ""
    if role != "serve" and "serve" in roles():
        dep = label("mount" if role == "channel" else "serve") + ".service"
        wants = f"Wants={dep}\nAfter={dep}\n"
    variables = "\n".join("Environment=" + quote(f"{k}={v}") for k, v in env.items())
    # ':' disables ExecStart variable expansion. No private mount namespace for FUSE.
    return name + ".service", f"""[Unit]
Description=Day Weave {role}
After=network.target
{wants}
[Service]
Type=exec
User={user}
UMask=0077
{variables}
ExecStart=:{' '.join(map(quote, args))}
Restart=always
RestartSec=10
TimeoutStopSec=30
StandardOutput=null
StandardError=null

[Install]
WantedBy=multi-user.target
""".encode()


def manager(*args):
    # In particular, never dump launchctl print (it includes the environment).
    return subprocess.run(args, capture_output=True, text=True, timeout=40,
                          env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LC_ALL": "C"})


def pid(role):
    if MANAGER == "systemd":
        reply = manager(*SYSTEMCTL, "show", "--value", "-p", "MainPID", label(role) + ".service")
        value = reply.stdout.strip()
    else:
        reply = manager(LAUNCHCTL, "print", "system/" + label(role))
        match = re.search(r"(?m)^\s*pid = (\d+)\s*$", reply.stdout)
        value = match[1] if match else ""
    return int(value) if not reply.returncode and value.isdecimal() and int(value) > 1 else None


def control(action, role):
    name = label(role)
    if action == "start" and pid(role):
        return
    if MANAGER == "systemd":
        reply = manager(*SYSTEMCTL, action, name + ".service")
    else:
        target = "system/" + name
        plist = "/Library/LaunchDaemons/" + name + ".plist"
        if action == "stop":
            reply = manager(LAUNCHCTL, "bootout", target)
        elif manager(LAUNCHCTL, "print", target).returncode:
            reply = manager(LAUNCHCTL, "bootstrap", "system", plist)
        else:
            reply = manager(LAUNCHCTL, "kickstart", *(["-k"] if action == "restart" else []), target)
    if reply.returncode:
        raise ValueError(f"{MANAGER} refused {action} {name}; check job installation and host authorization")


def ready(role):
    process = pid(role)
    if not process:
        return False
    if role != "channel":
        return subprocess.run([sys.executable, "-I", OPS / "copyparty-inbox.py",
                               "check", role, str(process)], capture_output=True, timeout=3).returncode == 0
    port = subprocess.check_output(["/bin/bash", "-c",
        'source "$KA_HOME/shared/ops/common.sh" && ka_channel_port'], text=True, timeout=3)
    sys.path.insert(0, str(OPS))
    from local_http import Local
    conn = Local(ROOT, CONFIG, STATE).connection(role, port, timeout=1)
    try:
        conn.request("GET", "/api/status")
        response = conn.getresponse()
        return response.status == 200 and json.load(response).get("pid") == process
    except (OSError, ValueError):
        return False
    finally:
        conn.close()


def main(action="status", arg=None):
    os.umask(0o077)
    if not MANAGER or not os.getuid():
        raise ValueError("use the service account on Linux or macOS")
    if action == "render" and arg:
        env = environment()
        output = Path(arg)
        output.mkdir(mode=0o700)
        for role in roles():
            filename, data = render(role, env, pwd.getpwuid(os.getuid()).pw_name)
            with (output / filename).open("xb") as out:
                out.write(data)
            print(filename)
        return
    if MARKER.read_text().strip() != MANAGER:
        raise ValueError(f"expected {MANAGER} in config/native-services")
    if action == "status" and not arg:
        failed = False
        for role in roles():
            ok = ready(role)
            print(f"{MANAGER} {label(role)}: {'ready' if ok else 'not ready'}")
            failed |= not ok
        return int(failed)
    if arg not in roles():
        raise ValueError("expected a configured role: " + ", ".join(roles()))
    if action == "run":
        # Foreground only. A manual invocation must not impersonate a managed job.
        if os.getppid() != 1 or pid(arg) != os.getpid():
            raise ValueError("not running as the registered job")
        os.chdir(ROOT)
        if arg == "channel":
            os.environ["KA_NATIVE_PYTHON"] = sys.executable
            os.execv("/bin/bash", ["bash", str(ROOT / "channels/ops/daemon.sh"), "foreground"])
        os.execv(sys.executable, [sys.executable, "-I", str(OPS / "copyparty-inbox.py"), "native", arg])
    if action not in ("start", "restart", "stop"):
        raise ValueError("expected render, status, start, stop or restart")
    control(action, arg)
    for _ in range(60):
        done = not pid(arg) if action == "stop" else ready(arg)
        if done:
            return
        time.sleep(.2)
    raise ValueError("native job did not reach the requested state; inspect it on the host")


if __name__ == "__main__":
    try:
        action = sys.argv[1] if len(sys.argv)>1 else "status"
        if (action in ("plan","export","install","uninstall","apply","doctor") or
                (MARKER.is_file() and MARKER.read_text().strip().endswith(":v2"))):
            sys.path.insert(0,str(Path(__file__).resolve().parent))
            from service_deploy import cli
            from service_host import DeploymentError
            try:
                sys.exit(cli(MANAGER,sys.argv[1:]))
            except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError) as exc:
                print("Services:",str(exc) if type(exc) in (ValueError, DeploymentError) else type(exc).__name__,file=sys.stderr)
                sys.exit(1)
        sys.exit(main(*sys.argv[1:]))
    except (OSError, TypeError, ValueError, subprocess.SubprocessError) as exc:
        print("Native services:", str(exc) if type(exc) is ValueError else type(exc).__name__, file=sys.stderr)
        sys.exit(1)
