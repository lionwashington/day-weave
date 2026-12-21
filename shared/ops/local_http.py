"""Private authenticated HTTP over an installation-owned Unix socket."""
import http.client
import io
import os
from pathlib import Path
import re
import socket
import stat
import sys


def require(ok):
    if not ok:
        raise ValueError("local authentication invalid; check ka auth status")


def exists(path):
    try:
        path.lstat()
        return True
    except FileNotFoundError:
        return False


def directory(path, private=True):
    info = path.lstat()
    require(path.is_absolute() and path.resolve() == path and stat.S_ISDIR(info.st_mode)
            and info.st_uid == os.getuid() and
            (stat.S_IMODE(info.st_mode) == 0o700 if private else not info.st_mode & 0o022))


class Local:
    def __init__(self, root=None, config=None, state=None):
        self.root = Path(root or os.environ.get("KA_HOME") or Path.home() / ".knowledge-assistant")
        self.config = Path(config or os.environ.get("KA_CONFIG_DIR") or self.root / "config")
        self.state = Path(state or os.environ.get("KA_STATE_DIR") or self.root / "state")
        self.keys = self.config / "local-auth"
        self.run = self.state / "local-auth"
        self.key = self.keys / "key"

    def enabled(self):
        return exists(self.keys) or exists(self.run)

    def socket(self, role):
        require(role in ("channel", "kb"))
        path = self.run / (role + ".sock")
        require(len(os.fsencode(path)) < 104)
        return str(path)

    def check_endpoints(self):
        for role in ("channel", "kb"):
            self.socket(role)
        # Workshop uses a 16-character generation prefix; ws+unix uses
        # ':' as a delimiter. Mirror local-ws.mjs and the macOS byte limit.
        codex = str(self.run / ("c-" + "0" * 16 + ".sock"))
        require(len(os.fsencode(codex)) < 104 and not re.search(r"[:?#%]", codex))

    def read(self):
        directory(self.config, False)
        directory(self.state, False)
        directory(self.keys)
        directory(self.run)
        with open(self.key, "rb", opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW | os.O_NONBLOCK)) as f:
            info = os.fstat(f.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
                    and stat.S_IMODE(info.st_mode) == 0o600 and info.st_size == 87)
            line = f.read(88)
            require(re.fullmatch(rb"Authorization: Bearer [0-9a-f]{64}\n", line))
            return line[15:-1].decode("ascii")

    def connection(self, role, port, timeout):
        if not self.enabled():
            return http.client.HTTPConnection("127.0.0.1", int(port), timeout=timeout)
        return PrivateHTTP(self, role, timeout)


class PrivateHTTP(http.client.HTTPConnection):
    def __init__(self, local, role, timeout):
        super().__init__("localhost", timeout=timeout)
        self.local, self.role = local, role

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.local.socket(self.role))

    def request(self, method, url, body=None, headers=None, **options):
        require(url.startswith("/api/"))
        headers = dict(headers or {}, Authorization=self.local.read())
        return super().request(method, url, body, headers, **options)


def curl(local, role, args):
    # Internal scripts only. Disable curlrc, redirects and proxy use. Use a
    # file reference instead of passing credentials through argv.
    local.read()
    url = args[-1]
    require(re.fullmatch(r"http://127\.0\.0\.1:\d+/api/[^ \r\n]*", url))
    # Bound the accepted options to the ones our shell callers use. In
    # particular never allow redirects, extra URLs, @files or --config.
    opts = iter(args[:-1])
    for option in opts:
        if option == "-sf":
            continue
        value = next(opts, "")
        require((option == "--max-time" and re.fullmatch(r"\d+(\.\d+)?", value))
                or (option == "-X" and value in ("POST", "DELETE"))
                or (option == "-H" and re.fullmatch(
                    r"content-type: application/json|x-workshop-generation: [a-zA-Z0-9_.:-]+", value, re.I))
                or (option == "-d" and value.startswith("{")))
    os.execvp("curl", ["curl", "--disable", "--noproxy", "*", "--unix-socket", local.socket(role),
                       "-H", "@" + str(local.key), *args[:-1], "http://localhost/api/" + url.split("/api/", 1)[1]])


if __name__ == "__main__":
    try:
        curl(Local(), sys.argv[1], sys.argv[2:])
    except (OSError, ValueError, IndexError):
        sys.exit("local transport unavailable; check ka auth status")

def channel_api(port, path="/api/status", method="GET", data=None, timeout=3, root=None):
    conn = Local(root).connection("channel", port, timeout)
    try:
        conn.request(method, path, body=data, headers={"content-type": "application/json"})
        response = conn.getresponse()
        if not 200 <= response.status < 300:
            response.close()
            raise ValueError("channel refused local request")
        # HTTPConnection.close() closes a keepalive response too. Capture
        # the bounded body before releasing the connection.
        body = response.read(4 * 1024 * 1024 + 1)
        require(len(body) <= 4 * 1024 * 1024)
        return io.BytesIO(body)
    finally:
        conn.close()
