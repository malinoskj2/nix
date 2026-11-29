import fcntl
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from opencode import BONSAI_MODEL
from qwen_local import MODELS, MOE_MODELS

LAUNCHER = Path(__file__).with_name("opencode.py")

GPU_RUN = """import os, signal, subprocess, sys, time
from pathlib import Path
args = sys.argv[1:]
if os.environ['EXPECT_VRAM'] == 'exclusive':
    assert '--exclusive' in args and '--vram' not in args, args
elif os.environ['EXPECT_VRAM'] != 'any':
    assert args[args.index('--vram') + 1] == os.environ['EXPECT_VRAM'], args
    assert '--exclusive' not in args
with Path(os.environ['BOOKINGS']).open('a') as f:
    f.write(args[args.index('--vram') + 1] + '\\n')
command = args[args.index('--') + 1:]
log = Path(os.environ['GPU_LOG'])
def interrupted(signum, _frame):
    with log.open('a') as f:
        f.write(f'cancel {os.getpid()}\\n')
    sys.exit(143)
signal.signal(signal.SIGTERM, interrupted)
with log.open('a') as f:
    f.write(f'queued {os.getpid()}\\n')
time.sleep(float(os.environ.get('GPU_QUEUE', '0')))
with log.open('a') as f:
    f.write(f'acquire {os.getpid()}\\n')
child = subprocess.Popen(command, env=os.environ | {'GPU_LEASE_ID': 'fake'}, start_new_session=True)
def forward(signum, _frame):
    try:
        os.killpg(child.pid, signum)
    except ProcessLookupError:
        pass
for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
    signal.signal(sig, forward)
code = child.wait()
with log.open('a') as f:
    f.write(f'release {os.getpid()}\\n')
sys.exit(code)
"""

LLAMA_SERVER = """import http.server, json, os, sys, time
from pathlib import Path
import signal
assert os.environ.get('GPU_LEASE_ID')
argv = sys.argv
if os.environ.get('STUBBORN'):
    def ignore(_signum, _frame):
        with Path(os.environ['STUBBORN']).open('a') as f:
            f.write('ignored\\n')
    signal.signal(signal.SIGTERM, ignore)
if 'strata' in argv[0]:
    config = json.loads(Path(argv[argv.index('--config') + 1]).read_text())
    args = config['args']
    assert argv[argv.index('--engine') + 1] == 'strata' and '--offline' in argv, argv
    assert args[args.index('--native') + 1].endswith(os.environ['EXPECT_MODEL']), args
    assert os.environ['EXPECT_CONTEXT'] in ('any', args[args.index('--max-context') + 1]), args
    with Path(os.environ['CONTEXTS']).open('a') as f:
        f.write(args[args.index('--max-context') + 1] + ' ' + args[args.index('--expert-cache') + 1] + '\\n')
    assert args[args.index('--kv') + 1] == 'int8' and config['arch'] == 'qwen4exp', config
    assert '--resident-experts' in args and '--ple-gguf' in args, args
    assert Path(config['exe']).is_absolute(), config
    assert Path(config['tokenizer'], 'vocab.json').is_file(), config
else:
    assert argv[argv.index('--ctx-size') + 1] == os.environ['EXPECT_CONTEXT']
    assert argv[argv.index('--model') + 1].endswith(os.environ['EXPECT_MODEL']), argv
    assert argv[argv.index('--alias') + 1] == os.environ['EXPECT_DEFAULT'], argv
key = argv[argv.index('--api-key') + 1]
with Path(os.environ['SERVER_PIDS']).open('a') as f:
    f.write(f'{os.getpid()}\\n')
class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def authorized(self):
        if self.headers.get('Authorization') == f'Bearer {key}':
            return True
        self.send_response(401)
        self.send_header('Content-Length', '0')
        self.end_headers()
        return False
    def do_GET(self):
        # Like llama-server and strata-server, health answers without the key.
        if self.path == '/health' or self.authorized():
            body = json.dumps({'status': 'ok', 'loaded': True}).encode()
            self.send_response(200)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
    def do_POST(self):
        if not self.authorized():
            return
        request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        text = request['messages'][-1]['content'].upper()
        if text == 'BLOCK':
            Path(os.environ['BLOCKED']).write_text('')
            time.sleep(120)
        self.send_response(200)
        if request.get('stream'):
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            for word in text.split():
                chunk = {'choices': [{'delta': {'content': word}}]}
                self.wfile.write(('data: ' + json.dumps(chunk) + '\\n\\n').encode())
                self.wfile.flush()
            self.wfile.write(b'data: [DONE]\\n\\n')
        else:
            body = json.dumps({'choices': [{'message': {'content': text}}]}).encode()
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
http.server.HTTPServer(('127.0.0.1', int(argv[argv.index('--port') + 1])), Handler).serve_forever()
"""

