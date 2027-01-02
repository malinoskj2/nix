{
  description = "NixOS and Home Manager configurations";

  inputs = {
    apple-fonts = {
      type = "github";
      owner = "Lyndeno";
      repo = "apple-fonts.nix";
      rev = "c6bd9b441f569d6d439c19183af9621bf00d5ac5";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    catppuccin = {
      type = "github";
      owner = "catppuccin";
      repo = "nix";
      ref = "release-26.11";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    catppuccin-palette = {
      type = "github";
      owner = "catppuccin";
      repo = "palette";
      flake = false;
    };
    crane.follows = "tohru/crane";
    flake-parts = {
      type = "github";
      owner = "hercules-ci";
      repo = "flake-parts";
      inputs.nixpkgs-lib.follows = "nixpkgs";
    };
    home-manager = {
      type = "github";
      owner = "nix-community";
      repo = "home-manager";
      ref = "release-26.11";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    iets = {
      type = "github";
      owner = "numtide";
      repo = "iets";
      inputs.nixpkgs.follows = "nixpkgs-unstable";
    };
    nix-index-database = {
      type = "github";
      owner = "nix-community";
      repo = "nix-index-database";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    nixos-hardware = {
      type = "github";
      owner = "nixos";
      repo = "nixos-hardware";
      rev = "30df15cf202a5afb53eb10139ae6b8dc7ab2c920";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    nixpkgs = {
      type = "github";
      owner = "nixos";
      repo = "nixpkgs";
      ref = "nixos-26.11";
    };
    nixpkgs-firefox = {
      type = "github";
      owner = "nixos";
      repo = "nixpkgs";
      rev = "23bf3288d87fd6d46b0f2ef6e7050b770839f5d6";
    };
    nixpkgs-hyprland = {
      type = "github";
      owner = "nixos";
      repo = "nixpkgs";
      rev = "2786a2a72088ecf32aea5b3ec52099e6a7cff78f";
    };
    nixpkgs-unstable = {
      type = "github";
      owner = "nixos";
      repo = "nixpkgs";
      ref = "nixos-unstable";
    };
    rust-overlay = {
      type = "github";
      owner = "oxalica";
      repo = "rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    sops-nix = {
      type = "github";
      owner = "Mic92";
      repo = "sops-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    tohru = {
      type = "github";
      owner = "malinoskj2";
      repo = "tohru";
      rev = "447c7034d16b4c862d03453b591b8cf1746d9464";
      # Its plugin must build against the same Hyprland as the desktop.
      inputs.hyprland-nixpkgs.follows = "nixpkgs-hyprland";
    };
    tohru-assistant = {
      type = "git";
      url = "ssh://git@github.com/malinoskj2/tohru-assistant";
      rev = "2599a3c31fc82d32792c7ef8341558711b74532f";
      shallow = true;
    };
    treefmt-nix = {
      type = "github";
      owner = "numtide";
      repo = "treefmt-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    wavefox = {
      type = "github";
      owner = "QNetITQ";
      repo = "WaveFox";
      ref = "WaveFox-Nova_v1.0.162";
      flake = false;
    };
  };

  outputs =
    inputs:
    inputs.flake-parts.lib.mkFlake { inherit inputs; } (
      { lib, mkHost, ... }:
      let
        systems = [
          "aarch64-linux"
          "x86_64-linux"
        ];
        # Each host's system, declared so listing a system's checks never evaluates a host.
        nixosHosts = {
          home = "x86_64-linux";
          mac-vm = "aarch64-linux";
          media = "x86_64-linux";
          pi = "aarch64-linux";
        };
        exportedPackages = [
          "colab-cli"
          "codex-image"
          "council"
          "agent-sandbox"
          "arxiv-mcp-server"
          "agent-egress"
          "agent-github"
          "agent-mail"
          "agent-memory"
          "agent-job"
          "agent-timings"
          "agent-vault"
          "agent-fal"
          "agent-colab"
          "secret"
          "secrets-install"
          "ai-usage"
          "amd-co"
          "antigravity-cli"
          "dev-bin"
          "dev-bin-broker"
          "discord-sentiment-shield"
          "basalt"
          "basalt-a3b"
          "basalt-aktor"
          "betterleaks-push-gate"
          "blood"
          "blood-kit"
          "broker-client"
          "bot-sandbox-refresh"
          "codex-model-overrides"
          "discord-context"
          "dory2"
          "drive-writes"
          "firecrawl-local"
          "frame-interpolation"
          "game-latency-check"
          "game-stream"
          "gflow-cli"
          "gh-write-check"
          "git-open-branch"
          "git-repo-guard"
          "safe-git"
          "goose"
          "google-flow-usage"
          "gpu-undervolt"
          "h1-reports"
          "host-switch"
          "htop-vim-navigation"
          "item-close"
          "landing-kit"
          "laravel-boost-mcp"
          "last30days"
          "local-models"
          "local-models-engine"
          "main-checkout-report"
          "markdown-to-pdf"
          "mcp-lazy"
          "media-gallery"
          "media-inspect"
          "media-web"
          "media-transcribe"
          "monitor-recorder"
          "mpvpaper-vk"
          "nix-health"
          "nix-land"
          "orca-ade"
          "orca-host-git"
          "orca-json"
          "orca-patch-report"
          "orca-restart"
          "patchright-mcp"
          "signup-browser"
          "playwright-browsers"
          "pubip"
          "pulumi-cli"
          "pyghidra-mcp"
          "qwen-prompt"
          "qwen3-tts-python"
          "r2mcp"
          "re-toolkit"
          "rea"
          "reddit-answers"
          "reddit-read"
          "repo-land"
          "rust-lints"
          "sandbox-runner"
          "sandbox-video"
          "sbox-tools"
          "sculta-engines"
          "soulseek-rs"
          "ts-lints"
          "switch-and-reset-sandboxes"
          "target-sweep"
          "tiktok-search"
          "tmp-sweep"
          "unreal-sandbox"
          "venice-e2ee"
          "wallpaper-autopause"
          "wallpaper-randomize"
          "web-mcp"
          "worktree-closeout"
          "youtube-captions"
          "youtube-shorts"
          "zsh-claude-command"
          "zword"
        ];
      in
      {
        inherit systems;

        imports = [
          ./flake/checks.nix
          ./flake/devshell.nix
          ./flake/formatting.nix
          ./flake/hosts.nix
          ./flake/nixpkgs.nix
        ];

        _module.args.nixosHostSystems = nixosHosts;

        flake.nixosConfigurations = lib.mapAttrs (name: _: mkHost.nixos name) nixosHosts;

        perSystem =
          { pkgs, ... }:
          {
            packages = lib.filterAttrs (_: lib.meta.availableOn pkgs.stdenv.hostPlatform) (
              lib.getAttrs exportedPackages pkgs
            );
          };
      }
    );
}
