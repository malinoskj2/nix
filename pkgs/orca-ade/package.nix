{
  lib,
  stdenv,
  fetchFromGitHub,
  fetchurl,
  dpkg,
  runCommand,
  bubblewrap,
  coreutils,
  e2fsprogs,
  findutils,
  socat,
  util-linux,
  writeShellApplication,
  makeDesktopItem,
  copyDesktopItems,
  autoPatchelfHook,
  makeBinaryWrapper,
  wrapGAppsHook3,
  at-spi2-core,
  gobject-introspection,
  glib,
  git,
  gsettings-desktop-schemas,
  gtk3,
  novnc,
  python3,
  rustPlatform,
  cargo,
  rustc,
  wayland,
  vulkan-loader,
  unstable,
  globalSettings ? { },
  approvedPlugins ? [ ],
  discordPresenceSettings ? { },
  # Command that automatic Claude, Codex and Muse resumes in local workspaces run through, as
  # `<command> <agent> ...`.
  agentResumeWrapper ? null,
  # Additional local account homes whose transcripts may be discovered and resumed.
  codexAccountHomes ? [ ],
  # Codex thread config for Chat threads opened on a model, keyed by model ID.
  codexModelSettings ? { },
  # Text every turn in a bot group room carries.
  groupChatGuidance ? null,
  # Bot groups, by ID, whose members give a post's first visible reply from a separate Claude
  # session on this `{ model, effort }`. Every other turn stays in the member's own session.
  claudeFirstReplies ? { },
  # Bot groups, by ID, whose Natural mode uses any of `firstRefusal`, `overlap`, `deferral` and
  # `transcriptLinks`. Each is off unless set to true.
  naturalBehaviors ? { },
  # Native chats in these exact bots' registered homes run these host commands,
  # keyed by bot ID then agent. Project worktrees and terminal agents keep their normal launch policy.
  hostBotCommands ? { },
  # Forces "Share anonymous usage data" in existing profiles; null keeps the profile's choice.
  telemetryOptedIn ? null,
  # Repositories whose Git directories sandboxes can only partly write, such as ~/nix.
  sandboxRepos ? [ ],
  # Main checkouts, on a filesystem with reflinks, whose files new worktrees share until changed.
  reflinkRepos ? [ ],
  # Decode video through nvidia-vaapi-driver's direct backend, which the host must install.
  nvidiaVideoDecode ? false,
}:

