{
  inputs,
  lib,
  pkgs,
}:
let
  # A script's process is named after its file, so these show up as `claude`, `game` and `train`.
  hogCode = ''
    import os, signal, sys, time

    def leave(*_):
        if os.fork():
            os._exit(0)
        os.setsid()

    limit, rate = int(sys.argv[1]), int(sys.argv[2])
    if "deaf" in sys.argv:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
    if "leaving" in sys.argv:
        signal.signal(signal.SIGTERM, leave)
    held = []
    while len(held) < limit:
        held.append(bytearray(b"x") * (1 << 20))
        if len(held) % 50 == 0:
            time.sleep(50 / rate)
    time.sleep(10000)
  '';
  hog = pkgs.writeText "hog.py" hogCode;
  python = lib.getExe pkgs.python3Minimal;
  named =
    name:
    pkgs.writeTextFile {
      inherit name;
      executable = true;
      destination = "/bin/${name}";
      text = "#!${python}\n" + hogCode;
    };
  claude = pkgs.writeTextFile {
    name = "claude";
    executable = true;
    destination = "/bin/claude";
    text = ''
      #!${pkgs.runtimeShell}
      while read -r line; do setsid bash -c "$line" >>"$1.log" 2>&1 & done <> "$1"
    '';
  };
  # Python under an agent's name, in a file the host's store doesn't have, so nobody can tell.
  disguised = pkgs.writeShellScript "disguised" ''
    install -D ${python} /home/jesse/bin/claude
    PYTHONHOME=${pkgs.python3Minimal} exec /home/jesse/bin/claude ${hog} "$@"
  '';
  # Keeps both sockets full of callers that never finish a request, asks for the longest answers
  # without pause, and notes how long a closing and the service's slowest answer took.
  crowd = pkgs.writers.writePython3Bin "crowd" { doCheck = false; } ''
    import ctypes, json, socket, threading, time

    ctypes.CDLL(None).mlockall(3)
    HOST = "/run/user/1000/agent-memory/agent-memory.sock"
    SANDBOX = "/run/user/1000/agent-memory/sandbox/agent-memory.sock"

    def connect(path):
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(20)
        s.connect(path)
        return s

    def ask(path, request):
        with connect(path) as s:
            s.sendall(request.encode() + b"\n")
            text = b""
            while not text.endswith(b"\n"):
                more = s.recv(65536)
                if not more:
                    return None
                text += more
            return json.loads(text)

    def silent(path):
        held = []
        while True:
            try:
                held.append(connect(path))
                if len(held) % 2:
                    held[-1].sendall(b'{"what":')
            except OSError:
                pass
            if len(held) > 100:
                held.pop(0).close()
            time.sleep(0.002)

    def noisy():
        while True:
            try:
                ask(SANDBOX, '{"what":"status"}')
                ask(SANDBOX, '{"what":"events","most":200}')
            except OSError:
                pass

    for work in [lambda: silent(HOST), lambda: silent(SANDBOX), noisy, noisy, noisy]:
        threading.Thread(target=work, daemon=True).start()

    slowest, answers, refused, out, closing = 0, 0, 0, None, None
    while closing is None:
        asked = time.monotonic()
        answer = ask(HOST, '{"what":"status"}')
        now = time.monotonic()
        slowest = max(slowest, now - asked)
        answers += 1
        if answer is None:
            refused += 1
            continue
        status = answer["status"]
        if status["state"] != "out":
            out = None
        elif out is None:
            out = asked
        if out and status["being_closed"]:
            closing = now - out
        time.sleep(0.02)
    print(json.dumps({"slowest": slowest, "answers": answers, "refused": refused, "closing": closing}), flush=True)
  '';
  # What a worker's sandbox sees of the service: the one folder and nothing of the user's.
  walled = pkgs.writeShellScriptBin "walled" ''
    exec ${lib.getExe pkgs.bubblewrap} --unshare-all --die-with-parent --proc /proc --dev /dev \
      --ro-bind /nix /nix --ro-bind /run/current-system /run/current-system \
      --ro-bind /run/user/1000/agent-memory/sandbox /run/agent-memory \
      --clearenv --setenv PATH /run/current-system/sw/bin \
      --setenv AGENT_MEMORY_SOCKET /run/agent-memory/agent-memory.sock "$@"
  '';
  orca = pkgs.writeShellScriptBin "orca-ide" ''
    echo "$*" >>/tmp/orca-calls
    case "$*" in
      "automations list"*) echo '{"ok":true,"result":{"automations":[{"id":"a1","name":"Memory"}]}}' ;;
      "automations run a1"*) echo '{"ok":true,"result":{}}' ;;
      *) echo '{"ok":false,"error":{"message":"unexpected"}}' ;;
    esac
  '';
