import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tarfile
import threading
import time
import urllib.request
import uuid

TOO_SMALL = 99
LOG_BYTES = 4 * 2**20
TAIL_BYTES = 2000


class Dropped(Exception):
    pass


class Machine:
    def __init__(self, root, options):
        self.root, self.options = root, options
        self.code, self.files, self.jobs = root / "code", root / "files", root / "jobs"
        self.inbox, self.blobs, self.parts = root / "inbox", root / "blobs", root / "parts"
        self.lock = threading.Lock()
        self.need = {}
        self.values = {"phase": "waiting", "env": None, "card": card(), "job": None}
        for folder in (self.code, self.files, self.jobs, self.inbox, self.blobs, self.parts):
            folder.mkdir(parents=True, exist_ok=True)
        self.until = time.monotonic() + options["idle_s"]
        self.publish()

    def publish(self, **values):
        with self.lock:
            self.values.update(values)
            need = [{"ticket": ticket, **wanted} for ticket, wanted in self.need.items()]
            replace(self.root / "status.json", json.dumps({**self.values, "need": need}).encode())

    def ask(self, sha256):
        ticket = str(uuid.uuid4())
        with self.lock:
            self.need[ticket] = {"sha256": sha256, "have": []}
        self.publish()
        return ticket

    def arrived(self, ticket, size):
        """Lets a broker that restarted go on with the parts that are missing."""
        most, have = self.options["part_bytes"], []
        for i in range(-(-size // most)):
            try:
                # The file API creates a part before it writes it.
                if (self.blobs / f"{ticket}.{i}").stat().st_size == min(most, size - i * most):
                    have.append(i)
            except FileNotFoundError:
                pass
        with self.lock:
            changed = self.need[ticket]["have"] != have
            self.need[ticket]["have"] = have
        if changed:
            self.publish()

    def answered(self, ticket):
        with self.lock:
            self.need.pop(ticket, None)
        self.publish()

    def request(self, name):
        try:
            return json.loads((self.inbox / name).read_text())
        except (FileNotFoundError, ValueError):  # The file API creates a file before it writes the content.
            return None

    def receive(self, entry, target, dropped=lambda: False):
        target.parent.mkdir(parents=True, exist_ok=True)
        draft = target.with_name(f".{target.name}.{uuid.uuid4()}")
        for _ in range(5):
            ticket = self.ask(entry["sha256"])
            ready = self.blobs / f"{ticket}.ready"
            try:
                while not (ready.exists() and ready.read_text()):
                    if dropped():
                        raise Dropped
                    self.arrived(ticket, entry["size"])
                    time.sleep(self.options["every_s"])
                # Before the parts go, or a broker that restarts now would send them again.
                self.answered(ticket)
                digest, size = hashlib.sha256(), 0
                with draft.open("wb") as copy:
                    for i in range(int(ready.read_text())):
                        part = self.blobs / f"{ticket}.{i}"
                        block = part.read_bytes()
                        digest.update(block)
                        size += len(block)
                        copy.write(block)
                        part.unlink()
            finally:
                self.answered(ticket)
            if size == entry["size"] and digest.hexdigest() == entry["sha256"]:
                draft.replace(target)
                return
            draft.unlink()
        raise RuntimeError(f"{target.name} arrived damaged five times")

    def unpack(self, entry, folder, dropped=lambda: False):
        if entry is None:
            return
        archive = self.blobs / f"{uuid.uuid4()}.tar.gz"
        self.receive(entry, archive, dropped)
        with tarfile.open(archive) as pack:
            pack.extractall(folder, filter="data")
        archive.unlink()

    def run(self, command, log, limit, extra=None, dropped=lambda: False, stop=lambda: False, tail=lambda text: None):
        marker = str(uuid.uuid4())
        env = {
            **os.environ,
            "COLAB_CODE": str(self.code),
            "COLAB_FILES": str(self.files),
            "COLAB_GPU": self.values["env"]["gpu"],
            "COLAB_RUN_MARKER": marker,
            **(extra or {}),
        }
        end, shown = time.monotonic() + limit, None
        with log.open("ab") as stream:
            running = subprocess.Popen(
                ["bash", "-c", command],
                cwd=self.code,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=stream,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        try:
            while running.poll() is None:
                if dropped():
                    raise Dropped
                if stop():
                    return None, False
                if time.monotonic() > end:
                    return None, True
                text = read_tail(log, TAIL_BYTES)
                if text != shown:
                    shown = text
                    tail(text.decode(errors="replace"))
                time.sleep(self.options["every_s"])
            return running.returncode, False
        finally:
            if running.poll() is None:
                os.killpg(running.pid, signal.SIGKILL)
                running.wait()
            if extra is not None:
                kill_marked(marker)

    def setup(self, env):
        log = self.root / "setup.log"
        self.values["env"] = {"key": env["key"], "gpu": env["gpu"]}
        started, failures = time.monotonic(), []
        self.until = started + env["setup_s"] + self.options["idle_s"]
        self.publish(phase="setup")

        def fetch(entry):
            try:
                self.receive(entry, self.files / entry["name"])
            except Exception as error:
                failures.append(f"{type(error).__name__}: {error}")

        arriving = [threading.Thread(target=fetch, args=(entry,), daemon=True) for entry in env["files"]]
        for thread in arriving:
            thread.start()
        try:
            self.unpack(env["code"], self.code)
            if env["setup"]:
                code, late = self.run(env["setup"], log, env["setup_s"], stop=lambda: bool(failures))
                if late:
                    raise RuntimeError("Setup passed its time limit")
                if code:
                    raise RuntimeError(f"Setup stopped with exit code {code}")
            while any(thread.is_alive() for thread in arriving) and not failures:
                if time.monotonic() - started > env["setup_s"]:
                    raise RuntimeError("The files took too long to arrive")
                time.sleep(self.options["every_s"])
            if failures:
                raise RuntimeError(failures[0])
        except Exception as error:
            packed = self.pack("setup", None, log, 0)
            self.publish(phase="failed", error=f"{type(error).__name__}: {error}"[:1000], log=packed["log"])
            return
        self.publish(phase="ready", setup_s=round(time.monotonic() - started, 1))

    def pack(self, name, out, log, most):
        part, folder = self.options["part_bytes"], self.parts / name
        shutil.rmtree(folder, ignore_errors=True)
        folder.mkdir(parents=True)

        def split(index, stream):
            digest, size, i = hashlib.sha256(), 0, 0
            while block := stream.read(part):
                digest.update(block)
                (folder / f"{index}.{i}").write_bytes(block)
                size, i = size + len(block), i + 1
            return {"size": size, "sha256": digest.hexdigest()}

        packed = {"files": [], "log": None, "error": None}
        if log.exists():
            with log.open("rb") as stream:
                stream.seek(max(0, log.stat().st_size - LOG_BYTES))
                packed["log"] = split("log", stream)
        found = sorted(path for path in out.rglob("*") if path.is_file() and not path.is_symlink()) if out else []
        if len(found) > self.options["most_files"] or sum(path.stat().st_size for path in found) > most:
            packed["error"] = "The results are too many or too large"
            return packed
        for index, path in enumerate(found):
            with path.open("rb") as stream:
                packed["files"].append({"path": path.relative_to(out).as_posix(), **split(index, stream)})
        return packed

    def make(self, name, job):
        folder, started = self.jobs / name, time.monotonic()
        log, out = folder / "job.log", folder / "out"
        out.mkdir(parents=True)
        self.until = started + job["limit_s"] + self.options["idle_s"]
        dropped = (self.inbox / f"{name}.taken").exists
        state = {"id": name, "phase": "input"}

        def show(**values):
            state.update(values)
            self.publish(job=dict(state))

        show()
        try:
            self.unpack(job["input"], folder / "input", dropped)
            (folder / "input").mkdir(exist_ok=True)
            (folder / "settings.json").write_text(json.dumps(job["settings"]))
            show(phase="run")
            begun = time.monotonic()
            code, late = self.run(
                job["run"],
                log,
                job["limit_s"],
                dropped=dropped,
                tail=lambda text: show(tail=text),
                extra={
                    "COLAB_INPUT": str(folder / "input"),
                    "COLAB_SETTINGS": str(folder / "settings.json"),
                    "COLAB_OUT": str(out),
                },
            )
            show(phase="pack", seconds=round(time.monotonic() - begun, 1))
            show(phase="done", exit=code, late=late, **self.pack(name, out, log, job["most_bytes"]))
        except Dropped:
            show(phase="dropped")
        except Exception as error:
            show(
                phase="done", exit=None, late=False, error=f"{type(error).__name__}: {error}"[:1000], files=[], log=None
            )

    def clean(self):
        for taken in self.inbox.glob("*.taken"):
            name = taken.stem
            shutil.rmtree(self.jobs / name, ignore_errors=True)
            shutil.rmtree(self.parts / name, ignore_errors=True)
            (self.inbox / f"{name}.json").unlink(missing_ok=True)
            if self.values["job"] and self.values["job"]["id"] == name:
                self.publish(job=None)
            taken.unlink()

    def work(self):
        while not (env := self.request("env.json")):
            time.sleep(self.options["every_s"])
        self.setup(env)
        if self.values["phase"] != "ready":
            return
        self.until = time.monotonic() + self.options["idle_s"]
        while True:
            self.clean()
            for path in self.inbox.glob("*.json"):
                if path.name == "env.json" or (self.jobs / path.stem).exists():
                    continue
                if job := self.request(path.name):
                    self.make(path.stem, {**job, "run": env["run"]})
                    self.until = time.monotonic() + self.options["idle_s"]
                    break
            time.sleep(self.options["every_s"])

    def doing(self):
        job = self.values["job"]
        return job["phase"] if job else self.values["phase"]

    def watch(self):
        heard, last = time.monotonic(), None
        spoke, told = 0, None
        while True:
            try:
                seen = (self.root / "lease").read_text()
            except OSError:
                seen = last
            now = time.monotonic()
            if seen != last:
                heard, last = now, seen
            over = "lease" if now - heard > self.options["lease_s"] else "time" if now > self.until else None
            doing = f"releasing {over}" if over else self.doing()
            if doing != told or now - spoke >= self.options["say_s"]:
                say(doing)
                if over and doing != told:
                    time.sleep(3 * self.options["every_s"])  # So that the line still gets out.
                spoke, told = now, doing
            if over:
                try:
                    # The local service google.colab.runtime.unassign() uses, without needing a notebook page.
                    request = urllib.request.Request(f"http://{os.environ['TBE_RUNTIME_ADDR']}/unassign", method="POST")
                    urllib.request.urlopen(request, timeout=30).close()
                    say("released")
                    return
                except OSError as error:
                    note(f"release failed, trying again: {error}")
            time.sleep(self.options["every_s"])


def note(text):
    # A full disk must not end the loop that releases the machine.
    try:
        sys.stdout.write(f"{text}\n")
    except OSError:
        pass


def say(what):
    note(f"colab-job {time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} {what}")


def replace(path, data):
    draft = path.with_suffix(".draft")
    draft.write_bytes(data)
    draft.replace(path)


def read_tail(path, size):
    with path.open("rb") as stream:
        stream.seek(max(0, path.stat().st_size - size))
        return stream.read(size)


def kill_marked(marker):
    wanted = f"COLAB_RUN_MARKER={marker}".encode()
    for _ in range(20):
        found = False
        for process in Path("/proc").glob("[0-9]*"):
            try:
                if wanted in (process / "environ").read_bytes().split(b"\0"):
                    os.kill(int(process.name), signal.SIGKILL)
                    found = True
            except OSError:
                pass
        if not found:
            return
        time.sleep(0.05)


def card():
    try:
        query = ["nvidia-smi", "--query-gpu=name,memory.total,driver_version", "--format=csv,noheader"]
        return subprocess.run(query, check=True, capture_output=True, text=True).stdout.strip()[:200]
    except (OSError, subprocess.CalledProcessError):
        return "unknown"


def main():
    root = Path(sys.argv[1])
    root.mkdir(parents=True, exist_ok=True)
    started = root / "started"
    try:
        with started.open("x") as file:
            file.write(str(os.getpid()))
    except FileExistsError:
        # A second cell takes the place of one whose kernel died, and stays as busy as the program.
        while (first := started.read_text()) and Path(f"/proc/{first}").exists():
            time.sleep(1)
        return
    machine = Machine(root, json.loads(sys.argv[2]))
    threading.Thread(target=machine.work, daemon=True).start()
    machine.watch()


if __name__ == "__main__":
    main()
