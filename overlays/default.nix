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
        opencode = unstablePkgs.opencode.overrideAttrs (
          finalAttrs: old: {
            version = "2.5.0";
            src = unstablePkgs.fetchFromGitHub {
              owner = "anomalyco";
              repo = "opencode";
              tag = "v${finalAttrs.version}";
              hash = "sha256-HhubMIgxMr+1YcE5hbUoVdty13DTB0igYtnf0bSzfnc=";
            };
            node_modules = old.node_modules.overrideAttrs {
              outputHash = "sha256-cM0nT0s68jha7eJYD592eFzkUx5naghpjcbLud/wpT8=";
            };
            # 2.5 downloads ripgrep to bundle it; the wrapper already puts nixpkgs' rg on PATH.
            buildPhase =
              builtins.replaceStrings [ "--single --skip-install" ] [ "--single --skip-install --skip-ripgrep" ]
                old.buildPhase;
          }
        );
      };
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