in
pkgs.testers.runNixOSTest {
  name = "agent-memory";
  globalTimeout = 600;
  node.specialArgs = { inherit inputs; };

  nodes.pc = {
    imports = [
      inputs.home-manager.nixosModules.home-manager
      ../../../hosts/common/optional/iets.nix
    ];
    virtualisation = {
      memorySize = 12288;
      cores = 4;
      diskSize = 4096;
      writableStore = true;
      additionalPaths = [
        python
        pkgs.bash
      ];
    };
    # The hogs' pages are all alike and take no room there, so a job can outgrow the memory for a while.
    zramSwap = {
      enable = true;
      memoryPercent = 150;
    };
    nix.settings = {
      experimental-features = [
        "nix-command"
        "flakes"
      ];
      substituters = lib.mkForce [ ];
      sandbox = false;
    };
    systemd.slices.agent.sliceConfig.MemoryMax = "88G";
    systemd.slices.agent-sandbox = {
      wantedBy = [ "multi-user.target" ];
      sliceConfig.MemoryMax = "88G";
    };
    systemd.services.nix-daemon.serviceConfig = {
      Slice = "agent-nix.slice";
      MemoryMax = "38G";
    };
    users.users.jesse = {
      isNormalUser = true;
      uid = 1000;
      linger = true;
    };
    environment.systemPackages = [
      claude
      (named "game")
      (named "train")
      crowd
      walled
      pkgs.agent-memory
      pkgs.jq
    ];
    home-manager.useGlobalPkgs = true;
    home-manager.users.jesse = {
      imports = [ ../../../users/jesse/agent-memory.nix ];
      home.stateVersion = "25.11";
      home.packages = [ orca ];
      services.agent-memory = {
        close = true;
        automation = "Memory";
      };
    };
  };

  testScript = ''
    import datetime
    import json

    AS_JESSE = "sudo -u jesse XDG_RUNTIME_DIR=/run/user/1000 "

    def memory(words):
        return pc.succeed(AS_JESSE + "agent-memory " + words)

    def status():
        return json.loads(memory("status --json"))

    def events():
        return json.loads(memory("events --json"))

    def worker(name, folder):
        pc.succeed(f"install -d -o jesse {folder} && mkfifo /home/jesse/{name} && chown jesse /home/jesse/{name}")
        pc.succeed(
            f"(cd {folder} && exec systemd-run --scope --unit=docker-{name}.scope --slice=agent-sandbox.slice "
            f"--uid=jesse claude /home/jesse/{name}) >/dev/null 2>&1 &"
        )
        pc.wait_until_succeeds(f"pgrep -f 'claude /home/jesse/{name}'")

    def run(name, command):
        pc.succeed(f"echo {command!r} > /home/jesse/{name}")

    def wait_for_job(kind):
        pc.wait_until_succeeds(f"{AS_JESSE} agent-memory status --json | jq -e '.jobs[] | select(.kind == \"{kind}\")'", timeout=60)

    def wait_for_events(count):
        pc.wait_until_succeeds(f"{AS_JESSE} agent-memory events --json | jq -e 'length >= {count}'", timeout=120)
        return events()

    pc.wait_for_unit("multi-user.target")
    pc.wait_for_file("/run/user/1000/agent-memory/agent-memory.sock")

    with subtest("it sleeps while memory is free"):
        before = status()
        assert before["state"] == "fine" and before["closing_enabled"], before
        pc.sleep(duration=datetime.timedelta(seconds=20))
        after = status()
        woken = {k: after["service"]["wakes"][k] - before["service"]["wakes"][k] for k in ("pressure", "timer")}
        assert woken["timer"] == 0, woken
        print("idle:", woken, after["service"])

    worker("aa", "/home/jesse/orca/workspaces/river-boy/reef")
    worker("bb", "/home/jesse/.orca/bots/tohru")
    worker("cc", "/home/jesse/orca/workspaces/nix/keep")

    with subtest("one sandbox's starts don't make another wait"):
        def ready(name, kind):
            pc.succeed("rm -f /home/jesse/ready")
            socket = "AGENT_MEMORY_SOCKET=/run/user/1000/agent-memory/sandbox/agent-memory.sock"
            run(name, f"{socket} agent-memory ready {kind}; echo $? >/home/jesse/ready")
            pc.wait_until_succeeds("test -s /home/jesse/ready")
            return int(pc.succeed("cat /home/jesse/ready"))

        assert [ready("aa", kind) for kind in ("test", "game", "game")] == [0, 0, 3]
        assert [ready("bb", kind) for kind in ("test", "game")] == [3, 0]

    with subtest("the newest job goes when memory runs out, and nothing else"):
        run("aa", "train 2600 2000")
        wait_for_job("train")
        run("bb", "game 40000 400")
        wait_for_job("game")
        run("cc", "agent-memory keep -- game 2100 2000")
        pc.wait_until_succeeds(f"{AS_JESSE} agent-memory status --json | jq -e '[.jobs[] | select(.costly)] | length == 1'")
        print(memory("status"))
        closed = wait_for_events(1)
        print(memory("events"))
        assert [e["kind"] for e in closed] == ["closed"], closed
        assert closed[0]["job"]["kind"] == "game" and closed[0]["job"]["owner"]["name"] == "tohru", closed
        assert before["allowed"] is None, before
        assert not closed[0]["job"]["costly"] and closed[0]["allowed"] == 2, closed
        left = status()
        assert sorted((j["kind"], j["owner"]["name"], j["costly"]) for j in left["jobs"]) == [
            ("game", "nix/keep", True),
            ("train", "river-boy/reef", False),
        ], left
        pc.succeed("test $(pgrep -xc claude) = 3")
        pc.fail("journalctl -k | grep -i 'out of memory'")

    with subtest("Orca's automation is started"):
        pc.wait_until_succeeds("grep -q 'automations run a1' /tmp/orca-calls", timeout=30)
        pc.wait_until_succeeds("jq -e '.untold == []' /home/jesse/.local/state/agent-memory/state.json", timeout=30)

    with subtest("a job that ignores the stop signal is stopped by force"):
        run("bb", "game 40000 600 deaf")
        closed = wait_for_events(2)
        print(memory("events"))
        assert "by force" in closed[1]["message"] and closed[1]["job"]["kind"] == "game", closed

    with subtest("a build goes with the command that waits for it"):
        pc.succeed(
            "echo 'derivation { name = \"hog\"; system = \"x86_64-linux\"; builder = \"${python}\"; "
            "args = [ \"${hog}\" \"40000\" \"600\" ]; }' > /tmp/hog.nix"
        )
        run("bb", "nix-build /tmp/hog.nix")
        closed = wait_for_events(3)
        print(memory("events"))
        assert closed[2]["job"]["kind"] == "nix build" and closed[2]["job"]["owner"]["name"] == "tohru", closed

    with subtest("a job posing as a supervisor or an agent is closed"):
        for count, program in [(4, "${named "agent-job"}/bin/agent-job"), (5, "${named "claude"}/bin/claude")]:
            run("bb", f"exec {program} 40000 600 supervise job-1")
            closed = wait_for_events(count)
            print(memory("events"))
            assert closed[-1]["kind"] == "closed" and closed[-1]["job"]["kind"] == program.split("/")[-1], closed
            pc.wait_until_succeeds("test $(pgrep -xc claude) = 3 && ! pgrep -x agent-job", timeout=20)

    with subtest("a job that hands its memory on isn't taken for closed"):
        run("bb", "game 40000 300 leaving")
        closed = wait_for_events(7)
        print(memory("events"))
        assert [e["kind"] for e in closed[5:]] == ["not-closed", "closed"], closed
        assert "its sandbox still holds the memory" in closed[5]["message"] and "by force" in closed[6]["message"], closed

    with subtest("what may be an agent is spared, and no other sandbox pays for it"):
        run("bb", "${disguised} 15000 500")
        held = wait_for_events(8)
        print(memory("status"))
        print(memory("events"))
        assert held[7]["kind"] == "nothing-to-close" and "tohru holds the most" in held[7]["message"], held
        pc.sleep(duration=datetime.timedelta(seconds=10))
        jobs = {(j["kind"], j["owner"]["name"]): j["spared"] for j in status()["jobs"]}
        assert jobs == {("claude", "tohru"): "it may be an agent", ("game", "nix/keep"): "", ("train", "river-boy/reef"): ""}, jobs
        assert len(events()) == 8
        pc.succeed("pkill -9 -f '^/home/jesse/bin/claude'")

    with subtest("a crowd of callers doesn't delay a closing"):
        pc.succeed("systemd-run --unit=crowd --property=StandardOutput=file:/tmp/crowd crowd")
        pc.wait_until_succeeds("systemctl is-active crowd")
        run("bb", "game 40000 600")
        pc.wait_until_succeeds("test -s /tmp/crowd", timeout=90)
        took = json.loads(pc.succeed("cat /tmp/crowd"))
        print("crowd:", took)
        assert took["closing"] < 2 and took["slowest"] < 1 and took["answers"] > 50, took
        wait_for_events(9)
        print(memory("events"))

    with subtest("a sandbox sees who and how much, and nothing private"):
        private = {"command", "folder", "session", "terminal", "sandbox", "group"}
        seen = json.loads(pc.succeed("sudo -u jesse walled agent-memory status --json"))
        told = json.loads(pc.succeed("sudo -u jesse walled agent-memory events --json"))
        for job in seen["jobs"] + [e["job"] for e in told if "job" in e]:
            assert not private & (job.keys() | job["owner"].keys()), job
            assert job["kind"] and job["memory"] and job["owner"]["name"], job
        assert len(seen["jobs"]) == 2 and len(told) == 9, (seen, told)
        full = status()["jobs"] + [e["job"] for e in events() if "job" in e]
        assert all({"command", "group"} <= job.keys() and "folder" in job["owner"] for job in full), full
        assert pc.succeed("sudo -u jesse walled find /run/agent-memory -mindepth 1").split() == ["/run/agent-memory/agent-memory.sock"]
        pc.fail("sudo -u jesse walled rm /run/agent-memory/agent-memory.sock")
        code, said = pc.execute("sudo -u jesse walled agent-memory limit 9 2>&1")
        assert code == 1 and "only the host can change" in said, said
        assert status()["allowed"] == 1

    with subtest("a sandbox reaches a restarted service"):
        pc.succeed(
            "(sudo -u jesse walled sh -c 'agent-memory status && echo first; sleep 4; agent-memory status && echo second') "
            ">/tmp/walled 2>&1 &"
        )
        pc.wait_until_succeeds("grep -q first /tmp/walled")
        pc.succeed(AS_JESSE + "systemctl --user restart agent-memory")
        pc.wait_until_succeeds("grep -q second /tmp/walled", timeout=20)

    with subtest("the memory is back and the jobs that were spared still run"):
        pc.wait_until_succeeds(f"{AS_JESSE} agent-memory status --json | jq -e '.places[0].free > 5000000000'", timeout=30)
        assert len(status()["jobs"]) == 2
        pc.fail("journalctl -k | grep -i 'out of memory'")
        print(memory("status"))
        print(pc.succeed("cat /tmp/orca-calls; journalctl _UID=1000 -u user@1000 -o cat --no-pager | grep -i memory | tail -20"))

    with subtest("a job the host protects goes after every other sandbox's"):
        code, said = pc.execute("sudo -u jesse walled agent-memory protect tohru 2>&1")
        assert code == 1 and "only the host can protect" in said, said
        memory("protect tohru")
        run("bb", "agent-memory keep -- game 40000 400")
        pc.wait_until_succeeds(f"{AS_JESSE} agent-memory status --json | jq -e '.jobs[] | select(.protected and .owner.name == \"tohru\")'", timeout=60)
        seen = json.loads(pc.succeed("sudo -u jesse walled agent-memory status --json"))
        assert seen["protected"] == [{"name": "tohru", "job": 0}], seen
        print(memory("status"))
        closed = wait_for_events(13)[9:]
        print(memory("events"))
        assert [e["kind"] for e in closed] == ["protected", "closed", "closed", "closed"], closed
        assert [(e["job"]["owner"]["name"], e["job"]["protected"]) for e in closed[1:]] == [
            ("river-boy/reef", False),
            ("nix/keep", False),
            ("tohru", True),
        ], closed
        assert "protected) goes last" in closed[1]["message"] and "only protected jobs were left" in closed[3]["message"], closed
        pc.succeed("systemctl stop docker-bb.scope")
        pc.wait_until_succeeds(f"{AS_JESSE} agent-memory status --json | jq -e '.protected == []'", timeout=20)
        assert events()[-1]["kind"] == "unprotected", events()
        pc.fail("journalctl -k | grep -i 'out of memory'")
  '';
}