STRATA_PACK = """import os, sys
from pathlib import Path
argv = sys.argv
assert argv[argv.index('--gguf') + 1].endswith('-00001-of-00002.gguf') and '--experts-bin' in argv, argv
with Path(os.environ['PACK_LOG']).open('a') as f:
    f.write('built\\n')
out = Path(argv[argv.index('--out') + 1])
(out / 'tokenizer').mkdir(parents=True)
for name in ('vocab.json', 'tokenizer.json'):
    (out / 'tokenizer' / name).write_text('{}')
(out / 'experts.bin').write_bytes(b'experts')
(out / 'native_experts.txt').write_text('0\\n')
"""

OPENCODE = """import json, os, signal, socket, struct, sys, threading, time, urllib.error, urllib.parse, urllib.request
from pathlib import Path
if '--version' in sys.argv:
    print('opencode v2.3.0')
    sys.exit()
assert sys.argv[1:] == ['--standalone', 'project-dir', '--prompt', '-h', '--uncensored', '--moe'], sys.argv
config = json.loads(os.environ['OPENCODE_CONFIG_CONTENT'])
default = os.environ['EXPECT_DEFAULT']
models = config['providers']['local-qwen']['models']
small = os.environ.get('EXPECT_SMALL', 'qwen')
assert config['model'] == f'local-qwen/{default}' and config['small_model'] == f'local-qwen/{small}', config
if 'EXPECT_OUTPUT' in os.environ:
    assert models[default]['limit']['output'] == int(os.environ['EXPECT_OUTPUT']), models
if os.environ['EXPECT_CONTEXT'] != 'any':
    assert models[default]['limit']['context'] == int(os.environ['EXPECT_CONTEXT']), models
base = config['providers']['local-qwen']['settings']['baseURL']
key = os.environ['QWEN_LOCAL_API_KEY']
log = Path(os.environ['GPU_LOG'])

def events():
    return log.read_text().split() if log.exists() else []

def call(path, payload=None, timeout=30):
    data = None if payload is None else json.dumps(payload).encode()
    request = urllib.request.Request(base + path, data=data, headers={'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return response.read().decode()

def chat(text, stream=True, model=default):
    return call('/chat/completions', {'model': model, 'stream': stream, 'messages': [{'role': 'user', 'content': text}]})

def wait_for(predicate):
    deadline = time.monotonic() + 15
    while not predicate():
        assert time.monotonic() < deadline, events()
        time.sleep(0.1)

try:
    urllib.request.urlopen(base + '/models', timeout=5)
    raise AssertionError('unauthenticated request accepted')
except urllib.error.HTTPError as error:
    assert error.code == 401

scenario = os.environ['SCENARIO']
assert sorted(m['id'] for m in json.loads(call('/models'))['data']) == sorted(models), call('/models')
assert 'acquire' not in events(), 'listing models must not load Qwen'
if scenario == 'cycle':
    body = chat('hello idle world')
    assert 'reasoning' in body, 'llama-swap reports loading while the reservation is queued: ' + body
    assert 'HELLO' in body and 'WORLD' in body and '[DONE]' in body, body
    wait_for(lambda: events().count('release') == 1)
    assert json.loads(chat('again', stream=False))['choices'][0]['message']['content'] == 'AGAIN'
    assert events().count('acquire') == 2
    sys.exit(int(os.environ['EXIT_CODE']))
if scenario == 'reset':
    url = urllib.parse.urlsplit(base)
    for _ in range(3):
        client = socket.create_connection((url.hostname, url.port), timeout=5)
        client.sendall(f'GET /v1/models HTTP/1.1\\r\\nHost: x\\r\\nAuthorization: Bearer {key}\\r\\n\\r\\n'.encode())
        assert client.recv(65536).startswith(b'HTTP/1.1 200'), 'keep-alive listing failed'
        client.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack('ii', 1, 0))
        client.close()
    time.sleep(0.5)
    assert 'HELLO' in chat('hello', stream=False)
    sys.exit(0)
if scenario == 'switch':
    assert 'HELLO' in chat('hello', model='flash-next-12g')
    assert 'TITLE' in chat('title', model='qwen')
    assert 'BACK' in chat('back', stream=False)
    assert 'SMALL' in chat('small', model='qwen')
    assert events().count('acquire') == 2 and events().count('release') == 1, events()
    sys.exit(0)
if scenario == 'unload':
    chat('load')
    server = int(Path(os.environ['SERVER_PIDS']).read_text().split()[0])
    def gone():
        try:
            os.kill(server, 0)
            return False
        except ProcessLookupError:
            return True
    deadline = time.monotonic() + 60
    while not gone():
        assert time.monotonic() < deadline, 'the stubborn server outlived its unload'
        time.sleep(0.1)
    sys.exit(0)
if scenario == 'active':
    # Keeps its request open while the launcher stops llama-swap.
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    chat('load')
    def block():
        try:
            call('/chat/completions', {'model': default, 'messages': [{'role': 'user', 'content': 'block'}]}, timeout=120)
        except OSError:
            pass
    threading.Thread(target=block, daemon=True).start()
    wait_for(lambda: Path(os.environ['BLOCKED']).exists())
    Path(os.environ['READY']).write_text('')
    time.sleep(120)
    sys.exit(0)
chat('hold the model')
Path(os.environ['READY']).write_text('')
time.sleep(60)
"""


class LauncherTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        models = [MODELS["uncensored"], BONSAI_MODEL, MOE_MODELS["uncensored"]]
        for alias, filename in models:
            (self.root / "by-name" / alias).mkdir(parents=True)
            (self.root / "by-name" / alias / filename).write_bytes(b"fake")
        catalog = {alias: {"files": [{"target": filename, "size": 4}]} for alias, filename in models}
        (self.root / "catalog.json").write_text(json.dumps({"entries": catalog}))
        (self.root / "readiness.json").write_text(
            json.dumps({"entries": {alias: {"status": "ready"} for alias, _ in models}})
        )
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        scripts = {
            "gpu-run": GPU_RUN,
            "llama-server": LLAMA_SERVER,
            "strata-server": LLAMA_SERVER,
            "strata-pack": STRATA_PACK,
            "strata": "",
            "opencode": OPENCODE,
        }
        for name, code in scripts.items():
            path = bin_dir / name
            path.write_text(f"#!{sys.executable}\n" + code)
            path.chmod(0o700)
        self.env = {key: value for key, value in os.environ.items() if key != "GPU_LEASE_ID"} | {
            "MODEL_ROOT": str(self.root),
            "PATH": str(bin_dir) + os.pathsep + os.environ["PATH"],
            "XDG_STATE_HOME": str(self.root / "state"),
            "GPU_LOG": str(self.root / "gpu.log"),
            "SERVER_PIDS": str(self.root / "servers"),
            "READY": str(self.root / "ready"),
            "XDG_CACHE_HOME": str(self.root / "cache"),
            "PACK_LOG": str(self.root / "pack.log"),
            "EXPECT_VRAM": "26GiB",
            "EXPECT_CONTEXT": "65536",
            "EXPECT_MODEL": MODELS["uncensored"][1],
            "EXPECT_DEFAULT": "qwen",
            "BOOKINGS": str(self.root / "bookings"),
            "CONTEXTS": str(self.root / "contexts"),
        }

    def tearDown(self):
        servers = self.root / "servers"
        for pid in servers.read_text().split() if servers.exists() else []:
            try:
                os.kill(int(pid), signal.SIGKILL)
            except ProcessLookupError:
                pass
        self.tmp.cleanup()

    def launch(self, scenario, mode="dense", **env):
        own = ["--idle-minutes", "0.02"]
        if mode == "bonsai":
            own.append("--bonsai")
        else:
            own.extend(["--uncensored", *(f"--{flag}" for flag in mode.split() if flag != "dense")])
        return subprocess.Popen(
            [sys.executable, str(LAUNCHER), *own, "project-dir", "--prompt", "-h", "--uncensored", "--moe"],
            env=self.env | {"SCENARIO": scenario} | env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

    def assert_released(self):
        deadline = time.monotonic() + 15
        servers = [int(pid) for pid in (self.root / "servers").read_text().split()]
        while True:
            events = (self.root / "gpu.log").read_text().split()
            alive = []
            for pid in servers:
                try:
                    os.kill(pid, 0)
                    alive.append(pid)
                except ProcessLookupError:
                    pass
            if not alive and events.count("acquire") == events.count("release"):
                return events
            self.assertLess(time.monotonic(), deadline, (events, alive))
            time.sleep(0.1)

    def wait_ready(self, process):
        deadline = time.monotonic() + 15
        while not (self.root / "ready").exists():
            self.assertIsNone(process.poll(), process.stderr.read() if process.poll() is not None else "")
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.1)

    def test_idle_unload_reacquire_and_exit_status(self):
        process = self.launch("cycle", EXIT_CODE="7", GPU_QUEUE="0.5")
        _, stderr = process.communicate(timeout=60)
        self.assertEqual(process.returncode, 7, stderr)
        events = self.assert_released()
        self.assertEqual(events.count("acquire"), 2)
        self.assertEqual(len((self.root / "servers").read_text().split()), 2)

    def test_moe_serves_flash_next_in_its_default_profile_and_caches_its_pack(self):
        self.env |= {
            "EXPECT_VRAM": "23GiB",
            "EXPECT_CONTEXT": "262144",
            "EXPECT_MODEL": MOE_MODELS["uncensored"][1],
            "EXPECT_DEFAULT": "flash-next-20g",
        }
        for _ in range(2):
            for name in ("gpu.log", "servers"):
                (self.root / name).unlink(missing_ok=True)
            process = self.launch("cycle", "moe", EXIT_CODE="0", GPU_QUEUE="0.5")
            _, stderr = process.communicate(timeout=60)
            self.assertEqual(process.returncode, 0, stderr)
            self.assertIn(MOE_MODELS["uncensored"][0], stderr)
            self.assertEqual(self.assert_released().count("acquire"), 2)
        self.assertEqual((self.root / "pack.log").read_text().split(), ["built"])
        self.assertEqual((self.root / "contexts").read_text().split()[:2], ["262144", "5200"])

    def test_picking_another_profile_reloads_strata_under_its_booking(self):
        self.env |= {
            "EXPECT_VRAM": "any",
            "EXPECT_CONTEXT": "any",
            "EXPECT_MODEL": MOE_MODELS["uncensored"][1],
            "EXPECT_DEFAULT": "flash-next-20g",
        }
        process = self.launch("switch", "moe")
        _, stderr = process.communicate(timeout=60)
        self.assertEqual(process.returncode, 0, stderr)
        self.assert_released()
        self.assertEqual((self.root / "bookings").read_text().split(), ["13GiB", "23GiB"])
        self.assertEqual((self.root / "contexts").read_text().split(), ["131072", "1650", "262144", "5200"])

    def test_bonsai_profile_loads_through_llama_cpp_and_releases_its_booking(self):
        alias, filename = BONSAI_MODEL
        process = self.launch(
            "cycle",
            "bonsai",
            EXIT_CODE="0",
            GPU_QUEUE="0.5",
            EXPECT_VRAM="15GiB",
            EXPECT_MODEL=filename,
            EXPECT_DEFAULT=alias,
            EXPECT_SMALL=alias,
            EXPECT_OUTPUT="16384",
        )
        _, stderr = process.communicate(timeout=60)
        self.assertEqual(process.returncode, 0, stderr)
        self.assertEqual(self.assert_released().count("acquire"), 2)
        self.assertFalse((self.root / "pack.log").exists())

    def test_a_client_resetting_its_connection_prints_nothing(self):
        process = self.launch("reset")
        _, stderr = process.communicate(timeout=60)
        self.assertEqual(process.returncode, 0, stderr)
        self.assertEqual(len(stderr.splitlines()), 1, stderr)
        self.assertIn("loads on demand", stderr)
        (log,) = (self.root / "state" / "qwen-prompt").glob("qwen-opencode-uncensored-*.log")
        log = log.read_text()
        self.assertIn("GET /v1/models", log)
        self.assertNotIn("Traceback", log)

    def test_one_flash_next_runs_at_a_time(self):
        lock = self.root / "cache" / "qwen-prompt" / "strata" / "serve.lock"
        lock.parent.mkdir(parents=True)
        with open(lock, "w") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            waiter = subprocess.Popen(
                [sys.executable, str(LAUNCHER.with_name("qwen_local.py")), "--strata-lock", "true"],
                env=self.env,
                stderr=subprocess.PIPE,
                text=True,
            )
            time.sleep(1)
            self.assertIsNone(waiter.poll())
        _, stderr = waiter.communicate(timeout=15)
        self.assertEqual(waiter.returncode, 0, stderr)
        self.assertIn("Waiting for another Flash-Next to unload", stderr)

    def test_strata_flag_is_refused(self):
        process = self.launch("cycle", "strata")
        _, stderr = process.communicate(timeout=30)
        self.assertEqual(process.returncode, 2)
        self.assertIn("--moe", stderr)
        self.assertFalse((self.root / "gpu.log").exists())

    def test_moe_model_not_ready_starts_nothing(self):
        (self.root / "readiness.json").write_text(
            json.dumps({"entries": {MOE_MODELS["uncensored"][0]: {"status": "missing"}}})
        )
        process = self.launch("cycle", "moe")
        _, stderr = process.communicate(timeout=30)
        self.assertEqual(process.returncode, 1)
        self.assertIn("not ready; no download or fallback attempted", stderr)
        self.assertFalse((self.root / "gpu.log").exists())
        self.assertFalse((self.root / "pack.log").exists())

    def test_termination_stops_server_and_opencode(self):
        for sig in (signal.SIGTERM, signal.SIGHUP):
            with self.subTest(signal=sig):
                for name in ("gpu.log", "servers", "ready"):
                    (self.root / name).unlink(missing_ok=True)
                process = self.launch("hold")
                self.wait_ready(process)
                process.send_signal(sig)
                process.communicate(timeout=60)
                self.assertNotEqual(process.returncode, 0)
                self.assertEqual(self.assert_released().count("acquire"), 1)

    def test_crash_of_launcher_still_releases(self):
        process = self.launch("hold")
        self.wait_ready(process)
        process.kill()
        process.communicate(timeout=30)
        self.assertEqual(self.assert_released().count("acquire"), 1)

    def test_queued_request_cancelled_on_exit(self):
        process = self.launch("hold", GPU_QUEUE="60")
        deadline = time.monotonic() + 15
        log = self.root / "gpu.log"
        while not log.exists() or "queued" not in log.read_text():
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.1)
        process.terminate()
        process.communicate(timeout=30)
        self.assertEqual(log.read_text().split()[::2], ["queued", "cancel"])

    def test_unready_model_starts_nothing(self):
        (self.root / "readiness.json").write_text(
            json.dumps({"entries": {MODELS["uncensored"][0]: {"status": "missing"}}})
        )
        process = self.launch("cycle")
        _, stderr = process.communicate(timeout=30)
        self.assertEqual(process.returncode, 1)
        self.assertIn("not ready; no download or fallback attempted", stderr)
        self.assertFalse((self.root / "gpu.log").exists())

    def launch_stubborn(self, scenario):
        """Launch with the real gpu-run and a server that ignores SIGTERM."""
        nvidia_smi = self.root / "bin" / "nvidia-smi"
        nvidia_smi.write_text("#!/bin/sh\ncase \"$*\" in *query-compute-apps*) ;; *) echo '32768, 1000' ;; esac\n")
        nvidia_smi.chmod(0o700)
        gpu_run = self.root / "bin" / "gpu-run"
        gpu_run.write_text(f'#!/bin/sh\nexec {sys.executable} {os.environ["QWEN_TEST_GPU_SCHEDULER"]} run "$@"\n')
        gpu_run.chmod(0o700)
        self.env.pop("AGENT_SANDBOX_INSTANCE", None)
        self.env["GPU_SCHEDULER_DIR"] = str(self.root / "scheduler")
        return self.launch(
            scenario,
            QWEN_SERVER_STOP_SECONDS="1",
            STUBBORN=str(self.root / "stubborn"),
            BLOCKED=str(self.root / "blocked"),
        )

    def assert_reaped(self):
        self.assertIn("ignored", (self.root / "stubborn").read_text())
        for pid in (self.root / "servers").read_text().split():
            with self.assertRaises(ProcessLookupError, msg="the stubborn server survived"):
                os.kill(int(pid), 0)
        status = subprocess.run(
            [sys.executable, os.environ["QWEN_TEST_GPU_SCHEDULER"], "status", "--json"],
            env=self.env,
            check=True,
            capture_output=True,
            text=True,
        )
        self.assertEqual(json.loads(status.stdout)["jobs"], [], "the lease outlived its workload")

    @unittest.skipUnless(os.environ.get("QWEN_TEST_GPU_SCHEDULER"), "Set QWEN_TEST_GPU_SCHEDULER to gpu_scheduler.py")
    def test_an_unload_reaps_a_server_that_ignores_sigterm_before_releasing(self):
        process = self.launch_stubborn("unload")
        _, stderr = process.communicate(timeout=120)
        self.assertEqual(process.returncode, 0, stderr)
        self.assert_reaped()

    @unittest.skipUnless(os.environ.get("QWEN_TEST_GPU_SCHEDULER"), "Set QWEN_TEST_GPU_SCHEDULER to gpu_scheduler.py")
    def test_exit_with_a_request_open_reaps_a_server_that_ignores_sigterm(self):
        process = self.launch_stubborn("active")
        self.wait_ready(process)
        process.terminate()
        _, stderr = process.communicate(timeout=120)
        self.assertNotEqual(process.returncode, 0, stderr)
        self.assert_reaped()

    def test_refuses_to_nest_in_a_reservation(self):
        self.env["GPU_LEASE_ID"] = "outer"
        process = self.launch("cycle")
        _, stderr = process.communicate(timeout=30)
        self.assertEqual(process.returncode, 1)
        self.assertIn("Already inside a GPU reservation", stderr)


