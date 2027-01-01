import json
import os
from pathlib import Path
import shlex
import signal
import socket
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest

DISPLAY = shlex.split(os.environ["SANDBOX_DISPLAY"])

# Compositor stand-ins: each sway serves its IPC socket and runs what `swaymsg exec` sends it as
# its own child, as sway does, so the nested Hyprland inherits nested sway's descriptors.
SWAY = """
import os, socket, subprocess, sys
runtime = os.environ["XDG_RUNTIME_DIR"]
path = os.environ["SWAYSOCK"] if "--config" in sys.argv else os.path.join(runtime, "wayland-1")
server = socket.socket(socket.AF_UNIX)
server.bind(path)
server.listen()
while True:
    connection, _ = server.accept()
    request = connection.recv(4096).decode()
    if request.startswith("exec "):
        subprocess.Popen(request[5:].split(), stdin=subprocess.DEVNULL, close_fds=False)
    connection.close()
"""

SWAYMSG = """
import os, socket, sys
args = sys.argv[1:]
path = os.path.join(os.environ["XDG_RUNTIME_DIR"], os.environ.get("WAYLAND_DISPLAY", "wayland-1"))
if args[:1] == ["--socket"]:
    path, args = args[1], args[2:]
client = socket.socket(socket.AF_UNIX)
try:
    client.connect(path)
except OSError:
    sys.exit(1)
client.sendall(" ".join(args).encode())
"""

HYPRLAND = """
import os, socket, time
server = socket.socket(socket.AF_UNIX)
server.bind(os.path.join(os.environ["XDG_RUNTIME_DIR"], "wayland-3"))
server.listen()
os.symlink("wayland-3", os.path.join(os.environ["XDG_RUNTIME_DIR"], "hyprland-1"))
time.sleep(3600)
"""

LISTEN = """
import os, socket, sys
if "-u" in sys.argv:
    server = socket.socket(socket.AF_UNIX)
    server.bind(sys.argv[-1])
else:
    address = sys.argv[sys.argv.index("--listen") + 1] if "--listen" in sys.argv else sys.argv[-2] + ":" + sys.argv[-1]
    host, _, port = address.rpartition(":")
    with open(os.path.join(os.environ["XDG_RUNTIME_DIR"], os.path.basename(sys.argv[0]) + ".bind"), "w") as record:
        record.write(host)
    server = socket.socket()
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(("127.0.0.1", int(port)))
server.listen()
while True:
    connection = server.accept()[0]
    try:
        connection.sendall(b"RFB 003.008\\n")
    except OSError:
        pass
    connection.close()
"""

