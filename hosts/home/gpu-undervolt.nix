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
      description = "Curve point in mV where the clock stops rising; the card never runs above it.";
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
      default = 6000;
      description = ''
        NVML memory clock offset in MHz, twice Afterburner's value: NVML's range on this
        card is -2000 to +6000, where Afterburner's tops out at +3000.
      '';
    };

    memoryOffsetPstates = lib.mkOption {
      type = lib.types.listOf lib.types.int;
      default = [ 0 ];
      description = "P-states that get the memory offset. Afterburner's applies to P0.";
    };

    powerLimit = lib.mkOption {
      type = lib.types.float;
      default = 575.0;
      description = "Power limit in W.";
    };
  };

  config = lib.mkIf cfg.enable {
    environment.systemPackages = [
      (pkgs.writers.writePython3Bin "gpu-vf-curve" {
        flakeIgnore = [
          "E203"
          "E501"
        ];
      } (builtins.readFile ./gpu-vf-curve.py))
    ];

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

    # The release's 0.9 takes NVIDIA curve points as absolute clocks; 0.10 takes the
    # per-point offsets written here.
    services.lact = {
      enable = true;
      package = pkgs.unstable.lact;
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
          # LACT locks the clocks before writing the curve and stops if that fails, so
          # the offsets never run without the cap. The lock also holds if a cold card's
          # curve rises past coreClock above the cap voltage.
          min_core_clock = 180;
          max_core_clock = cfg.coreClock;
          mem_clock_offsets = lib.genAttrs (map toString cfg.memoryOffsetPstates) (_: cfg.memoryOffset);
          nvidia_gpu_vf_curve = curve;
        };
      };
    };
  };
}
