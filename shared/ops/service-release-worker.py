"""One connection under the target UID. No broker privileges or shell."""
import os
from pathlib import Path
import re
import select
import signal
import socket
import sys

sys.path.insert(0,str(Path(__file__).resolve().parent))
from service_agent_host import INSTANCE, peer_uid
from service_plan import Plan
from service_release import activation_key, address, worker


def launch_listener(instance):
    """Retrieve exactly one listener from launchd, never bind a fallback."""
    import ctypes as c
    lib = c.CDLL("/usr/lib/libSystem.B.dylib")
    fds = c.POINTER(c.c_int)()
    count = c.c_size_t()
    activate = lib.launch_activate_socket
    activate.argtypes = [c.c_char_p, c.POINTER(c.POINTER(c.c_int)), c.POINTER(c.c_size_t)]
    activate.restype = c.c_int
    if activate(activation_key(instance).encode("ascii"), c.byref(fds), c.byref(count)) != 0 or not fds:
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


def launch_address(name, instance):
    # launchd can bind at its own temporary name and publish the socket
    # at SockPathName. The kernel then reports the original name on both
    # listener and accepted stream. Pin the activation key to this instance.
    return name == str(address(instance, "launchd")) or (
        sys.platform == "darwin" and isinstance(name, str) and
        re.fullmatch(r"/(?:private/)?var/run/com[.]apple[.]launchd[.][a-zA-Z0-9]+/"
                     + re.escape(activation_key(instance)), name) is not None)


def connection(instance, backend):
    if backend == "systemd":
        return socket.socket(fileno=0)
    with launch_listener(instance) as listener:
        if (listener.family != socket.AF_UNIX or listener.type != socket.SOCK_STREAM
                or not launch_address(listener.getsockname(), instance)):
            raise ValueError()
        # Darwin exposes SO_ACCEPTCONN but AF_UNIX can return ENOPROTOOPT.
        # Only accept() proves that this exact descriptor is a listener. Never
        # use the supplied descriptor itself as the client or bind a fallback.
        try:
            if not select.select([listener], [], [], 10)[0]:
                raise ValueError("release listener not ready")
            conn, _ = listener.accept()
            try:
                if conn.getsockname() != listener.getsockname():
                    raise ValueError("release endpoint changed")
                return conn
            except Exception:
                conn.close()
                raise
        except OSError as exc:
            raise ValueError("invalid release listener") from exc


def serve(instance, operator, backend):
    match = INSTANCE.fullmatch(instance)
    if not match or not os.getuid() or int(match[1]) != os.getuid() or os.getppid() != 1:
        raise ValueError()
    with connection(instance, backend) as conn:
        if (conn.family != socket.AF_UNIX or conn.type != socket.SOCK_STREAM
                or (backend == "systemd" and conn.getsockname() != str(address(instance, backend)))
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
