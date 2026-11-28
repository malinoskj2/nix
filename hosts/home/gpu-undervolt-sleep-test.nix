{ pkgs, suspend }:
{
  name = "gpu-undervolt-sleep";
  nodes.machine = {
    systemd.services.gpu-undervolt-suspend = {
      inherit (suspend) before requiredBy;
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${pkgs.coreutils}/bin/false";
      };
    };
  };
  testScript = ''
    machine.wait_for_unit("multi-user.target")
    machine.execute("systemctl suspend")
    machine.wait_until_succeeds("systemctl is-failed gpu-undervolt-suspend.service")
    machine.wait_until_succeeds("! systemctl list-jobs --no-legend | grep -q .")
    machine.succeed("test \"$(systemctl show -P ExecMainStartTimestampMonotonic systemd-suspend.service)\" = 0")
    machine.succeed("systemctl is-failed sleep.target || ! systemctl is-active sleep.target")
    machine.fail("journalctl -b | grep -q 'Performing sleep operation'")
  '';
}
