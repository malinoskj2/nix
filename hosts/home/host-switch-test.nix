{ pkgs }:
let
  # The guest builds both generations as part of the VM derivation. The service
  # still sets the guest's system profile and runs the real activation program.
  fixtureBuild = pkgs.writeShellApplication {
    name = "nix";
    runtimeInputs = [ pkgs.coreutils ];
    text = ''
      commit=$(cat /tmp/host-switch-commit)
      [[ $* == "build --no-link --print-out-paths git+file:///home/jesse/nix?ref=main&rev=$commit#nixosConfigurations.machine.config.system.build.toplevel" ]]
      if [[ ! -d /run/host-switch ]]; then
        touch /tmp/host-switch-build-started
        until [[ -e /tmp/host-switch-build-release ]]; do sleep .1; done
      fi
      readlink -f /run/booted-system/specialisation/hardened
    '';
  };
in
{
  name = "host-switch-transition";

  nodes.machine =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    lib.mkMerge [
      {
        environment.systemPackages = [ pkgs.git ];
        users.users.jesse.isNormalUser = true;
        systemd.tmpfiles.rules = [ "d /home/jesse/nix 0755 jesse users -" ];
        systemd.services.host-switch = {
          path = lib.mkBefore [ fixtureBuild ];
          environment = {
            # Keep the real local and published ref checks, using an offline Git remote.
            GIT_CONFIG_COUNT = "1";
            GIT_CONFIG_KEY_0 = "url.file:///tmp/host-switch-origin.insteadOf";
            GIT_CONFIG_VALUE_0 = "https://github.com/malinoskj2/nix.git";
          };
        };
        specialisation.hardened.configuration = {
          imports = [ ./host-switch.nix ];
          services.hostSwitch.buildTimeout = 4 * 60 * 60;
        };
      }
      (lib.mkIf (config.specialisation ? hardened) (
        import ../../pkgs/host-switch/test/legacy-module.nix { inherit config lib pkgs; }
      ))
    ];

  testScript = ''
    machine.wait_for_unit("host-switch.path")
    machine.succeed("systemctl cat host-switch.path | grep -Fx PathChanged=/home/jesse/nix/.tmp/host-switch/request")
    machine.fail("test -e /run/host-switch")
    machine.succeed(
        "runuser -u jesse -- git -C /home/jesse/nix init -q --initial-branch=main"
        " && runuser -u jesse -- git -C /home/jesse/nix -c user.name=fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m fixture"
        " && runuser -u jesse -- git clone -q --bare /home/jesse/nix /tmp/host-switch-origin"
        " && chown -R root:root /tmp/host-switch-origin"
        " && runuser -u jesse -- git -C /home/jesse/nix rev-parse HEAD >/tmp/host-switch-commit"
    )
    commit = machine.succeed("cat /tmp/host-switch-commit").strip()
    success = f"host-switch: switched to {commit}"

    with subtest("the old caller receives its result across the service upgrade"):
        machine.succeed(
            "systemd-run --quiet --unit=legacy-host-switch-client --uid=jesse --remain-after-exit"
            f" --setenv=HOST_SWITCH_TIMEOUT=90 /run/current-system/sw/bin/host-switch --expect {commit}"
        )
        machine.wait_until_succeeds("test -e /tmp/host-switch-build-started", timeout=30)
        machine.succeed("test $(systemctl show -P ActiveState host-switch.service) = activating")
        machine.succeed("touch /tmp/host-switch-build-release")
        machine.wait_until_succeeds(
            f"journalctl -u legacy-host-switch-client -o cat | grep -Fx '{success}'",
            timeout=60,
        )
        machine.wait_for_unit("legacy-host-switch-client.service")
        machine.succeed("test $(systemctl show -P ExecMainStatus legacy-host-switch-client) = 0")
        machine.succeed("test $(readlink -f /run/current-system) = $(readlink -f /run/booted-system/specialisation/hardened)")

    with subtest("the updated service completes a new request"):
        machine.wait_for_unit("host-switch.path")
        machine.succeed("systemctl cat host-switch.path | grep -Fx PathExists=/run/host-switch/inbox/request")
        machine.succeed("test \"$(stat -c '%U %a' /run/host-switch)\" = 'root 755'")
        machine.fail("runuser -u jesse -- test -w /run/host-switch")
        machine.succeed(
            "grep -Fx 15300 /etc/host-switch/client-timeout",
            f"timeout 90 runuser -u jesse -- /run/current-system/sw/bin/host-switch --expect {commit} >/tmp/new-client",
            f"grep -Fx '{success}' /tmp/new-client",
            "test \"$(stat -c '%U %a' /run/host-switch/status)\" = 'root 644'",
            f"grep -Ex '[0-9a-f-]{{36}} {commit} done 0' /run/host-switch/status",
        )
  '';
}
