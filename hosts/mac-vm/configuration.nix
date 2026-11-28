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

  # GNOME stands in until Tohru builds for aarch64; then the VM moves back to home's Hyprland
  # desktop. Only the shell and its settings, none of GNOME's core apps.
  services = {
    displayManager.gdm.enable = true;
    desktopManager.gnome.enable = true;
    gnome = {
      core-apps.enable = false;
      # workstation.nix's ssh-agent, as on the other hosts.
      gcr-ssh-agent.enable = false;
      gnome-browser-connector.enable = false;
      gnome-initial-setup.enable = false;
      gnome-remote-desktop.enable = false;
      gnome-user-share.enable = false;
      localsearch.enable = false;
      rygel.enable = false;
      tinysparql.enable = false;
    };
    # The screen reader and its speech server.
    orca.enable = false;
    speechd.enable = false;
  };
  environment.gnome.excludePackages = with pkgs; [
    gnome-tour
    gnome-user-docs
  ];
  environment.sessionVariables.NIXOS_OZONE_WL = "1";

  agentBroker = {
    clients = [ "jesse" ];
    egress.enable = true;
  };
  secrets.unlock = {
    enable = true;
    user = "jesse";
    # GDM's password stack runs login's as a substack, so this also unlocks at GDM.
    pamServices = [ "login" ];
  };

  # Sandboxes and Nix builds share most of the VM's 16 GB, leaving the rest for GNOME, Orca and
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
