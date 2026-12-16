{ config, pkgs, ... }:
let
  r8169NoLtr = config.boot.kernelPackages.callPackage ./r8169-no-ltr.nix { };
in
{
  # Override only r8169.ko out of tree to revert commit 9ab94a32af7 ("r8169: enable LTR support")
  # without rebuilding the cached nixpkgs kernel. Keep ASPM and TX segmentation offloads disabled
  # below until the patched module is verified under load.
  boot.extraModulePackages = [ r8169NoLtr ];

  # Expose the standalone module derivation directly (e.g. for runtime hot-testing).
  system.build.r8169NoLtr = r8169NoLtr;

  # The RTL8126A's transmit queue timed out repeatedly under r8169 with ASPM on,
  # and still does under load with TX segmentation offloads on.
  services.udev.extraRules = ''
    ACTION=="add", SUBSYSTEM=="pci", ATTR{vendor}=="0x10ec", ATTR{device}=="0x8126", ATTR{link/l1_aspm}="0", ATTR{link/l1_1_aspm}="0", ATTR{link/l1_2_aspm}="0"
    ACTION=="add", SUBSYSTEM=="net", ATTRS{vendor}=="0x10ec", ATTRS{device}=="0x8126", RUN+="${pkgs.ethtool}/bin/ethtool -K $name tso off gso off sg off"
  '';
}
