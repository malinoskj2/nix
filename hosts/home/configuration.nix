{
  config,
  inputs,
  lib,
  pkgs,
  ...
}:
let
  sandboxCpus = {
    # Everything except two CCD0 cores and their SMT siblings, kept for the desktop.
    idle = "2-15,18-31";
    # CCD1 only, while GameMode pins a game to CCD0.
    gaming = "8-15,24-31";
  };
  setSandboxCpus =
    cpus:
    "${config.systemd.package}/bin/systemctl set-property --runtime agent.slice AllowedCPUs=${cpus}";
  gamingUnit = "agent-sandbox-gaming.service";
in
{
  imports = [
    inputs.nix-index-database.nixosModules.nix-index

    ../common/global.nix
    ../common/optional/agent-broker.nix
    ../common/optional/agent-egress.nix
    ../common/optional/docker.nix
    ../common/optional/fonts.nix
    ../common/optional/gdrive.nix
    ../common/optional/gvisor.nix
    ../common/optional/hyprland.nix
    ../common/optional/iets.nix
    ../common/optional/memory-notifications.nix
    ../common/optional/nh.nix
    ../common/optional/pipewire.nix
    ../common/optional/workstation.nix
    ../common/users/jesse
    ../common/users/jesse/interactive.nix

    ./hardware-configuration.nix
    ./below.nix
    ./boot.nix
    ./firewall.nix
    ./gaming.nix
    ./gpu-undervolt.nix
    ./greeter.nix
    ./host-switch.nix
    ./scratch-ssd.nix
    ./media-share.nix
    ./nic.nix
    ./nvidia.nix
    ./obs.nix
    ./scheduler.nix
    ./sshd.nix
  ];

  # Every agent sandbox gets a bridge of its own. Docker's default pools hold about 30 networks
  # and put the rest in 192.168.0.0/16 beside the LAN.
  virtualisation.docker.daemon.settings.default-address-pools = [
    {
      base = "172.16.0.0/12";
      size = 24;
    }
  ];

  agentBroker = {
    clients = [ "jesse" ];
    egress = {
      enable = true;
      allow = [
        "arxiv.org:443"
        "export.arxiv.org:443"
        "models.opencode.ai"
        # Attestation of Venice's encrypted models: Intel's TDX certificates and NVIDIA's GPU verdicts.
        "api.trustedservices.intel.com:443"
        "certificates.trustedservices.intel.com:443"
        "nras.attestation.nvidia.com:443"
      ];
      allowPrivate = [ "${(import ../common/lan.nix).media.address}:18765" ]; # Media host HTTP
      # The media-gallery hub, and services the host runs in the LAN preview range, such as test fixtures.
      hostPorts = [
        8070
        8071
        "18080-20999"
      ];
    };
    # Sandboxed OpenCode holds a placeholder; the egress proxy adds this one for Venice.
    secrets.venice-api-key-agent.inject.hosts = [ "api.venice.ai" ];
    vault = {
      enable = true;
      viewers = [ "jesse" ];
    };
    fal.enable = true;
    colab = {
      enable = true;
      project = "mizukiri-colab";
    };
    github = {
      enable = true;
      ownerUserId = 41254238;
      ownerNames = [
        "Jesse"
        "Malinosky"
      ];
      evidence.repo = "malinoskj2/agent-evidence";
      requiredChecks = [ ];
      clones."malinoskj2/social-hub" = "/home/jesse/projects/social-hub";
      clones."malinoskj2/house-in-the-rain" = "/home/jesse/projects/house-in-the-rain";
      bots = {
        tohru = {
          appId = 6076976;
          installationId = 189486374;
          botUserId = 365321560;
          repos = [
            "malinoskj2/social-hub"
            "malinoskj2/house-in-the-rain"
          ];
        };
        kanna = {
          appId = 6076983;
          installationId = 189486500;
          botUserId = 365321660;
          repos = [
            "malinoskj2/social-hub"
            "malinoskj2/house-in-the-rain"
          ];
        };
        elma = {
          appId = 6076996;
          installationId = 189486713;
          botUserId = 365321909;
          repos = [
            "malinoskj2/social-hub"
            "malinoskj2/house-in-the-rain"
          ];
        };
        lucoa = {
          appId = 6076998;
          installationId = 189486766;
          botUserId = 365321946;
          repos = [
            "malinoskj2/social-hub"
            "malinoskj2/house-in-the-rain"
          ];
        };
      };
    };
    mail = {
      enable = true;
      ownerAddresses = [ "jesse@malinoskj2.dev" ];
      agents = {
        tohru.name = "Tohru";
        kanna.name = "Kanna";
        elma.name = "Elma";
        lucoa.name = "Lucoa";
        chad.name = "Chad";
      };
    };
  };
  secrets.host.venice-api-key.owner = "jesse";
  secrets.host.fastmail-token.owner = "jesse";
  secrets.host.google-flow-cookie.owner = "jesse";
  secrets.host.ssh-passphrase-github2.owner = "jesse";
  secrets.appEnv.owner = "jesse";
  secrets.agents.owner = "jesse";
  gdrive = {
    enable = true;
    user = "jesse";
  };
  # Until the Blood installer has been reviewed: it runs as root at boot and login.
  secrets.installer = "bash";
  secrets.unlock = {
    enable = true;
    user = "jesse";
  };

  services.oo7.enable = true;
  systemd.user.services.oo7-daemon = {
    # PAM hands the login secret to the unit only once. Preserve an unlocked owner across switches.
    restartIfChanged = false;
    serviceConfig.ExecCondition = pkgs.writeShellScript "oo7-name-free" ''
      owned=$(${config.systemd.package}/bin/busctl --user call org.freedesktop.DBus \
        /org/freedesktop/DBus org.freedesktop.DBus NameHasOwner s org.freedesktop.secrets) || exit 255
      [[ $owned == "b false" ]]
    '';
  };
  # If a session-started owner exits, the next Secret Service request starts the same unit.
  services.dbus.packages = [
    (pkgs.writeTextDir "share/dbus-1/services/org.freedesktop.secrets.service" ''
      [D-BUS Service]
      Name=org.freedesktop.secrets
      SystemdService=oo7-daemon.service
      Exec=${pkgs.coreutils}/bin/false
    '')
  ];

  networking = {
    hostName = "home";

    # Tohru's network panel talks to NetworkManager over D-Bus, so
    # NetworkManager owns the interfaces and creates the wired DHCP profile.
    networkmanager.enable = true;
  };

  swapDevices = [
    {
      device = "/swapfile";
      size = 32 * 1024;
    }
  ];

  # The swapfile keeps the kernel's automatic priority (-2), so it only takes what zram can't.
  zramSwap = {
    enable = true;
    memoryPercent = 25;
    priority = 100;
  };

  boot.kernel.sysctl = {
    # Every agent sandbox runs as UID 1000 alongside Orca and the desktop and shares the
    # per-UID inotify watch limit. Exhausting the 524288 default starves systemd --user
    # and causes dbus-broker-launch reloads to fail with ENOSPC.
    "fs.inotify.max_user_watches" = 2097152;
    "vm.swappiness" = 180;
    "vm.page-cluster" = 0;
    # NVIDIA's DRM driver needs unbroken 32 KiB blocks. Without a reserve, fragmented memory
    # triggers the OOM killer while tens of GiB of swap are still free.
    "vm.min_free_kbytes" = 1048576;
    "vm.watermark_boost_factor" = 15000;
    "vm.watermark_scale_factor" = 125;
  };

  # Guard against sd-event permanently disabling SIGHUP/dirwatch after a transient ENOSPC.
  services.dbus.brokerPackage =
    assert lib.assertMsg (pkgs.dbus-broker.version == "37")
      "The dbus-broker ENOSPC reload patch requires review for dbus-broker ${pkgs.dbus-broker.version}.";
    pkgs.dbus-broker.overrideAttrs (old: {
      patches = (old.patches or [ ]) ++ [ ./dbus-broker-sighup-enospc.patch ];
    });

  # The Rust flakes also use their own Crane and nixpkgs during evaluation.
  # Rooting every nested input would fetch unused font archives and CI tools.
  system.extraDependencies = lib.unique (
    map (input: input.outPath) (
      lib.attrValues (removeAttrs inputs [ "self" ])
      ++ lib.attrValues inputs.iets.inputs
      ++ lib.attrValues inputs.tohru.inputs
      ++ lib.attrValues inputs.tohru-assistant.inputs
    )
  );

  nix.settings = {
    # Defaults for ordinary builds: up to 24 concurrent compiler slots, inside agent.slice's
    # 28 CPUs and nix-daemon's 32G/38G memory caps. Landing and switching size each build
    # from live headroom.
    max-jobs = 2;
    cores = 12;
    min-free = 200 * 1024 * 1024 * 1024;
    max-free = 256 * 1024 * 1024 * 1024;
  };

  # Every agent sandbox holds nix-daemon's socket as jesse. A trusted client can turn off the build
  # sandbox or set hooks the daemon runs as root, so the daemon trusts root only.
  assertions = [
    {
      assertion = config.nix.settings.trusted-users == [ "root" ];
      message = "agent sandboxes share nix-daemon's socket, so nix.settings.trusted-users must stay [ \"root\" ]";
    }
  ];

  systemd.services.nix-daemon.serviceConfig = {
    # Shares the sandboxes' CPUs, so host rebuilds also leave the desktop's cores free.
    Slice = "agent-nix.slice";
    MemoryHigh = "32G";
    MemoryMax = "38G";
    # Throttled builds would otherwise spill into the swap the sandboxes and desktop rely on.
    MemorySwapMax = "8G";
  };

  # Parent of agent-sandbox.slice and agent-nix.slice; GameMode's hook narrows it.
  systemd.slices.agent.sliceConfig = {
    AllowedCPUs = sandboxCpus.idle;
    # Sandboxes and builds together leave only about 6G of the 94G uncapped. The desktop
    # usually holds about 18G, so user.slice's MemoryLow protects it, not this cap.
    # Swap is counted separately, through the children's MemorySwapMax.
    MemoryMax = "88G";
  };

  # agent-sandbox runs its containers under this slice.
  systemd.slices.agent-sandbox = {
    # Keep the cgroup available for the launcher's read-only stats mount, even
    # before the first container starts.
    wantedBy = [ "multi-user.target" ];
    sliceConfig = {
      # No MemoryHigh: once swap is full it can't reclaim anon memory and throttles
      # every sandbox indefinitely instead of killing anything. MemoryMax reclaims
      # too, then OOM-kills the largest process. The same 88G on agent.slice also
      # counts nix-daemon.
      MemoryMax = "88G";

      # Swapping out idle agents and display stacks beats OOM-killing a build.
      MemorySwapMax = "16G";
    };
  };

  # Agents can fill RAM before reaching agent.slice's cap. Under that global pressure
  # this makes the kernel reclaim from them before the desktop.
  systemd.slices.user.sliceConfig.MemoryLow = "16G";

  systemd.services.agent-sandbox-gaming = {
    description = "Keep agent sandboxes and Nix builds off the V-Cache CCD while a game runs";
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = setSandboxCpus sandboxCpus.gaming;
      ExecStop = setSandboxCpus sandboxCpus.idle;
    };
  };

  # GameMode's hooks run in jesse's user daemon.
  security.polkit.extraConfig = ''
    polkit.addRule(function (action, subject) {
      if (
        action.id == "org.freedesktop.systemd1.manage-units" &&
        action.lookup("unit") == "${gamingUnit}" &&
        ["start", "stop"].indexOf(action.lookup("verb")) >= 0 &&
        subject.user == "jesse"
      ) {
        return polkit.Result.YES;
      }
    });
  '';

  programs.gamemode.settings.custom = {
    start = "${config.systemd.package}/bin/systemctl --no-ask-password start ${gamingUnit}";
    end = "${config.systemd.package}/bin/systemctl --no-ask-password stop ${gamingUnit}";
  };

  programs.nix-index-database.comma.enable = true;

  services.printing = {
    enable = true;
    drivers = [ pkgs.hplipWithPlugin ];
    browsedConf = ''
      BrowseRemoteProtocols dnssd
      CreateIPPPrinterQueues All
    '';
  };

  # Discover driverless USB printers (including the DeskJet 2800) and LAN printers.
  services.ipp-usb.enable = true;
  # Also discover printers already connected when this configuration is activated.
  # With no printer connected, ipp-usb stays idle and watches for USB hotplug.
  systemd.services.ipp-usb.wantedBy = [ "multi-user.target" ];
  services.avahi = {
    nssmdns4 = true;
    openFirewall = false;
  };

  environment.systemPackages = with pkgs; [
    bot-sandbox-refresh
    main-checkout-report
    (nix-health.override {
      disks =
        let
          models = config.home-manager.users.jesse.services.local-models;
        in
        [
          "/"
          "/home"
          "/mnt/scratch"
          models.root
          models.stores.install
        ];
    })
    nix-land
    nix-land.bash
    orca-restart
    repo-land
    repo-land.bash
    switch-and-reset-sandboxes
    libva-utils

    # Pulls in the full .NET SDK, so only this host installs it.
    source2viewer-cli
  ];

  system.stateVersion = "25.11";
}
