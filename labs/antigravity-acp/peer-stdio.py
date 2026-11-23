"""Test-only ACP stdin/stdout bridge into a separately authenticated provider namespace."""
import os, socket, sys, threading
s=socket.socket(socket.AF_UNIX);s.connect('/peer/agy.sock')
def upload():
    try:
        while b:=os.read(0,65536):s.sendall(b)
    except OSError:pass
    finally:
        try:s.shutdown(socket.SHUT_WR)
        except OSError:pass
threading.Thread(target=upload,daemon=True).start()
try:
    while b:=s.recv(65536):
        sys.stdout.buffer.write(b);sys.stdout.buffer.flush()
except BrokenPipeError:pass
