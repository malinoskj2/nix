{
  bash,
  coreutils,
  diffutils,
  fetchFromGitHub,
  findutils,
  gawk,
  gnugrep,
  gnused,
  lib,
  runCommand,
  rust-bin,
  rustPlatform,
  stdenv,
  writeShellApplication,
}:
let
  rev = "3237c1496bb7566637d2bacf51c67d8c984d4e56";
  version = "0-unstable-2026-12-17";

  src = fetchFromGitHub {
    owner = "anthropics";
    repo = "rattle";
    inherit rev;
    hash = "sha256-vP0nbrTQ+sGUjBq2HPUCi1hbwbjXNOz4GeM5JCItBHo=";
  };

  # antt/rust-toolchain.toml names this nightly; the bootstrap links AnTT and the image for musl.
  toolchain = rust-bin.nightly."2026-08-15".minimal.override {
    targets = [ "x86_64-unknown-linux-musl" ];
  };

  cargoVendor = rustPlatform.fetchCargoVendor {
    inherit src;
    sourceRoot = "source/antt";
    hash = "sha256-rX0ecr89gEW//Z46Fq0+i+Eu8AaPQnJaEsVklfUI9A8=";
  };

  # The closure of library/std, which every unproved program links.
  libraryCrates = "core,os,access,heap,global,alloc,std";

  # AnTT takes up to 4.3 GiB a job and sizes itself from the host's MemAvailable, which the
  # nix-daemon's memory limit doesn't show, and the optimizing stages start one job per CPU.
  jobs = 6;

  common = {
    inherit version src;
    nativeBuildInputs = [
      bash
      coreutils
      diffutils
      findutils
      gawk
      gnugrep
      gnused
      toolchain
    ];
    dontConfigure = true;
    dontFixup = true;
    postPatch = ''
      patchShebangs rattle antt x86-model
    '';
    preBuild = ''
      export HOME=$TMPDIR CARGO_HOME=$TMPDIR/cargo-home
      mkdir -p "$CARGO_HOME"
      cat > "$CARGO_HOME/config.toml" <<EOF
      [source.crates-io]
      replace-with = "vendored-sources"
      [source.vendored-sources]
      directory = "${cargoVendor}/source-registry-0"
      [net]
      offline = true
      EOF
      export PATH=${toolchain}/lib/rustlib/${stdenv.hostPlatform.rust.rustcTarget}/bin:$PATH
      cd rattle
      set -euo pipefail
      source bootstrap/steps.sh
      nproc() { echo ${toString jobs}; }
      export -f nproc
      export JOBS=${toString jobs} ANTT_CACHE_DIR=$PWD/build/stage1/antt-cache
    '';
  };

  # Stages 0 and 1 of rattle/bootstrap.sh: Cargo builds AnTT, and AnTT builds a first, slow compiler.
  # This is the longest part, so it is kept apart from the self-hosting stages.
  stage1 = stdenv.mkDerivation (
    common
    // {
      pname = "rattle-stage1";
      buildPhase = ''
        runHook preBuild
        mkdir -p build/stage1
        build_antt
        generate_sources
        bootstrap/mounts/generate.sh
        compile_with_antt build/stage1/bootstrap
        runHook postBuild
      '';
      installPhase = ''
        rm -rf build/stage1/bootstrap.work
        cp -a build "$out"
      '';
    }
  );

  rattle = stdenv.mkDerivation (
    common
    // {
      pname = "rattle";

      buildPhase = ''
        runHook preBuild
        cp -a ${stage1} build
        chmod -R u+w build
        mkdir -p build/stage{2..5} build/library

        echo "Stage 2"
        compile_with_prover build/stage1/bootstrap build/stage2
        build_image
        link build/stage1/bootstrap build/stage2 rattle --image $image

        echo "Stage 3"
        optimize build/stage2/rattle build/stage3
        link build/stage2/rattle build/stage3 rattle --image $image

        for stage in 4 5; do
          echo "Stage $stage"
          optimize build/stage$((stage - 1))/rattle build/stage$stage -O3 --profile compiler/cli/rattle/profile.txt
          link build/stage$((stage - 1))/rattle build/stage$stage rattle --image $image
        done
        diff --recursive --brief build/stage4 build/stage5
        install build/stage5/rattle build/rattle

        echo "Library"
        compile build/rattle build/library library/std
        runHook postBuild
      '';

      installPhase = ''
        runHook preInstall
        install -Dm755 build/rattle "$out/bin/rattle"
        install -Dm755 build/cargo/release/antt "$out/bin/antt"
        install -Dm644 -t "$out/lib/rattle/library" \
          build/library/*.{object,interface,codegen-interface}
        mkdir -p "$out/share/rattle" "$out/share/doc/rattle"
        cp -r ../skills "$out/share/rattle/skills"
        install -Dm644 -t "$out/share/doc/rattle" ../LICENSE ../NOTICE ../README.md
        install -Dm644 NOTICE "$out/share/doc/rattle/NOTICE.rattle"
        runHook postInstall
      '';

      passthru = {
        inherit src stage1 toolchain;
      };
    }
  );

  rattle-build = writeShellApplication {
    name = "rattle-build";
    runtimeInputs = [ coreutils ];
    text = ''
      if [ $# -ne 2 ]; then
        echo "usage: rattle-build MAIN.rt OUTPUT" >&2
        echo "Builds a one-crate program against std without proofs; Rattle guarantees nothing for it." >&2
        exit 2
      fi
      main=$1 output=$2
      library=${rattle}/lib/rattle/library
      name=$(basename "$output" | tr -c 'A-Za-z0-9_\n' _)
      work=$(mktemp -d)
      trap 'rm -rf "$work"' EXIT
      common=(--library-crates "${libraryCrates}" --crate-name "$name")
      ${rattle}/bin/rattle object "''${common[@]}" --output "$work/$name.object" \
        --interface "$library/core.interface" --codegen-interface "$library/core.codegen-interface" \
        --interface "$library/std.interface" --codegen-interface "$library/std.codegen-interface" \
        --baseline "$main"
      ${rattle}/bin/rattle link "''${common[@]}" --output "$work/$name.link" --unproved \
        "$library"/*.object "$work/$name.object"
      install -m755 "$work/$name.link" "$output"
    '';
  };

  hello = runCommand "rattle-hello" { nativeBuildInputs = [ rattle-build ]; } ''
    cd "$TMPDIR"
    rattle-build ${src}/rattle/tests/programs/hello/src/main.rt hello
    [ "$(./hello)" = "$(cat ${src}/rattle/tests/programs/hello/output)" ]
    ./hello > "$out"
  '';
in
runCommand "rattle-toolchain-${version}"
  {
    inherit version;
    passthru = {
      inherit
        rattle
        rattle-build
        stage1
        src
        ;
      tests = { inherit hello; };
    };
    meta = {
      description = "Rattle, Anthropic's verified Rust-like language: compiler, AnTT and prebuilt std";
      homepage = "https://github.com/anthropics/rattle";
      license = lib.licenses.asl20;
      mainProgram = "rattle";
      platforms = [ "x86_64-linux" ];
    };
  }
  ''
    mkdir -p "$out/bin"
    ln -s ${rattle}/bin/rattle ${rattle}/bin/antt ${lib.getExe rattle-build} "$out/bin/"
    ln -s ${rattle}/lib ${rattle}/share "$out/"
  ''
