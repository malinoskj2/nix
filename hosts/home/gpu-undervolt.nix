{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.gpuUndervolt;

  # The RTX 5090 FE's factory V/F curve, mV:MHz per editable NvAPI point,, read on
  # driver 615.78.08. Below 940 mV it is the same idle and under load; above, it drops a
  # bin or two as the card warms, so these are its coolest, highest values.
  factoryCurve = map (p: map lib.toInt (lib.splitString ":" p)) (
    lib.filter (p: builtins.isString p && p != "") (
      builtins.split "[[:space:]]+" ''
        450:180 460:180 465:180 470:180 475:180 485:180 490:180 495:180
        500:180 510:180 515:180 520:180 525:180 535:180 540:180 545:180
        550:180 560:180 565:180 570:180 575:180 585:180 590:180 595:180
        600:180 610:180 615:180 620:180 625:180 635:180 640:180 645:180
        650:180 660:180 665:180 670:180 675:180 685:180 690:180 695:180
        700:180 710:180 715:180 720:180 725:180 735:180 740:180 745:180
        750:180 760:180 765:180 770:202 775:285 785:375 790:457 795:547
        800:630 810:712 815:802 820:885 825:975 835:1057 840:1147 845:1230
        850:1320 860:1402 865:1492 870:1575 875:1657 885:1747 890:1830 895:1920
        900:2002 910:2092 915:2175 920:2257 925:2347 935:2430 940:2520 945:2550
        950:2572 960:2595 965:2617 970:2640 975:2655 985:2677 990:2692 995:2715
        1000:2745 1010:2767 1015:2782 1020:2805 1025:2820 1035:2835 1040:2842 1045:2857
        1050:2872 1060:2887 1065:2895 1070:2910 1075:2917 1085:2932 1090:2947 1095:2955
        1100:2970 1110:2977 1115:2992 1120:3000 1125:3015 1135:3022 1140:3030 1145:3045
        1150:3052 1160:3067 1165:3075 1170:3082 1175:3097 1185:3105 1190:3112 1195:3120
        1200:3135 1210:3142 1215:3150 1220:3157 1225:3172 1235:3180 1240:3187
      ''
    )
  );

  capPoint = lib.findFirst (p: builtins.elemAt p 0 == cfg.capVoltage) null factoryCurve;
  capOffset = cfg.coreClock - builtins.elemAt capPoint 1;

  # Like Afterburner's curve: the offset below the cap, then every point from the cap
  # voltage up flattened to coreClock. LACT refuses the curve if a point's voltage
  # doesn't match, as after a VBIOS or driver change.
  curve = lib.listToAttrs (
    lib.imap0 (
      i: point:
      let
        mv = builtins.elemAt point 0;
        mhz = builtins.elemAt point 1;
      in
      lib.nameValuePair (toString i) {
        voltage = mv;
        clockspeed_offset = if mv < cfg.capVoltage then cfg.coreOffset else cfg.coreClock - mhz;
      }
    ) factoryCurve
  );

  lockedClocks = {
    min = 180;
    max = cfg.coreClock;
  };
  memoryOffsets = lib.optionalAttrs (cfg.memoryOffset != 0) { "0" = cfg.memoryOffset; };
  runDir = "/run/gpu-undervolt";
  manualReset = "${runDir}/manual-reset";
  sleepTargets = [
    "suspend.target"
    "hibernate.target"
    "hybrid-sleep.target"
    "suspend-then-hibernate.target"
  ];

  expected = pkgs.writeText "gpu-undervolt-expected.json" (
    builtins.toJSON {
      cap_voltage = cfg.capVoltage;
      power_limit_mw = builtins.floor (cfg.powerLimit * 1000);
      core_offsets = { };
      memory_offset = cfg.memoryOffset;
      locked_clocks = [
        lockedClocks.min
        lockedClocks.max
      ];
      curve = lib.mapAttrs (_: p: {
        inherit (p) voltage;
        offset = p.clockspeed_offset;
      }) curve;
    }
  );

  tool =
    pkgs.runCommand "gpu-undervolt-configured"
      {
        nativeBuildInputs = [ pkgs.makeBinaryWrapper ];
        meta.mainProgram = "gpu-undervolt";
      }
      ''
        makeWrapper ${lib.getExe pkgs.gpu-undervolt} "$out/bin/gpu-undervolt" \
          --set-default GPU_UNDERVOLT_EXPECTED ${expected}
      '';

  tuned = {
    environment.systemPackages = [ tool ];

    assertions = [
      {
        assertion = capPoint != null;
        message = "gpuUndervolt.capVoltage ${toString cfg.capVoltage} mV isn't a point on the factory curve.";
      }
      {
        assertion = capPoint == null || (capOffset >= 0 && capOffset <= 1000);
        message = "gpuUndervolt: the cap point needs an offset of ${toString capOffset} MHz; NVML allows 0 to +1000.";
      }
      {
        assertion = cfg.coreOffset >= -1000 && cfg.coreOffset <= 1000;
        message = "gpuUndervolt.coreOffset must be within NVML's -1000 to +1000 MHz.";
      }
      {
        assertion = cfg.memoryOffset >= -2000 && cfg.memoryOffset <= 6000;
        message = "gpuUndervolt.memoryOffset must be within NVML's -2000 to +6000 MHz.";
      }
    ];

    services.lact = {
      enable = true;
      # 0.9 took NVIDIA curve points as absolute clocks; 0.10 takes the per-point offsets written here.
      package =
        assert lib.versionAtLeast pkgs.lact.version "0.10";
        pkgs.lact;
      settings = {
        version = 7;
        daemon = {
          log_level = "info";
          admin_group = "wheel";
          disable_clocks_cleanup = false;
        };
        apply_settings_timer = 5;
        gpus.${cfg.gpuId} = {
          # LACT then only hands the fans back to the driver's automatic control.
          fan_control_enabled = false;
          power_cap = cfg.powerLimit;
          mem_clock_offsets = memoryOffsets;
          nvidia_gpu_vf_curve = curve;
        };
      };
    };

    # lactd logs a failed apply and keeps running with whatever it wrote before the
    # failure, such as the lock and memory offset without the curve.
    #
    # lactd's upstream unit is After=multi-user.target, so a verifier wanted by that target,
    # which then orders after it, forms a cycle and systemd drops the verifier's job. lactd
    # wants it instead, which also starts it whenever a switch restarts lactd.
    systemd.services.gpu-undervolt-verify = {
      description = "Check the RTX 5090 undervolt lactd applied, else reset the card to stock";
      wants = [ "lactd.service" ];
      after = [ "lactd.service" ];
      restartTriggers = [
        config.environment.etc."lact/config.yaml".source
        expected
      ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = lib.escapeShellArgs [
          (lib.getExe tool)
          "--systemctl"
          (lib.getExe' config.systemd.package "systemctl")
          "--run-dir"
          runDir
          "verify"
        ];
        TimeoutStartSec = "5min";
      };
    };

    # lactd's own resume handler reapplies the curve about 2 s after resume, unsynchronised
    # with anything here, and the driver may drop the lock over sleep. So lactd is stopped
    # before sleep, after resetting the card to stock under the lock, and only started again
    # through its lock-gated startup. systemd-suspend.service requires and follows
    # sleep.target, so if this fails the sleep doesn't happen.
    systemd.services.gpu-undervolt-suspend = {
      description = "Stop lactd and reset the RTX 5090 to stock before sleep";
      before = [ "sleep.target" ];
      requiredBy = [ "sleep.target" ];
      serviceConfig = {
        Type = "oneshot";
        ExecStart = lib.escapeShellArgs [
          (lib.getExe tool)
          "--systemctl"
          (lib.getExe' config.systemd.package "systemctl")
          "--run-dir"
          runDir
          "suspend"
        ];
        TimeoutStartSec = "3min";
      };
    };

    # Restarting the verifier starts lactd through its Wants=, so a failed relock fails
    # lactd and the verifier resets to stock and fails. A check that already failed, or a
    # manual reset, keeps lactd stopped until boot.
    systemd.services.gpu-undervolt-resume = {
      description = "Start lactd and recheck the RTX 5090 undervolt after resume";
      after = sleepTargets;
      wantedBy = sleepTargets;
      unitConfig.ConditionPathExists = "!${manualReset}";
      serviceConfig = {
        Type = "oneshot";
        ExecStart = pkgs.writeShellScript "gpu-undervolt-resume" ''
          systemctl=${lib.getExe' config.systemd.package "systemctl"}
          "$systemctl" is-active --quiet gpu-undervolt-verify.service || exit 0
          exec "$systemctl" restart gpu-undervolt-verify.service
        '';
        TimeoutStartSec = "6min";
      };
    };

    # `gpu-undervolt reset` leaves this marker so nothing restarts lactd until the next
    # boot or switch; the verifier's Wants= would otherwise start it again.
    #
    # The helper, not LACT, owns the core clock lock. LACT's cleanup and every reapply
    # release a lock LACT set before resetting the curve, and carry on if that reset
    # fails; a lock set outside LACT survives both, so lactd only starts once it holds.
    systemd.services.lactd = {
      wants = [ "gpu-undervolt-verify.service" ];
      unitConfig.ConditionPathExists = "!${manualReset}";
      serviceConfig = {
        ExecStartPre = "${lib.getExe tool} --run-dir ${runDir} lock";
        TimeoutStopSec = 30;
      };
    };
    system.activationScripts.gpu-undervolt-manual-reset = "rm -f ${manualReset}";
  };
in
{
  options.gpuUndervolt = {
    enable = lib.mkEnableOption "the RTX 5090's undervolt through LACT";

    gpuId = lib.mkOption {
      type = lib.types.str;
      default = "10DE:2B85-10DE:2057-0000:01:00.0";
      description = "LACT's ID for the card: PCI device, subsystem and slot.";
    };

    capVoltage = lib.mkOption {
      type = lib.types.int;
      default = 900;
      description = ''
        Curve point in mV meant to be the operating point under load: it and every point
        above it are set to coreClock, and the clock is locked at coreClock, so the driver
        picks this point for that clock. It isn't an enforced voltage ceiling; check the
        real voltage under load.
      '';
    };

    coreClock = lib.mkOption {
      type = lib.types.int;
      default = 2895;
      description = "Core clock in MHz at capVoltage and every point above it, and the locked maximum.";
    };

    coreOffset = lib.mkOption {
      type = lib.types.int;
      default = 390;
      description = "Core clock offset in MHz for the curve points below capVoltage.";
    };

    memoryOffset = lib.mkOption {
      type = lib.types.int;
      default = 0;
      description = ''
        NVML memory clock offset in MHz, written to P0; the driver reports it for every
        P-state. NVML counts twice Afterburner's units on driver 615.78.08: +500 raised P0's
        memory clock by 250 MHz.
      '';
    };

    powerLimit = lib.mkOption {
      type = lib.types.float;
      default = 575.0;
      description = "Power limit in W.";
    };
  };

  config = lib.mkMerge [
    (lib.mkIf cfg.enable tuned)
    (lib.mkIf (!cfg.enable) {
      # The clock lock outlives lactd on a live switch. The helper checks the
      # factory curve before unlocking. Fresh boots have no lock to clear.
      system.activationScripts.gpu-undervolt-stock = ''
        if [ -f "${runDir}/lock" ]; then
          ${lib.getExe tool} --systemctl ${lib.getExe' config.systemd.package "systemctl"} --run-dir ${runDir} reset
        fi
      '';
    })
  ];
}