let
  inherit (unstable)
    electron_45
    fetchPnpmDeps
    nodejs_24
    pnpmConfigHook
    ;
  # Use the upstream binary and matching headers until unstable has the M156 FileAPI fix.
  electronFloor = "45.8.2";
  electron =
    if lib.versionAtLeast electron_45.version electronFloor then
      electron_45
    else
      (unstable.callPackage (unstable.path + "/pkgs/development/tools/electron/binary/generic.nix") { })
        electronFloor
        {
          x86_64-linux = "sha256-+sTkEsg8cdT+eMCYq6RkhtuE5251Ebzijf6RTuLHN6M=";
          aarch64-linux = "sha256-lUlTg0cvrQ3QrTadtG7FO1nsdLR85E78P2cBG4sx7sw=";
          headers = "sha256-uGrQhA7ASU4BbjNyYmqvYSz015vJM1whOxeH+OOyfPs=";
        };
  # The release's packageManager. mobile/'s lockfile records addMissingPeerTypes peers, which
  # nixpkgs' pnpm 12.9 doesn't add, so it refuses that lockfile as outdated.
  pnpmVersion = "12.18.0";
  pnpm = if stdenv.hostPlatform.system == "x86_64-linux" then pnpmRelease else pnpmFromSource;
  # The packageManager's sha512 pins the `pnpm` npm package, whose optionalDependencies pin this
  # exact @pnpm/exe.linux-x64. The hash is the tarball's npm integrity, which its SLSA provenance
  # attests was built from the pnpm/pnpm tag. It verifies TLS with SSL_CERT_FILE, else the system
  # store, else its compiled-in Mozilla roots.
  pnpmRelease = stdenv.mkDerivation {
    pname = "pnpm";
    version = pnpmVersion;
    src = fetchurl {
      url = "https://registry.npmjs.org/@pnpm/exe.linux-x64/-/exe.linux-x64-${pnpmVersion}.tgz";
      hash = "sha512-OJ+X2wcraldCwj75pCIerWARQSRpdfj0eBTs/2ODyhfeW46ylOnjTIE/GKra6Mn6E72/gBmXS8igrUioa+F9fQ==";
    };
    nativeBuildInputs = [ autoPatchelfHook ];
    buildInputs = [ (lib.getLib stdenv.cc.cc) ];
    dontConfigure = true;
    dontBuild = true;
    dontStrip = true;
    installPhase = ''
      runHook preInstall
      install -Dm755 pnpm $out/bin/pnpm
      install -Dm644 -t $out/share/licenses/pnpm LICENSE THIRD-PARTY-NOTICES.md
      runHook postInstall
    '';
    doInstallCheck = true;
    installCheckPhase = ''
      [ "$($out/bin/pnpm --version)" = ${pnpmVersion} ]
    '';
    passthru = {
      majorVersion = lib.versions.major pnpmVersion;
      nodejs-slim = nodejs_24;
    };
    meta = {
      license = lib.licenses.mit;
      sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
      platforms = [ "x86_64-linux" ];
      mainProgram = "pnpm";
    };
  };
  pnpmFromSource =
    (unstable.callPackage (unstable.path + "/pkgs/development/tools/pnpm/generic-rust.nix") {
      version = pnpmVersion;
      srcHash = "sha256-4mN9hcQVZcOU8A7pU4FTRR+m6U1NJHKSs/AY+drZD3w=";
      cargoHash = "sha256-3Wvpz7OzX0vRoACeEPnQkBHfuu5LF14WJG9Q18OHI9E=";
      # 12.18 still locks webpki-roots 1.0.8; nixpkgs moves its pnpm 12 to 1.0.10.
      cargoPatches = [ ./pnpm-webpki-roots.patch ];
      nodejs-slim = nodejs_24;
    }).overrideAttrs
      (old: {
        buildInputs = old.buildInputs ++ [ unstable.zstd ];
      });
  # Chromium dlopens libva by soname, and Electron's RUNPATH doesn't carry it.
  libvaPath = "${lib.getLib unstable.libva}/lib";
  # Orca merges these into its own enable-features. NVD_SINGLE_BUFFER keeps Chromium's modifier
  # check from failing on small YUV surfaces and misleads per-plane importers, so it stays here.
  # The CLI runs this same binary with ELECTRON_RUN_AS_NODE, where Node rejects Chromium switches.
  nvidiaVideoDecodeLauncher = ''
    #!${stdenv.shell}
    if [ -z "''${ELECTRON_RUN_AS_NODE:-}" ]; then
      export NVD_SINGLE_BUFFER=1
      set -- --enable-features=AcceleratedVideoDecodeLinuxGL,AcceleratedVideoDecodeLinuxZeroCopyGL,VaapiOnNvidiaGPUs,VaapiIgnoreDriverChecks "$@"
    fi
    exec -a "$0" ${placeholder "out"}/libexec/orca-ade/.orca-ide-env "$@"
  '';
  # Keep the desktop bridge independent of Python environments on the user's PATH.
  computerUsePython = stdenv.mkDerivation {
    pname = "orca-computer-python";
    inherit (python3) version;
    dontUnpack = true;
    nativeBuildInputs = [
      gobject-introspection
      wrapGAppsHook3
    ];
    buildInputs = [
      at-spi2-core
      gtk3
    ];
    installPhase = ''
      mkdir -p $out/bin
      cat > $out/bin/orca-computer-python <<'SH'
      #!${stdenv.shell}
      exec ${python3.withPackages (ps: [ ps.pygobject3 ])}/bin/python3 "$@"
      SH
      chmod +x $out/bin/orca-computer-python
    '';
    doInstallCheck = true;
    installCheckPhase = ''
      $out/bin/orca-computer-python - <<'PYTHON'
      import gi
      for namespace, version in (("Atspi", "2.0"), ("Gdk", "3.0"), ("GdkPixbuf", "2.0"), ("GdkX11", "3.0")):
          gi.require_version(namespace, version)
      from gi.repository import Atspi, Gdk, GdkPixbuf, GdkX11, Gio, GLib
      PYTHON
    '';
  };
  discord-presence = fetchFromGitHub {
    owner = "jondmarien";
    repo = "orca-discord-presence";
    rev = "f0ac386a8f013ef89927dd42b9ad4ab6c8c05324";
    hash = "sha256-06QILPJFKilluXh8EaBXDtVRUyHirikBJLe7JRjZuZM=";
  };
  hostGitHooks = writeShellApplication {
    name = "pre-push";
    text = builtins.readFile ./host-git-pre-push.sh;
  };
  # Repository hooks are switched off per event, which Git 2.56 added, and the jail binds by
  # descriptor, which bubblewrap 0.9 added.
  hostGitRefGuard = writeShellApplication {
    name = "orca-host-git-ref-guard";
    runtimeInputs = [ coreutils ];
    text = builtins.readFile ./host-git-ref-guard.sh;
  };
  hostGitSsh = writeShellApplication {
    name = "orca-host-git-ssh";
    runtimeInputs = [
      coreutils
      socat
    ];
    text = builtins.readFile ./host-git-ssh.sh;
  };
  hostGit =
    assert lib.versionAtLeast unstable.git.version "2.56";
    assert lib.versionAtLeast bubblewrap.version "0.9";
    writeShellApplication {
      name = "git";
      text =
        builtins.replaceStrings
          [
            "@git@"
            "@bwrap@"
            "@prepush@"
            "@mount@"
            "@setpriv@"
            "@unshare@"
            "@refguard@"
            "@socat@"
            "@ssh@"
            "@coreutils@"
            "@xargs@"
          ]
          [
            (lib.getExe unstable.git)
            (lib.getExe bubblewrap)
            "${hostGitHooks}/bin"
            "${lib.getBin util-linux}/bin/mount"
            "${lib.getBin util-linux}/bin/setpriv"
            "${lib.getBin util-linux}/bin/unshare"
            (lib.getExe hostGitRefGuard)
            (lib.getExe socat)
            (lib.getExe hostGitSsh)
            "${coreutils}/bin"
            "${findutils}/bin/xargs"
          ]
          (builtins.readFile ./host-git.sh);
    };
  hostTool = writeShellApplication {
    name = "orca-host-tool";
    text = builtins.readFile ./host-tool.sh;
  };
  hostGitPath = runCommand "orca-host-git" { } ''
    mkdir $out
    ln -s ${lib.getExe hostGit} $out/git
    ln -s ${lib.getExe hostTool} $out/gh
    ln -s ${lib.getExe hostTool} $out/glab
  '';
  sourceCommit = "d785a30f152398afcc3be6f59f7c3c41b3a38d4c";
  arch = stdenv.hostPlatform.node.arch;
