{
  inputs,
  lib,
  nixosHostSystems,
  self,
  ...
}:
{
  perSystem =
    {
      pkgs,
      self',
      system,
      ...
    }:
    let
      localPackages = lib.filterAttrs (_: lib.meta.availableOn pkgs.stdenv.hostPlatform) (
        import ../pkgs {
          inherit pkgs;
          inherit (inputs) crane;
        }
      );
      unexported = lib.subtractLists (lib.attrNames self'.packages) (lib.attrNames localPackages);
      evalHomeModules =
        {
          modules,
          extraSpecialArgs ? { },
        }:
        let
          cfg =
            (inputs.home-manager.lib.homeManagerConfiguration {
              inherit pkgs extraSpecialArgs;
              modules = [
                {
                  home = {
                    username = "jesse";
                    homeDirectory = "/home/jesse";
                    stateVersion = "25.11";
                  };
                }
              ]
              ++ modules;
            }).config;
          failed = map (a: a.message) (lib.filter (a: !a.assertion) cfg.assertions);
        in
        assert lib.assertMsg (
          failed == [ ]
        ) "home-manager module assertions failed:\n${lib.concatStringsSep "\n" failed}";
        cfg;
      # GitHub's runners build every check except the hosts and those named here with the reason.
      notHosted = lib.optionalAttrs (system == "x86_64-linux") {
        agent-sandbox-credential-units = "its closure holds the whole sandbox image, too large for a runner";
        agent-memory-vm = "it fills a virtual machine's 12 GB of memory";
        agent-sandbox-grok-config = "it runs bubblewrap too";
        orca-host-git = "it runs bubblewrap, and Ubuntu's AppArmor policy can refuse unprivileged user namespaces";
        secrets-install-parity = "it runs bubblewrap too";
        secret-store-vm = "it boots a virtual machine three times, too slow on a runner without KVM";
      };
      unknownNotHosted = lib.subtractLists (lib.attrNames self'.checks) (lib.attrNames notHosted);
      hostCheckNames = map (name: "host-${name}") (lib.attrNames self.nixosConfigurations);
    in
    {
      # Keep CI independent of nix-land's fixed list, including suites split from package builds.
      legacyPackages.hosted-checks =
        assert lib.assertMsg (unknownNotHosted == [ ])
          "notHosted in flake/checks.nix names missing checks: ${lib.concatStringsSep ", " unknownNotHosted}";
        pkgs.linkFarm "hosted-checks" (
          removeAttrs self'.checks (hostCheckNames ++ lib.attrNames notHosted)
        );

      checks =
        assert lib.assertMsg (unexported == [ ])
          "pkgs/ packages missing from exportedPackages in flake.nix: ${lib.concatStringsSep ", " unexported}";
        import ./host-checks.nix {
          inherit lib system;
          hosts = self.nixosConfigurations;
          hostSystems = nixosHostSystems;
          otherChecks = {
            local-models = self'.packages.local-models.tests.unit;
            local-models-commands = self'.packages.local-models.tests.commands;
            local-models-run = self'.packages.local-models.tests.run;
            devshell = self'.devShells.default;
            # Secrets stay on each host; the repository is public, so not even ciphertext goes in.
            no-committed-secrets = import ./unit-checks.nix { inherit lib pkgs; } {
              name = "no-committed-secrets";
              nativeBuildInputs = [ pkgs.ripgrep ];
              script = ''
                if rg --files-with-matches --text --crlf \
                  -e 'ENC\[AES256_GCM,' \
                  -e '^age-encryption\.org/v1$' \
                  -e '-{5}BEGIN AGE ENCRYPTED FILE-{5}' \
                  -e 'AGE-SECRET-KEY-1[0-9A-Z]{58}' \
                  -- "''${list[@]}"; then
                  echo "these tracked files hold sops or age ciphertext or keys; keep them on the host instead" >&2
                  exit 1
                else
                  status=$?
                  [ "$status" -eq 1 ] || exit "$status"
                fi
              '';
            };
            # writeShellApplication stringifies runtimeEnv without copying, so a bare ./file becomes a
            # path inside the whole flake source: it changes on every commit and sits outside the closure.
            no-bare-runtime-env-paths = import ./unit-checks.nix { inherit lib pkgs; } {
              name = "no-bare-runtime-env-paths";
              include = lib.hasSuffix ".nix";
              nativeBuildInputs = [ pkgs.ripgrep ];
              script = ''
                if rg --pcre2 --multiline --line-number \
                  -e '(?s)runtimeEnv(\.[\w-]+\s*=\s*\.{1,2}/|\s*=\s*\{(?:(?!\n\s*\};).)*?=\s*\.{1,2}/)' \
                  -- "''${list[@]}"; then
                  echo 'write runtimeEnv paths as "''${./file}" so only that file is copied' >&2
                  exit 1
                else
                  status=$?
                  [ "$status" -eq 1 ] || exit "$status"
                fi
              '';
            };
            agent-sandbox-no-secret-mounts =
              pkgs.runCommand "agent-sandbox-no-secret-mounts" { nativeBuildInputs = [ pkgs.ripgrep ]; }
                ''
                  if rg --pcre2 --line-number --glob '*.{sh,py,nix,blood}' \
                    -e '/run/secrets(?!-agents\b)' \
                    -e '/run/agent-broker-' \
                    -e '/var/lib/(secrets|sops-nix|agent-colab-login)' \
                    -e '/mnt/gdrive' \
                    -e 'oo7-pam\.sock|\.local/share/keyrings' \
                    -e '(src=|--volume(?:", | )"?|-v "?|mount_readonly "?|(volume|mount|mount_read_only)\(")(/run/user/[^/: "]+|\$(runtime|XDG_RUNTIME_DIR)|\$\{[a-z_.]*runtime\})(/bus)?[:,"[:space:]]' \
                    -e '(volume|mount|mount_read_only)\(([a-z_]+\.)*runtime[,)]' \
                    -e 'basalt-a3b/key' \
                    -e '(\$runtime|\$\{[a-z_.]*runtime\})/basalt-a3b(/|[:,"[:space:]]|$)' \
                    -e '/var/cache/gdrive' \
                    -e '(src=|--volume(?:", | )"?|-v "?|mount_readonly "?|(volume|mount|mount_read_only)\(")/(run|var|var/lib)?[:,"[:space:]]' \
                    ${../pkgs/sandbox/agent-sandbox}; then
                    echo "the sandbox must never mount the host bus, keyrings, decrypted secrets, the encrypted file, the host key, Basalt's key or Google Drive" >&2
                    exit 1
                  else
                    status=$?
                    [ "$status" -eq 1 ] || exit "$status"
                  fi
                  touch "$out"
                '';
            nix-annotate =
              pkgs.runCommand "nix-annotate-tests"
                {
                  nativeBuildInputs = [ pkgs.nodejs-slim ];
                  TEST_SHELL = pkgs.runtimeShell;
                }
                ''
                  cp ${../.github/nix-annotate.ts} nix-annotate.ts
                  cp ${../.github/nix-annotate.test.ts} nix-annotate.test.ts
                  node --test nix-annotate.test.ts
                  touch "$out"
                '';
            gpu-undervolt = self'.packages.gpu-undervolt.tests.unit;
            gpu-undervolt-driver = self'.packages.gpu-undervolt.tests.driver;
            agent-egress = self'.packages.agent-egress.tests.egress;
            agent-github = self'.packages.agent-github.tests.github;
            agent-github-client = self'.packages.agent-github.tests.unit;
            agent-github-push-client = self'.packages.agent-github.tests.push-unit;
            agent-github-setup = self'.packages.agent-github.tests.setup-unit;
            agent-github-push = self'.packages.agent-github.tests.push;
            agent-mail = self'.packages.agent-mail.tests.mail;
            agent-vault = self'.packages.agent-vault.tests.services;
            agent-vault-client = self'.packages.agent-vault.tests.unit;
            agent-mail-client = self'.packages.agent-mail.tests.unit;
            media-inspect = self'.packages.media-inspect.tests.unit;
            reddit-answers = self'.packages.reddit-answers.tests.unit;
            reddit-read = self'.packages.reddit-read.tests.read;
            ai-usage = self'.packages.ai-usage.tests.responses;
            google-flow-usage = self'.packages.google-flow-usage.tests.responses;
            h1-reports = self'.packages.h1-reports.tests.unit;
            venice-e2ee = self'.packages.venice-e2ee.tests.unit;
            web-mcp = self'.packages.web-mcp.tests.lifecycle;
            agent-fal = self'.packages.agent-fal.tests.fal;
            agent-fal-client = self'.packages.agent-fal.tests.unit;
            agent-colab = self'.packages.agent-colab.tests.colab;
            agent-colab-client = self'.packages.agent-colab.tests.unit;
            dev-bin = self'.packages.dev-bin.tests.unit;
            dev-bin-install = self'.packages.dev-bin.tests.install;
            dev-bin-broker = self'.packages.dev-bin-broker.tests.broker;
            drive-writes = self'.packages.drive-writes.tests.drives;
            target-sweep = self'.packages.target-sweep.tests.sweep;
            target-sweep-unit = self'.packages.target-sweep.tests.unit;
            agent-job = self'.packages.agent-job.tests.unit;
            agent-job-jobs = self'.packages.agent-job.tests.jobs;
            agent-timings = self'.packages.agent-timings.tests.unit;
            agent-timings-reports = self'.packages.agent-timings.tests.reports;
            sandbox-runner = self'.packages.sandbox-runner.tests.unit;
            sandbox-runner-requests = self'.packages.sandbox-runner.tests.requests;
            sandbox-video = self'.packages.sandbox-video.tests.unit;
            sandbox-video-export = self'.packages.sandbox-video.tests.export;
            unreal-sandbox = self'.packages.unreal-sandbox.tests.unit;
            unreal-sandbox-engine = self'.packages.unreal-sandbox.tests.engine;
            nix-health = self'.packages.nix-health.tests.sweep;
            item-close = self'.packages.item-close.tests.landing;
            item-close-unit = self'.packages.item-close.tests.unit;
            nix-health-unit = self'.packages.nix-health.tests.unit;
            game-stream = self'.packages.game-stream.tests.unit;
            betterleaks-allowlist = self'.packages.betterleaks-push-gate.tests.allowlist;
            betterleaks-push-gate = self'.packages.betterleaks-push-gate.tests.unit;
            codex-model-overrides = self'.packages.codex-model-overrides.tests.unit;
            gh-write-check = self'.packages.gh-write-check.tests.unit;
            rust-deny-template =
              pkgs.runCommand "rust-deny-template"
                {
                  nativeBuildInputs = [
                    pkgs.cargo
                    pkgs.cargo-deny
                  ];
                }
                ''
                  export HOME=$TMPDIR CARGO_HOME=$TMPDIR/cargo
                  cargo new --quiet --vcs none $TMPDIR/fixture
                  cd $TMPDIR/fixture
                  cargo generate-lockfile --offline
                  cargo deny --offline --config ${../users/jesse/claude/skills/rust-build-jesse/deny.toml} check bans
                  touch "$out"
                '';
            rust-lints-library = self'.packages.rust-lints.lintLibrary;
            rust-lints-ui = self'.packages.rust-lints.tests.library;
            rust-lints-unit = self'.packages.rust-lints.tests.unit;
            rust-lints-passes = self'.packages.rust-lints.tests.passes;
            rust-lints-fixture = self'.packages.rust-lints.tests.fixture;
            ts-lints = self'.packages.ts-lints;
            ts-lints-unit = self'.packages.ts-lints.tests.unit;
            secrets-unlock = self'.packages.secret.tests.unlock;
            secrets-agents = self'.packages.secret.tests.agents;
            worktree-closeout = self'.packages.worktree-closeout.tests.closeout;
            worktree-closeout-unit = self'.packages.worktree-closeout.tests.unit;
            mcp-lazy = self'.packages.mcp-lazy.tests.protocol;
            mcp-lazy-clippy = self'.packages.mcp-lazy.tests.clippy;
            mcp-lazy-unit = self'.packages.mcp-lazy.tests.unit;
            mcp-lazy-doc = self'.packages.mcp-lazy.tests.doc;
            laravel-boost-mcp = self'.packages.laravel-boost-mcp.tests.launcher;
            tmp-sweep = self'.packages.tmp-sweep.tests.sweep;
            tmp-sweep-unit = self'.packages.tmp-sweep.tests.unit;
            main-checkout-report = self'.packages.main-checkout-report.tests.report;
            nixos-mcp = pkgs.callPackage ../pkgs/mcp/mcp-nixos/test.nix { };
            orca-patch-report = self'.packages.orca-patch-report.tests.unit;
            orca-patch-report-patches = self'.packages.orca-patch-report.tests.report;
            orca-reconcile =
              pkgs.runCommand "orca-reconcile-test"
                { nativeBuildInputs = [ (pkgs.python3.withPackages (ps: [ ps.inotify-simple ])) ]; }
                ''
                  cp ${../users/jesse/orca/reconcile.py} reconcile.py
                  cp ${../users/jesse/orca/test_reconcile.py} test_reconcile.py
                  python3 -B -m unittest test_reconcile
                  touch "$out"
                '';
            orca-restart = self'.packages.orca-restart.tests.unit;
            orca-restart-refusals = self'.packages.orca-restart.tests.refusals;
            switch-and-reset-sandboxes = self'.packages.switch-and-reset-sandboxes.tests.unit;
            blood = self'.packages.blood.tests.program;
            blood-kit = self'.packages.blood-kit;
            broker-client = self'.packages.broker-client;
            landing-kit = self'.packages.landing-kit;
            zsh-claude-command = self'.packages.zsh-claude-command.tests.widget;
            youtube-captions = self'.packages.youtube-captions.tests.unit;
            youtube-shorts = self'.packages.youtube-shorts.tests.unit;
          }
          // lib.optionalAttrs (system == "x86_64-linux") {
            agent-memory = self'.packages.agent-memory.tests.unit;
            agent-memory-vm = import ../pkgs/services/agent-memory/vm-test.nix { inherit inputs lib pkgs; };
            game-latency-check = self'.packages.game-latency-check.tests.unit;
            amd-co = self'.packages.amd-co.tests.unit;
            media-web = self'.packages.media-web.tests.unit;
            monitor-recorder = self'.packages.monitor-recorder.tests.unit;
            wallpaper-randomize = self'.packages.wallpaper-randomize.tests.unit;
            sbox-launch = self'.packages.sbox-tools.tests.unit;
            sbox-tools = self'.packages.sbox-tools.tests.cache;
            wallpaper-autopause = self'.packages.wallpaper-autopause.tests.unit;
            basalt-a3b = self'.packages.basalt-a3b.tests.profile;
            basalt-a3b-ffmpeg = self'.packages.basalt-a3b.tests.ffmpeg;
            basalt-a3b-media = self'.packages.basalt-a3b.tests.media;
            dory2 = self'.packages.dory2.tests.bridge;
            secrets-eval = import ../hosts/common/optional/secret-store-eval-test.nix { inherit inputs pkgs; };
            secrets-install = self'.packages.secrets-install.tests.unit;
            secret-store-vm = import ../hosts/common/optional/secret-store-vm-test.nix {
              inherit inputs lib pkgs;
            };
            secrets-install-parity = import ../hosts/common/optional/secret-store-install-test.nix {
              inherit pkgs;
            };
            gflow-cli = self'.packages.gflow-cli.tests.settings;
            gflow-cli-lease = self'.packages.gflow-cli.tests.lease;
            soulseek-rs = self'.packages.soulseek-rs.tests.watchdog;
            soulseek-rs-wrapper = self'.packages.soulseek-rs.tests.unit;
            gdrive-eval = import ../hosts/common/optional/gdrive-eval-test.nix { inherit inputs pkgs; };
            memory-notifications =
              pkgs.runCommand "memory-notifications-tests" { nativeBuildInputs = [ pkgs.nodejs-slim ]; }
                ''
                  cp ${../hosts/common/optional/memory-notifications.ts} memory-notifications.ts
                  cp ${../hosts/common/optional/memory-notifications.test.ts} memory-notifications.test.ts
                  node --test memory-notifications.test.ts
                  touch "$out"
                '';
            steam-library =
              pkgs.runCommand "steam-library-tests"
                {
                  nativeBuildInputs = [ pkgs.nodejs-slim ];
                  TEST_BASH = pkgs.runtimeShell;
                }
                ''
                  cp ${../hosts/home/steam-library.sh} steam-library.sh
                  cp ${../hosts/home/steam-library.test.mjs} steam-library.test.mjs
                  node --test steam-library.test.mjs
                  touch "$out"
                '';
            local-models-activation =
              let
                home = evalHomeModules {
                  extraSpecialArgs.osConfig = lib.recursiveUpdate (import ../hosts/home/media-share.nix {
                    inherit lib;
                  }) (import ../hosts/home/scratch-ssd.nix { inherit pkgs; });
                  modules = [ ../users/jesse/profiles/home/local-models.nix ];
                };
              in
              pkgs.runCommand "local-models-activation-tests"
                {
                  nativeBuildInputs = [
                    pkgs.nodejs_24
                    pkgs.systemd
                  ];
                  ACTIVATION = pkgs.writeText "local-models-activation" home.home.activation.localModels.data;
                  SERVICE = pkgs.writeText "local-models-service.json" (
                    builtins.toJSON home.systemd.user.services.local-models-sync
                  );
                  MODEL_ROOT = home.services.local-models.root;
                  INSTALL_STORE = home.services.local-models.stores.install;
                  TEST_BASH = "${pkgs.bash}/bin/bash";
                }
                ''
                  export XDG_RUNTIME_DIR="$TMPDIR/runtime"
                  mkdir -m700 "$XDG_RUNTIME_DIR"
                  mkdir units
                  cp ${
                    home.xdg.configFile."systemd/user/local-models-sync.service".source
                  } units/local-models-sync.service
                  for unit in basic.target shutdown.target; do
                    cat > "units/$unit" <<EOF
                  [Unit]
                  Description=Verification fixture
                  DefaultDependencies=no
                  EOF
                  done
                  SYSTEMD_LOG_TARGET=console SYSTEMD_UNIT_PATH="$PWD/units" systemd-analyze --user verify units/local-models-sync.service
                  node ${../pkgs/services/local-models-engine/test/activation.ts}
                  touch "$out"
                '';
            agent-sandbox-credential-units =
              let
                home = evalHomeModules {
                  modules = [
                    ../users/jesse/agent-sandbox.nix
                    {
                      options.orca = lib.mkOption {
                        type = lib.types.attrsOf lib.types.anything;
                        default = { };
                      };
                      config.agentSandbox.package = pkgs.agent-sandbox;
                    }
                  ];
                };
                unit = name: home.xdg.configFile."systemd/user/agent-sandbox-credentials.${name}".source;
              in
              pkgs.runCommand "agent-sandbox-credential-units"
                {
                  nativeBuildInputs = [ pkgs.systemd ];
                  serviceUnit = unit "service";
                  pathUnit = unit "path";
                  timerUnit = unit "timer";
                }
                ''
                  export XDG_RUNTIME_DIR="$TMPDIR/runtime"
                  mkdir -m700 "$XDG_RUNTIME_DIR" units
                  cp "$serviceUnit" units/agent-sandbox-credentials.service
                  cp "$pathUnit" units/agent-sandbox-credentials.path
                  cp "$timerUnit" units/agent-sandbox-credentials.timer
                  for target in basic.target shutdown.target paths.target timers.target; do
                    printf '[Unit]\nDescription=Verification fixture\nDefaultDependencies=no\n' >"units/$target"
                  done
                  SYSTEMD_LOG_TARGET=console SYSTEMD_UNIT_PATH="$PWD/units" systemd-analyze --user verify \
                    units/agent-sandbox-credentials.service units/agent-sandbox-credentials.path units/agent-sandbox-credentials.timer
                  if grep -E '^OnUnit(In)?[Aa]ctiveSec=' units/agent-sandbox-credentials.timer; then
                    echo "the credential timer must not depend on the service's last run" >&2
                    exit 1
                  fi
                  calendar=$(sed -n 's/^OnCalendar=//p' units/agent-sandbox-credentials.timer)
                  [[ -n $calendar ]]
                  TZ=UTC systemd-analyze calendar --iterations=3 --base-time=@0 "$calendar" >elapses
                  grep -q 'Next elapse: .* 00:05:00 UTC' elapses
                  grep -q 'Iteration #3: .* 00:15:00 UTC' elapses
                  for setting in TimeoutStartSec MemoryMax CPUQuota; do
                    grep -q "^$setting=" units/agent-sandbox-credentials.service
                  done
                  touch "$out"
                '';
            agent-instructions =
              let
                evalProfile =
                  {
                    personal ? false,
                    withOpencode ? false,
                  }:
                  evalHomeModules {
                    extraSpecialArgs.osConfig.secrets.host.venice-api-key.path = "/dev/null";
                    modules = [
                      ../users/jesse/agent-instructions.nix
                      ../users/jesse/claude
                      ../users/jesse/codex
                    ]
                    ++ lib.optionals personal [
                      ../users/jesse/firefox-autoconfig.nix
                      ../users/jesse/global/palette.nix
                      ../users/jesse/features/personal.nix
                      {
                        options.orca = {
                          discordPresence.enable = lib.mkEnableOption "";
                          claudeFirstReplies = lib.mkOption {
                            type = lib.types.attrsOf (lib.types.attrsOf lib.types.str);
                          };
                          naturalBehaviors = lib.mkOption {
                            type = lib.types.attrsOf (lib.types.attrsOf lib.types.bool);
                          };
                        };
                      }
                    ]
                    ++ lib.optional withOpencode ../users/jesse/opencode.nix;
                  };
                homeCfg = evalProfile {
                  personal = true;
                  withOpencode = true;
                };
                workCfg = evalProfile { };
                claudeFiles =
                  cfg:
                  let
                    dir = cfg.programs.claude-code.configDir;
                    prefix = "${dir}/rules/";
                    ruleFiles = lib.filterAttrs (
                      name: file: lib.hasPrefix prefix name && lib.hasSuffix ".md" name && file.enable
                    ) cfg.home.file;
                  in
                  {
                    context = cfg.home.file."${dir}/CLAUDE.md".source;
                    rules = lib.mapAttrs' (
                      name: file: lib.nameValuePair (".claude/rules/" + lib.removePrefix prefix name) file.source
                    ) ruleFiles;
                  };
                antigravityFiles =
                  cfg:
                  let
                    prefix = ".gemini/config/rules/";
                    ruleFiles = lib.filterAttrs (
                      name: file: lib.hasPrefix prefix name && lib.hasSuffix ".md" name && file.enable
                    ) cfg.home.file;
                  in
                  {
                    context = cfg.home.file.".gemini/GEMINI.md".source;
                    rules = lib.mapAttrs (_: file: file.source) ruleFiles;
                  };
                grokFiles =
                  cfg:
                  let
                    prefix = ".grok/rules/";
                    ruleFiles = lib.filterAttrs (
                      name: file: lib.hasPrefix prefix name && lib.hasSuffix ".md" name && file.enable
                    ) cfg.home.file;
                  in
                  {
                    context = cfg.home.file.".grok/AGENTS.md".source;
                    rules = lib.mapAttrs (_: file: file.source) ruleFiles;
                  };
                manifest = pkgs.writeText "agent-instructions-manifest.json" (
                  builtins.toJSON {
                    rulesDir = ../users/jesse/claude/rules;
                    profiles = {
                      home = {
                        isHome = true;
                        personal = true;
                        claude = claudeFiles homeCfg;
                        codex = homeCfg.home.file.".codex/AGENTS.md".source;
                        antigravity = antigravityFiles homeCfg;
                        grok = grokFiles homeCfg;
                        opencode = homeCfg.xdg.configFile."opencode/AGENTS.md".source;
                        sandbox = self'.packages.agent-sandbox.instructions;
                        sandboxAntigravityDir = self'.packages.agent-sandbox.antigravitySandboxRules;
                      };
                      work = {
                        isHome = false;
                        personal = false;
                        claude = claudeFiles workCfg;
                        codex = workCfg.home.file.".codex/AGENTS.md".source;
                        sandbox = (self'.packages.agent-sandbox.override { variant = "work"; }).instructions;
                      };
                    };
                  }
                );
              in
              pkgs.runCommand "agent-instructions-check"
                {
                  nativeBuildInputs = [ pkgs.nodejs-slim ];
                  MANIFEST = manifest;
                }
                ''
                  node ${../users/jesse/check-agent-instructions.ts} "$MANIFEST"
                  touch "$out"
                '';
            codex-image = self'.packages.codex-image.tests.unit;
            council = self'.packages.council.tests.unit;
            qwen-prompt = self'.packages.qwen-prompt.tests.unit;
            qwen-prompt-launchers = self'.packages.qwen-prompt.tests.launchers;
            basalt-pack-identity = self'.packages.basalt.tests.packIdentity;
            agent-sandbox-node = self'.packages.agent-sandbox.nodeTests;
            agent-sandbox-exec = self'.packages.agent-sandbox.execTests;
            agent-sandbox-kill = self'.packages.agent-sandbox.killTests;
            agent-sandbox-tools = self'.packages.agent-sandbox.toolTests;
            agent-sandbox-codex = self'.packages.agent-sandbox.codexTests;
            agent-sandbox-launcher-opencode = self'.packages.agent-sandbox.launcherOpencodeTests;
            agent-sandbox-launcher = self'.packages.agent-sandbox.launcherTests;
            agent-sandbox-old-launcher = self'.packages.agent-sandbox.oldLauncherTests;
            agent-sandbox-claude-login = self'.packages.agent-sandbox.claudeLoginTests;
            agent-sandbox-grok-login = self'.packages.agent-sandbox.grokLoginTests;
            agent-sandbox-grok-config = self'.packages.agent-sandbox.grokConfigTests;
            agent-sandbox-preview-ports = self'.packages.agent-sandbox.previewPortsTests;
            git-repo-guard = self'.packages.git-repo-guard.tests.guard;
            git-repo-guard-unit = self'.packages.git-repo-guard.tests.unit;
            safe-git = self'.packages.safe-git.tests.safe-git;
            safe-git-unit = self'.packages.safe-git.tests.unit;
            nix-land = self'.packages.nix-land.tests.landing;
            nix-land-bash = self'.packages.nix-land.tests.bash;
            nix-land-unit = self'.packages.nix-land.tests.unit;
            host-check-mapping =
              let
                host = hostSystem: {
                  pkgs.stdenv.hostPlatform.system = hostSystem;
                  config.system.build.toplevel = hostSystem;
                };
                names =
                  args: builtins.tryEval (lib.attrNames (import ./host-checks.nix ({ inherit lib system; } // args)));
                other = if system == "x86_64-linux" then "aarch64-linux" else "x86_64-linux";
                mapped = names {
                  hosts = {
                    a = host system;
                    b = host other;
                  };
                  hostSystems = {
                    a = system;
                    b = other;
                  };
                  otherChecks.host-switch = null;
                };
              in
              assert
                mapped.value == [
                  "host-a"
                  "host-switch"
                ];
              assert
                !(names {
                  hosts.switch = host system;
                  hostSystems.switch = system;
                  otherChecks.host-switch = null;
                }).success;
              assert
                !(names {
                  hosts.a = host system;
                  hostSystems = { };
                  otherChecks = { };
                }).success;
              pkgs.writeText "host-check-mapping" "";
            repo-land = self'.packages.repo-land.tests.landing;
            repo-land-bash = self'.packages.repo-land.tests.bash;
            repo-land-unit = self'.packages.repo-land.tests.unit;
            bot-sandbox-refresh = self'.packages.bot-sandbox-refresh.tests.notify;
            bot-sandbox-refresh-unit = self'.packages.bot-sandbox-refresh.tests.unit;
            orca-host-git = self'.packages.orca-ade.tests.hostGit;
            orca-host-git-unit = self'.packages.orca-host-git.tests.unit;
            sandbox-display = self'.packages.agent-sandbox.displayTests;
            sandbox-steam = self'.packages.agent-sandbox.steamTests;
          }
          // lib.optionalAttrs (self'.packages ? host-switch) {
            host-switch = self'.packages.host-switch.tests.protocol;
            host-switch-bash = self'.packages.host-switch.tests.bash;
            host-switch-unit = self'.packages.host-switch.tests.unit;
          };
        };
    };
}
