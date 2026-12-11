{ pkgs, ... }:
{
  boot = {
    # 6.18 LTS includes sched-ext and the AMD 3D V-Cache driver, and unlike
    # linuxPackages_latest it doesn't break the NVIDIA driver on every bump.
    kernelPackages = pkgs.linuxPackages_6_18;

    # amd_pstate=active keeps EPP-driven frequency control whatever the kernel's
    # default mode, and preempt=full lowers worst-case scheduling latency.
    kernelParams = [
      "amd_pstate=active"
      "preempt=full"
    ];
  };

  # scx_lavd scores tasks by inferred latency-criticality, which suits the browser
  # and games; if it exits, the kernel falls back to its default EEVDF scheduler.
  services.scx-loader = {
    enable = true;
    config = {
      default_sched = "scx_lavd";
      default_mode = "Auto";

      # Both dies report the same cpufreq maximum, so lavd can't rank them on its own
      # and the preference has to be spelled out: CCD0 (V-Cache), then CCD1.
      # This is a preference, not an affinity limit: the desktop can use all cores.
      # Values follow their flags, so this list stays unsorted. It replaces the
      # loader's own Auto flags, so lavd runs with its defaults otherwise.
      scheds.scx_lavd.auto_mode = [
        "--cpu-pref-order"
        "0-7,16-23,8-15,24-31"
      ];
    };
  };

  # The "cache" mode prefers the V-Cache die without restricting host affinity.
  services.udev.extraRules = ''
    ACTION=="add", SUBSYSTEM=="platform", KERNEL=="AMDI0101:00", ATTR{amd_x3d_mode}="cache"
  '';
}
