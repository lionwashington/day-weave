"""Systemd Accept=yes endpoint: fixed target UID, no broker or shell access."""
import os
from pathlib import Path
import socket
import sys

sys.path.insert(0,str(Path(__file__).resolve().parent))
from service_agent_host import INSTANCE, peer_uid
from service_plan import Plan
from service_release import address, worker


def main(instance, operator):
    match = INSTANCE.fullmatch(instance)
    if not match or not os.getuid() or int(match[1]) != os.getuid() or os.getppid() != 1:
        raise ValueError()
    os.umask(0o077)
    with socket.socket(fileno=0) as conn:
        if (conn.family != socket.AF_UNIX or conn.getsockname() != str(address(instance))
                or peer_uid(conn) != int(operator)):
            raise ValueError()
        conn.settimeout(1100)
        with conn.makefile("rwb") as stream:
            worker(stream, instance, Plan("systemd"))


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except Exception:
        sys.exit(1)
