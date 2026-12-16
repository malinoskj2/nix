{ config, ... }:
let
  r8169NoLtr = config.boot.kernelPackages.callPackage ./r8169-no-ltr.nix { };
in
{
  # Override only r8169.ko out of tree to revert commit 9ab94a32af7 ("r8169: enable LTR support")
  # without rebuilding the cached nixpkgs kernel. It stops the RTL8126A's transmit queue timeouts
  # with TSO, GSO and SG on, verified by a 60-minute full-duplex soak.
  boot.extraModulePackages = [ r8169NoLtr ];

  # Expose the standalone module derivation directly (e.g. for runtime hot-testing).
  system.build.r8169NoLtr = r8169NoLtr;

  # ASPM stays off on the desktop card: its transmit queue timed out repeatedly under r8169 with it on.
  services.udev.extraRules = ''
    ACTION=="add", SUBSYSTEM=="pci", ATTR{vendor}=="0x10ec", ATTR{device}=="0x8126", ATTR{link/l1_aspm}="0", ATTR{link/l1_1_aspm}="0", ATTR{link/l1_2_aspm}="0"
  '';
}
