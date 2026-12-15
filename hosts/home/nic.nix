{ pkgs, ... }:
{
  # The RTL8126A's transmit queue timed out repeatedly under r8169 with ASPM on,
  # and still does under load with TX segmentation offloads on.
  services.udev.extraRules = ''
    ACTION=="add", SUBSYSTEM=="pci", ATTR{vendor}=="0x10ec", ATTR{device}=="0x8126", ATTR{link/l1_aspm}="0", ATTR{link/l1_1_aspm}="0", ATTR{link/l1_2_aspm}="0"
    ACTION=="add", SUBSYSTEM=="net", ATTRS{vendor}=="0x10ec", ATTRS{device}=="0x8126", RUN+="${pkgs.ethtool}/bin/ethtool -K $name tso off gso off sg off"
  '';
}