in
stdenv.mkDerivation (finalAttrs: {
  pname = "orca-ade";
  version = "1.4.324";

  src = fetchFromGitHub {
    owner = "stablyai";
    repo = "orca";
    tag = "v${finalAttrs.version}";
    hash = "sha256-x0qtAYBlMTa4dF0PO0uSOf5FXogrzwun28onP6OWAzk=";
  };

  patches = [
    ./catppuccin-security.patch
    ./glass-titlebar.patch
    ./claude-hooks.patch
    ./clipboard-shared-media.patch
    ./approved-plugins.patch
    ./sandbox-wrapper-deployment.patch
    ./gui-launcher.patch
    ./opencode-sandbox-model-picker.patch
    ./agent-resume-wrapper.patch
    ./sandbox-codex-history.patch
    ./terminal-container-indicators.patch
    ./structured-sandbox-indicators.patch
    ./pending-below-main.patch
    ./assistant-read-ids.patch
    ./host-bot-native-chat.patch
    ./bot-roles.patch
    ./host-git-guard.patch
    ./release-test-fixtures.patch
    ./gallery-notice-receipts.patch
    ./tohru-host-opencode.patch
    ./bot-note.patch
    ./bot-question-background-wait.patch
    ./bot-question-nudge.patch
    ./sandbox-display.patch
    ./antigravity-sandbox-chat.patch
    ./codex-model-list.patch
    ./codex-model-settings.patch
    ./bot-group-natural-settings.patch
    ./bot-group-participation.patch
    ./bot-group-natural-coordinator.patch
    ./bot-group-natural-participation-history.patch
    ./bot-group-natural-reply-budget.patch
    ./bot-group-natural-voluntary-bids.patch
    ./bot-group-natural-unavailable.patch
    ./bot-group-natural-reply-request.patch
    ./bot-group-natural-thresholds.patch
    ./worker-auto-name.patch
    ./worker-readiness-timing.patch
    ./tohru-host-opencode2.patch
    ./worker-handoff.patch
    ./bot-group-natural-saved-agent.patch
    ./bot-group-chat-guidance.patch
    ./bot-group-natural-reply-target.patch
    ./bot-group-natural-recipient.patch
    ./bot-group-natural-rerun-filter.patch
    ./bot-group-natural-bid-concurrency.patch
    ./bot-group-natural-openers.patch
    ./bot-group-natural-opener-bar.patch
    ./bot-group-natural-bid-notice.patch
    ./bot-group-natural-waiting-mentions.patch
    ./bot-group-natural-first-refusal.patch
    ./bot-group-natural-similarity.patch
    ./bot-group-natural-overlap.patch
    ./bot-group-natural-deferral.patch
    ./bot-group-natural-transcript-links.patch
    ./bot-group-natural-replay.patch
  ];

  postPatch = ''
    # pm-on-fail=ignore would otherwise hide a pnpm that isn't the release's packageManager.
    for manifest in package.json mobile/package.json; do
      wanted=$(node -p "require('./$manifest').packageManager.split('+')[0]")
      if [ "$wanted" != "pnpm@$(pnpm --version)" ]; then
        echo "$manifest wants $wanted, but pnpm is $(pnpm --version)" >&2
        exit 1
      fi
    done

    substituteInPlace src/main/computer/desktop-script/desktop-script-provider-bridge.ts \
      --replace-fail "linuxPython = 'python3'" "linuxPython = '${computerUsePython}/bin/orca-computer-python'"

    # Apply declarative settings to new and existing profiles at startup,
    # without replacing Orca's mutable workspace/session state.
    cat > src/shared/nix-global-settings.ts <<'EOF'
    import type { GlobalSettings } from './settings/global-settings-types'
    export const nixGlobalSettings = ${builtins.toJSON globalSettings} satisfies Partial<GlobalSettings>
    export const nixTelemetryOptedIn: boolean | null = ${builtins.toJSON telemetryOptedIn}
    EOF
    cat > src/shared/nix-agent-resume-wrapper.ts <<'EOF'
    export const nixAgentResumeWrapper: string | null = ${builtins.toJSON agentResumeWrapper}
    EOF
    cat > src/shared/nix-codex-account-homes.ts <<'EOF'
    export const nixCodexAccountHomes: readonly string[] = ${builtins.toJSON codexAccountHomes}
    EOF
    cat > src/shared/nix-codex-model-settings.ts <<'EOF'
    export const nixCodexModelSettings: Readonly<Record<string, Readonly<Record<string, unknown>>>> = ${builtins.toJSON codexModelSettings}
    EOF
    cat > src/shared/nix-group-chat.ts <<'EOF'
    export const nixGroupChatGuidance: string | null = ${builtins.toJSON groupChatGuidance}
    export const nixClaudeFirstReplies: Readonly<Record<string, Readonly<{ model: string; effort: string }>>> = ${builtins.toJSON claudeFirstReplies}
    EOF
    cat > src/shared/nix-natural-behaviors.ts <<'EOF'
    type NaturalBehavior = 'firstRefusal' | 'overlap' | 'deferral' | 'transcriptLinks'
    export const nixNaturalBehaviors: Readonly<Partial<Record<string, Readonly<Partial<Record<NaturalBehavior, boolean>>>>>> = ${builtins.toJSON naturalBehaviors}
    EOF
    # `orca open` starts a cold GUI through the same launcher as the desktop entry.
    cat > src/cli/runtime/nix-gui-launcher.ts <<'EOF'
    export const nixGuiLauncher: string | null = ${builtins.toJSON "${placeholder "out"}/libexec/orca-ade/orca-ide"}
    EOF
    cat > src/shared/nix-host-bots.ts <<'EOF'
    export const nixHostBotCommands: Readonly<Record<string, Readonly<Partial<Record<string, string>>>>> = ${builtins.toJSON hostBotCommands}
    EOF
    # Keep the declarative overrides after the defaults without TS2783's duplicate-key error
    # for overrides also named explicitly in the defaults object.
    sed -i \
      -e "1i import { nixGlobalSettings } from '../nix-global-settings'" \
      -e 's/^  return {$/  return Object.assign<GlobalSettings, Partial<GlobalSettings>>({/' \
      -e 's/^  }$/  }, nixGlobalSettings)/' \
      src/shared/settings/default-global-settings.ts
    # Loading re-normalizes some saved fields after spreading them, so the overrides wrap the result.
    sed -i "1i import { nixGlobalSettings, nixTelemetryOptedIn } from '../../../../shared/nix-global-settings'" \
      src/main/persistence/loading-store/profile-loading/normalize-loaded-global-settings.ts
    substituteInPlace src/main/persistence/loading-store/profile-loading/normalize-loaded-global-settings.ts \
      --replace-fail 'export function normalizeLoadedGlobalSettings(' 'function normalizeLoadedGlobalSettingsUpstream('
    cat >> src/main/persistence/loading-store/profile-loading/normalize-loaded-global-settings.ts <<'EOF'
    export function normalizeLoadedGlobalSettings(
      ...args: Parameters<typeof normalizeLoadedGlobalSettingsUpstream>
    ): PersistedState['settings'] {
      const settings = { ...normalizeLoadedGlobalSettingsUpstream(...args), ...nixGlobalSettings }
      // The telemetry block also holds the install ID and experiment cohorts, so only consent is forced.
      return nixTelemetryOptedIn === null || !settings.telemetry
        ? settings
        : { ...settings, telemetry: { ...settings.telemetry, optedIn: nixTelemetryOptedIn } }
    }
    EOF

    # Declared plugins run without the consent prompt; disabling one still sticks.
    cat > src/shared/plugins/approval/nix-approved-plugins.ts <<'EOF'
    export const nixApprovedPlugins: readonly string[] = ${builtins.toJSON approvedPlugins}
    EOF

    # Native local-folder installs retain declared publisher identities and plugin data.
    launch=nix-plugins
    mkdir -p $launch/chron0.discord-presence
    cp -r ${discord-presence}/{orca-plugin.json,README.md,dist,panel,assets} $launch/chron0.discord-presence
    chmod -R u+w $launch/chron0.discord-presence
    # Keep the installed identity and settings when upstream changes its publisher. Saved
    # settings still win over manifest defaults.
    python3 - <<'PYTHON'
    import json
    from pathlib import Path
    path = Path("nix-plugins/chron0.discord-presence/orca-plugin.json")
    manifest = json.loads(path.read_text())
    manifest["publisher"] = "chron0"
    path.write_text(json.dumps(manifest, indent=2) + "\n")
    PYTHON
    # Saved settings still win over these defaults.
    substituteInPlace $launch/chron0.discord-presence/dist/main.js \
      --replace-fail 'var BOOLEAN_FIELDS = ' ${lib.escapeShellArg "DEFAULT_SETTINGS = Object.freeze({ ...DEFAULT_SETTINGS, ...${builtins.toJSON discordPresenceSettings} }); var BOOLEAN_FIELDS = "} \
      --replace-fail 'normalizeOpenUrl(source.openUrl);' 'normalizeOpenUrl(source.openUrl ?? DEFAULT_SETTINGS.openUrl);' \
      --replace-fail 'normalizeBridgeUrl(source.bridgeUrl);' 'normalizeBridgeUrl(source.bridgeUrl ?? DEFAULT_SETTINGS.bridgeUrl);' \
      --replace-fail 'normalizeBridgeToken(source.bridgeToken);' 'normalizeBridgeToken(source.bridgeToken ?? DEFAULT_SETTINGS.bridgeToken);' \
      --replace-fail 'return "Working in Orca";' 'return "Working in Orca ADE";'
    cp -r ${./catppuccin} $launch/local.catppuccin-mocha
    chmod -R u+w $launch/local.catppuccin-mocha
    # Native same-byte reinstalls preserve prior provenance. Bind the immutable content to
    # this store source so later generations publish a new source.
    for key in chron0.discord-presence local.catppuccin-mocha; do
      printf '{"source":"%s"}\n' "$out/share/orca-ade/plugins/$key" > "$launch/$key/nix-installation.json"
    done

    # Official skill installs pin to the tag's commit, which upstream reads from a git checkout.
    substituteInPlace config/scripts/build-identity/build-source-commit.mjs \
      --replace-fail "execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()" "'${sourceCommit}'"
    # Both concern only the upstream AppImage: the glibc floor guards its Ubuntu 20.04 users,
    # and only the AppImage ships the downloaded Node, which the deb and rpm drop again.
    substituteInPlace config/electron-builder.config.cjs \
      --replace-fail 'verifyLinuxGlibcFloor(context.appOutDir, { targetArch })' 'void context.appOutDir'  \
      --replace-fail "appImageNodeRuntime = await placeAppImageNodeRuntime(resourcesDir, targetArch)" ""
    # Upstream builds the provider exec helper and journal lock in Docker; the host compiler
    # builds them instead.
    substituteInPlace config/provider-exec-resources.cjs \
      --replace-fail "'build-provider-exec.mjs')," "'build-provider-exec.mjs'), '--host-compiler',"
    substituteInPlace config/electron-builder.config.cjs \
      --replace-fail "glibcFloor: context.electronPlatformName === 'linux' ? 'desktop' : false" "glibcFloor: false"
    substituteInPlace config/scripts/native-build/rust-binary-build.mjs \
      --replace-fail "glibcVerification.verifyLinuxGlibcFloor(output, {" "void ({"
    # Packaged Electron writes no compile cache in the build sandbox; startup skips a missing one.
    substituteInPlace config/electron-builder.config.cjs \
      --replace-fail "await generateNodeCompileCache({" "void ({"
    # Upstream's remote rollout can swap the CLI and helpers for a stock Bun binary downloaded into
    # the profile, which has none of these patches. The wrapper turns it off for the app.
    substituteInPlace resources/linux/bin/orca-ide \
      --replace-fail "[ \"\''${ORCA_DISABLE_BUN_AOT_RUNTIME:-}\" != \"1\" ]" "false"
    # The paired browser client isn't built; the phone's mobile web bundle is.
    substituteInPlace config/electron-builder.config.cjs \
      --replace-fail "    assertPackagedWebClient(resourcesDir)" ""
    # Upstream builds the Wayland clipboard helper in Docker; buildPhase compiles it instead.
    python3 - <<'PYTHON'
    from pathlib import Path
    path = Path("config/wayland-clipboard-resources.cjs")
    source = path.read_text()
    start = source.index("    [\n      join(root, 'config', 'scripts', 'native-build', 'linux', 'build-wayland-clipboard.mjs')")
    end = source.index("    ],", start) + len("    ],")
    path.write_text(source[:start] + "    ['-e', \"\"]," + source[end:])
    PYTHON

    # Uploaded bundles come from the read-only store, and Orca writes into them after extracting.
    substituteInPlace src/main/ssh/system-transport/file-transfer/system-ssh-file-transfer.ts \
      --replace-fail 'tar -xzf - -C ''${quotePosixShell(remoteDir)}`' \
        'tar -xzf - -C ''${quotePosixShell(remoteDir)} && chmod -R u+w ''${quotePosixShell(remoteDir)}`'
  ''
  + lib.optionalString (lib.versionOlder cargo.version "1.101") ''
    # The ConPTY filter uses slice::split_once, but only Windows and its unit tests use it.
    substituteInPlace native/orca-terminal-host/src/main.rs \
      --replace-fail 'mod startup_vt_filter;' $'#[cfg(any(windows, test))]\nmod startup_vt_filter;'
    for manifest in native/{orca-terminal-host,orca-sidecar}/Cargo.toml; do
      substituteInPlace "$manifest" --replace-fail 'trim-paths = "object"' ""
    done
    export RUSTFLAGS="''${RUSTFLAGS-} --remap-path-prefix=$NIX_BUILD_TOP=."
  '';

  pnpmDeps = fetchPnpmDeps {
    inherit (finalAttrs) pname version src;
    inherit pnpm;
    inherit (finalAttrs) env;
    fetcherVersion = 4;
    hash = "sha256-aczNhLp5TBwZ8xmj4qfeJeHIFcywXSquabgr31nO0qg=";
  };

  # The phone app draws a computer's pages from the bundle the computer serves, and refuses a
  # computer that offers none. mobile/ is its own pnpm workspace with its own lockfile.
  mobilePnpmDeps = fetchPnpmDeps {
    pname = "${finalAttrs.pname}-mobile";
    inherit (finalAttrs) version src env;
    inherit pnpm;
    sourceRoot = "${finalAttrs.src.name}/mobile";
    fetcherVersion = 4;
    hash = "sha256-0zlWdie+dtG9cB/j0qTKc+nev77qMahNUrUaHFHpyCU=";
  };

  cargoRoot = "native/orca-terminal-host";
  cargoDeps = rustPlatform.fetchCargoVendor {
    inherit (finalAttrs) src;
    sourceRoot = "${finalAttrs.src.name}/${finalAttrs.cargoRoot}";
    hash = "sha256-IAxSesFG0ZPIt3qjAAjLv/PvTEj5b/qjPL+CX6CVMEI=";
  };

  nativeBuildInputs = [
    autoPatchelfHook
    cargo
    copyDesktopItems
    git
    makeBinaryWrapper
    nodejs_24
    pnpm
    pnpmConfigHook
    python3
    rustc
    rustPlatform.cargoSetupHook
  ];

  buildInputs = [
    (lib.getLib stdenv.cc.cc)
    wayland
    vulkan-loader
  ];

  # Electron dlopens libGL, Vulkan, PipeWire and libsecret through its rpath.
  dontPatchELF = true;
  dontAutoPatchelf = true;

  env = {
    ELECTRON_SKIP_BINARY_DOWNLOAD = "1";
    npm_config_manage_package_manager_versions = "false";
    pnpm_config_pm_on_fail = "ignore";
    pnpm_config_verify_deps_before_run = "false";
    # Upstream's pnpmfile otherwise links node_modules into a global store outside the build.
    ORCA_PNPM_GLOBAL_VIRTUAL_STORE = "0";
  };

  preBuild = ''
    export npm_config_nodedir=${electron.headers}
    pnpm rebuild node-pty @parcel/watcher

    pnpm run build:packages
  '';

  buildPhase = ''
    runHook preBuild
    pnpm exec tsc -p config/tsconfig.build.cli.json --outDir out --composite false --incremental false
    node -e 'require("./config/scripts/cli-build/relative-shared-imports.mjs").relativizeSharedImports("out")'
    node config/scripts/cli-build/verify-cli-bin.mjs --fix-executable --fix-package-json
    pnpm run build:electron-vite
    pnpm run verify:built-skills-cli

    pnpmDeps=$mobilePnpmDeps pnpmRoot=mobile pnpmConfigHook
    pnpm --dir mobile run postinstall
    pnpm run build:mobile-web

    mkdir -p native/wayland-clipboard/.build/${arch}
    $CC -O2 -Wall -Wextra native/wayland-clipboard/wayland-clipboard.c \
      native/wayland-clipboard/x11-clipboard-publisher.c -ldl \
      -o native/wayland-clipboard/.build/${arch}/orca-wayland-clipboard

    cp -r ${electron.dist} electron-dist
    chmod -R u+w electron-dist
    pnpm exec electron-builder --config config/electron-builder.config.cjs \
      --linux dir \
      -c.electronDist=electron-dist \
      -c.electronVersion=${electron.version} \
      -c.npmRebuild=false

    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    mkdir -p $out/libexec $out/bin
    cp -r dist/linux-unpacked $out/libexec/orca-ade
    test "$(cat $out/libexec/orca-ade/version)" = "${electron.version}"
    find $out/libexec/orca-ade/resources -type d -path '*/node-pty/prebuilds' -prune -exec rm -r {} +
    # Koffi ships both libc variants; this package runs on glibc.
    find $out/libexec/orca-ade/resources -type d -path '*/@koromix/koffi-linux-*/musl_*' \
      -prune -exec rm -r {} +
    find $out/libexec/orca-ade/resources -path '*/agent-browser/bin/agent-browser-*' \
      ! -name 'agent-browser-linux-${arch}' -delete
    ln -s ${finalAttrs.passthru.orcadTemplate} $out/libexec/orca-ade/resources/orcad-template
    install -Dm444 resources/icon.png $out/share/icons/hicolor/512x512/apps/orca-ade.png
    mkdir -p $out/share/orca-ade
    cp -r skills $out/share/orca-ade/skills
    cp -r nix-plugins $out/share/orca-ade/plugins

    wrapProgram $out/libexec/orca-ade/orca-ide \
      --set ORCA_DISABLE_BUN_AOT_RUNTIME 1 \
      --prefix XDG_DATA_DIRS : ${glib.getSchemaDataDirPath gsettings-desktop-schemas}:${glib.getSchemaDataDirPath gtk3} \
      --set CHROME_DEVEL_SANDBOX ${electron}/libexec/electron/chrome-sandbox \
      --set ORCA_HOST_GIT_PATH ${hostGitPath} \
      --set ORCA_HOST_GIT_SANDBOX_REPOS ${lib.escapeShellArg (lib.concatStringsSep ":" sandboxRepos)} \
      --set ORCA_HOST_GIT_REFLINK_REPOS ${lib.escapeShellArg (lib.concatStringsSep ":" reflinkRepos)} \
      --set ORCA_NOVNC_DIR ${novnc}/share/webapps/novnc
    ${lib.optionalString nvidiaVideoDecode ''
      mv $out/libexec/orca-ade/orca-ide $out/libexec/orca-ade/.orca-ide-env
      printf %s ${lib.escapeShellArg nvidiaVideoDecodeLauncher} > $out/libexec/orca-ade/orca-ide
      chmod +x $out/libexec/orca-ade/orca-ide
    ''}
    ln -s $out/libexec/orca-ade/resources/bin/orca-ide $out/bin/orca-ide
    # The skills call bare `orca`, which upstream reserves on Linux for the GNOME screen reader.
    ln -s $out/libexec/orca-ade/resources/bin/orca-ide $out/bin/orca
    ln -s $out/libexec/orca-ade/orca-ide $out/bin/orca-ade

    runHook postInstall
  '';

  postFixup = ''
    autoPatchelf $out/libexec/orca-ade/resources
    # The clipboard helper dlopens these by soname.
    patchelf --add-rpath ${
      lib.makeLibraryPath [
        wayland
        gtk3
      ]
    } $out/libexec/orca-ade/resources/bin/orca-wayland-clipboard
  ''
  + lib.optionalString nvidiaVideoDecode ''
    patchelf --add-rpath ${libvaPath} $out/libexec/orca-ade/.orca-ide-wrapped
  '';

  passthru.computerUsePython = computerUsePython;
  passthru.hostGitPath = hostGitPath;
  passthru.tests.vitest = finalAttrs.finalPackage.overrideAttrs (old: {
    postPatch = old.postPatch + ''
      # Exercise the native APIs and portable deployment without touching a running runtime.
      cp ${./native-migration.test.ts} src/main/native-chat/nix-native-migration.test.ts
      cp ${./sandbox-launch.sh} nix-sandbox-launch.sh
      printf '%s' ${finalAttrs.passthru.orcadTemplate} > nix-orcad-template-path
      # The build shares the machine with other Nix builds, which can slow it by 40x: size the
      # workers from Nix's core share and give tests and hooks room. A passing test waits no longer.
      substituteInPlace config/vitest.config.ts \
        --replace-fail 'Math.floor(availableParallelism() / 2)' \
          'Math.floor((Number(process.env.NIX_BUILD_CORES) || availableParallelism()) / 2)' \
        --replace-fail 'hookTimeout: 60_000,' 'hookTimeout: 600_000,' \
        --replace-fail 'testTimeout: 30_000,' 'testTimeout: 300_000,'
    '';
    buildPhase = ''
      runHook preBuild
      pnpm exec vitest run --config config/vitest.config.ts \
        src/main/native-chat/nix-native-migration.test.ts \
        src/main/acp/nix-worker-handoff.test.ts \
        src/main/runtime/rpc/methods/orchestration/messaging/nix-bot-note.test.ts \
        src/main/bots/nix-bot-role.test.ts \
        src/shared/bots/bot-wake-connection.test.ts \
        src/renderer/src/components/bots/nix-bot-role.test.tsx \
        src/main/bots/bot-chat-session.test.ts \
        src/main/runtime/orchestration/terminal-authority/structured-sessions/structured-chat-worker-start-unknown.test.ts \
        src/main/runtime/orchestration/terminal-authority/structured-sessions/structured-chat-worker-reuse.test.ts \
        src/main/runtime/rpc/methods/orchestration/worker/start/readiness/worker-start-background-readiness.test.ts \
        src/cli/arguments/args.test.ts \
        src/cli/runtime/launch.test.ts \
        src/cli/runtime/nix-gui-launcher.test.ts \
        src/main/runtime/rpc/orchestration/mutations/orchestration-timeout-retry-receipt.test.ts \
        src/main/native-chat/agent-session-wire/publication/history/agent-read-journal-page.test.ts \
        src/cli/agents/agent-send-compatibility.test.ts \
        src/main/runtime/agent-conversations/agent-conversation-send-wait.test.ts \
        src/shared/agent-launch/startup/tui-agent-launch-command-override.test.ts \
        src/main/managed-server/install/orcad-remote-launch-file-modes.test.ts \
        src/main/native-chat/nix-sandbox-launch-environment.test.ts \
        src/cli/orchestration/identity/orchestration-compatibility-envelope.test.ts \
        src/main/native-chat/nix-bot-command-settings.test.ts \
        src/main/native-chat/nix-sandboxed-acp-launch.test.ts \
        src/main/opencode/model-launch/nix-opencode-sandbox-model.test.ts \
        src/main/acp/discovery/nix-opencode-sandbox-listing-cwd.test.ts \
        src/main/acp/discovery/nix-sandboxed-at-rest-commands.test.ts \
        src/main/runtime/agent-session/naming/nix-sandboxed-chat-naming.test.ts \
        src/main/runtime/agent-session/launch/nix-bot-host-launch.test.ts \
        src/main/codex-accounts/runtime-home/routing/runtime-home-sandbox-session-discovery.test.ts \
        src/main/runtime/agent-session/ownership/agent-session-reservation-admission.test.ts \
        src/main/runtime/agent-session/installation/nix-sandbox-launch-integration.test.ts \
        src/renderer/src/components/StructuredSessionSandboxBadge.test.tsx \
        src/renderer/src/components/TerminalContainerBadge.test.tsx \
        src/renderer/src/lib/terminal-container-state.test.ts \
        src/shared/terminal/output/terminal-container-report.test.ts \
        src/shared/terminal/output/terminal-container-relay.test.ts \
        src/main/runtime/terminal/output/nix-terminal-container-facts.test.ts \
        src/main/nix-sandbox-display/nix-sandbox-display.test.ts \
        src/renderer/src/components/NixSandboxDisplay.test.tsx \
        src/renderer/src/lib/nix-sandbox-display-open.test.ts \
        src/shared/agent-session/view/structured-agent-session-queued-cards.test.ts \
        src/main/runtime/orchestration/mailbox/questions/nix-question-background-holds.test.ts \
        src/main/runtime/orchestration/mailbox/questions/nix-question-nudge.test.ts \
        src/main/runtime/orchestration/mailbox/questions/question-terminal-facts.test.ts \
        src/renderer/src/components/native-chat/nix-bot-request-card-reread.test.tsx \
        src/shared/agent-session/options/catalog-providers/nix-codex-model-catalog.test.ts \
        src/renderer/src/components/native-chat/session/options/catalog/native-chat-session-option-enrichment.test.ts \
        src/main/codex/structured/threads/nix-codex-model-settings.test.ts \
        src/shared/native-chat/input/session-options/native-chat-session-option-values-without-model.test.ts \
        src/main/bots/nix-natural-group-settings.test.ts \
        src/renderer/src/components/bots/nix-natural-group-settings.test.tsx \
        src/main/bots/nix-bot-group-participation.test.ts \
        src/main/bots/nix-bot-group-participation-harnesses.test.ts \
        src/main/bots/nix-bot-group-participation-agy-sandbox.test.ts \
        src/main/bots/nix-bot-group-natural-policy.test.ts \
        src/main/bots/nix-bot-group-natural-coordinator.test.ts \
        src/main/bots/nix-bot-group-natural-lifecycle.test.ts \
        src/main/bots/nix-bot-group-natural-participation.test.ts \
        src/main/bots/nix-bot-group-participation-history-store.test.ts \
        src/main/bots/nix-bot-group-natural-participation-history.test.ts \
        src/main/bots/nix-bot-group-natural-recipient.test.ts \
        src/main/bots/nix-bot-group-natural-reply-budget.test.ts \
        src/main/bots/nix-bot-group-natural-voluntary.test.ts \
        src/main/bots/nix-bot-group-natural-unavailable.test.ts \
        src/main/bots/nix-bot-group-natural-rerun-filter.test.ts \
        src/main/bots/nix-bot-group-natural-availability-read.test.ts \
        src/main/bots/nix-bot-group-natural-reply-request.test.ts \
        src/main/bots/nix-bot-group-natural-reply-target.test.ts \
        src/main/bots/nix-bot-group-natural-opener.test.ts \
        src/main/bots/nix-bot-group-natural-bid-notice.test.ts \
        src/renderer/src/components/bots/nix-natural-bid-notice.test.tsx \
        src/main/bots/nix-bot-group-natural-waiting-mention.test.ts \
        src/main/bots/nix-bot-group-natural-first-refusal.test.ts \
        src/main/bots/nix-bot-group-natural-similarity.test.ts \
        src/main/bots/nix-bot-group-natural-overlap.test.ts \
        src/main/bots/nix-bot-group-natural-deferral.test.ts \
        src/main/bots/nix-bot-group-natural-transcript-links.test.ts \
        src/main/bots/natural-replay/nix-natural-replay.test.ts \
        src/main/bots/nix-bot-group-first-reply.test.ts \
        src/main/bots/nix-bot-group-first-reply-session.test.ts \
        src/main/bots/groups/nix-bot-group-first-reply-worker.test.ts \
        src/main/bots/groups/nix-bot-group-guidance.test.ts \
        src/main/agent-hooks/first-work/nix-worker-auto-name.test.ts \
        src/main/text-generation/execution/nix-agent-command-home.test.ts \
        ${lib.optionalString (
          hostBotCommands != { }
        ) "src/main/runtime/agent-session/launch/nix-generated-host-bot-launch.test.ts"}
    '';
    installPhase = "touch $out";
    dontFixup = true;
  });
  passthru.naturalReplay = finalAttrs.finalPackage.overrideAttrs (old: {
    buildPhase = ''
      runHook preBuild
      pnpm exec esbuild src/main/bots/natural-replay/natural-replay.ts \
        --bundle --platform=node --format=cjs --main-fields=module,main --outfile=natural-replay.cjs
    '';
    installPhase = ''
      install -Dm444 natural-replay.cjs $out/libexec/natural-replay.cjs
      makeWrapper ${lib.getExe nodejs_24} $out/bin/natural-replay \
        --add-flags $out/libexec/natural-replay.cjs
    '';
    dontFixup = true;
    meta = old.meta // {
      mainProgram = "natural-replay";
    };
  });
  passthru.tests.launcher = finalAttrs.finalPackage.overrideAttrs {
    doInstallCheck = true;
    installCheckPhase = ''
      runHook preInstallCheck
      for cli in orca orca-ide; do
        if ! output=$(env -u ORCA_CLI_COMMAND -u ELECTRON_RUN_AS_NODE HOME="$TMPDIR" \
          $out/bin/$cli --version 2>&1) || [ "$output" != ${finalAttrs.version} ]; then
          echo "$cli --version failed: $output" >&2
          exit 1
        fi
      done
    ''
    + lib.optionalString nvidiaVideoDecode ''
      # Replay the GUI launch through a copy of the launcher that prints what Electron would get.
      cat > $TMPDIR/record-electron <<'SH'
      #!${stdenv.shell}
      printf 'argv %s\n' "$@"
      env | sed 's/^/env /'
      SH
      chmod +x $TMPDIR/record-electron
      sed "s|$out/libexec/orca-ade/.orca-ide-env|$TMPDIR/record-electron|" \
        $out/libexec/orca-ade/orca-ide > $TMPDIR/replay-launcher
      chmod +x $TMPDIR/replay-launcher
    ''
    + ''
      env -u ORCA_OPEN_COMMAND -u ORCA_APP_EXECUTABLE -u ORCA_CLI_COMMAND HOME="$TMPDIR" \
        ORCA_USER_DATA_PATH="$TMPDIR/orca-profile" ELECTRON_RUN_AS_NODE=1 \
        $out/libexec/orca-ade/orca-ide ${./gui-launch-probe.js} \
        $out/libexec/orca-ade/resources/app.asar.unpacked/out/cli/runtime/launch.js \
        $out/libexec/orca-ade/orca-ide ${lib.optionalString nvidiaVideoDecode "$TMPDIR/replay-launcher"}
    ''
    + lib.optionalString nvidiaVideoDecode ''
      if ! readelf -d $out/libexec/orca-ade/.orca-ide-wrapped | grep RUNPATH | grep -qF ${libvaPath}; then
        echo ".orca-ide-wrapped's RUNPATH lacks ${libvaPath}" >&2
        exit 1
      fi
    ''
    + ''
      runHook postInstallCheck
    '';
  };
  passthru.tests.hostGit =
    runCommand "orca-host-git-test"
      {
        nativeBuildInputs = [
          e2fsprogs
          git
        ];
      }
      ''
        bash ${./test-host-git.sh} ${hostGitPath} ${lib.getExe unstable.git} ${lib.getExe bubblewrap}
        touch $out
      '';

  # SSH and WSL hosts run orcad from this template. Its prebuilt addons cover every remote
  # target, which only upstream's release pipeline builds, and its manifest pins their hashes.
  passthru.orcadTemplate =
    runCommand "orca-ade-orcad-template-${finalAttrs.version}"
      {
        src = fetchurl {
          url = "https://github.com/stablyai/orca/releases/download/v${finalAttrs.version}/orca-ide_${finalAttrs.version}_amd64.deb";
          hash = "sha256-/lDjoDgcHZcB4CD8+LJYFdMW6Z8GvwnYa8davZxUAV8=";
        };
        nativeBuildInputs = [
          dpkg
          python3
        ];
      }
      ''
        dpkg --fsys-tarfile $src | tar --extract ./opt/Orca/resources/orcad-template
        mv opt/Orca/resources/orcad-template $out
        # The materializer copies and verifies this common resource for every SSH target.
        install -Dm755 ${./sandbox-launch.sh} $out/bin/orca-sandbox-launch
        chmod u+w $out/orcad-template.json
        python3 - "$out" <<'PYTHON'
        import hashlib
        import json
        import sys
        from pathlib import Path
        root = Path(sys.argv[1])
        path = root / "orcad-template.json"
        manifest = json.loads(path.read_text())
        name = "bin/orca-sandbox-launch"
        manifest["commonSha256"][name] = hashlib.sha256((root / name).read_bytes()).hexdigest()
        path.write_text(json.dumps(manifest, indent=2) + "\n")
        PYTHON
      '';

  desktopItems = [
    (makeDesktopItem {
      name = "orca-ade";
      desktopName = "Orca";
      comment = finalAttrs.meta.description;
      exec = "orca-ade %U";
      icon = "orca-ade";
      startupWMClass = "orca";
      mimeTypes = [ "x-scheme-handler/orca" ];
      categories = [ "Development" ];
    })
  ];

  meta = {
    description = "IDE for running coding agents in parallel";
    homepage = "https://github.com/stablyai/orca";
    license = lib.licenses.mit;
    mainProgram = "orca-ide";
    platforms = lib.platforms.linux;
  };
})
