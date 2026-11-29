import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from gpu_scheduler import (
    Scheduler,
    admission_reason,
    ATTRIBUTION_UNAVAILABLE,
    decode_stop_reason,
    memory_size,
    gpu_snapshot,
    host_gpu_snapshot,
    validate_snapshot,
)


SCRIPT = str(Path(__file__).with_name("gpu_scheduler.py"))


class AdmissionTests(unittest.TestCase):
    def job(self, name, mode="shared", vram=4096, state="waiting", game=False, order=1):
        return dict(id=name, label=name, mode=mode, vram_mib=vram, state=state, game=game, created_ns=order)

    def test_shared_reservations_account_for_grants_not_yet_allocated(self):
        active = self.job("first", vram=20000, state="running")
        second = self.job("second", vram=10000)
        self.assertIn("insufficient", admission_reason(second, [active, second], (32768, 1000), 4096))
        second["vram_mib"] = 4096
        self.assertIsNone(admission_reason(second, [active, second], (32768, 1000), 4096))

    def test_unmanaged_memory_is_counted(self):
        job = self.job("new", vram=8000)
        self.assertIn("insufficient", admission_reason(job, [job], (32768, 26000), 4096))

    def test_unallocated_grant_cannot_overlap_unmanaged_memory(self):
        active = self.job("first", vram=4096, state="running")
        second = self.job("second", vram=4096)
        self.assertIn("insufficient", admission_reason(second, [active, second], (32768, 26000), 4096))

    def test_loaded_model_is_counted_once_with_inference_capacity_reserved(self):
        active = self.job("model", vram=24 * 1024, state="running")
        small = self.job("small", vram=2 * 1024)
        allocations = {"model": 20 * 1024}
        self.assertIsNone(admission_reason(small, [active, small], (32768, 21 * 1024), 4096, allocations))
        # Five GiB physically fits beside the weights, but consumes reserved inference memory.
        small["vram_mib"] = 5 * 1024
        self.assertIn("insufficient", admission_reason(small, [active, small], (32768, 21 * 1024), 4096, allocations))

    def test_over_budget_usage_and_unmanaged_memory_still_count(self):
        active = self.job("model", vram=20 * 1024, state="running")
        small = self.job("small", vram=4 * 1024)
        self.assertIn(
            "insufficient", admission_reason(small, [active, small], (32768, 27 * 1024), 4096, {"model": 26 * 1024})
        )
        self.assertIn(
            "insufficient", admission_reason(small, [active, small], (32768, 29 * 1024), 4096, {"model": 20 * 1024})
        )

    def test_unknown_leases_do_not_credit_unmanaged_memory(self):
        active = self.job("model", vram=4096, state="running")
        small = self.job("small", vram=4096)
        self.assertIn(
            "insufficient", admission_reason(small, [active, small], (32768, 26000), 4096, {"retired": 20000})
        )

    def test_exclusive_waits_for_leases_and_resident_memory(self):
        exclusive = self.job("video", mode="exclusive")
        active = self.job("small", state="running")
        self.assertIn("active shared", admission_reason(exclusive, [active, exclusive], (32768, 1000), 4096))
        self.assertIn("still in use", admission_reason(exclusive, [exclusive], (32768, 8000), 4096))
        self.assertIsNone(admission_reason(exclusive, [exclusive], (32768, 1000), 4096))

    def test_game_prevents_new_model_admissions(self):
        model = self.job("model", order=1)
        game = self.job("game", mode="exclusive", game=True, order=2)
        self.assertIn("behind game", admission_reason(model, [model, game], (32768, 1000), 4096))
        self.assertIsNone(admission_reason(game, [model, game], (32768, 1000), 4096))

    def test_fifo_exclusive_is_not_starved_by_small_jobs(self):
        exclusive = self.job("video", mode="exclusive", order=1)
        small = self.job("small", order=2)
        self.assertIn("behind video", admission_reason(small, [exclusive, small], (32768, 1000), 4096))

    def test_oversized_job_is_rejected(self):
        job = self.job("huge", vram=32000)
        with self.assertRaises(ValueError):
            admission_reason(job, [job], (32768, 1000), 4096)

    def test_decoders_yield_to_games_and_their_budget(self):
        decoder = self.job("decoder", mode="decode", vram=1536, state="running")
        self.assertIsNone(decode_stop_reason(decoder, [decoder], {"decoder": 900}))
        # A valid snapshot without the decoder's process means CUDA is not initialised yet.
        self.assertIsNone(decode_stop_reason(decoder, [decoder], {}))
        self.assertEqual(decode_stop_reason(decoder, [decoder], None), ATTRIBUTION_UNAVAILABLE)
        waiting = self.job("waiting", mode="decode", vram=1536)
        self.assertEqual(admission_reason(waiting, [waiting], (32768, 1000), 4096), ATTRIBUTION_UNAVAILABLE)
        self.assertIsNone(admission_reason(waiting, [waiting], (32768, 1000), 4096, {}))
        self.assertIn("decode budget", decode_stop_reason(decoder, [decoder], {"decoder": 2000}))
        game = self.job("game", mode="exclusive", vram=None, game=True)
        self.assertIn("game", decode_stop_reason(decoder, [decoder, game], {}))
        video = self.job("video", mode="exclusive", vram=None)
        self.assertIsNone(decode_stop_reason(decoder, [decoder, video], {}))

    def test_memory_units(self):
        self.assertEqual(memory_size("1.5GiB"), 1536)
        self.assertEqual(memory_size("1MiB"), 1)


class IntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.directory = self.root / "leases"
        self.memory = self.root / "memory"
        self.memory.write_text("32768, 1000\n")
        self.compute = self.root / "compute"
        self.compute.write_text("")
        probe = self.root / "nvidia-smi"
        probe.write_text(
            f"#!{sys.executable}\nimport sys\nfrom pathlib import Path\n"
            f"if any('query-compute-apps' in arg for arg in sys.argv):\n    print(Path({str(self.compute)!r}).read_text())\n"
            f"else:\n    print(('GPU-test, ' if any('query-gpu=uuid' in arg for arg in sys.argv) else '') + Path({str(self.memory)!r}).read_text())\n"
        )
        probe.chmod(0o755)
        self.env = {
            **os.environ,
            "PATH": f"{self.root}:{os.environ['PATH']}",
            "GPU_SCHEDULER_DIR": str(self.directory),
        }
        self.env.pop("GPU_LEASE_ID", None)
        self.env.pop("AGENT_SANDBOX_INSTANCE", None)
        self.processes = []
        self.telemetry = None
        self.addCleanup(self.stop_processes)

    def stop_processes(self):
        for process in self.processes:
            if process.poll() is None:
                process.terminate()
            try:
                process.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.communicate()

    def start(self, name, *options, code=None, action="run"):
        code = code or "import time; time.sleep(30)"
        process = subprocess.Popen(
            [sys.executable, SCRIPT, action, "--name", name, *options, "--", sys.executable, "-c", code],
            env=self.env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.processes.append(process)
        return process

    def jobs(self):
        result = subprocess.run(
            [sys.executable, SCRIPT, "status", "--json"],
            env=self.env,
            check=True,
            capture_output=True,
            text=True,
        )
        return json.loads(result.stdout)["jobs"]

    def wait_for(self, predicate):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            jobs = self.jobs()
            if predicate(jobs):
                return jobs
            time.sleep(0.05)
        self.fail(f"Timed out waiting for expected leases: {jobs}")

    def start_telemetry(self):
        if self.telemetry:
            return self.telemetry
        self.directory.mkdir(exist_ok=True)
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.addCleanup(listener.close)
        listener.bind(str(self.directory / "telemetry.sock"))
        listener.listen(16)
        bootstrap = (
            "import os, sys; "
            f"os.dup2({listener.fileno()}, 3); os.set_inheritable(3, True); "
            "os.environ['LISTEN_PID'] = str(os.getpid()); os.environ['LISTEN_FDS'] = '1'; "
            "os.execv(sys.executable, [sys.executable, sys.argv[1], 'serve-telemetry'])"
        )
        process = subprocess.Popen(
            [sys.executable, "-c", bootstrap, SCRIPT],
            env=self.env,
            pass_fds=(listener.fileno(),),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.processes.append(process)
        self.telemetry = process
        return process

    def test_host_attribution_allows_loaded_models_to_share_across_clients(self):
        self.start_telemetry()
        marker = self.root / "worker-pid"
        self.start(
            "large",
            "--vram",
            "24GiB",
            code=(
                f"import os, time; from pathlib import Path; Path({str(marker)!r}).write_text(str(os.getpid())); time.sleep(30)"
            ),
        )
        self.wait_for(lambda jobs: marker.exists())
        self.memory.write_text("32768, 21504\n")
        self.compute.write_text(f"GPU-test, {marker.read_text()}, 20480\n")
        self.start("small", "--vram", "2GiB")
        jobs = self.wait_for(lambda jobs: len(jobs) == 2 and all(j["state"] == "running" for j in jobs))
        self.assertEqual(next(j for j in jobs if j["label"] == "large")["allocated_mib"], 20480)

    def test_unreadable_host_process_and_missing_metrics_get_no_credit(self):
        self.start_telemetry()
        self.memory.write_text("32768, 26000\n")
        self.compute.write_text("GPU-test, 999999999, 20000\nGPU-other, 1, 20000\nGPU-test, 1, [N/A]\n")
        blocked = self.start("blocked", "--vram", "8GiB", "--timeout", "0.1")
        _, error = blocked.communicate(timeout=5)
        self.assertNotEqual(blocked.returncode, 0)
        self.assertIn("insufficient", error)

    def test_invalid_attribution_falls_back_to_aggregate_usage(self):
        self.start_telemetry()
        self.compute.write_text("malformed telemetry\n")
        scheduler = Scheduler(self.directory)
        self.addCleanup(os.close, scheduler.mutex)
        with patch.dict(os.environ, self.env):
            self.assertEqual(gpu_snapshot(scheduler), ((32768, 1000), None))

    def test_concurrent_shared_jobs_and_exclusive_barrier(self):
        one = self.start("one", "--vram", "4GiB")
        self.wait_for(lambda jobs: any(j["label"] == "one" and j["state"] == "running" for j in jobs))
        two = self.start("two", "--vram", "4GiB")
        self.wait_for(lambda jobs: len(jobs) == 2 and all(j["state"] == "running" for j in jobs))
        exclusive = self.start("video", "--exclusive")
        self.wait_for(lambda jobs: any(j["label"] == "video" and j["state"] == "waiting" for j in jobs))
        later = self.start("later", "--vram", "1GiB")
        self.wait_for(lambda jobs: len(jobs) == 4)
        one.terminate()
        two.terminate()
        one.wait(timeout=5)
        two.wait(timeout=5)
        jobs = self.wait_for(lambda jobs: any(j["label"] == "video" and j["state"] == "running" for j in jobs))
        self.assertEqual(next(j for j in jobs if j["label"] == "later")["state"], "waiting")
        exclusive.terminate()
        exclusive.wait(timeout=5)
        self.wait_for(lambda jobs: len(jobs) == 1 and jobs[0]["state"] == "running")
        later.terminate()
        later.wait(timeout=5)
        self.assertEqual(self.jobs(), [])

    def test_queued_game_has_priority_and_cancellation_unblocks_queue(self):
        active = self.start("active", "--exclusive")
        self.wait_for(lambda jobs: jobs and jobs[0]["state"] == "running")
        self.start("video", "--exclusive")
        self.wait_for(lambda jobs: len(jobs) == 2)
        game = self.start("game", action="game")
        self.wait_for(lambda jobs: len(jobs) == 3)
        active.terminate()
        active.wait(timeout=5)
        jobs = self.wait_for(lambda jobs: any(j["label"] == "game" and j["state"] == "running" for j in jobs))
        self.assertEqual(next(j for j in jobs if j["label"] == "video")["state"], "waiting")
        game.terminate()
        game.wait(timeout=5)
        self.wait_for(lambda jobs: len(jobs) == 1 and jobs[0]["label"] == "video" and jobs[0]["state"] == "running")

    def test_dead_waiter_is_reaped(self):
        self.start("active", "--exclusive")
        self.wait_for(lambda jobs: jobs and jobs[0]["state"] == "running")
        waiter = self.start("cancelled", "--exclusive")
        self.wait_for(lambda jobs: len(jobs) == 2)
        waiter.kill()
        waiter.wait(timeout=5)
        self.assertEqual([job["label"] for job in self.jobs()], ["active"])

    def test_missing_telemetry_fails_closed_and_times_out(self):
        self.memory.write_text("not available")
        marker = self.root / "started"
        process = self.start("blocked", "--exclusive", "--timeout", "0.1", code=f"open({str(marker)!r}, 'w').close()")
        _, error = process.communicate(timeout=5)
        self.assertNotEqual(process.returncode, 0)
        self.assertIn("telemetry unavailable", error)
        self.assertFalse(marker.exists())
        self.assertEqual(self.jobs(), [])

    def decoder(self, name, *options, code=None, telemetry=True):
        if telemetry:
            self.start_telemetry()
        return self.start(name, *options, code=code, action="decode")

    def test_decoder_is_refused_without_attribution(self):
        decoder = self.decoder("decoder", telemetry=False)
        _, error = decoder.communicate(timeout=5)
        self.assertEqual(decoder.returncode, 75)
        self.assertIn("attribution is unavailable", error)
        self.assertEqual(self.jobs(), [])

    def test_decoder_is_stopped_when_attribution_is_lost(self):
        decoder = self.decoder("decoder")
        self.wait_for(lambda jobs: any(j["state"] == "running" for j in jobs))
        self.compute.write_text("malformed telemetry\n")
        self.memory.write_text("32768, 32000\n")
        _, error = decoder.communicate(timeout=10)
        self.assertEqual(decoder.returncode, 75)
        self.assertIn("attribution is unavailable", error)

    def test_decoders_reserve_the_last_space_atomically(self):
        self.memory.write_text("32768, 30000\n")
        first = self.decoder("first")
        self.wait_for(lambda jobs: any(j["label"] == "first" and j["state"] == "running" for j in jobs))
        second = self.decoder("second", "--timeout", "0.3")
        _, error = second.communicate(timeout=5)
        self.assertEqual(second.returncode, 75)
        self.assertIn("insufficient", error)
        self.assertIn("decode on the CPU", error)
        first.terminate()
        first.wait(timeout=5)
        self.assertEqual(self.jobs(), [])

    def test_running_decoders_hold_off_exclusive_admission(self):
        decoder = self.decoder("decoder")
        self.wait_for(lambda jobs: any(j["state"] == "running" for j in jobs))
        video = self.start("video", "--exclusive")
        jobs = self.wait_for(lambda jobs: len(jobs) == 2)
        self.assertEqual(next(j for j in jobs if j["label"] == "video")["state"], "waiting")
        self.assertIn("active shared", next(j for j in jobs if j["label"] == "video")["reason"])
        later = self.decoder("later", "--timeout", "0.3")
        _, error = later.communicate(timeout=5)
        self.assertEqual(later.returncode, 75)
        self.assertIn("behind video", error)
        decoder.terminate()
        decoder.wait(timeout=5)
        self.wait_for(lambda jobs: len(jobs) == 1 and jobs[0]["label"] == "video" and jobs[0]["state"] == "running")
        video.terminate()
        video.wait(timeout=5)

    def test_exclusive_workload_blocks_new_decoders(self):
        self.start("video", "--exclusive")
        self.wait_for(lambda jobs: jobs and jobs[0]["state"] == "running")
        decoder = self.decoder("decoder", "--timeout", "0.3")
        _, error = decoder.communicate(timeout=5)
        self.assertEqual(decoder.returncode, 75)
        self.assertIn("exclusive workload", error)

    def test_waiting_game_preempts_running_decoders(self):
        marker = self.root / "terminated"
        decoder = self.decoder(
            "decoder",
            code=(
                "import signal, sys, time\n"
                f"signal.signal(signal.SIGTERM, lambda *_: (open({str(marker)!r}, 'w').close(), sys.exit(0)))\n"
                "time.sleep(30)"
            ),
        )
        self.wait_for(lambda jobs: any(j["state"] == "running" for j in jobs))
        self.start("game", action="game")
        _, error = decoder.communicate(timeout=10)
        self.assertEqual(decoder.returncode, 75)
        self.assertIn("a game needs the GPU", error)
        self.assertTrue(marker.exists())
        self.wait_for(lambda jobs: len(jobs) == 1 and jobs[0]["label"] == "game" and jobs[0]["state"] == "running")

    def test_decoder_over_budget_is_stopped(self):
        self.start_telemetry()
        marker = self.root / "decoder-pid"
        decoder = self.decoder(
            "heavy",
            code=f"import os, time; from pathlib import Path; Path({str(marker)!r}).write_text(str(os.getpid())); time.sleep(30)",
        )
        self.wait_for(lambda jobs: marker.exists())
        self.memory.write_text("32768, 6000\n")
        self.compute.write_text(f"GPU-test, {marker.read_text()}, 2000\n")
        _, error = decoder.communicate(timeout=10)
        self.assertEqual(decoder.returncode, 75)
        self.assertIn("over the 1536 MiB decode budget", error)

    def test_decoder_inside_a_lease_runs_directly(self):
        env = {**self.env, "GPU_LEASE_ID": "0" * 32}
        result = subprocess.run(
            [
                sys.executable,
                SCRIPT,
                "decode",
                "--",
                sys.executable,
                "-c",
                "import os; raise SystemExit(os.environ['GPU_LEASE_ID'] == '0' * 32 and 7)",
            ],
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(result.returncode, 7)
        self.assertEqual(self.jobs(), [])

    def test_decoder_exit_status_and_lease_are_passed_through(self):
        process = self.decoder(
            "exit", code="import os; raise SystemExit(5 if len(os.environ['GPU_LEASE_ID']) == 32 else 1)"
        )
        process.communicate(timeout=10)
        self.assertEqual(process.returncode, 5)
        self.assertEqual(self.jobs(), [])

    def test_exit_status_and_signal_are_preserved(self):
        process = self.start("exit", "--exclusive", code="raise SystemExit(7)")
        process.communicate(timeout=5)
        self.assertEqual(process.returncode, 7)
        process = self.start("signal", "--exclusive")
        self.wait_for(lambda jobs: any(j["label"] == "signal" and j["state"] == "running" for j in jobs))
        process.terminate()
        process.communicate(timeout=5)
        self.assertEqual(process.returncode, 128 + signal.SIGTERM)

    def test_kill_after_reaps_a_workload_that_ignores_sigterm_in_another_session(self):
        pids = self.root / "pids"
        stubborn = "import os, signal, time\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
        child = stubborn + f"open({str(pids)!r}, 'a').write(f'{{os.getpid()}}\\n')\ntime.sleep(60)\n"
        parent = (
            stubborn
            + "import subprocess, sys\n"
            + f"subprocess.Popen([sys.executable, '-c', {child!r}], start_new_session=True)\n"
            + f"open({str(pids)!r}, 'a').write(f'{{os.getpid()}}\\n')\ntime.sleep(60)\n"
        )
        process = self.start("stubborn", "--exclusive", "--kill-after", "1.5", code=parent)
        self.wait_for(lambda jobs: pids.exists() and len(pids.read_text().split()) == 2)
        started = time.monotonic()
        process.terminate()
        time.sleep(0.5)
        self.assertIsNone(process.poll(), "the lease must outlive its workload")
        self.assertEqual(self.jobs()[0]["state"], "running")
        process.communicate(timeout=10)
        self.assertGreaterEqual(time.monotonic() - started, 1.5)
        for pid in map(int, pids.read_text().split()):
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)
        self.assertEqual(self.jobs(), [])

    def test_detached_worker_keeps_reservation_after_launcher_exits(self):
        ready = self.root / "ready"
        release = self.root / "release"
        child = (
            "import time\nfrom pathlib import Path\n"
            f"Path({str(ready)!r}).touch()\n"
            f"while not Path({str(release)!r}).exists():\n    time.sleep(0.05)\n"
        )
        self.addCleanup(release.touch)
        parent = f"import subprocess, sys; subprocess.Popen([sys.executable, '-c', {child!r}], start_new_session=True)"
        process = self.start("detached", "--exclusive", code=parent)
        self.wait_for(lambda jobs: ready.exists())
        self.assertIsNone(process.poll())
        self.assertEqual(self.jobs()[0]["state"], "running")
        release.touch()
        process.communicate(timeout=5)
        self.assertEqual(process.returncode, 0)
        self.assertEqual(self.jobs(), [])

    def fake_orca(self):
        calls = self.root / "orca-calls"
        orca = self.root / "orca"
        orca.write_text(
            f"#!{sys.executable}\nimport json, sys, time\n"
            f"open({str(calls)!r}, 'a').write(json.dumps(sys.argv[1:]) + '\\n')\n"
            "if '--wait' in sys.argv:\n    time.sleep(30)\n"
            "elif '--full' in sys.argv:\n    print(json.dumps({'ok': True, 'result': {'dispatchId': 'ctx_test'}}))\n"
        )
        orca.chmod(0o755)
        self.env["ORCA_CLI_COMMAND"] = str(orca)
        self.env["ORCA_AGENT_SESSION_ID"] = "session"
        return calls

    def orca_calls(self, calls):
        return [json.loads(line) for line in calls.read_text().splitlines()] if calls.exists() else []

    def test_background_holds_worker_wait_and_mails_result(self):
        calls = self.fake_orca()
        release = self.root / "release"
        self.addCleanup(release.touch)
        code = f"import time\nfrom pathlib import Path\nprint('rendered')\nwhile not Path({str(release)!r}).exists():\n    time.sleep(0.05)"
        process = self.start("render", "--exclusive", "--background", "--log", str(self.root / "log"), code=code)
        out, err = process.communicate(timeout=10)
        self.assertEqual(process.returncode, 0, err)
        self.assertIn("ctx_test", out)
        self.assertEqual(self.jobs()[0]["state"], "running")
        waits = [c for c in self.orca_calls(calls) if "--wait" in c]
        self.assertTrue(waits and waits[0][waits[0].index("--types") + 1] == "merge_ready")
        release.touch()
        deadline = time.monotonic() + 10
        while not any("send" in c for c in self.orca_calls(calls)) and time.monotonic() < deadline:
            time.sleep(0.05)
        send = next(c for c in self.orca_calls(calls) if "send" in c)
        self.assertEqual(send[send.index("--to") + 1], "dispatch:ctx_test")
        self.assertEqual(send[send.index("--from") + 1], "orca_session_id:session")
        self.assertIn("exit 0", send[send.index("--subject") + 1])
        self.assertIn("rendered", send[send.index("--body") + 1])
        self.wait_for(lambda jobs: jobs == [])

    def test_background_without_orca_worker_refuses(self):
        self.env.pop("ORCA_AGENT_SESSION_ID", None)
        self.env.pop("ORCA_TERMINAL_HANDLE", None)
        process = self.start("render", "--exclusive", "--background")
        _, err = process.communicate(timeout=10)
        self.assertNotEqual(process.returncode, 0)
        self.assertIn("Orca worker", err)
        self.assertEqual(self.jobs(), [])

    def test_sandbox_without_shared_mount_fails_closed(self):
        with patch.dict(os.environ, {"AGENT_SANDBOX_INSTANCE": ""}):
            with self.assertRaisesRegex(RuntimeError, "not mounted"):
                Scheduler(self.root / "missing")


class TelemetryTests(unittest.TestCase):
    def test_invalid_snapshots_cannot_credit_unobserved_memory(self):
        for allocations in [{"a" * 32: 1001}, {"a" * 32: -1}, {"invalid": 1}]:
            with self.subTest(allocations=allocations), self.assertRaises(ValueError):
                validate_snapshot(dict(total_mib=32768, used_mib=1000, allocations_mib=allocations))

    def test_multiple_workers_aggregate_once_and_other_gpus_are_ignored(self):
        lease = "a" * 32
        processes = "GPU-test, 123, 4096\nGPU-test, 456, 2048\nGPU-test, 123, 4096\nGPU-other, 123, 9999\n"
        from io import BytesIO

        with (
            patch(
                "gpu_scheduler.subprocess.run",
                side_effect=[
                    subprocess.CompletedProcess([], 0, processes),
                    subprocess.CompletedProcess([], 0, "GPU-test, 32768, 8000\n"),
                ],
            ),
            patch("gpu_scheduler.Path.stat") as stat,
            patch("gpu_scheduler.Path.open") as opened,
        ):
            stat.return_value.st_uid = os.getuid()
            opened.side_effect = lambda *args: BytesIO(f"GPU_LEASE_ID={lease}\0".encode())
            self.assertEqual(host_gpu_snapshot()["allocations_mib"], {lease: 6144})


if __name__ == "__main__":
    unittest.main()
