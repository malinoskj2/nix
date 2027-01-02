{ inputs, pkgs, ... }:
{
  imports = [
    inputs.nix-index-database.nixosModules.nix-index

    ../common/global.nix
    ../common/optional/agent-broker.nix
    ../common/optional/agent-egress.nix
    ../common/optional/docker.nix
    ../common/optional/fonts.nix
    ../common/optional/gvisor.nix
    ../common/optional/hyprland.nix
    ../common/optional/iets.nix
    ../common/optional/memory-notifications.nix
    ../common/optional/nh.nix
    ../common/optional/pipewire.nix
    ../common/optional/systemd-boot.nix
    ../common/optional/workstation.nix
    ../common/users/jesse
    ../common/users/jesse/interactive.nix

    ./hardware-configuration.nix
  ];

  networking = {
    hostName = "mac-vm";
    networkmanager.enable = true;
  };

  # GDM logs into home's Hyprland and Tohru desktop; Tohru needs layer-shell, which GNOME lacks.
  services.displayManager = {
    gdm.enable = true;
    defaultSession = "hyprland";
  };

  agentBroker = {
    clients = [ "jesse" ];
    egress.enable = true;
  };
  # Until the Blood installer has been reviewed: it runs as root at boot and login.
  secrets.installer = "bash";
  secrets.unlock = {
    enable = true;
    user = "jesse";
    # GDM's password stack runs login's as a substack, so this also unlocks at GDM.
    pamServices = [ "login" ];
  };

  # Sandboxes and Nix builds share most of the VM's 16 GB, leaving the rest for the desktop, Orca and
  # the browsers. The launcher mounts both slices into each sandbox for its memory checks.
  systemd.slices.agent.sliceConfig.MemoryMax = "11G";
  systemd.slices.agent-sandbox = {
    wantedBy = [ "multi-user.target" ];
    sliceConfig = {
      MemoryMax = "9G";
      MemorySwapMax = "4G";
    };
  };
  systemd.services.nix-daemon.serviceConfig = {
    Slice = "agent-nix.slice";
    MemoryMax = "6G";
  };

  virtualisation.vmware.guest.enable = true;

  zramSwap.enable = true;

  programs.nix-index-database.comma.enable = true;

  environment.systemPackages = with pkgs; [
    main-checkout-report
    nix-health
  ];

  system.stateVersion = "26.05";
}
