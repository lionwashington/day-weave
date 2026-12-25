"""Unprivileged socket + component activation lab. No login, real units or host control."""
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import plistlib
import runpy
import socket
import subprocess as sp
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
OPS = ROOT / "shared/ops"
sys.path.insert(0, str(OPS))
import service_agent as client
import service_agent_host as broker
from service_deploy import describe, Deployment
from service_host import Manager
from service_plan import Plan, digest


class Agent(unittest.TestCase):
    def setUp(self):
        stack = self.stack = ExitStack()
        self.addCleanup(stack.close)
        tmp = stack.enter_context(tempfile.TemporaryDirectory())
        self.root = root = Path(tmp).resolve()
        for part in ("shared", "cron"):
            (root / part).symlink_to(ROOT / part)
        (root / "config").mkdir()
        (root / "config/config.yaml").write_text("channel_kind: telegram\n")
        (root / "config/cron.yaml").write_text("version: 1\njobs: []\n")
        self.folder = root / "channels/telegram-daemon"
        self.folder.mkdir(parents=True)
        self.folder.joinpath("daemon.sh").touch()
        stack.enter_context(patch.dict(os.environ, dict(PATH=os.environ["PATH"], KA_HOME=str(root)), clear=True))
        self.p = p = Plan("systemd")
        self.d = Deployment(p, Manager(p))
        self.d.m.directory = root / "units"
        self.d.m.directory.mkdir()
        self.id = p.prefix.split("weave.")[1].rstrip(".")
        self.pid = 120
        self.ops = []
        self.uid = os.getuid()
        self.pin = "f" * 64
        self.policy = broker.Policy("systemd", self.id, str(self.uid), ["channel=" + self.pin])
        self.native = stack.enter_context(patch.object(broker, "native", side_effect=AssertionError("no host calls")))

    def publish(self, label):
        command = [sys.executable, "-IB", OPS / "component-release.py"]
        stage = Path(sp.check_output(command + ["begin", self.folder], text=True).strip())
        kb = label.startswith("kb-")
        entry = "dist/daemon.mjs" if kb else "daemon.mjs"
        if kb:
            (stage / "dist").mkdir()
        (stage / entry).write_text("export default " + repr(label))
        sp.run(command + ["publish", self.folder, stage], check=True, capture_output=True)
        folder = (self.folder / "current").resolve()
        receipt = self.root / "state/production-source.json"
        receipt.parent.mkdir(exist_ok=True)
        older = json.loads(receipt.read_text())["installs"] if receipt.exists() else []
        key = str((self.folder / "current" / entry).relative_to(self.root))
        record = dict(scope="kb-mcp" if kb else self.p.kind+"-daemon", sha=hashlib.sha256(label.encode()).hexdigest(),
                      checksums={key:digest(folder / entry)})
        client.atomic(receipt, json.dumps(dict(version=1, installs=[record, *older])))
        return folder

    def wire(self, action, role="channel", pid=0):
        left, right = socket.socketpair()
        with left, right:
            thread = threading.Thread(target=self.policy.handle, args=(right,))
            thread.start()
            left.sendall(f"v1 {action} {role} {pid}".encode("ascii"))
            left.shutdown(socket.SHUT_WR)
            response = left.recv(128)
            thread.join(3)
        return response

    def lab(self, backend="systemd"):
        if backend != self.p.backend:
            self.use_backend(backend)
            self.policy = broker.Policy(backend, self.id, str(self.uid), ["channel=" + self.pin])
        self.before = self.publish("old")
        self.initial = describe(self.p)
        self.d.publish(self.initial)
        self.new = self.publish("new")
        self.policy.pins["channel"] = next(iter(self.initial["channel"]["files"].values()))
        def identify(role,action="status"):
            if role != "channel":
                raise ValueError("not enrolled")
            name = self.p.unit(role) if self.policy.linux else "system/" + self.p.label(role)
            return name, None, self.pid
        self.stack.enter_context(patch.object(self.policy, "identity", side_effect=identify))
        def native(*cmd):
            self.ops.append(cmd)
            if self.policy.linux:
                self.assertEqual(cmd, ("/usr/bin/systemctl", "--system", "--no-ask-password", "restart", self.p.unit("channel")))
            else:
                self.assertEqual(cmd, ("/bin/launchctl", "kickstart", "-k", "system/" + self.p.label("channel")))
            self.pid += 1
            return ""
        self.native.side_effect = native
        def rpc(backend, instance, action, role, pid=0):
            self.assertEqual(backend, self.p.backend)
            self.assertEqual(instance, self.id)
            result = self.wire(action, role, pid)
            if action == "status":
                ok, actual, pin = result.decode().split(" ")
                self.assertEqual(ok,"ok")
                return int(actual), pin
            self.assertEqual(result, b"accepted")
        self.stack.enter_context(patch.object(client, "exchange", side_effect=rpc))
        self.stack.enter_context(patch.object(client, "roster", return_value={"sample"}))
        self.stack.enter_context(patch.object(client, "status", return_value="ready"))

    def apply(self, execute=True):
        with ExitStack() as stack:
            return client.operate(self.p.backend, "apply", "channel", None, execute, stack)

    def test_release(self):
        self.lab()
        self.assertTrue(self.apply(False)["changed"])
        self.assertEqual(self.ops, [])
        self.assertTrue(self.apply()["ready"])
        self.assertFalse(self.apply()["changed"])
        self.assertEqual(len(self.ops),1)
        self.assertFalse(self.d.journal.exists())
        self.assertEqual(self.d.current(), describe(self.p))

    def test_slow_channel_reservation_and_identity_do_not_restart(self):
        self.lab()
        with patch.object(broker,"time") as clock, patch.object(client,"lookup",return_value=self.pid):
            clock.monotonic.side_effect=[0,9]
            with self.assertRaisesRegex(ValueError,"expired"):
                self.apply()
        self.assertFalse(self.d.journal.exists())
        with patch.object(broker,"time") as clock:
            clock.monotonic.side_effect=[0,9]
            with self.assertRaisesRegex(ValueError,"expired"):
                self.policy.dispatch(self.uid,b"v1 restart channel 120")
        self.assertFalse(self.ops)

    def test_rollback(self):
        self.lab()
        with patch.object(client, "wait_for", side_effect=[None, 122]):
            with self.assertRaisesRegex(ValueError, "restored"):
                self.apply()
        self.assertEqual(self.d.current(), self.initial)
        self.assertEqual((self.folder / "current").resolve(), self.before)
        self.assertEqual(len(self.ops), 2)
        history = json.loads((self.root / "state/production-source.json").read_text())
        self.assertEqual(len(history["installs"]), 1)

    def test_uncertain(self):
        self.lab()
        with patch.object(client, "wait_for", side_effect=TimeoutError()):
            with self.assertRaises(TimeoutError):
                self.apply()
        self.assertTrue(self.d.journal.exists())
        with self.assertRaisesRegex(ValueError,"unfinished"):
            self.apply()
        self.assertEqual(len(self.ops),1)


    def test_bad_requests(self):
        for packet in [b"v1 restart channel 120 extra", b"v1 restart ../../other 120",
                       b"v1 apply channel 120", b"v1 restart kb 120",
                       b"v1 restart channel 120\n", b"v1 stop workshop 0"]:
            with self.assertRaises(ValueError):
                self.policy.dispatch(self.uid, packet)
        with self.assertRaises(ValueError):
            self.policy.dispatch(self.uid+1,b"v1 stop channel 120")
        with patch.object(self.policy, "identity", return_value=("fixed",None,9)):
            self.assertEqual(self.wire("restart",pid=10), b"error")
        self.native.assert_not_called()

    def test_linux_pin_and_override(self):
        label = self.p.unit("channel")
        file = self.policy.dir / label
        blob = b"unit"
        self.policy.pins["channel"] = hashlib.sha256(blob).hexdigest()
        fields = dict(Id=label, User=self.p.user, LoadState="loaded", FragmentPath=str(file),
                      DropInPaths="", NeedDaemonReload="no", MainPID="120", ActiveState="active")
        with patch.object(broker, "trusted",return_value=blob):
            calls = []
            def show(*cmd):
                if "show" in cmd:
                    return "\n".join(k+"="+v for k,v in fields.items())
                calls.append(cmd)
            self.native.side_effect = show
            self.assertEqual(self.wire("restart", pid=120), b"accepted")
            self.assertEqual(len(calls), 1)
            for key, value in (("User","root"),("FragmentPath","other"),("DropInPaths","override"),
                               ("NeedDaemonReload","yes"),("Id","other")):
                with patch.dict(fields,{key:value}):
                    self.assertEqual(self.wire("stop",pid=120),b"error")
            self.policy.pins["channel"] = "0"*64
            self.assertEqual(self.wire("stop",pid=120),b"error")
            self.assertEqual(len(calls),1)

    def test_no_control_on_drift_busy_or_corruption(self):
        self.lab()
        with patch.object(client,"roster",side_effect=ValueError("busy")):
            with self.assertRaisesRegex(ValueError, "busy"):
                self.apply()
        config = self.root / "config/config.yaml"
        config.write_text("channel_kind: telegram\nchannels:\n  telegram: {port: 8765}\n")
        with self.assertRaises(ValueError):
            self.apply()
        config.write_text("channel_kind: telegram\n")
        (self.new / "daemon.mjs").write_text("changed")
        with self.assertRaises(ValueError):
            self.apply()
        self.assertFalse(self.ops)
        self.assertFalse(self.d.journal.exists())

    def test_profiles(self):
        for backend in ("systemd","launchd"):
            p = Plan(backend)
            out = self.root / backend
            info = client.export(p, describe(p), out, "channel")
            job = out / info["definition"]
            script = out / Path(info["executable"]).name
            self.assertEqual(digest(script), info["sha256"])
            self.assertNotIn(str(self.root), job.read_text())
            if backend == "launchd":
                data = plistlib.loads(job.read_bytes())
                self.assertEqual(data["ProgramArguments"][:2], ["/usr/bin/python3","-ISB"])
                self.assertEqual(data["UserName"], "root")
            elif sys.platform == "linux":
                sp.run(["systemd-analyze","verify",job],check=True,capture_output=True,timeout=20)
            self.assertRaises(ValueError,client.export,p,describe(p),out,"channel","0")

    def test_manual_unit_refusal(self):
        path = self.root / "unit"
        path.write_text("synthetic")
        with self.assertRaises(ValueError):
            broker.trusted(path)
        link = self.root / "alias"
        link.symlink_to(path)
        with self.assertRaises(ValueError):
            broker.trusted(link)

    def test_real_socket_local_credential_and_scope(self):
        name = self.root / "control.sock"
        with socket.socket(socket.AF_UNIX) as server:
            server.bind(str(name))
            os.chmod(name, 0o600)
            server.listen(1)
            server.settimeout(5)
            def handler():
                conn, _ = server.accept()
                with conn:
                    self.policy.handle(conn)
            with (patch.object(client, "endpoint",return_value=name),
                  patch.object(client,"host_uid",return_value=self.uid),
                  patch.object(self.policy,"identity",return_value=("unit",None,self.pid))):
                thread = threading.Thread(target=handler)
                thread.start()
                self.assertEqual(client.exchange("systemd",self.id,"status","channel"),(120,self.pin))
                thread.join(5)
                self.policy.operator += 1
                thread = threading.Thread(target=handler)
                thread.start()
                with self.assertRaises(ValueError):
                    client.exchange("systemd", self.id, "restart", "channel", self.pid)
                thread.join(5)
                os.chmod(name,0o666)
                with self.assertRaises(ValueError):
                    client.exchange("systemd",self.id,"status","channel")
        self.native.assert_not_called()

    def test_launchd_scoped_control(self):
        raw = next(iter(Plan("launchd").files("channel").values())).encode()
        pin = "channel=" + hashlib.sha256(raw).hexdigest()
        self.policy = broker.Policy("launchd", self.id, str(self.uid), [pin])
        label = self.p.label("channel")
        target = "system/" + label
        file = Path("/Library/LaunchDaemons") / (label + ".plist")
        def run(*args):
            if args[:2] == ("/bin/launchctl","print"):
                self.assertEqual(args[2], target)
                return f"path = {file}\npid = 120\n"
            if args[0] == "/bin/ps":
                return str(self.uid)
            self.ops.append(args)
        self.native.side_effect = run
        with patch.object(broker, "trusted",return_value=raw):
            self.assertEqual(self.wire("restart",pid=120), b"accepted")
            self.assertEqual(self.wire("stop",pid=120), b"accepted")
            self.assertEqual(self.ops,[("/bin/launchctl","kickstart","-k",target),
                                       ("/bin/launchctl","bootout",target)])
            self.native.side_effect = [sp.CalledProcessError(113, "print"), ""]
            self.assertEqual(self.wire("start"), b"accepted")
            self.native.assert_called_with("/bin/launchctl","bootstrap","system",str(file))
            self.native.side_effect = sp.CalledProcessError(1, "print")
            self.assertEqual(self.wire("start"), b"error")
            between = f"\tpath = {file}\n\tstate = spawn scheduled\n\t\tpid = 9999\n"
            self.native.side_effect = [between, ""]
            self.assertEqual(self.wire("start"), b"accepted")
            self.native.assert_called_with("/bin/launchctl","kickstart",target)

    def test_installed_cli(self):
        # Build output is deployed by copy. An empty synthetic catalog is
        # sufficient to exercise both dispatch layers, with no native calls.
        os.environ["HOME"] = str(self.root)
        self.use_backend("launchd" if sys.platform == "darwin" else "systemd")
        self.d.publish(describe(self.p))
        def cli(*args):
            return sp.run([ROOT / "shared/bin/ka","services","agent",*args],
                          capture_output=True,text=True, timeout=20)
        folder = self.root / "manual"
        result = cli("export",str(folder),"channel")
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(json.loads(result.stdout)["mode"],"export")
        self.assertFalse((self.root / "state/service-deployment/pending.json").exists())
        for args in [("restart","--execute","channel"),("apply","channel","--execute","--when-idle"),
                     ("status","channel","--execute"),("stop","--execute"),("restart","channel","--execute","--execute")]:
            self.assertNotEqual(cli(*args).returncode,0)

    def test_waiter_defers_and_only_uses_approved_candidate(self):
        import runpy
        worker = runpy.run_path(str(OPS / "service-agent-worker.py"))["work"]
        # The waiter chooses its native manager; give it a matching receipt.
        self.lab({"darwin": "launchd", "linux": "systemd"}[sys.platform])
        with patch.object(client, "queue_activation") as fake:
            # Exercise scheduling separately from activation; never launch a
            # background process in a synthetic host.
            preview = self.apply(False)
            fake.assert_not_called()
        folder = self.d.directory
        result = folder / "agent-channel.json"
        def queue():
            client.atomic(result,json.dumps(dict(preview,mode="queued")))
        with (patch("time.sleep"), (folder / "agent-channel.lock").open("a") as lock):
            queue()
            with patch.dict(worker.__globals__,lookup=lambda *a:self.pid,roster=lambda *a:set(),
                            operate=client.operate):
                worker(preview["candidate"], lock.fileno())
            self.assertEqual(json.loads(result.read_text())["mode"],"activated")
            self.assertEqual(len(self.ops),1)
            queue()
            with patch.dict(worker.__globals__,lookup=lambda *a:999):
                with self.assertRaises(ValueError):
                    worker(preview["candidate"], lock.fileno())
            self.assertEqual(json.loads(result.read_text())["mode"],"failed")
            self.assertEqual(len(self.ops),1)

    def test_bad_account_and_unknown_instance(self):
        for key in ["0","-2","9999999999","root","1/2"]:
            with self.assertRaises(ValueError):
                broker.Policy("systemd",self.id,key,["channel="+self.pin])
        for label in ["bad", "u0.000000000000","u108.000000000000.kb"]:
            with self.assertRaises(ValueError):
                broker.Policy("systemd",label,str(self.uid),["channel="+self.pin])
        with self.assertRaises(ValueError):
            client.operate("systemd","apply","channel","u2222.000000000000",True,self.stack)
        self.native.assert_not_called()

    def test_kb_release_does_not_touch_channel(self):
        self.folder = self.root / "kb/mcp/kb"
        self.folder.mkdir(parents=True)
        (self.folder / "daemon.sh").touch()
        self.p = Plan("systemd")
        self.d = Deployment(self.p,Manager(self.p))
        self.d.m.directory = self.root / "units"
        previous = self.publish("kb-old")
        initial = describe(self.p)
        self.d.publish(initial)
        self.publish("kb-new")
        receipt = self.root / "state/production-source.json"
        history = json.loads(receipt.read_bytes())
        older = history["installs"][1]["checksums"]
        sha = older.pop("kb/mcp/kb/current/dist/daemon.mjs")
        client.atomic(receipt, json.dumps(history))
        with ExitStack() as stack, self.assertRaisesRegex(ValueError, "missing private KB baseline"):
            client.activation(self.p, initial, "kb", stack)
        client.atomic(self.d.directory / "agent-kb-baseline.json", json.dumps(dict(
            prefix=self.p.prefix, version=initial["kb"]["version"], sha256=sha,
            release=str(previous.relative_to(self.folder)))))
        def call(backend, instance, action, role, pid=0):
            self.assertEqual(role,"kb")
            if action=="status":
                return self.pid, next(iter(initial["kb"]["files"].values()))
            self.assertEqual((action,pid),("restart",120))
            self.pid += 1
        with (patch.object(client,"exchange",side_effect=call), ExitStack() as stack,
              patch.object(client,"status",return_value="ready"),
              patch.object(client,"roster",side_effect=AssertionError("no Channel control"))):
            result=client.operate("systemd","apply","kb",None,True,stack)
        self.assertTrue(result["ready"])
        self.assertEqual(self.d.current()["channel"],initial["channel"])

    def test_operator_can_only_see_native_result(self):
        with (patch.object(client, "exchange", return_value=(15,self.pin)),
              patch.object(client,"status",side_effect=AssertionError("no account data"))):
            result = client.operate("systemd","status","channel","u2222.abcdefabcdef",False,self.stack)
        self.assertEqual(result["health"], "native-only")
        self.assertNotIn("sha", result)

    def test_all_catalog(self):
        self.p.jobs.update({"job.sample": [{"Hour": 6}], "workshop": None,
                            "serve": None, "mount": None, "kb": None, "recover": 60})
        out = self.root / "exported"
        meta = client.export(self.p,describe(self.p),out,"all",str(self.uid+1))
        self.assertEqual(set(meta["roles"]), set(self.p.jobs) |
                         {"timer.probe","timer.recover","timer.job.sample"})
        self.assertEqual(len(meta["extra"]),3)
        self.assertIn("SocketUser="+str(self.uid+1), (out/self.p.label("release.socket")).read_text())
        text = (out/self.p.label("release@.service")).read_text()
        self.assertIn("User="+self.p.user+"\n",text)
        self.assertIn("NoNewPrivileges=yes",text)
        self.assertNotIn(str(self.root),(out/meta["definition"]).read_text())
        if sys.platform=="linux":
            result=sp.run(["systemd-analyze","verify",out/meta["definition"],
                            *(out/key for key in meta["extra"])], capture_output=True, text=True)
            self.assertEqual(result.returncode,0,result.stderr)
        self.assertRaises(ValueError,client.export,self.p,{},out,"all")

    def test_task_timer_pins_and_invocation(self):
        task="job."+"a"*64
        timer="timer."+task
        pins=[k+"="+hashlib.sha256(k.encode()).hexdigest() for k in (task,timer)]
        self.policy=broker.Policy("systemd",self.id,str(self.uid),pins)
        base=self.p.label(task)
        self.stack.enter_context(patch.object(broker,"trusted",side_effect=lambda path:
                                              (timer if path.suffix==".timer" else task).encode()))
        def native(*cmd):
            if "show" in cmd:
                unit=cmd[-1]
                fields=dict(Id=unit,FragmentPath=str(self.policy.dir/unit),LoadState="loaded",
                            NeedDaemonReload="no",DropInPaths="",ActiveState="inactive")
                if unit==base+".timer":
                    fields.update(Unit=base+".service", ActiveState="active")
                else:
                    self.assertEqual(unit,base+".service")
                    fields.update(User=self.p.user,MainPID=str(self.pid),
                                  ActiveState="activating" if self.pid else "inactive")
                return "\n".join(k+"="+v for k,v in fields.items())
            self.ops.append(cmd)
        self.native.side_effect=native
        self.assertEqual(self.wire("stop",timer,1),b"accepted")
        self.assertEqual(self.ops[-1][-2:],("stop",base+".timer"))
        self.assertEqual(self.wire("start",task,0),b"error")
        self.assertEqual(self.wire("restart",task,self.pid),b"error")
        self.assertEqual(self.wire("stop",task,self.pid),b"accepted")
        self.assertEqual(self.ops[-1][-2:],("stop",base+".service"))
        self.pid=0
        self.assertEqual(self.wire("start",task),b"accepted")
        self.assertEqual(self.ops[-1][-3:],("--no-block","start",base+".service"))
        self.assertEqual(self.wire("reset-failed",task),b"accepted")
        self.policy.pins[task]=self.pin
        self.assertEqual(self.wire("stop",timer,1),b"error")
        self.assertEqual(len(self.ops),4)
        for bad in ["agent","job.other","timer.agent","service","job.x.service","timer.timer.probe"]:
            self.assertEqual(self.wire("status",bad),b"error")

    def test_launchd_export_and_legacy_boundaries(self):
        import service_release as rel
        p = Plan("launchd")
        p.jobs.update({"job.demo":[{"Hour":7}], "recover":60, "workshop":None, "kb":None,
                       "serve":None, "mount":None})
        out = self.root / "mac"
        meta = client.export(p, describe(p), out, "all", str(self.uid + 1))
        self.assertEqual(set(meta["roles"]), set(p.jobs) | {"timer.job.demo","timer.probe","timer.recover"})
        self.assertEqual(len(meta["extra"]), 1)
        worker = out / p.label("release.plist")
        self.assertEqual(meta["extra"][worker.name], digest(worker))
        w = plistlib.loads(worker.read_bytes())
        self.assertEqual(w["UserName"],p.user)
        self.assertEqual(w["ProgramArguments"][-2:],[self.id,str(self.uid+1)])
        self.assertEqual(w["Sockets"]["Release-" + self.id],dict(SockPathMode=0o600, SockPathOwner=self.uid+1,
                         SockPathName=str(rel.address(self.id,"launchd")), SockPassive=True,SockType="stream"))
        private = Path("/Library/DayWeave")
        self.assertEqual(Path(meta["executable"]).parent, private)
        self.assertEqual(broker.endpoint("launchd",self.id),private / f"day-weave.{self.id}.sock")
        self.assertEqual(rel.address(self.id,"launchd"),private / f"day-weave.{self.id}.release.sock")
        self.assertTrue(str(rel.address(self.id,"systemd")).startswith("/run/"))
        self.assertNotIn("KeepAlive",w)
        self.assertNotIn("RunAtLoad",w)
        ctl = plistlib.loads((out/meta["definition"]).read_bytes())
        self.assertEqual(ctl["UserName"],"root")
        self.assertNotIn(str(self.root),str(ctl))
        policy = broker.Policy("launchd",*ctl["ProgramArguments"][3:5],ctl["ProgramArguments"][5:])
        self.assertEqual(policy.pins["job.demo"],policy.pins["timer.job.demo"])
        self.assertNotIn("release",policy.pins)
        if sys.platform == "darwin":
            for file in out.glob("*.plist"):
                sp.run(["/usr/bin/plutil","-lint",file],check=True,capture_output=True)
        limited = client.export(p,describe(p),self.root/"limited","channel,kb")
        self.assertEqual(limited["extra"],{})
        self.assertEqual(limited["roles"],["channel","kb"])
        self.assertRaises(ValueError,client.export,p,{},self.root/"uninstalled","all")
        for bad in [["timer.probe="+self.pin],["probe="+self.pin],
                    ["timer.probe="+self.pin,"probe="+"1"*64]]:
            self.assertRaises(ValueError,broker.Policy,"launchd",self.id,str(self.uid),bad)

    def test_launchd_job_and_schedule_e2e(self):
        self.use_backend("launchd")
        task, timer = "probe", "timer.probe"
        record = describe(self.p)
        self.d.publish(record)
        raw = next(iter(self.p.files(task).values())).encode()
        pin = hashlib.sha256(raw).hexdigest()
        self.policy = broker.Policy("launchd",self.id,str(self.uid),[k+"="+pin for k in (task,timer)])
        label = self.p.label(task)
        path = self.policy.dir/(label+".plist")
        self.stack.enter_context(patch.object(broker,"trusted",return_value=raw))
        self.loaded, self.pid = True, 0
        def manager(program, *args):
            if program == "/bin/ps":
                return str(self.uid)
            self.assertEqual(program,"/bin/launchctl")
            if args[0] == "print":
                self.assertEqual(args[1],"system/"+label)
                if not self.loaded:
                    raise sp.CalledProcessError(113,"print")
                return "\tpath = "+str(path)+("\n\tpid = "+str(self.pid) if self.pid else "\n\tstate = not running")
            self.ops.append(args)
            if args[0] == "bootout":
                self.loaded = False
            elif args[0] == "bootstrap":
                self.loaded = True
            elif args[0] == "kickstart":
                self.pid = 300
            elif args[0] == "kill":
                self.pid = 0
        self.native.side_effect = manager
        def rpc(backend,instance,action,role,pid=0):
            self.assertEqual((backend,instance),("launchd",self.id))
            answer = self.wire(action,role,pid)
            if action == "status":
                ok, value, sha = answer.decode().split()
                self.assertEqual(ok,"ok")
                return int(value),sha
            self.assertEqual(answer,b"accepted")
        self.stack.enter_context(patch.object(client,"exchange",side_effect=rpc))
        def request(action,role,execute=True):
            return client.operate("launchd",action,role,None,execute,self.stack)
        self.assertTrue(request("status",timer)["scheduled"])
        self.assertFalse(request("status",task)["running"])
        self.assertEqual(request("start",task,False)["mode"],"preview")
        self.assertEqual(self.ops,[])
        self.assertTrue(request("start",task)["submitted"])
        self.assertTrue(request("status",task)["running"])
        self.assertRaises(ValueError,request,"stop",timer)
        self.assertEqual(self.wire("stop",timer,1),b"error")
        self.assertEqual(self.wire("stop",task,299),b"error")
        self.assertEqual(self.wire("restart",task,300),b"error")
        self.assertFalse(request("stop",task)["running"])
        self.assertTrue(request("status",timer)["scheduled"])
        self.assertFalse(request("stop",timer)["scheduled"])
        self.assertRaises(ValueError,request,"start",task)
        self.assertEqual(self.wire("start",task),b"error")
        self.assertTrue(request("start",timer)["scheduled"])
        self.assertRaises(ValueError,request,"restart",timer)
        self.assertRaises(ValueError,request,"reset-failed",task)
        self.assertEqual(self.ops,[("kickstart","system/"+label),("kill","SIGTERM","system/"+label),
                                   ("bootout","system/"+label),("bootstrap","system",str(path))])

    def test_launchd_catalog_rejects_bad_evidence(self):
        p = Plan("launchd")
        p.jobs["job.demo"] = [{"Minute":42}]
        for role in (*broker.ROLES, "job.demo"):
            p.jobs.setdefault(role,None)
            raw = next(iter(p.files(role).values())).encode()
            pin = role+"="+hashlib.sha256(raw).hexdigest()
            task = role.startswith("job.")
            self.policy = broker.Policy("launchd",self.id,str(self.uid),[pin,"timer."+pin] if task else [pin])
            path = self.policy.dir/(p.label(role)+".plist")
            info = "path = "+str(path)+"\npid = 120\n"
            with patch.object(broker,"trusted",return_value=raw):
                for bad in [info.replace(".plist",".other"),info+"pid = 121\n", "path = "+str(path)+"\nstate = running"]:
                    self.native.side_effect=[bad]
                    self.assertEqual(self.wire("stop",role,120),b"error")
                self.native.side_effect=[info,"0"]
                self.assertEqual(self.wire("stop",role,120),b"error")
                self.native.side_effect=[info,str(self.uid),""]
                self.assertEqual(self.wire("stop",role,120),b"accepted")
            with patch.object(broker,"trusted",return_value=raw+b" "):
                self.assertEqual(self.wire("status",role),b"error")
                if task:
                    self.assertEqual(self.wire("status","timer."+role),b"error")

    def test_all_service_controls(self):
        for role in broker.ROLES:
            self.policy=broker.Policy("systemd",self.id,str(self.uid),[role+"="+self.pin])
            self.native.side_effect=lambda *args:self.ops.append(args)
            with patch.object(self.policy,"identity",return_value=(self.p.unit(role),None,self.pid)):
                self.assertEqual(self.wire("restart",role,self.pid),b"accepted")
                self.assertEqual(self.ops[-1][-2:],("restart",self.p.unit(role)))
                self.assertEqual(self.wire("reset-failed",role,self.pid),b"error")

    def use_backend(self, backend):
        self.p = Plan(backend)
        self.d = Deployment(self.p, Manager(self.p))
        self.d.m.directory = self.root / "units"

    def release_lab(self, role="channel", backend="systemd", kind="telegram"):
        import service_release as rel
        if kind != "telegram":
            (self.root/"config/config.yaml").write_text("channel_kind: "+kind+"\n")
            self.folder=self.root/"channels"/(kind+"-daemon")
            self.folder.mkdir()
            (self.folder/"daemon.sh").touch()
        if role=="kb":
            self.folder=self.root/"kb/mcp/kb"
            self.folder.mkdir(parents=True)
            (self.folder/"daemon.sh").touch()
        self.use_backend(backend)
        self.before=self.publish(role+"-old")
        self.d.publish(describe(self.p))
        self.folder=self.root/"build"
        self.folder.mkdir()
        self.new=self.publish(role+"-new")
        self.folder=self.before.parent.parent
        self.pin=next(iter(describe(self.p)[role]["files"].values()))
        self.stack.enter_context(patch.object(Manager,"pid",side_effect=lambda r:self.pid))
        self.stack.enter_context(patch.object(rel,"roster",return_value={"sample"}))
        self.stack.enter_context(patch.object(rel,"status",return_value="ready"))
        self.stack.enter_context(patch.object(rel,"source",return_value="a"*40))
        self.stack.enter_context(patch.object(rel,"build",side_effect=lambda stream,k,r,sha:
                                              rel.send_tree(stream,self.new,sha)))
        def control(manager,instance,action,r,pid=0):
            self.assertEqual(manager, backend)
            if action == "status":
                self.assertEqual((instance,r),(self.id,role))
                return self.pid,self.pin
            self.assertEqual((instance,r,pid),(self.id,role,self.pid))
            self.ops.append(action)
            self.pid+=1
        self.stack.enter_context(patch.object(rel,"exchange",side_effect=control))
        self.stack.enter_context(patch.object(rel,"lookup",side_effect=lambda *a:self.pid))
        def go(action="upgrade",execute=True):
            left,right=socket.socketpair()
            self.failures=[]
            def worker():
                try:
                    with right, right.makefile("rwb") as peer:
                        rel.worker(peer,self.id,self.p)
                except Exception as err:
                    self.failures.append(err)
            left.settimeout(12)
            right.settimeout(12)
            thread=threading.Thread(target=worker)
            thread.start()
            try:
                with left, left.makefile("rwb") as peer:
                    return rel.controller(peer,self.id,action,role,execute,self.pid,self.pin,backend=backend)
            finally:
                thread.join(14)
                self.assertFalse(thread.is_alive())
        return go

    def test_idle_counts_and_authenticated_restart_fence(self):
        from unittest.mock import Mock
        import service_runtime as rt
        local = Mock()
        conn = local.connection.return_value
        res = conn.getresponse.return_value
        res.status = 200
        body = dict(pid=self.pid, ok=True, inbound_health="healthy", local_transport="ka-local-v1",
                    channel_alive={"sample":True}, runtime_targets=[dict(busy=False)],
                    transfers_in_flight=0, pending_attachment_batches=0, restart_guard=True)
        with patch.object(client,"Local",return_value=local), patch.object(rt,"Local",return_value=local):
            for kind in ("lark", "telegram", "whatsapp"):
                (self.root/"config/config.yaml").write_text("channel_kind: "+kind+"\n")
                p=Plan("systemd")
                base=dict(body,pending_messages=0)
                for key in ("pending_attachment_batches","pending_messages","transfers_in_flight"):
                    for bad in (1,-1,None,False,"0"):
                        res.read.return_value = json.dumps(dict(base, **{key:bad}))
                        self.assertRaises(ValueError, client.roster,p,self.pid,reserve=True)
                self.assertFalse(any(c.args[0]=="POST" for c in conn.request.call_args_list))
            (self.root/"config/config.yaml").write_text("channel_kind: lark\n")
            p=Plan("launchd")
            for issue in ("authentication","permission"):
                res.read.return_value=json.dumps(dict(body,lark_poll_issues=[issue]))
                self.assertEqual(rt.status(p,"channel",self.pid),"lark-"+issue)
            res.read.return_value=json.dumps(body)
            self.assertEqual(client.roster(p,self.pid),{"sample"})
            self.assertEqual(conn.request.call_args.args[0],"GET")
            for bad in [[],dict(body,channel_alive={"sample":"false"}),dict(body,runtime_targets=[None]),
                        dict(body,pid=float(self.pid)),dict(body,ok=1)]:
                res.read.return_value=json.dumps(bad)
                with self.assertRaises(ValueError):
                    client.roster(p,self.pid,reserve=True)
            res.read.side_effect=client.HTTPException("private upstream text")
            with self.assertRaisesRegex(ValueError,"telemetry incomplete"):
                client.roster(p,self.pid,reserve=True)
            self.assertFalse(any(c.args[0]=="POST" for c in conn.request.call_args_list))
            res.read.side_effect=[json.dumps(body),json.dumps(dict(ok=True,pid=self.pid))]
            self.assertEqual(client.roster(p,self.pid,reserve=True),{"sample"})
            self.assertEqual(conn.request.call_args.args[:2],("POST","/api/prepare-restart"))
            res.read.side_effect=[json.dumps(body),json.dumps(dict(ok=False))]
            self.assertRaises(ValueError,client.roster,p,self.pid,reserve=True)
            legacy=dict(body)
            for key in ("restart_guard","transfers_in_flight"):
                del legacy[key]
            res.read.side_effect=[json.dumps(legacy)]
            self.assertEqual(client.roster(p,self.pid,reserve=True),{"sample"})
            self.assertEqual(conn.request.call_args.args[0],"GET")

    def lark_transaction(self, backend):
        import service_release as rel
        go=self.release_lab(backend=backend,kind="lark")
        with patch.object(rel,"status",return_value="lark-authentication"):
            with self.assertRaisesRegex(ValueError,"user poll"):
                go()
        self.assertFalse(self.ops)
        self.assertFalse(self.d.journal.exists())
        retained = set((self.folder/".releases").iterdir())
        with patch.object(rel,"roster",side_effect=ValueError("busy")):
            with self.assertRaisesRegex(ValueError,"no switch attempted"):
                go()
        self.assertEqual(retained,set((self.folder/".releases").iterdir()))
        self.assertFalse(self.ops)
        with patch.object(rel,"status",side_effect=["ready","ready","starting","ready"]), \
                patch.object(rel.time,"sleep"):
            self.assertEqual(go()["outcome"],"ready")
        self.assertEqual(go()["outcome"],"unchanged")
        self.assertEqual(go("rollback")["outcome"],"ready")
        self.assertEqual((self.folder/"current").resolve(),self.before)
        retained = set((self.folder/".releases").iterdir())
        with patch.object(rel,"readiness",side_effect=[None,124]), \
                patch.object(client,"roster",return_value={"sample"}) as guard:
            with self.assertRaisesRegex(ValueError,"restored"):
                go()
            guard.assert_called_once_with(self.p,123,reserve=True,recovering=True)
        self.assertEqual(retained,set((self.folder/".releases").iterdir()))
        self.assertEqual((self.folder/"current").resolve(),self.before)
        self.assertEqual(self.d.current(),describe(self.p))
        self.assertFalse(self.d.journal.exists())
        self.assertEqual(self.ops,["restart"]*4)

    def test_lark_launchd_release(self):
        self.lark_transaction("launchd")

    def test_lark_systemd_release(self):
        self.lark_transaction("systemd")

    def test_lark_credentials_lost_during_activation(self):
        import service_release as rel
        go = self.release_lab(backend="launchd",kind="lark")
        with patch.object(rel,"status",side_effect=["ready","ready","lark-permission"]), \
             patch.object(rel,"readiness",side_effect=[None,122]), \
             patch.object(client,"roster",return_value={"sample"}):
            with self.assertRaisesRegex(ValueError,"authorization failed; previous generation restored"):
                go()
        self.assertEqual((self.folder/"current").resolve(),self.before)
        self.assertFalse(self.d.journal.exists())
        with patch.object(rel,"readiness",return_value=None), \
             patch.object(client,"roster",side_effect=ValueError("private-canary")):
            with self.assertRaisesRegex(ValueError,"rollback paused") as refusal:
                go()
        self.assertNotIn("private-canary",str(refusal.exception))
        self.assertTrue(self.d.journal.exists())
        self.assertEqual(self.ops,["restart"]*3)

    def test_receipt_follows_installation_with_external_runtime_state(self):
        os.environ["KA_STATE_DIR"] = str(self.root/"other-state")
        go = self.release_lab()
        receipt = self.root/"state/production-source.json"
        key = "channels/telegram-daemon/current/daemon.mjs"
        for action in ("upgrade", "rollback"):
            self.assertEqual(go(action)["outcome"], "ready")
            rows = json.loads(receipt.read_bytes())["installs"]
            current = next(r for r in rows if key in r.get("checksums", {}))
            self.assertEqual(current["checksums"][key], digest(self.root/key))
            self.assertFalse((self.p.state/"production-source.json").exists())

    def test_unsuccessful_explicit_rollback_retains_both_generations(self):
        import service_release as rel
        go = self.release_lab()
        self.assertEqual(go()["outcome"], "ready")
        active = (self.folder/"current").resolve()
        retained = set((self.folder/".releases").iterdir())
        with patch.object(rel,"readiness",side_effect=[None,123]), \
                patch.object(client,"roster",return_value={"sample"}):
            with self.assertRaisesRegex(ValueError,"restored"):
                go("rollback")
        self.assertEqual((self.folder/"current").resolve(),active)
        self.assertEqual(set((self.folder/".releases").iterdir()),retained)
        self.assertEqual(go("rollback")["outcome"],"ready")
        self.assertEqual((self.folder/"current").resolve(),self.before)

    def test_socket_upgrade_and_explicit_rollback(self):
        go=self.release_lab()
        self.assertEqual(go(execute=False)["mode"],"preview")
        self.assertFalse(self.ops)
        self.assertEqual(go()["outcome"],"ready")
        self.assertFalse(self.failures)
        self.assertEqual(self.d.current(),describe(self.p))
        retained = set((self.folder/".releases").iterdir())
        self.assertEqual(go()["outcome"],"unchanged")
        self.assertEqual(set((self.folder/".releases").iterdir()),retained)
        self.assertEqual(go("rollback")["outcome"],"ready")
        self.assertEqual((self.folder/"current").resolve(),self.before)
        self.assertEqual(self.d.current(),describe(self.p))
        self.assertEqual(self.ops,["restart","restart"])

    def test_slow_worker_releases_stage_and_slow_controller_does_not_issue_control(self):
        import service_release as rel
        go = self.release_lab()
        retained = set((self.folder/".releases").iterdir())
        with patch.object(broker,"time") as clock:
            clock.monotonic.side_effect=[0,9]
            with self.assertRaisesRegex(ValueError,"no switch attempted"):
                go()
        self.assertFalse(self.d.journal.exists())
        self.assertEqual(set((self.folder/".releases").iterdir()),retained)
        with patch.object(broker,"time") as clock:
            clock.monotonic.side_effect=[0,1,2,3,12]
            with self.assertRaisesRegex(ValueError,"expired"):
                go()
        self.assertTrue(self.d.journal.exists())
        self.assertFalse(self.ops)

    def test_fleet_then_local_apply_then_fleet_rollback(self):
        import service_release as rel
        go = self.release_lab()
        self.assertEqual(go()["outcome"],"ready")
        active = (self.folder/"current").resolve()
        history = self.d.directory/"release-channel.json"
        old_history = json.loads(history.read_bytes())
        local = self.publish("local-after-fleet")
        with (patch.object(client,"exchange",rel.exchange),
              patch.object(client,"wait_for",side_effect=lambda *a:self.pid),
              patch.object(client,"roster",return_value={"sample"})):
            self.assertTrue(self.apply()["ready"])
        updated = json.loads(history.read_bytes())
        self.assertEqual(updated["active"]["link"],str(local.relative_to(self.folder)))
        self.assertEqual(updated["previous"],old_history["active"])
        self.assertEqual(go("rollback")["outcome"],"ready")
        self.assertEqual((self.folder/"current").resolve(),active)
        self.assertEqual(self.ops,["restart"]*3)

    def test_explicit_rollback_requires_a_live_idle_identified_channel(self):
        import service_release as rel
        go = self.release_lab(backend="launchd",kind="lark")
        self.assertEqual(go()["outcome"],"ready")
        for health in ("foreign","unresponsive","lark-authentication","lark-permission","starting"):
            with patch.object(rel,"status",return_value=health):
                with self.assertRaises(ValueError):
                    go("rollback")
        with patch.object(rel,"status",return_value="stale"):
            self.assertEqual(go("rollback",False)["mode"],"preview")
            with patch.object(rel,"roster",side_effect=ValueError("busy")):
                with self.assertRaisesRegex(ValueError,"no switch attempted"):
                    go("rollback")
        self.assertEqual(self.ops,["restart"])
        self.assertFalse(self.d.journal.exists())
        with (patch.object(rel,"status",side_effect=["degraded","degraded","ready"]),
              patch.object(rel,"roster",return_value={"sample"}) as guard):
            self.assertEqual(go("rollback")["outcome"],"ready")
            guard.assert_any_call(self.p,121,reserve=True,recovering=True)
        self.assertEqual(self.ops,["restart","restart"])
        self.assertEqual((self.folder/"current").resolve(),self.before)

    def test_launchd_activation_abi_and_endpoint_refusal(self):
        import ctypes as c
        import unittest.mock as mock
        worker = runpy.run_path(str(OPS/"service-release-worker.py"))
        server = self.stack.enter_context(socket.socket(socket.AF_UNIX))
        server.bind(str(self.root/"abi.sock"))
        server.listen(2)
        lib = mock.Mock()
        fds = (c.c_int * 1)(os.dup(server.fileno()))
        def activate(label,out,length):
            self.assertEqual(label,("Release-" + self.id).encode())
            c.cast(out,c.POINTER(c.POINTER(c.c_int)))[0] = c.cast(fds,c.POINTER(c.c_int))
            c.cast(length,c.POINTER(c.c_size_t))[0] = 1
            return 0
        lib.launch_activate_socket.side_effect = activate
        with patch.object(c,"CDLL",return_value=lib):
            with worker["launch_listener"](self.id) as listener:
                self.assertEqual(listener.getsockname(),server.getsockname())
            lib.free.assert_called_once()
            lib.launch_activate_socket.side_effect = None
            lib.launch_activate_socket.return_value = 2
            self.assertRaises(ValueError,worker["launch_listener"],self.id)
        with patch.dict(worker["connection"].__globals__, launch_listener=lambda _:server.dup()):
            self.assertRaises(ValueError,worker["connection"],self.id,"launchd")

    def test_activation_address_is_instance_specific(self):
        valid = runpy.run_path(str(OPS/"service-release-worker.py"))["launch_address"]
        path = "/var/run/com.apple.launchd.AaBb09/Release-" + self.id
        with patch.object(sys, "platform", "darwin"):
            self.assertTrue(valid(path, self.id))
            for other in (path + ".other", path.replace("/var/run", "/tmp"),
                          path.split("/Release-")[0] + "/Release", path + "/../Release-" + self.id):
                self.assertFalse(valid(other, self.id))
            self.assertFalse(valid(path, "u123.000000000000"))
        with patch.object(sys, "platform", "linux"):
            self.assertFalse(valid(path, self.id))

    def test_launchd_release_rejects_nonlistener_and_timeout(self):
        connection = runpy.run_path(str(OPS/"service-release-worker.py"))["connection"]
        path = self.root / "not-listening.sock"
        with socket.socket(socket.AF_UNIX) as sock:
            sock.bind(str(path))
            with patch.dict(connection.__globals__, launch_listener=lambda _:sock.dup(), address=lambda *_:path):
                # Readability alone is insufficient: even with the right address
                # and socket type a descriptor must actually accept a connection.
                with patch("select.select", return_value=([sock], [], [])):
                    with self.assertRaisesRegex(ValueError, "invalid release listener"):
                        connection(self.id, "launchd")
                sock.listen(1)
                with patch("select.select", return_value=([], [], [])):
                    with self.assertRaisesRegex(ValueError, "not ready"):
                        connection(self.id, "launchd")

    def test_launchd_release_real_unix_socket(self):
        # Exercise the release entry point and client against a real stream.
        # The test account replaces launchd (socket activation and parent);
        # no root or host socket is required.
        import service_release as rel
        self.release_lab(backend="launchd")
        serve = runpy.run_path(str(OPS/"service-release-worker.py"))["serve"]
        path = self.root/"release.sock"
        def address(instance,backend):
            self.assertEqual((instance,backend),(self.id,"launchd"))
            return path
        server = self.stack.enter_context(socket.socket(socket.AF_UNIX))
        server.bind(str(path))
        os.chmod(path,0o600)
        server.listen(2)
        self.stack.enter_context(patch.object(rel,"address",side_effect=address))
        self.stack.enter_context(patch.object(rel,"host_uid",return_value=self.uid))
        self.stack.enter_context(patch.dict(serve.__globals__,launch_listener=lambda _:server.dup(),address=address))
        self.stack.enter_context(patch.object(os,"getppid",return_value=1))
        def request(action,execute=True):
            errors = []
            def accept():
                try:
                    serve(self.id,str(self.uid),"launchd")
                except Exception as err:
                    errors.append(err)
                    # A rejected duplicated listener must not strand the test
                    # client in the launchd backlog for the full RPC timeout.
                    server.close()
            thread = threading.Thread(target=accept)
            thread.start()
            try:
                return rel.release("launchd",action,"channel",self.id,execute)
            finally:
                thread.join(15)
                self.assertFalse(thread.is_alive())
                self.assertEqual(errors,[])
        self.assertEqual(request("upgrade",False)["mode"],"preview")
        self.assertFalse(self.ops)
        self.assertEqual(request("upgrade")["outcome"],"ready")
        self.assertEqual(request("upgrade")["outcome"],"unchanged")
        self.assertEqual(request("rollback")["outcome"],"ready")
        self.assertEqual(self.ops,["restart","restart"])
        self.assertEqual(self.d.current(),describe(self.p))
        self.assertFalse(self.d.journal.exists())
        with socket.socket(socket.AF_UNIX) as unauthorized:
            unauthorized.connect(str(path))
            with self.assertRaises(ValueError):
                serve(self.id,str(self.uid+1),"launchd")
        with self.assertRaises(ValueError):
            serve("u123.000000000000",str(self.uid),"launchd")
        os.chmod(path,0o666)
        self.assertRaises(ValueError,rel.release,"launchd","upgrade","channel",self.id,True)
        self.assertEqual(self.ops,["restart","restart"])

    def test_launchd_socket_kb_auto_rollback(self):
        import service_release as rel
        go = self.release_lab("kb",backend="launchd")
        retained = set((self.folder/".releases").iterdir())
        with patch.object(rel,"readiness",side_effect=[None,122]):
            with self.assertRaisesRegex(ValueError,"restored"):
                go()
        self.assertFalse(self.failures)
        self.assertEqual(retained,set((self.folder/".releases").iterdir()))
        self.assertEqual(self.ops,["restart","restart"])
        self.assertEqual(self.d.current(),describe(self.p))
        self.assertEqual((self.folder/"current").resolve(),self.before)
        self.assertFalse(self.d.journal.exists())

    def test_launchd_busy_and_pin_mismatch(self):
        import service_release as rel
        go = self.release_lab(backend="launchd")
        with patch.object(rel,"roster",side_effect=ValueError("busy")):
            self.assertRaises(ValueError,go)
        self.pin = "0"*64
        self.assertRaises(ValueError,go)
        self.assertFalse(self.ops)
        self.assertFalse(self.d.journal.exists())
        self.assertEqual((self.folder/"current").resolve(),self.before)

    def test_socket_kb_auto_rollback(self):
        import service_release as rel
        go=self.release_lab("kb")
        retained = set((self.folder/".releases").iterdir())
        with patch.object(rel,"readiness",side_effect=[None,122]):
            with self.assertRaisesRegex(ValueError,"restored"):
                go()
        self.assertFalse(self.failures)
        self.assertEqual(retained,set((self.folder/".releases").iterdir()))
        self.assertEqual((self.folder/"current").resolve(),self.before)
        self.assertEqual(self.d.current(),describe(self.p))
        self.assertFalse(self.d.journal.exists())
        self.assertEqual(self.ops,["restart","restart"])

    def test_worker_refuses_wrong_target_and_bad_manifest(self):
        import io
        import service_release as rel
        with patch.object(rel,"address",return_value=self.root/"missing.sock"), self.assertRaises(ValueError):
            rel.release("launchd","upgrade","channel",self.id,False)
        with self.assertRaises(ValueError):
            rel.release("systemd","upgrade","workshop",self.id,True)
        for bad in ("../sibling", "/absolute", "./file", "a/../escape", "release-manifest.json",
                    "Release-Manifest.json", "RELEASE-MANIFEST.JSON/subfile"):
            stream = io.BytesIO()
            body = json.dumps(dict(schema=1, files={bad:{"link":"internal"}})).encode()
            rel.send(stream,sha="a"*40,length=len(body),digest=hashlib.sha256(body).hexdigest())
            stream.write(body)
            stream.seek(0)
            self.assertRaises(ValueError,rel.receive_tree,stream,self.root)
        staging = self.root / "incoming"
        staging.mkdir()
        marker = staging / "release-manifest.json"
        marker.write_bytes(b"unchanged")
        body = json.dumps(dict(schema=1, files={"fixture":{"link":"internal"}})).encode()
        stream = io.BytesIO()
        rel.send(stream,sha="a"*40,length=len(body),digest=hashlib.sha256(body).hexdigest())
        stream.write(body)
        stream.seek(0)
        with self.assertRaises(FileExistsError):
            rel.receive_tree(stream,staging)
        self.assertEqual(marker.read_bytes(),b"unchanged")
        self.assertFalse((staging / "fixture").is_symlink())
        self.assertFalse(self.ops)

    def test_socket_interrupt(self):
        import service_release as rel
        go=self.release_lab()
        with patch.object(rel,"exchange",side_effect=TimeoutError()):
            with self.assertRaises(TimeoutError):
                go()
        self.assertTrue(self.d.journal.exists())
        self.assertRaises(ValueError,go)
        self.assertFalse(self.ops)

    def test_socket_reject_busy_and_bad_sender(self):
        import service_release as rel
        go=self.release_lab()
        with patch.object(rel,"roster",side_effect=ValueError("busy")):
            with self.assertRaises(ValueError):
                go()
        self.assertFalse(self.d.journal.exists())
        self.assertEqual((self.folder/"current").resolve(),self.before)
        self.assertFalse(self.ops)
        with patch.object(rel,"send"),patch.object(rel,"recv",return_value={"switch":120}):
            with self.assertRaises(ValueError):
                rel.controller(None,self.id,"rollback","kb",False,120,self.pin)
        self.assertFalse(self.ops)

if __name__ == "__main__":
    unittest.main()
