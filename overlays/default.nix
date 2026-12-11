{ inputs }:
let
  # Imports another nixpkgs source with the platform and config of pkgs, so allowUnfree reaches it.
  importNixpkgs =
    nixpkgs: pkgs:
    import nixpkgs {
      inherit (pkgs.stdenv.hostPlatform) system;
      inherit (pkgs) config;
    };
in
{
  additions =
    final: _prev:
    import ../pkgs {
      pkgs = final;
    };

  unstable =
    final: _prev:
    let
      unstablePkgs = importNixpkgs inputs.nixpkgs-unstable final;
    in
    {
      # The release's OpenCode is 1.x; every consumer runs 2.
      inherit (final.unstable) opencode;
      unstable = unstablePkgs // {
        claude-code = unstablePkgs.claude-code.override {
          # The wrapper puts alsa-lib on LD_LIBRARY_PATH, which every command Claude runs inherits.
          # Unstable's build needs a newer glibc than release programs that load libasound have.
          inherit (final) alsa-lib;
          # TODO: drop the manifest once nixpkgs-unstable reaches 2.1.345.
          manifest = final.lib.importJSON ./claude-code/manifest.zst.json;
        };
        # OpenAI's static release build, ahead of nixpkgs-unstable's 0.174.0, for gpt-6.3-astra.
        codex = final.callPackage ./codex/package.nix { };
      };
    };

  # The release with CUDA on everywhere, as cache.nixos-cuda.org builds it. Overriding cudaSupport
  # on one package leaves its dependencies without CUDA, so its hash matches nothing in that cache.
  cuda =
    final: _prev:
    let
      importWithCuda =
        nixpkgs:
        import nixpkgs {
          inherit (final.stdenv.hostPlatform) system;
          config = final.config // {
            cudaSupport = true;
          };
        };
    in
    {
      pkgsWithCuda = importWithCuda inputs.nixpkgs;
      llama-cpp-cuda = (importWithCuda inputs.nixpkgs-llama).llama-cpp;
    };

  rust-bin = final: _prev: {
    rust-bin = inputs.rust-overlay.lib.mkRustBin { } final;
  };

  pins = final: _prev: {
    inherit (importNixpkgs inputs.nixpkgs-firefox final) firefox;
    inherit (importNixpkgs inputs.nixpkgs-hyprland final)
      hyprland
      hyprpicker
      xdg-desktop-portal-hyprland
      ;
  };
}
