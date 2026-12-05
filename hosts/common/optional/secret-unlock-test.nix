{ inputs, pkgs }:
let
  testUser.isNormalUser = true;
  coreutils = "${pkgs.coreutils}/bin";
  failingRun = pkgs.writeShellScript "failing-systemd-run" "exit 1";
  stalledRun = pkgs.writeShellScript "stalled-systemd-run" "${coreutils}/sleep 60";
  # Holds the first systemd-creds call until /run/go appears, so a password change can land mid-rewrap.
  heldCreds = pkgs.writeShellScript "held-systemd-creds" ''
    if [ ! -e /run/go ]; then
      ${coreutils}/touch /run/waiting
      while [ ! -e /run/go ]; do ${coreutils}/sleep 0.1; done
    fi
    exec ${pkgs.systemd}/bin/systemd-creds "$@"
  '';
  passwdA = pkgs.writeShellScript "passwd-a" "printf '%s\\n%s\\n' \"$1\" \"$1\" | ${pkgs.pamtester}/bin/pamtester passwd jesse chauthtok";
  rewrapA = pkgs.writeShellScript "rewrap-a" "printf '%s\\n%s\\n' \"$1\" \"$1\" | /run/current-system/sw/bin/secret rewrap";
  common = {
    imports = [ ./agent-broker.nix ];
    environment.systemPackages = [
      pkgs.age
      pkgs.e2fsprogs
      pkgs.jq
      pkgs.pamtester
    ];
    users.users.jesse = testUser;
    secrets.unlock = {
      enable = true;
      user = "jesse";
    };
  };
