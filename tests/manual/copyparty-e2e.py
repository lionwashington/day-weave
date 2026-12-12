"""Live, opt-in Linux integration. No account, bot or API credentials required."""
import contextlib
import json
import os
from pathlib import Path
import socket
import shlex
import subprocess as sp
import sys
import tempfile
import time

SRC = Path(__file__).resolve().parents[2]
HELPER = SRC / 'shared/ops/copyparty-inbox.py'
TOOLS = Path(sys.argv[1]).resolve()
os.umask(0o077)


def wait(fn, seconds=15):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if fn():
            return
        time.sleep(.1)
    raise AssertionError("deadline expired")


@contextlib.contextmanager
def setup(boot=False, **limits):
    with tempfile.TemporaryDirectory(prefix='inbox-suite-',dir=TOOLS.parent) as tmp:
        root = Path(tmp)
        vault = root / 'state/copyparty-inbox/private'
        mount = vault / 'mount'
        (root / 'lib').mkdir()
        (root / 'lib/copyparty').symlink_to(TOOLS)
        (root / 'shared').symlink_to(SRC / 'shared')
        (root / 'config').mkdir()
        env = dict(PATH=os.environ['PATH'], HOME=tmp, KA_HOME=tmp, LANG='C.UTF-8')
        for platform in ("TELEGRAM", "LARK"):
            key = f"KA_TEST_{platform}_BUNDLE"
            if key in os.environ:
                env[key] = str(Path(os.environ[key]).resolve(strict=True))
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            port = s.getsockname()[1]
        cfg = json.loads((SRC / 'config/copyparty-inbox.example.json').read_text())
        cfg.update(port=port, **limits)
        (root / 'config/copyparty-inbox.json').write_text(json.dumps(cfg))
        command = [sys.executable, '-I', HELPER]
        sp.run(command + ['init'], env=env, check=True)
        assert (vault / 'accounts.conf').stat().st_mode & 0o777 == 0o600
        processes = []

        def start(*args):
            argv, child_env = command + list(args), env
            if args[0] == 'pane':
                # Exercise the real pane dispatcher; substitute only the final model executable.
                runtime, name = args[1:3]
                ops = SRC/'workshop/ops'
                rt = root/'workshop/ops/runtimes'
                entry = rt/runtime/'bin'
                entry.mkdir(parents=True)
                if not (rt/'dispatch.sh').exists():
                    (rt/'dispatch.sh').symlink_to(ops/'runtimes/dispatch.sh')
                (rt/runtime/'launch.sh').symlink_to(ops/'runtimes'/runtime/'launch.sh')
                (entry/'start-pane.sh').symlink_to(sys.executable)
                argv = ['bash', ops/'start-pane.sh', runtime, *args[3:]]
                child_env = dict(env, KA_CHANNEL=name)
            p = sp.Popen(argv, env=child_env, stdin=sp.PIPE,
                         stdout=sp.DEVNULL, stderr=sp.DEVNULL)
            processes.append(p)
            return p

        def listening():
            try:
                with socket.create_connection(('127.0.0.1', port), timeout=.2):
                    return True
            except OSError:
                return False

        try:
            if boot:
                try:
                    yield root, vault, start, env, command, None, None
                finally:
                    sp.run(command + ['shutdown'], env=env, check=True, timeout=25)
                return
            server = start('serve')
            wait(listening)
            drive = start('mount')
            wait(mount.is_mount)
            yield root, vault, start, env, command, server, drive
        finally:
            for p in reversed(processes):
                if p.poll() is None:
                    p.terminate()
                    try:
                        p.wait(timeout=5)
                    except sp.TimeoutExpired:
                        p.kill()
                        p.wait()
            if mount.is_mount():
                sp.run(['fusermount3','-u',mount], check=True)
            assert not mount.is_mount()


