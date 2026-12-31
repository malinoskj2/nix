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
      inherit (inputs) crane;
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
        opencode =
          let
            inherit (final) lib;
            inherit (unstablePkgs) opencode ripgrep;
            wrapperLibraryPath = "wrapArgs+=(--prefix LD_LIBRARY_PATH : ";
            wrapperLine =
              lib.findFirst (lib.hasPrefix wrapperLibraryPath)
                (throw "OpenCode's wrapper no longer sets LD_LIBRARY_PATH as expected")
                (lib.splitString "\n" opencode.installPhase);
            rpath = lib.removeSuffix ")" (lib.removePrefix wrapperLibraryPath wrapperLine);
          in
          # The free models send prompts to opencode.ai, and one is the default until a model is chosen.
          # Rewrap the cached CLI. LD_LIBRARY_PATH leaks unstable glibc into child processes,
          # while DT_RPATH also covers dlopen calls from the libraries Bun extracts.
          final.runCommand opencode.name
            {
              inherit (opencode)
                pname
                version
                meta
                passthru
                ;
              nativeBuildInputs = [ final.makeBinaryWrapper ];
            }
            ''
              install -Dm755 ${opencode}/bin/.opencode-wrapped "$out/bin/opencode"
              patchelf --force-rpath --set-rpath ${lib.escapeShellArg rpath} "$out/bin/opencode"
              wrapProgram "$out/bin/opencode" \
                --set OPENCODE_DISABLE_AUTOUPDATE true \
                --set OPENCODE_DISABLE_FREE_MODELS true \
                --set OPENCODE_DISABLE_MODELS_FETCH true \
                --suffix PATH : ${lib.makeBinPath [ ripgrep ]}
              cp -r ${opencode}/share "$out/"
            '';
        claude-code = unstablePkgs.claude-code.override {
          # The wrapper puts alsa-lib on LD_LIBRARY_PATH, which every command Claude runs inherits.
          # Unstable's libasound fails to load in release programs once unstable's glibc moves ahead.
          inherit (final) alsa-lib;
        };
        # OpenAI's static release build. The app-server daemon runs from a copy outside the store, and
        # this build loads no libraries garbage collection could take.
        codex = final.callPackage ./codex/package.nix { };
      };
    };

  # The release with CUDA on everywhere, as cache.nixos-cuda.org builds it. Overriding cudaSupport
  # on one package leaves its dependencies without CUDA, so its hash matches nothing in that cache.
  cuda =
    final: _prev:
    let
      importWith =
        nixpkgs: config:
        import nixpkgs {
          inherit (final.stdenv.hostPlatform) system;
          config = final.config // config;
        };
      importWithCuda = nixpkgs: importWith nixpkgs { cudaSupport = true; };
    in
    {
      pkgsWithCuda = importWithCuda inputs.nixpkgs;
      # llama.cpp 1.1 for Qwen 4, which the release lacks.
      llama-cpp-cuda = (importWithCuda inputs.nixpkgs-unstable).llama-cpp;
      # The CUDA code we compile ourselves builds for home's RTX 5090 (12.0) alone, without PTX:
      # each further capability is another full compile. Take cudaPackages and its flags from here.
      pkgsForGpu = importWith inputs.nixpkgs {
        cudaCapabilities = [ "12.0" ];
        cudaForwardCompat = false;
      };
    };

  rust-bin = final: _prev: {
    rust-bin = inputs.rust-overlay.lib.mkRustBin { } final;
  };

  pins = final: prev: {
    inherit (importNixpkgs inputs.nixpkgs-firefox final) firefox;
    inherit (importNixpkgs inputs.nixpkgs-hyprland final)
      hyprland
      hyprpicker
      xdg-desktop-portal-hyprland
      ;
    # The release's .NET 11.0.1 SDK, which builds it, fails to build.
    inherit (final.unstable) source2viewer-cli;
    # Docker bundles its own runc. 1.5.3 has CVE-2026-151720 and CVE-2026-135844.
    docker_29 =
      assert final.lib.assertMsg (
        prev.docker_29.docker-runc.src.tag == "v1.5.3"
      ) "nixpkgs moved Docker's runc: drop the docker_29 pin if it is v1.5.4 or newer";
      prev.docker_29.override {
        runcRev = "v1.5.4";
        runcHash = "sha256-dXoIE0kH9ZMIvYkoU7nHVTD0+z8tTGG1Vwl8A16ct0A=";
      };
    iets = inputs.iets.packages.${final.stdenv.hostPlatform.system}.default;
    iets-classic = inputs.iets.lib.mkClassic final final.iets final.nixVersions.nix_2_36;
  };
}
