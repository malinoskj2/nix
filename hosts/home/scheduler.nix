{ pkgs, ... }:
{
  boot = {
    # The 7.3 series, not linuxPackages_latest, so a new major never arrives with a routine
    # update before the NVIDIA driver and ryzen_smu have been built against it.
    kernelPackages = import ../common/kernel-packages.nix pkgs {
      packages = pkgs.linuxPackages_7_3;
      version = "7.3.11";
      hash = "sha256-gROyLUDzuXEoPhNOXGZrOtfzh02cHpu8A1bKP/bPxl4=";
    };

    # amd_pstate=active keeps EPP-driven frequency control whatever the kernel's
    # default mode, and preempt=full lowers worst-case scheduling latency.
    kernelParams = [
      "amd_pstate=active"
      "preempt=full"
    ];
  };

  # The "cache" mode ranks the V-Cache die first for the kernel's own EEVDF scheduler
  # without restricting affinity.
  services.udev.extraRules = ''
    ACTION=="add", SUBSYSTEM=="platform", KERNEL=="AMDI0101:00", ATTR{amd_x3d_mode}="cache"
  '';
}