# A production-style profile wrapper cannot create a second user namespace
# on some hosts. Use a synthetic native tree and never open a real account.
with setup() as (root, vault, start, env, cmd, server, drive):
    entry = Path('workshop/ops/runtimes/antigravity/bin')
    (root/entry).mkdir(parents=True)
    (root/entry/'start-pane.sh').symlink_to(sys.executable)
    (root/entry/'profile-peer.sh').symlink_to(SRC/entry/'profile-peer.sh')
    default = root/'config/antigravity-launch/.default'
    own = default.parent/'demo'
    rel = Path('profile/.gemini/antigravity-cli/settings.json')
    for base in (own, default):
        (base/rel).parent.mkdir(parents=True)
    (default/rel).write_text('original')
    acp = os.environ.get('KA_TEST_ACP_BIN', '/usr/bin/true')
    (default/'peer').symlink_to(Path(acp).resolve(strict=True))
    (own/'settings.json').write_text('pinned')
    (own/rel).symlink_to(own/'settings.json')
    peer = own/'peer'
    peer.write_bytes((SRC/entry/'profile-peer.sh').read_bytes())
    peer.chmod(0o700)
    isolated = dict(env, KA_AGY_PROFILE=str(own/'profile'), KA_AGY_BIN=str(peer))
    invoke = cmd+['run','demo',root/entry/'start-pane.sh','-c']
    sp.run(invoke+["""
import os, pathlib, subprocess
own = pathlib.Path(os.environ['KA_AGY_PROFILE']).parent
default = own.parent/'.default'
view = own/'profile/.gemini'
assert view.samefile(default/'profile/.gemini')
settings = view/'antigravity-cli/settings.json'
assert settings.read_text() == 'pinned' and (default/'profile/.gemini/antigravity-cli/settings.json').read_text() == 'original'
assert os.statvfs(settings).f_flag & os.ST_RDONLY
assert os.statvfs(pathlib.Path(os.environ['KA_HOME'])/'state/copyparty-inbox/view').f_flag & os.ST_RDONLY
assert os.environ['KA_AGY_BIN'] == str(default/'peer')
subprocess.run([os.environ['KA_AGY_BIN'],'acp','--help'], env=dict(os.environ,GEMINI_HOME=str(view)), check=True, capture_output=True, timeout=8)
"""], env=isolated, check=True, timeout=12)
    wrong = dict(isolated, KA_AGY_PROFILE=str(default/'profile'))
    assert sp.run(invoke+['pass'], env=wrong, capture_output=True, timeout=12).returncode != 0
    version = own.with_name('.version-a')
    own.rename(version)
    own.symlink_to(version)
    sp.run(invoke+["import os;assert os.environ['KA_AGY_BIN'].endswith('/.default/peer')"], env=isolated, check=True, timeout=12)
    external = root/'outside'
    version.rename(external)
    own.unlink()
    own.symlink_to(external)
    assert sp.run(invoke+['pass'], env=isolated, capture_output=True, timeout=12).returncode != 0
    own.unlink()
    external.rename(own)
    peer.write_text('#!/bin/sh\nexit 9\n')
    sp.run(invoke+["import os;assert os.environ['KA_AGY_BIN'].endswith('/demo/peer')"], env=isolated, check=True, timeout=12)
    print('ACP shared profile, pinned settings, custom launcher and inbox OK')

# Cold boot through the normal CLI, no real bot or system services involved.
with setup(boot=True) as (root, vault, start, env, cmd, _, _):
    daemon = root/'channels/telegram-daemon/start.sh'
    daemon.parent.mkdir(parents=True)
    daemon.write_text('#!/bin/sh\nexit 0\n')
    daemon.chmod(0o700)
    run = ['bash', SRC/'channels/ops/daemon.sh', 'start']
    def status():
        return sp.check_output(cmd + ['status'], env=env, timeout=5)
    for attempt in range(2):
        sp.run(run, env=env, check=True, timeout=30)
        if not attempt:
            ids = status()
        else:
            assert status() == ids
    sp.run(cmd + ['shutdown'], env=env, check=True, timeout=25)
    assert not (vault/'mount').is_mount()
    sp.run(run, env=env, check=True, timeout=30)
    assert status() != ids
    print('Cold boot, idempotent start and recovery OK')

# With bwrap the pane's group leader is not the bash running start-pane.sh.
# Exercise the real Codex lock and stop code, not just the mount probe. Pause
# at synthetic hook discovery before a model or Channel could be contacted.
with setup() as (root, vault, start, env, cmd, server, drive):
    ops = SRC / 'workshop/ops'
    rt = root / 'workshop/ops/runtimes'
    codex = rt / 'codex'
    (codex / 'bin').mkdir(parents=True)
    (rt / 'dispatch.sh').symlink_to(ops / 'runtimes/dispatch.sh')
    for file in ('launch.sh', 'bin/start-pane.sh'):
        (codex / file).symlink_to(ops / 'runtimes/codex' / file)
    stub = root / 'codex'
    stub.write_text('#!/bin/sh\ntest "$1" = --version || exit 1\necho codex-cli 1.2.3\n')
    stub.chmod(0o700)
    (codex / 'hook-trust-overrides.mjs').write_text(
        "import fs from 'node:fs'; fs.writeFileSync(process.env.READY,'ok'); setInterval(()=>{},1000)")
    with socket.socket() as reserved:
        reserved.bind(('127.0.0.1', 0))
        port = str(reserved.getsockname()[1])
        lock = root / 'state/codex-app-servers/probe.instance.lock/pid'
        sibling = start('run', 'sibling', 'sleep', '60')
        for iteration in range(2):
            ready = root / f'boot-{iteration}'
            isolated = dict(env, KA_CHANNEL='probe', KA_CHANNEL_PORT=port, READY=str(ready),
                            PATH=f"{root}:{env['PATH']}")
            mux = ['tmux', '-f', '/dev/null', '-S', str(root / f'mux-{iteration}')]
            launch = 'KA_CHANNEL=probe ' + shlex.join([str(ops/'start-pane.sh'), 'codex', 'probe', str(root)])
            def stopped():
                return sp.run(mux + ['has-session', '-t', 'probe'], env=isolated,
                              capture_output=True).returncode != 0
            leader = sp.check_output(mux + ['new-session', '-d', '-s', 'probe', '-P', '-F',
                                           '#{pane_pid}', '-c', str(root), launch], env=isolated)
            try:
                wait(lambda: ready.exists() or stopped())
                assert ready.exists() and lock.exists(), 'Codex did not acquire a lock'
                assert int(lock.read_text()) == int(leader), 'owner is not the tmux pane leader'
                stop = [sys.executable, ops/'runtimes/codex/stop-runtime.py', root, 'probe']
                rejected = sp.run(stop + ['sibling', port], env=env, capture_output=True, timeout=12)
                assert rejected.returncode != 0 and not stopped() and sibling.poll() is None
                sp.run(stop + ['probe', port], env=env, check=True, timeout=12)
                wait(stopped)
                assert not lock.parent.exists() and sibling.poll() is None
            finally:
                sp.run(mux + ['kill-server'], env=isolated, capture_output=True)
        print('Workshop Codex lock, verified stop, relaunch and sibling survival OK')


