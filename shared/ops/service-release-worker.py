"""One connection under the target UID. No broker privileges or shell."""
import os
from pathlib import Path
import select
import signal
import socket
import sys

sys.path.insert(0,str(Path(__file__).resolve().parent))
from service_agent_host import INSTANCE, peer_uid
from service_plan import Plan
from service_release import address, worker


def launch_listener():
    """Retrieve exactly one listener from launchd, never bind a fallback."""
    import ctypes as c
    lib = c.CDLL("/usr/lib/libSystem.B.dylib")
    fds = c.POINTER(c.c_int)()
    count = c.c_size_t()
    activate = lib.launch_activate_socket
    activate.argtypes = [c.c_char_p, c.POINTER(c.POINTER(c.c_int)), c.POINTER(c.c_size_t)]
    activate.restype = c.c_int
    if activate(b"Release", c.byref(fds), c.byref(count)) != 0 or not fds:
        raise ValueError()
    try:
        if count.value != 1:
            for i in range(count.value):
                os.close(fds[i])
            raise ValueError()
        return socket.socket(fileno=fds[0])
    finally:
        lib.free.argtypes = [c.c_void_p]
        lib.free.restype = None
        lib.free(fds)


def connection(instance, backend):
    if backend == "systemd":
        return socket.socket(fileno=0)
    with launch_listener() as listener:
        if (listener.family != socket.AF_UNIX or listener.type != socket.SOCK_STREAM
                or not listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN)
                or listener.getsockname() != str(address(instance, backend))
                or not select.select([listener], [], [], 10)[0]):
            raise ValueError()
        return listener.accept()[0]


def serve(instance, operator, backend):
    match = INSTANCE.fullmatch(instance)
    if not match or not os.getuid() or int(match[1]) != os.getuid() or os.getppid() != 1:
        raise ValueError()
    with connection(instance, backend) as conn:
        if (conn.family != socket.AF_UNIX or conn.type != socket.SOCK_STREAM
                or conn.getsockname() != str(address(instance, backend))
                or peer_uid(conn) != int(operator)):
            raise ValueError()
        conn.settimeout(1100)
        with conn.makefile("rwb") as stream:
            worker(stream, instance, Plan(backend))


if __name__ == "__main__":
    try:
        os.umask(0o077)
        backend = {"linux":"systemd", "darwin":"launchd"}[sys.platform]
        if backend == "launchd":
            signal.alarm(1800)
        serve(*sys.argv[1:], backend=backend)
    except Exception:
        sys.exit(1)
