{ inputs, pkgs }:
{
  name = "secret-store";

  node.specialArgs = { inherit inputs; };

  nodes.machine = {
    imports = [ ./agent-broker.nix ];

    environment.systemPackages = [
      pkgs.age
      pkgs.docker-compose
      (pkgs.python3.withPackages (ps: [ ps.python-dotenv ]))
      pkgs.sops
    ];

    users.users = {
      jesse.isNormalUser = true;
      other.isNormalUser = true;
    };

    secrets.appEnv.owner = "jesse";

    secrets.host = {
      user-token = {
        owner = "jesse";
        restartUnits = [ "host-consumer.service" ];
      };
      user-config = {
        owner = "jesse";
        restartUnits = [ "host-consumer.service" ];
      };
    };

    # No ordering or conditions here: the store adds them from restartUnits.
    systemd.services.host-consumer = {
      wantedBy = [ "multi-user.target" ];
      serviceConfig.ExecStart = "${pkgs.coreutils}/bin/sleep infinity";
    };

    agentBroker = {
      clients = [ "jesse" ];
      secrets = {
        test-token.inject.hosts = [ "api.example.com" ];
        later-token = { };
      };
      services.echo = {
        description = "Answer on a socket whether the broker can read its secret";
        secrets = [ "test-token" ];
        path = [ pkgs.python3 ];
        script = ''
          exec python3 - <<'PY'
          import os, socket
          path = os.path.join(os.environ["AGENT_BROKER_SOCKET_DIR"], "echo.sock")
          if os.path.exists(path):
              os.unlink(path)
          server = socket.socket(socket.AF_UNIX)
          server.bind(path)
          server.listen()
          while True:
              conn, _ = server.accept()
              with open("/run/secrets/test-token", "rb") as f:
                  conn.sendall(b"ok %d\n" % len(f.read()))
              conn.close()
          PY
        '';
      };
    };
  };

  testScript = ''
    import json
    import shlex

    connect = "python3 -c 'import socket; s = socket.socket(socket.AF_UNIX); s.connect(\"/run/agent-broker/echo/echo.sock\"); print(s.recv(64).decode().strip())'"

    def as_user(user, cmd):
        return f"su -s /bin/sh {user} -c {shlex.quote(cmd)}"

    machine.wait_for_unit("multi-user.target")

    def deployed(name):
        return machine.execute(f"test -e /run/secrets/{name}")[0] == 0

    def gone(name):
        machine.fail(f"test -e /run/secrets/{name}")
        machine.fail(f"ls /run/secrets.d/*/{name}")

    with subtest("a machine without the encrypted file boots and fails closed"):
        machine.succeed("test -z \"$(systemctl --failed --no-legend)\"")
        machine.fail("systemctl is-active sops-install-secrets.service")
        machine.fail("systemctl is-active agent-broker-echo.service")
        machine.fail("systemctl is-active host-consumer.service")
        gone("test-token")
        machine.succeed("test \"$(stat -c '%U %a' /var/lib/secrets)\" = 'root 700'")

    with subtest("agent-broker is a separate principal"):
        machine.succeed("id agent-broker")
        machine.succeed("test \"$(getent passwd agent-broker | cut -d: -f6,7)\" = '/var/empty:${pkgs.shadow}/bin/nologin'")
        groups = machine.succeed("id -nG jesse").split()
        assert "agent-broker" not in groups and "keys" not in groups, groups
        assert "agent-broker-clients" in groups, groups

    machine.succeed("age-keygen -pq=false -o /root/recovery.txt")
    machine.succeed("secret init \"$(age-keygen -y /root/recovery.txt)\"")
    machine.succeed("stat -c '%U %a' /var/lib/sops-nix/key.txt | grep -qx 'root 600'")
    machine.succeed("printf 'fake-test-value' | secret add test-token")

    with subtest("secrets missing from the file don't hold back the others"):
        machine.succeed("secret apply")
        assert deployed("test-token")
        gone("later-token")
        gone("user-token")
        machine.wait_for_unit("agent-broker-echo.service")
        machine.fail("systemctl is-active host-consumer.service")
        listing = machine.succeed("secret list")
        print(listing)
        machine.succeed("secret list | grep -E '^later-token +broker +no +no'")
        machine.succeed("secret list | grep -E '^user-token +host +no +no'")
        machine.succeed("secret list | grep -E '^test-token +broker +yes +yes'")

    machine.succeed("printf 'fake-later-value' | secret add later-token")
    machine.succeed("printf 'fake-user-value' | secret add user-token")
    machine.succeed("secret apply")

    with subtest("a host consumer waits for every secret that names it"):
        machine.sleep(2)
        machine.fail("systemctl is-active host-consumer.service")
        machine.succeed("printf 'fake-config' | secret add user-config")
        machine.succeed("secret apply")
        machine.wait_for_unit("host-consumer.service")

    with subtest("broker secrets are agent-broker's, host secrets their owner's"):
        machine.succeed("test \"$(stat -Lc '%U %G %a' /run/secrets/test-token)\" = 'agent-broker agent-broker 400'")
        machine.succeed("test \"$(cat /run/secrets/test-token)\" = fake-test-value")
        machine.fail(as_user("jesse", "cat /run/secrets/test-token"))
        machine.fail(as_user("jesse", "cat /run/secrets.d/*/test-token"))
        machine.fail(as_user("jesse", "cat /var/lib/secrets/secrets.yaml"))
        machine.fail(as_user("jesse", "cat /var/lib/sops-nix/key.txt"))
        machine.succeed("test \"$(stat -Lc '%U %G %a' /run/secrets/user-token)\" = 'jesse root 400'")
        machine.succeed(as_user("jesse", "cat /run/secrets/user-token") + " | grep -qx fake-user-value")
        machine.fail(as_user("other", "cat /run/secrets/user-token"))
        listing = machine.succeed("secret list")
        assert "fake-" not in listing, listing

    with subtest("show prints one value from the file, exactly"):
        assert machine.succeed("secret show user-token") == "fake-user-value"
        assert machine.succeed("secret show test-token") == "fake-test-value"
        machine.succeed("printf 'line one\\n  line two\\n\\n' >/root/multi.txt")
        machine.succeed("secret add multi-line --file /root/multi.txt")
        gone("multi-line")
        machine.succeed("secret show multi-line | cmp - /root/multi.txt")
        machine.succeed("test \"$(secret show multi-line | wc -c)\" = \"$(wc -c </root/multi.txt)\"")
        machine.succeed("secret remove multi-line")

    with subtest("show on a terminal adds a newline and warns"):
        out = machine.succeed("script -qec 'secret show user-token 2>/dev/null' /dev/null").replace("\r", "")
        assert out == "fake-user-value\n", repr(out)
        both = machine.succeed("script -qec 'secret show user-token' /dev/null").replace("\r", "")
        assert "secret: value shown; it may stay in your scrollback\n" in both, repr(both)
        machine.succeed("secret show user-token 2>/root/show.err >/dev/null")
        machine.succeed("test ! -s /root/show.err")

    with subtest("show refuses an unknown name without printing a value"):
        status, out = machine.execute("secret show missing-token 2>/root/show.err")
        assert status != 0 and out == "", (status, out)
        machine.succeed("grep -F \"missing-token isn't in\" /root/show.err")
        machine.fail("grep -F fake- /root/show.err")

    with subtest("show refuses while locked and suggests unlock"):
        machine.succeed("mv /var/lib/sops-nix/key.txt /root/key.txt")
        status, out = machine.execute("secret show user-token 2>/root/show.err")
        machine.succeed("mv /root/key.txt /var/lib/sops-nix/key.txt")
        assert status != 0 and out == "", (status, out)
        machine.succeed("grep -F 'secret unlock' /root/show.err")
        machine.fail("grep -F fake- /root/show.err")

    with subtest("broker sockets accept clients only"):
        machine.wait_for_unit("agent-broker-echo.service")
        machine.wait_for_file("/run/agent-broker/echo/echo.sock")
        assert machine.succeed(as_user("jesse", connect)).strip() == "ok 15"
        machine.fail(as_user("other", connect))
        machine.fail(as_user("jesse", "touch /run/agent-broker/echo/x"))
        machine.fail(as_user("jesse", "ls /run/agent-broker-echo"))

    with subtest("the broker service is hardened"):
        props = machine.succeed("systemctl show -p User,ProtectSystem,ProtectHome,NoNewPrivileges,PrivateTmp,CapabilityBoundingSet agent-broker-echo.service")
        for expected in ["User=agent-broker", "ProtectSystem=strict", "ProtectHome=yes", "NoNewPrivileges=yes", "PrivateTmp=yes", "CapabilityBoundingSet=\n"]:
            assert expected in props + "\n", props

    with subtest("rotation redeploys and restarts consumers"):
        before = machine.succeed("systemctl show -P InvocationID agent-broker-echo.service")
        machine.succeed("printf 'fake-rotated' | secret rotate test-token")
        machine.succeed("secret apply")
        machine.succeed("test \"$(cat /run/secrets/test-token)\" = fake-rotated")
        machine.wait_until_succeeds("test \"$(systemctl show -P InvocationID agent-broker-echo.service)\" != '" + before.strip() + "'")
        machine.wait_for_file("/run/agent-broker/echo/echo.sock")
        machine.wait_until_succeeds(as_user("jesse", connect) + " | grep -qx 'ok 12'")

    with subtest("a secret removed from the file is withdrawn alone"):
        machine.succeed("secret remove later-token")
        machine.succeed("secret apply")
        gone("later-token")
        assert deployed("test-token") and deployed("user-token")
        machine.succeed("systemctl is-active agent-broker-echo.service host-consumer.service")

    with subtest("a withdrawn host secret keeps its consumer stopped through apply"):
        machine.succeed("secret remove user-config")
        machine.succeed("secret apply")
        gone("user-config")
        machine.sleep(2)
        machine.fail("systemctl is-active host-consumer.service")
        assert deployed("user-token")
        machine.succeed("printf 'fake-config' | secret add user-config")
        machine.succeed("secret apply")
        machine.wait_for_unit("host-consumer.service")

    with subtest("withdrawing a secret stops its consumers only"):
        machine.succeed("secret remove test-token")
        machine.succeed("secret apply")
        gone("test-token")
        machine.wait_until_fails("systemctl is-active agent-broker-echo.service")
        machine.fail(as_user("jesse", connect))
        machine.succeed("systemctl is-active host-consumer.service")
        assert deployed("user-token")
        machine.succeed("printf 'fake-rotated' | secret add test-token")
        machine.succeed("printf 'fake-later-value' | secret add later-token")
        machine.succeed("secret apply")
        machine.wait_for_unit("agent-broker-echo.service")
        machine.wait_until_succeeds(as_user("jesse", connect) + " | grep -qx 'ok 12'")

    secret = "/run/current-system/sw/bin/secret"

    with subtest("import stores a dotenv file as app env secrets"):
        machine.succeed("printf '%s\\n' '# comment' 'export DATABASE_URL=postgres://u@h/db # note' \"API_TOKEN='fake tok \\$X'\" 'MSG=\"two\\nlines\"' >/root/app.env")
        machine.succeed("secret import social-hub dev /root/app.env 2>/root/import.err")
        machine.fail("grep -F fake /root/import.err")
        machine.succeed("grep -F 'social-hub-dev-database-url' /root/import.err")
        assert machine.succeed("secret show social-hub-dev-api-token") == "fake tok $X"
        assert machine.succeed("secret show social-hub-dev-msg") == "two\nlines"
        machine.succeed("printf fake-unrelated | secret add social-hub-prod-broker-token")
        machine.succeed("printf 'API_TOKEN=fake-prod\\n' | secret import social-hub prod -")
        status, out = machine.execute("secret import social-hub dev /root/app.env 2>&1")
        assert status != 0 and "--replace" in out and "fake" not in out, out
        machine.succeed("printf 'lower=fake\\n' >/root/bad.env")
        status, out = machine.execute("secret import social-hub dev /root/bad.env 2>&1")
        assert status != 0 and "UPPER_SNAKE_CASE" in out and "fake" not in out, out
        machine.fail("secret show social-hub-dev-lower")
        machine.fail("printf 'X=1\\n' | secret import social-hub-dev x -")
        machine.succeed("printf 'X=1\\n' | secret import foo-bar dev -")
        status, out = machine.execute("printf 'Y=1\\n' | secret import foo bar-dev - 2>&1")
        assert status != 0 and "overlaps" in out, out
        machine.fail("printf fake | secret add social-hub-dev-2fa --env social-hub dev")
        machine.fail("printf fake | secret add other-dev-key --env social-hub dev")
        machine.succeed("printf \"it's fake\" | secret add social-hub-dev-quote --env social-hub dev")
        machine.succeed("printf \"it's \\$fake\" | secret add social-hub-prod-quote --env social-hub prod")

    with subtest("app env variables deploy to their owner only"):
        machine.fail(as_user("jesse", f"{secret} env social-hub dev"))
        machine.succeed("secret apply")
        base = "/run/secrets/app-env/social-hub/dev"
        machine.succeed(f"test \"$(stat -Lc '%U %G %a' {base}/DATABASE_URL)\" = 'jesse root 400'")
        machine.succeed(f"test \"$(stat -Lc '%U %a' {base})\" = 'jesse 500'")
        machine.fail(as_user("jesse", "ls /run/secrets/app-env"))
        machine.fail(as_user("other", f"ls {base}"))
        machine.fail(as_user("other", f"cat {base}/DATABASE_URL"))
        machine.succeed("secret list | grep -E '^social-hub-dev-database-url +env +yes +yes'")
        machine.fail("ls /run/secrets/app-env/social-hub/prod/BROKER_TOKEN")
        assert "BROKER_TOKEN" not in machine.succeed(as_user("jesse", f"cd / && {secret} run social-hub prod -- printenv"))
        machine.succeed("test -e /run/secrets/app-env/foo-bar/dev/X")
        listing = machine.succeed("secret list")
        assert "fake" not in listing and "app-env " not in listing, listing

    with subtest("env prints dotenv and run adds what isn't set"):
        out = machine.succeed(as_user("jesse", f"{secret} env social-hub dev"))
        assert out == "API_TOKEN='fake tok $X'\nDATABASE_URL=postgres://u@h/db\nMSG='two\nlines'\nQUOTE=\"it's fake\"\n", repr(out)
        machine.succeed("install -d -o jesse /tmp/app")
        machine.succeed(as_user("jesse", f"{secret} env social-hub dev >/tmp/app/dev.env"))
        machine.succeed("printf 'services:\\n  s:\\n    image: busybox\\n    env_file: dev.env\\n' >/tmp/app/compose.yml")
        expected = {"API_TOKEN": "fake tok $X", "DATABASE_URL": "postgres://u@h/db", "MSG": "two\nlines", "QUOTE": "it's fake"}
        compose = json.loads(machine.succeed("cd /tmp/app && X=boom docker-compose -f compose.yml config --format json"))
        got = {k: v.replace("$$", "$") for k, v in compose["services"]["s"]["environment"].items()}
        assert got == expected, got
        parsed = json.loads(machine.succeed("python3 -c 'import json, dotenv; print(json.dumps(dotenv.dotenv_values(\"/tmp/app/dev.env\", interpolate=False)))'"))
        assert parsed == expected, parsed
        status, out = machine.execute(as_user("jesse", f"{secret} env social-hub prod 2>/dev/null"))
        assert status != 0 and out == "", (status, out)
        machine.succeed("printf 'end\\\\' >/root/slash.txt && secret add social-hub-ci-token --file /root/slash.txt --env social-hub ci && secret apply")
        status, out = machine.execute(as_user("jesse", f"{secret} env social-hub ci 2>&1 >/dev/null"))
        assert status != 0 and "backslash" in out, (status, out)
        assert "QUOTE=it's $fake\n" in machine.succeed(as_user("jesse", f"cd / && {secret} run social-hub prod -- printenv"))
        out = machine.succeed(as_user("jesse", f"cd /tmp/app && API_TOKEN=mine {secret} run social-hub dev -- printenv DATABASE_URL API_TOKEN MSG"))
        assert out == "postgres://u@h/db\nmine\ntwo\nlines\n", repr(out)
        machine.succeed(as_user("jesse", "echo X=1 >/tmp/app/.env"))
        out = machine.succeed(as_user("jesse", f"cd /tmp/app && {secret} run social-hub dev -- sh -c 'printenv DATABASE_URL || true' 2>/tmp/app/err"))
        assert out == "", repr(out)
        machine.succeed("grep -F './.env exists' /tmp/app/err")
        machine.succeed(as_user("jesse", f"cd /tmp/app && {secret} run --quiet social-hub dev -- true 2>/tmp/app/err"))
        machine.succeed("test ! -s /tmp/app/err")
        machine.fail(as_user("jesse", f"cd / && {secret} env social-hub staging"))

    with subtest("--var-prefix stores a repeated app prefix once and env restores it"):
        machine.succeed("printf '%s\\n' SOCIAL_HUB_ENCRYPTION_KEY=fake-enc DATABASE_URL=fake-db >/root/prefixed.env")
        machine.succeed("secret import social-hub staging /root/prefixed.env --var-prefix SOCIAL_HUB_")
        assert machine.succeed("secret show social-hub-staging-encryption-key") == "fake-enc"
        machine.fail("secret show social-hub-staging-social-hub-encryption-key")
        machine.fail("printf 'SOCIAL_HUB_X=1\\nX=2\\n' | secret import social-hub staging - --var-prefix SOCIAL_HUB_")
        status, out = machine.execute("printf 'SOCIAL_HUB_ENCRYPTION_KEY=1\\n' | secret import social-hub staging - 2>&1")
        assert status != 0 and "already gives SOCIAL_HUB_ENCRYPTION_KEY" in out, out
        machine.succeed("secret apply")
        out = machine.succeed(as_user("jesse", f"{secret} env social-hub staging"))
        assert out == "DATABASE_URL=fake-db\nSOCIAL_HUB_ENCRYPTION_KEY=fake-enc\n", repr(out)
        assert "SOCIAL_HUB_" not in machine.succeed(as_user("jesse", f"{secret} env social-hub dev"))

    with subtest("a removed app env variable is withdrawn from every generation"):
        machine.succeed("secret remove social-hub-dev-msg")
        machine.succeed("secret apply")
        machine.fail("ls /run/secrets.d/*/app-env/social-hub/dev/MSG")
        assert "MSG" not in machine.succeed(as_user("jesse", f"{secret} env social-hub dev"))
        machine.succeed("printf fake-again | secret add social-hub-dev-msg")
        machine.succeed("secret apply")
        machine.fail("ls /run/secrets.d/*/app-env/social-hub/dev/MSG")

    def assert_all_withdrawn():
        machine.wait_until_fails("systemctl is-active agent-broker-echo.service")
        machine.wait_until_fails("systemctl is-active host-consumer.service")
        machine.fail("systemctl is-failed sops-install-secrets.service")
        for name in ["test-token", "later-token", "user-token", "user-config"]:
            gone(name)
        machine.fail("ls /run/secrets.d/*/app-env")
        status, out = machine.execute(as_user("jesse", f"{secret} env social-hub dev 2>&1"))
        assert status != 0 and "locked" in out, out
        machine.fail(as_user("jesse", connect))
        machine.succeed("journalctl -u sops-install-secrets -o cat | grep -F 'every secret is withdrawn'")

    def assert_redeployed():
        machine.succeed("secret apply")
        machine.wait_for_unit("agent-broker-echo.service")
        machine.wait_for_unit("host-consumer.service")
        machine.wait_until_succeeds(as_user("jesse", connect) + " | grep -qx 'ok 12'")

    with subtest("removing the encrypted file withdraws every secret"):
        machine.succeed("mv /var/lib/secrets/secrets.yaml /root/secrets.yaml")
        machine.fail("secret apply")
        assert_all_withdrawn()
        machine.succeed("mv /root/secrets.yaml /var/lib/secrets/secrets.yaml")
        assert_redeployed()

    with subtest("removing the host key withdraws every secret"):
        machine.succeed("mv /var/lib/sops-nix/key.txt /root/key.txt")
        machine.fail("secret apply")
        assert_all_withdrawn()
        machine.succeed("mv /root/key.txt /var/lib/sops-nix/key.txt")
        assert_redeployed()

    with subtest("the recovery key decrypts the file"):
        machine.succeed("SOPS_AGE_KEY_FILE=/root/recovery.txt sops decrypt --extract '[\"later-token\"]' /var/lib/secrets/secrets.yaml | grep -qx fake-later-value")

    with subtest("the secrets survive a reboot"):
        machine.shutdown()
        machine.start()
        machine.wait_for_unit("agent-broker-echo.service")
        machine.succeed("test \"$(cat /run/secrets/test-token)\" = fake-rotated")
  '';
}