# Keep a pane alive *before* delivery. Verify within its actual namespace.
READ = """
import sys,pathlib,os,errno,subprocess
root=pathlib.Path(os.environ['KA_HOME'])/'state/copyparty-inbox'
assert not (root/'private/accounts.conf').exists()
view=root/'view'
assert not list(view.iterdir())
(root/('ready-'+sys.argv[1])).touch()
sys.stdin.readline()
paths=list(view.glob('*demo.pdf'))
assert len(paths)==1
p=paths[0]
assert subprocess.check_output(['rclone','--config','/dev/null','cat',p])==b'%PDF-1.4\\n\\x00synthetic\\n%%EOF'
try: os.open(p,os.O_WRONLY)
except OSError as e: assert e.errno==errno.EROFS
else: raise AssertionError('writable')
assert len(list(view.iterdir()))==int(sys.argv[2])
"""

with setup() as (root, vault, start, env, cmd, server, drive):
    readers = []
    for name, count in [('alpha',6), ('beta',1)]:
        p = start('pane', 'codex' if name == 'alpha' else 'antigravity', name, '-c', READ, name, str(count))
        readers.append(p)
        wait(lambda: (vault.parent / ('ready-'+name)).exists() or p.poll() is not None)
        assert p.poll() is None, 'namespace unavailable'
    sp.run(['node','--experimental-strip-types',SRC/'tests/manual/copyparty-channels.ts'],
           env=env, cwd=SRC, timeout=100, check=True)
    for p in readers:
        p.communicate(b'check\n', timeout=10)
        assert p.returncode == 0, 'read-only scope failed'
    print('dynamic mount, isolation, terminal read and write denial OK')


with setup(max_file_mib=1, max_volume_mib=2, max_files=3, lifetime_seconds=16) as (root, vault, start, env, cmd, server, drive):
    p = start('run','alpha','sleep','100')
    scope = vault/'mount/alpha'
    wait(scope.is_dir)
    time.sleep(.4)
    folder = vault/'spool/in-test'
    folder.mkdir()
    data = os.urandom(1024*1024)

    def publish(name, payload, success):
        source = folder/name
        source.write_bytes(payload)
        result = sp.run(cmd + ['put','alpha'],input=json.dumps([str(source)]).encode(),
                        env=env, capture_output=True, timeout=55)
        assert (result.returncode == 0) == success, name
        if success:
            assert (scope/name).read_bytes() == payload

    publish('a.bin',data,True)
    publish('b.bin',data,True)
    assert os.path.samefile(vault/'data/alpha/a.bin',vault/'data/alpha/b.bin')
    publish('big.bin',data+b'!',False)
    publish('more.bin',os.urandom(len(data)),False)
    assert not (scope/'more.bin').exists()
    wait(lambda:not list(scope.glob('*.bin')),25)
    publish('again.bin',data,True)
    drive.terminate()
    drive.wait(timeout=5)
    publish('offline.bin',data,False)
    assert not (vault/'data/alpha/offline.bin').exists()
    sp.run(cmd+['run','beta',sys.executable,'-c',
                "import os;assert not os.listdir(os.environ['KA_HOME']+'/state/copyparty-inbox/view')"],
           env=env, check=True, timeout=10)
    fresh = start('mount')
    wait((vault/'mount').is_mount)
    publish('stale.bin',data,False)
    p.terminate()
    p.wait(timeout=5)
    next_reader = start('run','alpha','sleep','60')
    time.sleep(1)
    assert next_reader.poll() is None
    publish('restored.bin',data,True)
    print('capacity, expiration, refill, text-only, stale mount & recovery OK')