class BoundedLogTest(unittest.TestCase):
    def test_a_stream_past_the_limit_moves_to_one_backup(self):
        from opencode import BoundedLog

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "session.log"
            log = BoundedLog(path, limit=64)
            child = subprocess.Popen(
                [sys.executable, "-c", "import sys; sys.stdout.write('x' * 1000)"], stdout=subprocess.PIPE
            )
            log.follow(child.stdout)
            child.wait()
            log.close()
            self.assertEqual(path.stat().st_size, 1000 % 64)
            self.assertEqual(Path(f"{path}.1").stat().st_size, 64)
            log.write(b"after close is dropped")
            self.assertEqual(path.stat().st_size, 1000 % 64)


class SessionLogTest(unittest.TestCase):
    def old_sessions(self, state, count):
        sessions = []
        for n in range(count):
            old = state / f"qwen-opencode-regular-20260101-0000{n:02}-old{n}.log"
            old.write_text("old")
            Path(f"{old}.1").write_text("old")
            os.utime(old, (n, n))
            sessions.append(old)
        return sessions

    def test_only_the_newest_logs_of_the_launcher_are_kept(self):
        from opencode import session_log

        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)
            sessions = self.old_sessions(state, 12)
            other = state / "qwen-opencode-regular-moe-20260101-000000-abc.log"
            other.write_text("other launcher")
            os.utime(other, (0, 0))
            path, lock = session_log(state, "qwen-opencode-regular", kept=4)
            os.close(lock)
            self.assertEqual(path.read_bytes(), b"")
            left = sorted(state.glob("qwen-opencode-regular-2*.log"))
            self.assertEqual(left, sorted([*sessions[9:], path]))
            self.assertEqual(len(list(state.glob("qwen-opencode-regular-2*.log.1"))), 3)
            self.assertTrue(other.exists())

    def test_a_running_session_keeps_its_log_however_old(self):
        from opencode import session_log

        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)
            path, lock = session_log(state, "qwen-opencode-regular")
            os.utime(path, (0, 0))
            for _ in range(12):
                _, newer = session_log(state, "qwen-opencode-regular", kept=4)
                os.close(newer)
            self.assertTrue(path.exists())
            self.assertEqual(len(list(state.glob("qwen-opencode-regular-*.log"))), 5)
            os.close(lock)
            for _ in range(4):
                _, newer = session_log(state, "qwen-opencode-regular", kept=4)
                os.close(newer)
            self.assertFalse(path.exists(), "a finished session's log is pruned like any other")
            self.assertFalse(path.with_suffix(".lock").exists())

    def test_sessions_with_the_same_time_and_pid_get_distinct_logs(self):
        from unittest import mock

        import opencode

        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)
            with mock.patch.object(opencode.time, "strftime", return_value="20260101-000000"):
                sessions = [opencode.session_log(state, "qwen-opencode-regular") for _ in range(5)]
            self.assertEqual(len({path for path, _ in sessions}), 5)
            for _, lock in sessions:
                os.close(lock)

    def test_pruning_tolerates_logs_vanishing_underneath_it(self):
        from unittest import mock

        import opencode

        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)
            sessions = self.old_sessions(state, 6)
            original = Path.stat

            def racing(path, *args, **kwargs):
                if path == sessions[0]:
                    path.unlink(missing_ok=True)
                return original(path, *args, **kwargs)

            with mock.patch.object(Path, "stat", racing):
                path, lock = opencode.session_log(state, "qwen-opencode-regular", kept=2)
            os.close(lock)
            self.assertEqual(sorted(state.glob("qwen-opencode-regular-*.log")), sorted([sessions[5], path]))


if __name__ == "__main__":
    unittest.main()
