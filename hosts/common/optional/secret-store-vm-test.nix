{ lib, pkgs, ... }@args:
let
  consumer = lib.getExe (
    pkgs.writeShellScriptBin "consumer" ''
      cat "$@" >/dev/null
      exec ${pkgs.coreutils}/bin/sleep infinity
    ''
  );
in
pkgs.testers.runNixOSTest {
  name = "secret-store";
  globalTimeout = 600;
  node.specialArgs = { inherit (args) inputs; };

  nodes.pc =
    { config, ... }:
    {
      imports = [ ./agent-broker.nix ];

      virtualisation.tpm.enable = true;
      environment.systemPackages = [
        pkgs.age
        pkgs.jq
      ];
      users.users.jesse = {
        isNormalUser = true;
        uid = 1000;
      };
      services.greetd = {
        enable = true;
        settings.default_session.command = "${pkgs.greetd}/bin/agreety --cmd ${pkgs.runtimeShell}";
      };

      secrets = {
        unlock = {
          enable = true;
          user = "jesse";
        };
        appEnv.owner = "jesse";
        agents.owner = "jesse";
        host = {
          personal.owner = "jesse";
          drive-id = {
            owner = "root";
            restartUnits = [ "drive.service" ];
          };
          drive-token = {
            owner = "jesse";
            group = "users";
            mode = "0440";
            restartUnits = [ "drive.service" ];
          };
        };
      };
      agentBroker = {
        clients = [ "jesse" ];
        secrets = {
          fal = { };
          mail = { };
          mail-domain = { };
        };
        services = {
          fal = {
            description = "Reads one secret";
            secrets = [ "fal" ];
            script = "exec ${consumer} ${config.agentBroker.secrets.fal.path}";
          };
          mail = {
            description = "Reads two secrets";
            secrets = [
              "mail"
              "mail-domain"
            ];
            script = "exec ${consumer} ${config.agentBroker.secrets.mail.path} ${config.agentBroker.secrets.mail-domain.path}";
          };
        };
      };
      systemd.services.drive = {
        wantedBy = [ "multi-user.target" ];
        serviceConfig.ExecStart = "${consumer} ${config.secrets.host.drive-id.path} ${config.secrets.host.drive-token.path}";
      };

      specialisation.bash.configuration.secrets.installer = "bash";
    };

  testScript = ''
    import secrets

    CONSUMERS = ["agent-broker-fal", "agent-broker-mail", "drive"]
    FILES = {
        "personal": "400 jesse:root",
        "drive-id": "400 root:root",
        "drive-token": "440 jesse:users",
        "fal": "400 agent-broker:agent-broker",
        "mail": "400 agent-broker:agent-broker",
        "mail-domain": "400 agent-broker:agent-broker",
        "app-env/web/dev/API_KEY": "400 jesse:root",
        "app-env/web/dev/DB_URL": "400 jesse:root",
    }
    password = secrets.token_hex(12)
    values = {name: secrets.token_hex(16) for name in FILES}
    shared_with_agents = secrets.token_hex(16)

    def show(unit, *properties):
        words = pc.succeed(f"systemctl show {unit} --timestamp=unix -p {','.join(properties)}")
        found = dict(line.split("=", 1) for line in words.splitlines())
        return tuple(found[name] for name in properties)

    def runs():
        return {unit: show(unit, "ActiveState", "InvocationID", "NRestarts") for unit in CONSUMERS}

    def host_keys():
        return pc.execute("grep -rl AGE-SECRET-KEY /run/secrets*")[1].split()

    def check_settled():
        # An installer or `secret apply` may have queued jobs for the consumers.
        pc.wait_until_succeeds("! systemctl list-jobs --no-legend | grep .", timeout=60)
        failed = pc.succeed("systemctl --failed --no-legend --plain")
        assert failed == "", failed

    def check_deployed(but=()):
        check_settled()
        assert show("sops-install-secrets", "ActiveState", "Result") == ("active", "success")
        found = pc.succeed("cd /run/secrets/ && find . -type f -printf '%P\\n'").split()
        assert sorted(found) == sorted(set(FILES) - set(but)), found
        for name in found:
            assert pc.succeed(f"cat /run/secrets/{name}") == values[name], name
            assert pc.succeed(f"stat -c '%a %U:%G' /run/secrets/{name}").strip() == FILES[name], name
        assert pc.succeed("stat -c '%a %U:%G' /run/secrets/app-env/web/dev").strip() == "500 jesse:root"
        assert pc.succeed("sudo -u jesse cat /run/secrets-agents/for-agents") == shared_with_agents
        assert pc.succeed("stat -c '%a %U:%G' /run/secrets-agents /run/secrets-agents/for-agents").split("\n")[:2] == ["500 jesse:root", "400 jesse:root"]
        pc.fail("ls -d /run/secrets-manifest.*")
        assert host_keys() == ["/run/secrets-key/key.txt"], host_keys()

    def check_withdrawn():
        check_settled()
        assert show("sops-install-secrets", "ActiveState", "Result") == ("inactive", "exec-condition")
        left = pc.succeed("find /run/secrets.d /run/secrets-agents -type f 2>/dev/null || true")
        assert left == "", left
        assert host_keys() == [], host_keys()
        assert {state for state, _, _ in runs().values()} == {"inactive"}, runs()
        assert pc.succeed("systemctl is-system-running").strip() == "running"

    def check_running():
        assert {state for state, _, _ in runs().values()} == {"active"}, runs()

    def set_value(command, name, value, options=""):
        pc.succeed(f"printf %s {value} | secret {command} {name} {options}")

    def switch_to(installer):
        system = "/run/booted-system" + ("/specialisation/bash" if installer == "bash" else "")
        print(pc.succeed(f"{system}/bin/switch-to-configuration test 2>&1"))
        program = show("sops-install-secrets", "ExecStart")[0]
        assert ("--config" in program) == (installer == "blood"), program

    pc.start(allow_reboot=True)
    pc.wait_for_unit("multi-user.target")

    with subtest("a host without a key or a file comes up whole"):
        check_withdrawn()

    with subtest("the first secrets deploy"):
        pc.succeed(f"echo jesse:{password} | chpasswd")
        recovery = pc.succeed("age-keygen -pq=false 2>/dev/null | age-keygen -y").strip()
        pc.succeed(f"printf '%s\\n%s\\n' {password} {password} | secret init {recovery}")
        for name in FILES:
            if not name.startswith("app-env"):
                set_value("add", name, values[name])
        set_value("add", "for-agents", shared_with_agents, "--allow-agents")
        variables = "".join(f"{name.split('/')[-1]}={value}\\n" for name, value in values.items() if "/" in name)
        pc.succeed(f"printf '{variables}' | secret import web dev -")
        pc.succeed("secret apply")
        check_deployed()
        check_running()

    with subtest("a boot while locked deploys nothing and fails nothing"):
        pc.reboot()
        pc.wait_for_unit("multi-user.target")
        check_withdrawn()
        assert "no decryption key" in pc.succeed("journalctl -b -u sops-install-secrets -o cat")

    with subtest("the login password unlocks at the greeter"):
        pc.wait_until_tty_matches("1", "login: ")
        pc.send_chars("jesse\n")
        pc.wait_until_tty_matches("1", "Password: ")
        pc.send_chars(password + "\n")
        pc.wait_until_succeeds("journalctl -b -u secrets-apply -o cat | grep '^Finished'", timeout=60)
        check_deployed()
        check_running()

    with subtest("a changed value restarts only its reader"):
        before = runs()
        values["mail"] = secrets.token_hex(16)
        set_value("rotate", "mail", values["mail"])
        pc.succeed("secret apply")
        check_deployed()
        check_running()
        after = runs()
        assert [unit for unit in CONSUMERS if before[unit] != after[unit]] == ["agent-broker-mail"], (before, after)

    with subtest("a secret missing from the file is withdrawn, and the rest stay"):
        before = runs()
        pc.succeed("secret remove fal && secret apply")
        check_deployed(but=["fal"])
        after = runs()
        assert after.pop("agent-broker-fal")[0] == "inactive"
        del before["agent-broker-fal"]
        assert before == after, (before, after)
        assert "lacks fal; only they stay undeployed" in pc.succeed("journalctl -b -u sops-install-secrets -o cat")
        set_value("add", "fal", values["fal"])
        pc.succeed("secret apply")
        check_deployed()
        check_running()
        assert {unit: run for unit, run in runs().items() if unit != "agent-broker-fal"} == before, runs()

    with subtest("either installer takes over from the other without touching a reader"):
        before = runs()
        for installer in ["bash", "blood", "bash", "blood"]:
            generation = pc.succeed("readlink /run/secrets")
            switch_to(installer)
            check_deployed()
            assert pc.succeed("readlink /run/secrets") != generation
            assert runs() == before, (before, runs())

    with subtest("locking withdraws everything, and a switch while locked succeeds"):
        pc.succeed("secret lock")
        check_withdrawn()
        for installer in ["bash", "blood"]:
            switch_to(installer)
            check_withdrawn()
        pc.succeed(f"echo {password} | secret unlock")
        check_deployed()
        check_running()
        pc.succeed("secret lock")
        check_withdrawn()

    with subtest("a reboot stays locked until the next login, here on a console"):
        pc.reboot()
        pc.wait_for_unit("multi-user.target")
        check_withdrawn()
        pc.send_key("alt-f2")
        pc.wait_until_tty_matches("2", "login: ")
        pc.send_chars("jesse\n")
        pc.wait_until_tty_matches("2", "Password: ")
        pc.send_chars(password + "\n")
        pc.wait_until_succeeds("journalctl -b -u secrets-apply -o cat | grep '^Finished'", timeout=60)
        check_deployed()
        check_running()

    print(pc.succeed("journalctl -b -u sops-install-secrets -u secrets-apply -t secret-unlock -o short-precise --no-pager"))
  '';
}