STUBS = {
    "sway": SWAY,
    "swaymsg": SWAYMSG,
    "agent-sandbox-nested-hyprland": HYPRLAND,
    "wayvnc": LISTEN,
}


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class Harness(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        root = Path(self.directory.name)
        self.runtime = root / "run"
        self.runtime.mkdir()
        bin_dir = root / "bin"
        bin_dir.mkdir()
        for name, body in STUBS.items():
            stub = bin_dir / name
            stub.write_text(f"#!{sys.executable}\n{textwrap.dedent(body)}")
            stub.chmod(0o755)
        self.bin = bin_dir
        self.env = {
            **os.environ,
            "PATH": f"{bin_dir}:{os.environ['PATH']}",
            "XDG_RUNTIME_DIR": str(self.runtime),
            "WAYLAND_DISPLAY": "wayland-1",
            "AGENT_SANDBOX_RENDERERS": "pixman",
            "AGENT_SANDBOX_EGRESS": "",
            "SANDBOX_DISPLAY_DIR": str(root / "display"),
            "SANDBOX_DISPLAY_VNC_PORT": str(free_port()),
        }

    def tearDown(self):
        for pid in self.daemons():
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        self.directory.cleanup()

    def daemons(self):
        pids = []
        for proc in Path("/proc").iterdir():
            if not proc.name.isdigit():
                continue
            try:
                environ = (proc / "environ").read_bytes()
            except OSError:
                continue
            if f"XDG_RUNTIME_DIR={self.runtime}".encode() in environ.split(b"\0"):
                pids.append(int(proc.name))
        return pids

    def lock_holders(self):
        holders = []
        for pid in self.daemons():
            try:
                fds = list(Path(f"/proc/{pid}/fd").iterdir())
            except OSError:
                continue
            for fd in fds:
                try:
                    if os.readlink(fd).endswith("sandbox-display.lock"):
                        holders.append(pid)
                except OSError:
                    pass
        return holders

    def display(self, *args):
        return subprocess.run(
            [*DISPLAY, *args],
            env=self.env,
            capture_output=True,
            text=True,
            timeout=30,
        )

    def running(self, name):
        pids = []
        for pid in self.daemons():
            try:
                if name.encode() in Path(f"/proc/{pid}/cmdline").read_bytes():
                    pids.append(pid)
            except OSError:
                pass
        return pids

    def kill(self, name):
        deadline = time.monotonic() + 30
        while pids := self.running(name):
            self.assertLess(time.monotonic(), deadline, pids)
            for pid in pids:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            time.sleep(0.05)


class SandboxDisplayTests(Harness):
    def test_hyprland_starts_after_sway(self):
        result = self.display("up")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("sway: up", result.stdout)
        time.sleep(0.5)
        self.assertEqual(self.lock_holders(), [])

        result = self.display("up", "--hyprland")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("nested Hyprland: up", result.stdout)
        self.assertEqual(self.lock_holders(), [])

    def vnc_greeting(self):
        with socket.create_connection(("127.0.0.1", int(self.env["SANDBOX_DISPLAY_VNC_PORT"]))) as client:
            client.settimeout(5)
            return client.recv(12)

    def listen_address(self):
        port = int(self.env["SANDBOX_DISPLAY_VNC_PORT"])
        for line in Path("/proc/net/tcp").read_text().splitlines()[1:]:
            local, state = line.split()[1], line.split()[3]
            address, _, hex_port = local.partition(":")
            if state == "0A" and int(hex_port, 16) == port:
                return socket.inet_ntoa(bytes.fromhex(address)[::-1])
        return None

    def test_wayvnc_serves_the_display_socket(self):
        display = Path(self.env["SANDBOX_DISPLAY_DIR"])
        display.mkdir()
        self.env["AGENT_SANDBOX_EGRESS"] = "1"
        result = self.display("up")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Orca shows the display as in use", result.stdout)
        self.assertTrue((display / "vnc.sock").is_socket())
        self.assertEqual(self.vnc_greeting(), b"RFB 003.008\n")
        self.assertEqual(self.listen_address(), "127.0.0.1")

        # wayvnc leaves a stale socket when it dies, which up replaces.
        self.kill("wayvnc")
        self.assertTrue((display / "vnc.sock").exists())
        self.assertIn("wayvnc: down", self.display("status").stdout)
        result = self.display("up")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Orca shows the display as in use", result.stdout)
        self.assertEqual(self.vnc_greeting(), b"RFB 003.008\n")

    def test_without_egress_ports_listen_for_docker(self):
        result = self.display("up")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.runtime / "wayvnc.bind").read_text(), "0.0.0.0")

    def test_up_restarts_a_dead_wayvnc(self):
        result = self.display("up")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("wayvnc: up", result.stdout)
        self.kill("wayvnc")
        self.assertIn("wayvnc: down", self.display("status").stdout)
        result = self.display("up")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("wayvnc: up", result.stdout)

    def stub(self, name, body):
        (self.bin / name).write_text(f"#!{sys.executable}\n{textwrap.dedent(body)}")

    def test_the_next_renderer_takes_over_from_one_that_fails(self):
        self.stub("sway", 'import os, sys\nif os.environ["WLR_RENDERER"] == "gles2": sys.exit("no GPU")\n' + SWAY)
        self.env["AGENT_SANDBOX_RENDERERS"] = "gles2 pixman"
        result = self.display("up")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("with the pixman renderer", result.stdout)
        self.assertEqual((self.runtime / "renderer").read_text(), "pixman\n")
        self.assertEqual((self.runtime / "logs/sway-gles2.log").read_text(), "no GPU\n")

    def test_a_display_that_fails_to_start_is_reported(self):
        for name, logs in (("wayvnc", "wayvnc.log"), ("sway", "logs")):
            with self.subTest(name=name):
                self.stub(name, "raise SystemExit(3)")
                for sway in self.running("sway"):
                    os.kill(sway, signal.SIGKILL)
                (self.runtime / "wayland-1").unlink(missing_ok=True)
                result = self.display("up")
                self.assertEqual((result.returncode, result.stdout), (1, ""))
                self.assertIn(f"sandbox-display: {name} failed to start; see {self.runtime}/logs", result.stderr)
                self.assertTrue(result.stderr.strip().endswith(logs))

    def test_daemons_leave_the_caller(self):
        self.assertEqual(self.display("up").returncode, 0)
        for name in ("sway", "wayvnc"):
            (pid,) = self.running(name)
            self.assertEqual(os.getsid(pid), pid)
            self.assertEqual(os.readlink(f"/proc/{pid}/cwd"), "/")
            self.assertEqual(os.readlink(f"/proc/{pid}/fd/0"), "/dev/null")
            self.assertTrue(os.readlink(f"/proc/{pid}/fd/1").startswith(f"{self.runtime}/logs/"))

    def test_status_of_a_sandbox_without_displays(self):
        result = self.display("status")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            result.stdout,
            "sway: down\nwayvnc: down; sandbox-display up restarts it\nnested Hyprland: down\n",
        )


class CommandLineTests(Harness):
    def test_what_it_does_not_know_is_refused_before_anything_starts(self):
        for args in ([], ["down"], ["up", "--hyprlnd"], ["up", "--hyprland", "extra"], ["status", "extra"]):
            with self.subTest(args=args):
                self.assertEqual(self.display(*args).returncode, 2)
                self.assertEqual(self.daemons(), [])

    def test_help_goes_to_stdout(self):
        for args in (["--help"], ["up", "--help"], ["status", "-h"]):
            result = self.display(*args)
            self.assertEqual((result.returncode, result.stderr), (0, ""))
            self.assertIn("sandbox-display", result.stdout)

    def test_status_as_json(self):
        self.assertEqual(self.display("up").returncode, 0)
        status = json.loads(self.display("status", "--json").stdout)
        self.assertEqual(status["sway"]["display"], "wayland-1")
        self.assertEqual(status["vnc_port"], int(self.env["SANDBOX_DISPLAY_VNC_PORT"]))
        self.assertFalse(status["shown_in_orca"] or status["nested_hyprland"])


if __name__ == "__main__":
    unittest.main()