in
{
  name = "secret-unlock";

  node.specialArgs = { inherit inputs; };

  nodes.machine = {
    imports = [
      common
      inputs.home-manager.nixosModules.home-manager
    ];
    virtualisation.tpm.enable = true;
    programs.ssh = {
      startAgent = true;
      agentTimeout = "10s";
    };
    home-manager = {
      useGlobalPkgs = true;
      useUserPackages = true;
      users.jesse = {
        imports = [ ../../../users/jesse/ssh-key-login.nix ];
        home.stateVersion = "25.11";
      };
    };
    secrets.host.ssh-passphrase-work-key.owner = "jesse";
    secrets.host.ssh-passphrase-other-key.owner = "jesse";
    secrets.host.venice-api-key.owner = "jesse";
    # Stands in for the screen locker, which must not unlock.
    security.pam.services.hyprlock = { };
    agentBroker = {
      secrets.token = { };
      services.echo = {
        description = "Hold a broker secret";
        secrets = [ "token" ];
        script = "exec ${pkgs.coreutils}/bin/sleep infinity";
      };
    };
  };

  # A host set up before unlock existed, with a plain key, that switches to unlock.
  nodes.legacy = {
    imports = [ ./agent-broker.nix ];
    environment.systemPackages = [
      pkgs.age
      pkgs.e2fsprogs
      pkgs.jq
      pkgs.pamtester
      pkgs.strace
    ];
    users.users.jesse = testUser;
    virtualisation.tpm.enable = true;
    secrets.host.venice-api-key.owner = "jesse";
    agentBroker = {
      secrets.token = { };
      services.echo = {
        description = "Hold a broker secret";
        secrets = [ "token" ];
        script = "exec ${pkgs.coreutils}/bin/sleep infinity";
      };
    };
    specialisation.unlock.configuration.secrets.unlock = {
      enable = true;
      user = "jesse";
    };
  };

  # The same configuration on another machine, with its own TPM.
  nodes.copy = {
    imports = [ common ];
    virtualisation.tpm.enable = true;
  };

  testScript = ''
    import secrets

    old_password, wrong_password, user_password, refused_password, new_password, third_password, fourth_password = (
        secrets.token_hex(16) for _ in range(7)
    )
    token, venice, ssh_passphrase = (secrets.token_hex(16) for _ in range(3))

    def password_input(*values):
        return "printf '%s\\n' " + " ".join(values)

    def pam(service, password, actions="authenticate acct_mgmt open_session"):
        return password_input(password) + f" | timeout 30 pamtester {service} jesse {actions}"

    def as_jesse(command):
        return (
            "runuser -u jesse -- env XDG_RUNTIME_DIR=/run/user/$(id -u jesse) "
            "SSH_AUTH_SOCK=/run/user/$(id -u jesse)/ssh-agent " + command
        )

    def test_identity(name):
        return as_jesse(f"ssh-add -T /home/jesse/.ssh/{name}.pub")

    def locked():
        machine.fail("test -e /run/secrets-key/key.txt")
        machine.fail("test -e /run/secrets/token")
        machine.fail("test -e /run/secrets/venice-api-key")
        machine.fail("test -e /run/secrets/ssh-passphrase-work-key")
        machine.fail("systemctl is-active agent-broker-echo.service")

    def unlocked():
        machine.wait_until_succeeds("test -e /run/secrets/token")
        machine.wait_for_unit("agent-broker-echo.service")
        machine.succeed("test \"$(stat -c '%U %a' /run/secrets/venice-api-key)\" = 'jesse 400'")

    def unstaged():
        machine.wait_until_succeeds("test -z \"$(ls -A /run/secrets-key/staged 2>/dev/null)\"", timeout=120)

    def inode(path):
        return machine.succeed(f"stat -c %i {path}").strip()

    def rewrap_logged(text):
        machine.wait_until_succeeds(f"journalctl -b -o cat -t secret-unlock | grep -F '{text}'")

    config_link = "/etc/secrets/config.json"

    def fake_config(field, value, node=machine):
        target = node.succeed(f"readlink {config_link}").strip()
        node.succeed(f"jq '.unlock.{field} = \"{value}\"' {config_link} > /run/fake-config.json")
        node.succeed(f"ln -sfn /run/fake-config.json {config_link}")
        return lambda: node.succeed(f"ln -sfn {target} {config_link}")

    def reboot():
        machine.shutdown()
        machine.start()
        machine.wait_for_unit("multi-user.target")

    def tty_login(password):
        machine.wait_until_tty_matches("1", "login: ")
        machine.send_chars("jesse\n")
        machine.wait_until_tty_matches("1", "Password: ")
        machine.send_chars(f"{password}\n")
        machine.wait_until_succeeds("pgrep -u jesse -t tty1 bash")

    start_all()
    machine.wait_for_unit("multi-user.target")
    machine.succeed("test -e /dev/tpmrm0")
    machine.succeed(password_input(f"jesse:{old_password}") + " | chpasswd")

    with subtest("blocked config I/O cannot hold the PAM helper past its deadline"):
        machine.succeed("mkfifo -m 600 /run/blocked-config")
        machine.succeed(
            "timeout 33 env SECRETS_CONFIG=/run/blocked-config PAM_USER=jesse PAM_TYPE=auth secret-unlock pam"
        )
        rewrap_logged("secret-unlock failed: TimeoutError")
        machine.succeed("rm /run/blocked-config")
        machine.fail("test -e /run/secrets-key/key.txt")

    with subtest("init wraps the host key with the login password and the TPM"):
        machine.succeed("age-keygen -o /root/recovery.txt")
        machine.fail(password_input(wrong_password, wrong_password) + " | secret init \"$(age-keygen -y /root/recovery.txt)\"")
        machine.fail("test -e /var/lib/sops-nix/key.sealed")
        machine.succeed(password_input(old_password, old_password) + " | secret init \"$(age-keygen -y /root/recovery.txt)\"")
        machine.succeed("test \"$(findmnt -no FSTYPE /run/secrets-key)\" = ramfs")
        machine.succeed("test \"$(stat -c '%U %a' /var/lib/sops-nix/key.sealed)\" = 'root 600'")
        machine.fail("grep -q AGE-SECRET-KEY /var/lib/sops-nix/key.sealed")
        machine.succeed(f"printf '%s' {token} | secret add token")
        machine.succeed(f"printf '%s' {venice} | secret add venice-api-key")
        machine.succeed(f"printf '%s' {wrong_password} | secret add ssh-passphrase-work-key")
        machine.succeed(
            "runuser -u jesse -- mkdir -m 700 /home/jesse/.ssh",
            as_jesse(f"ssh-keygen -q -t ed25519 -N {ssh_passphrase} -f /home/jesse/.ssh/work-key"),
            as_jesse(f"ssh-keygen -q -t ed25519 -N {ssh_passphrase} -f /home/jesse/.ssh/other-key"),
            as_jesse('ssh-keygen -q -t ed25519 -N "" -f /home/jesse/.ssh/plain-key'),
            as_jesse('ssh-keygen -q -t ed25519 -N "" -f /home/jesse/manual-key'),
        )
        machine.succeed("secret apply")
        unlocked()

    with subtest("a reboot relocks"):
        reboot()
        locked()
        machine.succeed("test -z \"$(systemctl --failed --no-legend)\"")
        machine.fail("secret add other </dev/null")

    with subtest("the screen locker doesn't unlock"):
        machine.succeed(pam("hyprlock", old_password, "authenticate"))
        machine.sleep(3)
        locked()

    with subtest("a wrong password doesn't unlock"):
        machine.fail(pam("login", wrong_password))
        machine.sleep(3)
        locked()

    with subtest("authentication alone stages the key but doesn't unlock, and the stage expires"):
        machine.succeed(pam("login", old_password, "authenticate"))
        machine.succeed("test -n \"$(ls -A /run/secrets-key/staged)\"")
        machine.succeed("test \"$(stat -c '%U %a' /run/secrets-key/staged)\" = 'root 700'")
        locked()
        unstaged()
        locked()

    with subtest("an expired account doesn't unlock"):
        machine.succeed("chage -E 0 jesse")
        machine.fail(pam("login", old_password))
        locked()
        unstaged()
        locked()
        machine.succeed("chage -E -1 jesse")

    with subtest("a locked account doesn't unlock"):
        machine.succeed("passwd -l jesse")
        machine.fail(pam("login", old_password))
        unstaged()
        locked()
        machine.succeed("passwd -u jesse")

    with subtest("logging in on a TTY unlocks"):
        tty_login(old_password)
        unlocked()
        journal = machine.succeed("journalctl -b -o cat")
        assert old_password not in journal

    with subtest("login loads plain keys and skips encrypted keys without a matching secret"):
        machine.wait_until_succeeds(test_identity("plain-key"))
        machine.fail(test_identity("other-key"))
        machine.fail(test_identity("work-key"))
        machine.succeed("test \"$(stat -c '%U %a' /run/secrets/ssh-passphrase-work-key)\" = 'jesse 400'")
        machine.wait_until_succeeds(as_jesse("systemctl --user is-failed ssh-key-login@work-key.path"))

    with subtest("a corrected secret can be applied and the loader rearmed"):
        machine.succeed(f"printf '%s' {ssh_passphrase} | secret rotate ssh-passphrase-work-key")
        machine.succeed("secret apply")
        machine.succeed(as_jesse("systemctl --user reset-failed ssh-key-login@work-key.path ssh-key-login@work-key.service"))
        machine.succeed(as_jesse("systemctl --user start ssh-key-login@work-key.path"))
        machine.wait_until_succeeds(test_identity("work-key"))
        machine.succeed(test_identity("plain-key"))
        machine.fail(test_identity("other-key"))
        machine.fail(as_jesse('ssh-keygen -y -P "" -f /home/jesse/.ssh/work-key'))
        journal = machine.succeed("journalctl -b -o cat")
        assert ssh_passphrase not in journal and wrong_password not in journal

    with subtest("deploying a new passphrase loads its key in the running session"):
        machine.succeed(f"printf '%s' {ssh_passphrase} | secret add ssh-passphrase-other-key")
        machine.succeed("secret apply")
        machine.wait_until_succeeds(test_identity("other-key"), timeout=25)

    with subtest("auto-loaded identities outlive the agent default"):
        manual_key = "/home/jesse/manual-key"
        signed = as_jesse(f"ssh-add -T {manual_key}.pub")
        machine.succeed(as_jesse(f"ssh-add {manual_key}") + " && " + signed)
        machine.wait_until_succeeds("! " + signed, timeout=40)
        machine.succeed(test_identity("work-key"), test_identity("other-key"), test_identity("plain-key"))

    with subtest("a stalled SSH loader times out and the session target starts"):
        dropin = "/run/user/$(id -u jesse)/systemd/user/ssh-key-login.service.d"
        machine.succeed(as_jesse("systemctl --user stop default.target"))
        machine.fail(as_jesse("systemctl --user is-active default.target"))
        machine.succeed(
            f"mkdir -p {dropin}",
            f"printf '%s\\n' '[Service]' 'ExecStart=' 'ExecStart=${coreutils}/sleep infinity' > {dropin}/stall.conf",
        )
        machine.succeed(as_jesse("systemctl --user daemon-reload"))
        machine.succeed(as_jesse("timeout 30s systemctl --user start default.target"))
        machine.succeed(as_jesse("systemctl --user is-active default.target"))
        result = as_jesse("systemctl --user show -p Result --value ssh-key-login.service")
        assert machine.succeed(result).strip() == "timeout"
        machine.succeed(f"rm {dropin}/stall.conf")
        machine.succeed(as_jesse("systemctl --user daemon-reload"))
        machine.succeed(as_jesse("systemctl --user reset-failed ssh-key-login.service"))

    with subtest("the user's own passwd rewraps the key"):
        before = inode("/var/lib/sops-nix/key.sealed")
        machine.send_chars("passwd\n")
        machine.wait_until_tty_matches("1", "urrent password")
        machine.send_chars(f"{old_password}\n")
        machine.wait_until_tty_matches("1", "New password")
        machine.send_chars(f"{user_password}\n")
        machine.wait_until_tty_matches("1", "Retype new password")
        machine.send_chars(f"{user_password}\n")
        rewrap_logged("rewrapped with the new password")
        assert inode("/var/lib/sops-nix/key.sealed") != before
        machine.send_chars("exit\n")
        reboot()
        machine.fail(pam("login", old_password))
        locked()
        machine.succeed(pam("login", user_password))
        unlocked()

    with subtest("a password change the shadow file refuses keeps the old wrap"):
        before = inode("/var/lib/sops-nix/key.sealed")
        machine.succeed("chattr +i /etc/shadow")
        machine.fail(password_input(refused_password, refused_password) + " | pamtester passwd jesse chauthtok")
        machine.succeed("chattr -i /etc/shadow")
        rewrap_logged("not confirmed in the shadow file")
        assert inode("/var/lib/sops-nix/key.sealed") == before
        machine.fail("test -e /var/lib/sops-nix/rewrap-pending")
        reboot()
        machine.succeed(pam("login", user_password))
        unlocked()

    with subtest("a failed rewrap keeps the old wrap, flags it, and secret rewrap recovers"):
        before = inode("/var/lib/sops-nix/key.sealed")
        machine.succeed("chattr +i /var/lib/sops-nix/key.sealed")
        machine.succeed(password_input(new_password, new_password) + " | pamtester passwd jesse chauthtok")
        machine.succeed("chattr -i /var/lib/sops-nix/key.sealed")
        rewrap_logged("rewrapping failed")
        assert inode("/var/lib/sops-nix/key.sealed") == before
        machine.succeed("test -e /var/lib/sops-nix/rewrap-pending")
        assert "secret rewrap" in machine.succeed("secret list 2>&1")
        machine.succeed(password_input(new_password, new_password) + " | secret rewrap")
        machine.fail("test -e /var/lib/sops-nix/rewrap-pending")
        reboot()
        machine.succeed(pam("login", new_password))
        unlocked()

    with subtest("a password change while locked leaves the secrets locked until rewrap"):
        reboot()
        machine.succeed(password_input(third_password, third_password) + " | pamtester passwd jesse chauthtok")
        rewrap_logged("while the secrets were locked")
        machine.succeed(pam("login", third_password))
        machine.sleep(3)
        locked()
        # The old password still opens the old wrap, but PAM rejects it, so nothing unlocks.
        machine.fail(pam("login", new_password))
        unstaged()
        locked()
        machine.fail(password_input(wrong_password, third_password, third_password) + " | secret rewrap")
        machine.succeed(password_input(new_password, third_password, third_password) + " | secret rewrap")
        machine.succeed("secret apply")
        unlocked()
        reboot()
        machine.succeed(pam("login", third_password))
        unlocked()

    with subtest("a login doesn't wait on a secret command left at its prompt"):
        machine.succeed("secret lock")
        locked()
        machine.succeed(
            "systemd-run --unit=held-prompt ${pkgs.bash}/bin/sh -c '${pkgs.coreutils}/bin/sleep infinity | /run/current-system/sw/bin/secret rewrap'"
        )
        machine.wait_until_succeeds(r"pgrep -f 'secret-unlock\.mts rewrap'")
        machine.sleep(2)
        machine.succeed("systemctl is-active held-prompt")
        tty_login(third_password)
        unlocked()
        machine.send_chars("exit\n")
        machine.succeed("systemctl stop held-prompt")

    with subtest("a login skips unlocking while a secret command holds the key"):
        machine.succeed("secret lock")
        locked()
        machine.succeed(
            "systemd-run --unit=held-lock ${pkgs.util-linux}/bin/flock /run/secrets-key/.lock ${pkgs.coreutils}/bin/sleep infinity"
        )
        machine.wait_until_fails("flock -n /run/secrets-key/.lock true")
        machine.succeed(pam("login", third_password))
        machine.sleep(3)
        locked()
        rewrap_logged("another secret command held the key")
        machine.succeed("systemctl stop held-lock")
        machine.succeed(pam("login", third_password))
        unlocked()

    with subtest("a stage is never written unless its discard is scheduled"):
        machine.succeed("secret lock")
        locked()
        for fake in ["${failingRun}", "${stalledRun}"]:
            restore = fake_config("systemdRun", fake)
            machine.succeed(pam("login", third_password, "authenticate"))
            restore()
            machine.succeed("test -z \"$(ls -A /run/secrets-key/staged 2>/dev/null)\"")
            locked()
        rewrap_logged("schedule the staged")
        machine.succeed(pam("login", third_password))
        unlocked()

    with subtest("a password change during a rewrap keeps its pending flag"):
        machine.succeed("rm -f /run/go /run/waiting")
        restore = fake_config("systemdCreds", "${heldCreds}")
        machine.succeed(f"systemd-run --unit=rewrap-a --remain-after-exit ${rewrapA} {third_password}")
        machine.wait_until_succeeds("test -e /run/waiting")
        machine.succeed(password_input(fourth_password, fourth_password) + " | pamtester passwd jesse chauthtok")
        machine.succeed("test -e /var/lib/sops-nix/rewrap-pending")
        machine.succeed("touch /run/go")
        machine.wait_until_succeeds("systemctl is-failed rewrap-a")
        restore()
        machine.succeed("journalctl -u rewrap-a -o cat | grep -F 'password changed while rewrapping'")
        machine.succeed("test -e /var/lib/sops-nix/rewrap-pending")
        assert "secret rewrap" in machine.succeed("secret list 2>&1")
        machine.succeed(password_input(third_password, third_password) + " | pamtester passwd jesse chauthtok")
        rewrap_logged("rewrapped with the new password")
        machine.fail("test -e /var/lib/sops-nix/rewrap-pending")
        reboot()
        machine.succeed(pam("login", third_password))
        unlocked()

    # A PAM rewrap (A) is held mid-seal while passwd (B) commits and flags a pending rewrap;
    # then A's shadow recheck is made to time out (a FIFO) or fail (EIO from a /proc mem file).
    for case, error in [("times out", "TimeoutError"), ("fails", "OSError")]:
        a, b = (secrets.token_hex(16) for _ in range(2))
        with subtest(f"a shadow recheck that {case} keeps a racing change's pending flag"):
            machine.succeed("rm -f /run/go /run/waiting /run/shadow-fifo")
            restore = fake_config("systemdCreds", "${heldCreds}")
            machine.succeed(f"systemd-run --unit=passwd-a-{error.lower()} --remain-after-exit ${passwdA} {a}")
            machine.wait_until_succeeds("test -e /run/waiting")
            machine.succeed(password_input(b, b) + " | pamtester passwd jesse chauthtok")
            machine.succeed("test -e /var/lib/sops-nix/rewrap-pending")
            if error == "TimeoutError":
                machine.succeed("mkfifo /run/shadow-fifo && mount --bind /run/shadow-fifo /etc/shadow")
            else:
                machine.succeed("systemd-run --unit=mem-holder ${coreutils}/sleep infinity")
                machine.succeed("mount --bind /proc/$(systemctl show -p MainPID --value mem-holder)/mem /etc/shadow")
            machine.succeed("touch /run/go")
            machine.wait_until_succeeds(f"journalctl -b -o cat -t secret-unlock | grep -F 'secret-unlock failed: {error}'", timeout=90)
            machine.succeed("umount /etc/shadow")
            machine.succeed("systemctl stop mem-holder || true")
            restore()
            machine.succeed("test -e /var/lib/sops-nix/rewrap-pending")
            assert "secret rewrap" in machine.succeed("secret list 2>&1")
            machine.succeed(password_input(b, b) + " | secret rewrap")
            machine.fail("test -e /var/lib/sops-nix/rewrap-pending")

    with subtest("the recovered wrap matches the password"):
        machine.succeed(password_input(third_password, third_password) + " | pamtester passwd jesse chauthtok")
        machine.fail("test -e /var/lib/sops-nix/rewrap-pending")
        reboot()
        machine.succeed(pam("login", third_password))
        unlocked()

    with subtest("concurrent logins and locks leave a consistent state"):
        machine.succeed(
            "for i in 1 2 3 4; do (" + pam("login", third_password) + " >/dev/null) & secret lock & done; wait"
        )
        machine.succeed("secret lock")
        locked()
        machine.succeed("test -z \"$(ls -A /run/secrets-key/staged 2>/dev/null)\"")
        machine.succeed(pam("login", third_password))
        unlocked()

    with subtest("reset-key refuses an identity that can't decrypt the store"):
        before = inode("/var/lib/sops-nix/key.sealed")
        rules = machine.succeed("cat /var/lib/secrets/.sops.yaml")
        machine.succeed("age-keygen -o /root/wrong.txt")
        machine.fail(password_input(third_password, third_password) + " | secret reset-key --identity /root/wrong.txt")
        assert inode("/var/lib/sops-nix/key.sealed") == before
        assert machine.succeed("cat /var/lib/secrets/.sops.yaml") == rules
        machine.succeed("test -s /run/secrets-key/key.txt")
        machine.succeed("test -z \"$(ls -A /run/secrets-key | grep reset)\"")

    with subtest("reset-key replaces the host key with the recovery key"):
        old = machine.succeed("age-keygen -y /run/secrets-key/key.txt").strip()
        machine.succeed(password_input(third_password, third_password) + " | secret reset-key --identity /root/recovery.txt")
        new = machine.succeed("age-keygen -y /run/secrets-key/key.txt").strip()
        assert old != new
        rules = machine.succeed("cat /var/lib/secrets/.sops.yaml")
        assert new in rules and old not in rules
        machine.fail("ls /var/lib/sops-nix/key.sealed.* /var/lib/secrets/*.new")
        unlocked()
        reboot()
        machine.succeed(pam("login", third_password))
        unlocked()

    with subtest("the sealed key is useless on a machine with another TPM"):
        # /tmp/shared is shared by every machine in the test.
        machine.succeed("cp /var/lib/sops-nix/key.sealed /var/lib/systemd/credential.secret /tmp/shared/")
        copy.wait_for_unit("multi-user.target")
        copy.succeed("test -e /dev/tpmrm0")
        copy.succeed("install -D -m 600 /tmp/shared/key.sealed /var/lib/sops-nix/key.sealed")
        copy.succeed("install -D -m 600 /tmp/shared/credential.secret /var/lib/systemd/credential.secret")
        machine.succeed("rm /tmp/shared/key.sealed /tmp/shared/credential.secret")
        copy.fail(password_input(third_password) + " | secret-unlock unlock")
        copy.fail("test -e /run/secrets-key/key.txt")

    with subtest("a plain host key from before unlock migrates unchanged"):
        def deployed():
            legacy.wait_until_succeeds("test -e /run/secrets/token")
            legacy.wait_for_unit("agent-broker-echo.service")
            legacy.succeed("test \"$(stat -c '%U %a' /run/secrets/venice-api-key)\" = 'jesse 400'")

        def withdrawn():
            legacy.fail("test -e /run/secrets/token")
            legacy.fail("test -e /run/secrets/venice-api-key")
            legacy.fail("systemctl is-active agent-broker-echo.service")

        switch = "/run/booted-system/specialisation/unlock/bin/switch-to-configuration test"
        legacy.wait_for_unit("multi-user.target")
        legacy.succeed(password_input(f"jesse:{old_password}") + " | chpasswd")
        legacy.succeed("age-keygen -o /root/recovery.txt")
        legacy.succeed("secret init \"$(age-keygen -y /root/recovery.txt)\"")
        legacy.succeed("test \"$(stat -c '%U %a' /var/lib/sops-nix/key.txt)\" = 'root 600'")
        host = legacy.succeed("age-keygen -y /var/lib/sops-nix/key.txt").strip()
        legacy.succeed(f"printf '%s' {token} | secret add token")
        legacy.succeed(f"printf '%s' {venice} | secret add venice-api-key")
        legacy.succeed("secret apply")
        deployed()

        legacy.succeed(switch)
        legacy.succeed("test \"$(findmnt -no FSTYPE /run/secrets-key)\" = ramfs")
        withdrawn()
        legacy.succeed("test -z \"$(systemctl --failed --no-legend)\"")
        legacy.succeed("test -s /var/lib/sops-nix/key.txt")
        assert "secret migrate" in legacy.succeed("secret list 2>&1")

        def plain_kept():
            legacy.succeed("test -s /var/lib/sops-nix/key.txt")
            legacy.fail("test -e /run/secrets-key/key.txt")
            legacy.execute("secret apply")
            withdrawn()

        legacy.fail(password_input(wrong_password, wrong_password) + " | secret migrate")
        legacy.fail("test -e /var/lib/sops-nix/key.sealed")
        plain_kept()

        restore = fake_config("systemdCreds", "${failingRun}", legacy)
        legacy.fail(password_input(old_password, old_password) + " | secret migrate")
        restore()
        legacy.fail("test -e /var/lib/sops-nix/key.sealed")
        plain_kept()

        # A wrap of some other key never counts as this key's.
        legacy.succeed("age-keygen -o /root/other.txt")
        legacy.succeed(
            password_input(old_password, old_password) + " | secret-unlock wrap-into /root/other.txt /var/lib/sops-nix/key.sealed"
        )
        legacy.fail(password_input(old_password) + " | secret migrate")
        plain_kept()
        legacy.succeed("rm /var/lib/sops-nix/key.sealed /root/other.txt")

        # Interrupted once the wrap is written: the plain key can't be deleted.
        legacy.succeed("chattr +i /var/lib/sops-nix/key.txt")
        legacy.fail(
            password_input(old_password, old_password) + " | strace -f -y -o /root/migrate.trace"
            + " -e trace=openat,rename,renameat,renameat2,fsync,unlink,unlinkat secret migrate"
        )
        legacy.succeed("chattr -i /var/lib/sops-nix/key.txt")
        legacy.succeed("test -s /var/lib/sops-nix/key.sealed")
        legacy.succeed("test -s /var/lib/sops-nix/key.txt")
        assert "secret migrate" in legacy.succeed("secret list 2>&1")

        # The wrap and its directory entry are on disk before the key is published or the plain copy touched.
        lines = legacy.succeed("cat /root/migrate.trace").splitlines()

        def first(after, *needles):
            return next(i for i, line in enumerate(lines) if i > after and all(n in line for n in needles))

        sealed_at = first(-1, 'rename("/var/lib/sops-nix/key.sealed.new", "/var/lib/sops-nix/key.sealed")')
        synced_at = first(sealed_at, "fsync(", "</var/lib/sops-nix>)")
        published_at = first(-1, "rename(", ', "/run/secrets-key/key.txt")')
        destroyed_at = first(-1, '"/var/lib/sops-nix/key.txt"', "O_WRONLY")
        assert synced_at < published_at < destroyed_at, (sealed_at, synced_at, published_at, destroyed_at)

        legacy.fail(password_input(wrong_password) + " | secret migrate")
        legacy.succeed("test -s /var/lib/sops-nix/key.txt")

        # Interrupted after shred overwrites the plain key: an append-only directory makes its rename fail.
        legacy.succeed("chattr +a /var/lib/sops-nix")
        legacy.fail(password_input(old_password) + " | secret migrate")
        legacy.succeed("chattr -a /var/lib/sops-nix")
        legacy.succeed("test -e /var/lib/sops-nix/key.txt")
        legacy.fail("age-keygen -y /var/lib/sops-nix/key.txt")
        legacy.succeed("test -s /var/lib/sops-nix/key.sealed")
        assert "secret migrate" in legacy.succeed("secret list 2>&1")
        legacy.succeed("secret lock")
        legacy.fail(password_input(wrong_password) + " | secret migrate")
        legacy.succeed("test -e /var/lib/sops-nix/key.txt")
        legacy.fail("test -e /run/secrets-key/key.txt")
        legacy.succeed(password_input(old_password) + " | secret migrate")
        legacy.fail("test -e /var/lib/sops-nix/key.txt")
        legacy.succeed("test -z \"$(ls /run/secrets-key | grep migrate)\"")
        assert "secret migrate" not in legacy.succeed("secret list 2>&1")
        assert legacy.succeed("age-keygen -y /run/secrets-key/key.txt").strip() == host
        assert host in legacy.succeed("cat /var/lib/secrets/.sops.yaml")
        deployed()

        legacy.shutdown()
        legacy.start()
        legacy.wait_for_unit("multi-user.target")
        legacy.succeed(switch)
        withdrawn()
        legacy.succeed(password_input(old_password) + " | timeout 30 pamtester login jesse authenticate acct_mgmt open_session")
        deployed()
        assert legacy.succeed("age-keygen -y /run/secrets-key/key.txt").strip() == host
  '';
}
