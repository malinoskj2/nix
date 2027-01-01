{
  buildNpmPackage,
  cargo,
  clippy,
  fetchCrate,
  git,
  jq,
  lib,
  libgit2,
  makeRustPlatform,
  makeWrapper,
  nodejs_24,
  openssl,
  pkg-config,
  runCommand,
  rust-bin,
  stdenv,
  zlib,
}:
let
  nightlyDate = "2026-11-12";
  toolchainName = "nightly-${nightlyDate}-${stdenv.hostPlatform.rust.rustcTarget}";
  dylintVersion = "6.4.0";
  clippyUtilsVersion = "0.1.102";

  toolchain = rust-bin.nightly.${nightlyDate}.minimal.override {
    extensions = [
      "rustc-dev"
      "llvm-tools"
    ];
  };

  nightlyPlatform = makeRustPlatform {
    cargo = toolchain;
    rustc = toolchain;
  };

  # The cargo setup hook sets LIBGIT2_NO_VENDOR, so libgit2-sys links the system libgit2.
  libgit2Inputs = [
    libgit2
    openssl
    zlib
  ];

  dylintCrate =
    pname: hash: cargoHash:
    let
      src = fetchCrate {
        inherit pname hash;
        version = dylintVersion;
      };
    in
    nightlyPlatform.buildRustPackage {
      inherit pname src cargoHash;
      version = dylintVersion;
      nativeBuildInputs = [ pkg-config ];
      buildInputs = libgit2Inputs;
      preBuild = vendoredDylint;
      doCheck = false;
    };

  # dylint's build script points the driver at a sibling checkout unless its source lies under
  # CARGO_HOME, as a registry download does.
  vendoredDylint = ''
    export CARGO_HOME=$cargoDepsCopy
  '';

  cargo-dylint-unwrapped =
    dylintCrate "cargo-dylint" "sha256-ZSQyGdBvhDTLam8b/B+LW5WuIog0T6kjUGAY3DpuLN4="
      "sha256-djxEyVPoFysY615fmXqTyN8AIPKx1oEMirEBsC9LoOw=";
  dylint-link =
    dylintCrate "dylint-link" "sha256-I2DdWEZTL+WY++OIE11Ej7liwlXzwvC+5T0vOBk+dfc="
      "sha256-5IJP3ZwCqOcyM3RKVU9Terc9LSheCcS5BMNimuLb7AE=";

  clippyUtils = fetchCrate {
    pname = "clippy_utils";
    version = clippyUtilsVersion;
    hash = "sha256-Ma918WgqFfuh29/38ibKPKHit8fyBNzMV0rEDLCHsPU=";
  };

  # dylint_driver's build script reads clippy_utils' interned symbols from a Clippy Git
  # checkout, taking the newest commit whose parent pins another channel. This repository
  # holds only the files it reads, for the pinned nightly.
  clippyRepoScript = ''
    export DYLINT_CLIPPY_REPO=$TMPDIR/clippy
    mkdir -p $DYLINT_CLIPPY_REPO/clippy_utils/src
    cp ${clippyUtils}/src/sym.rs $DYLINT_CLIPPY_REPO/clippy_utils/src/
    printf '[package]\nname = "clippy_utils"\nversion = "%s"\n' ${clippyUtilsVersion} \
      > $DYLINT_CLIPPY_REPO/clippy_utils/Cargo.toml
    commit() {
      printf '[toolchain]\nchannel = "%s"\n' "$1" > $DYLINT_CLIPPY_REPO/rust-toolchain.toml
      git -C $DYLINT_CLIPPY_REPO add .
      git -C $DYLINT_CLIPPY_REPO -c user.name=nix -c user.email=nix@localhost commit -qm "$1"
    }
    git -C $DYLINT_CLIPPY_REPO init -q
    commit nightly-2000-01-01
    commit nightly-${nightlyDate}
  '';

  driver = nightlyPlatform.buildRustPackage {
    pname = "dylint-driver";
    version = dylintVersion;
    src = ./driver;
    cargoLock.lockFile = ./driver/Cargo.lock;
    nativeBuildInputs = [
      git
      pkg-config
    ];
    buildInputs = libgit2Inputs;
    env = {
      RUSTUP_TOOLCHAIN = toolchainName;
      RUSTFLAGS = "-C link-args=-Wl,-rpath,${toolchain}/lib";
    };
    preBuild = clippyRepoScript;
    postInstall = ''
      mkdir -p $out/${toolchainName}
      mv $out/bin/dylint-driver $out/${toolchainName}/dylint-driver
      rmdir $out/bin
    '';
    doCheck = false;
  };

  lintLibrary = nightlyPlatform.buildRustPackage {
    pname = "jesse-lints";
    version = "0.1.0";
    src = lib.fileset.toSource {
      root = ./lints;
      fileset = lib.fileset.unions [
        ./lints/.cargo
        ./lints/Cargo.lock
        ./lints/Cargo.toml
        ./lints/rust-toolchain.toml
        ./lints/src
      ];
    };
    cargoLock.lockFile = ./lints/Cargo.lock;
    nativeBuildInputs = [
      dylint-link
      pkg-config
    ];
    buildInputs = libgit2Inputs;
    env = {
      RUSTUP_TOOLCHAIN = toolchainName;
      "CARGO_TARGET_${
        lib.toUpper (builtins.replaceStrings [ "-" ] [ "_" ] stdenv.hostPlatform.rust.rustcTarget)
      }_LINKER" =
        "dylint-link";
    };
    preBuild = vendoredDylint;
    doCheck = false;
    installPhase = ''
      runHook preInstall
      library=$(find target -name libjesse_lints.so -path '*/release/*' | head -n 1)
      install -Dm755 "$library" "$out/lib/libjesse_lints@${toolchainName}.so"
      runHook postInstall
    '';
  };
