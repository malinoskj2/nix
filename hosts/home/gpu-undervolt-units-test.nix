{ pkgs }:
{
  name = "gpu-undervolt-units";
  nodes.machine =
    { lib, ... }:
    {
      imports = [ ./gpu-undervolt.nix ];
      gpuUndervolt.enable = true;
      systemd.services.lactd.serviceConfig = {
        ExecStart = lib.mkForce [
          ""
          "${pkgs.coreutils}/bin/sleep infinity"
        ];
        ExecStartPre = lib.mkForce "${pkgs.coreutils}/bin/true";
      };
      systemd.services.gpu-undervolt-verify.serviceConfig.ExecStart =
        lib.mkForce "${pkgs.coreutils}/bin/true";
    };
  testScript = ''
    def started(unit, prop):
        return int(machine.succeed(f"systemctl show -P {prop} {unit}").strip())

    machine.wait_for_unit("multi-user.target")
    machine.wait_for_unit("gpu-undervolt-verify.service")
    machine.fail("journalctl -b | grep -i 'ordering cycle'")
    lactd = started("lactd.service", "ActiveEnterTimestampMonotonic")
    verify = started("gpu-undervolt-verify.service", "InactiveExitTimestampMonotonic")
    assert 0 < lactd <= verify, (lactd, verify)

    machine.succeed("systemctl stop gpu-undervolt-verify.service")
    machine.succeed("systemctl restart lactd.service")
    machine.wait_for_unit("gpu-undervolt-verify.service")
  '';
}