in
buildNpmPackage (finalAttrs: {
  pname = "rust-lints";
  version = "1";
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./clippy.toml
      ./lints.toml
      ./lints/src
      ./package-lock.json
      ./package.json
      ./rust-lints-rustc-wrapper.sh
      ./src
      ./tsconfig.json
    ];
  };
  nodejs = nodejs_24;
  npmDepsHash = "sha256-1774XB28c8Al/tZWg1LvMW6YUXUryA5r6VxH77xSSCg=";
  nativeBuildInputs = [ makeWrapper ];

  installPhase = ''
    runHook preInstall
    share=$out/share/rust-lints
    install -Dm644 -t $share lints.toml clippy.toml package.json
    npm prune --omit=dev --no-save
    cp -r src node_modules "$share/"
    install -Dm755 rust-lints-rustc-wrapper.sh $share/rust-lints-rustc-wrapper
    mkdir -p $share/lib $share/dylint
    ln -s ${lintLibrary}/lib/* $share/lib/
    cp -r lints/src $share/dylint/src
    grep -hE '^    pub [A-Z_]+,$' lints/src/*.rs | sed 's/ *pub //; s/,//' | tr A-Z a-z | sort \
      > $share/dylint-lints.txt
    ${clippy}/bin/clippy-driver rustc -W help | node src/clippy-groups.ts \
      > $share/clippy-groups.json
    makeWrapper ${lib.getExe nodejs_24} $out/bin/rust-lints \
      --add-flags $share/src/rust-lints.ts \
      --set RUST_LINTS_DATA $share \
      --set RUST_LINTS_CARGO_DYLINT $out/bin/cargo-dylint
    makeWrapper ${cargo-dylint-unwrapped}/bin/cargo-dylint $out/bin/cargo-dylint \
      --prefix PATH : ${toolchain}/bin \
      --set-default DYLINT_DRIVER_PATH ${driver} \
      --unset RUSTUP_HOME
    ln -s ${dylint-link}/bin/dylint-link $out/bin/dylint-link
    runHook postInstall
  '';
  passthru = {
    tests.unit = finalAttrs.finalPackage.overrideAttrs {
      doCheck = true;
      checkPhase = ''
        runHook preCheck
        mkdir tests
        cp ${./tests/rust-lints.test.ts} tests/rust-lints.test.ts
        npm test
        runHook postCheck
      '';
    };
    tests.library = lintLibrary.overrideAttrs (old: {
      src = ./lints;
      doCheck = true;
      env = old.env // {
        DYLINT_DRIVER_PATH = driver;
      };
      # dylint_testing expects target/debug without a target triple.
      checkPhase = ''
        runHook preCheck
        env -u CARGO_BUILD_TARGET cargo test --offline -j $NIX_BUILD_CORES
        runHook postCheck
      '';
    });
    tests.fixture =
      runCommand "rust-lints-fixture"
        {
          nativeBuildInputs = [
            cargo
            clippy
            jq
            stdenv.cc
          ];
        }
        ''
          export HOME=$TMPDIR
          cp -r ${./tests/fixture} fixture
          chmod -R u+w fixture
          status=0
          ${finalAttrs.finalPackage}/bin/rust-lints --offline --json --manifest-path fixture/Cargo.toml > report.json || status=$?
          jq . report.json
          test "$status" = 1
          lints=$(jq -r '[.findings[].lint] | sort | unique | join(" ")' report.json)
          for lint in catch_all_module clippy::disallowed_methods missing_item_separator stringly_error; do
            case " $lints " in *" $lint "*) ;; *) echo "missing $lint in: $lints"; exit 1 ;; esac
          done
          case " $lints " in *" clippy::unwrap_used "*) echo "project allow was overridden"; exit 1 ;; esac
          jq -e '.project_overrides[] | select(.lint == "clippy::unwrap_used" and .project == "allow")' report.json

          printf '%s\n' 'disallowed-macros = [{ path = 7 }]' > fixture/clippy.toml
          status=0
          ${finalAttrs.finalPackage}/bin/rust-lints --offline --json --manifest-path fixture/Cargo.toml > config-error.json || status=$?
          test "$status" = 2
          jq -e '.status == "failed"
            and (.errors | any(contains("clippy-conf/clippy.toml")))
            and (.passes.clippy > 0 and .passes.dylint == 0)
            and (.findings | any(.tool == "dylint"))' config-error.json

          cp -r ${./tests/dependency-fixture} dependency
          chmod -R u+w dependency
          status=0
          ${finalAttrs.finalPackage}/bin/rust-lints --offline --json --manifest-path dependency/app/Cargo.toml > dependency.json || status=$?
          jq . dependency.json
          test "$status" = 2
          jq -e '.status == "failed" and (.errors | any(contains("missing_function")))' dependency.json
          touch $out
        '';
    inherit
      driver
      dylint-link
      lintLibrary
      toolchain
      toolchainName
      ;
    cargo-dylint = cargo-dylint-unwrapped;
  };
  meta = {
    description = "Jesse's shared Rust lint set and a runner for any Cargo project";
    mainProgram = "rust-lints";
    platforms = lib.platforms.linux;
  };
})
