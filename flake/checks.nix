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
        import ../pkgs { inherit pkgs; }
      );
      unexported = lib.subtractLists (lib.attrNames self'.packages) (lib.attrNames localPackages);
      # The driver kills every VM and fails the build at globalTimeout, logging "timeout reached;
      # test terminating...", which nix-land looks for. Limits are about 3x the slowest run
      # seen in nix-land's logs on home, and at least 10 minutes. The default 1 GiB, 1-core VM
      # stalled into hung-task traces while the host swapped, so each node gets 2 GiB and 2
      # cores unless its test asks for more.
      vmTest =
        {
          minutes ? 10,
        }:
        test:
        pkgs.testers.runNixOSTest {
          imports = [ test ];
          globalTimeout = minutes * 60;
          defaults.virtualisation = {
            memorySize = lib.mkDefault 2048;
            cores = lib.mkDefault 2;
          };
        };
    in
    {
      checks =
        assert lib.assertMsg (unexported == [ ])
          "pkgs/ packages missing from exportedPackages in flake.nix: ${lib.concatStringsSep ", " unexported}";
        import ./host-checks.nix {
          inherit lib system;
          hosts = self.nixosConfigurations;
          hostSystems = nixosHostSystems;
          otherChecks = {
            local-models = self'.packages.local-models;
            gpu-watch = self'.packages.gpu-watch.tests.watch;
            media-web = self'.packages.media-web.tests.stubs;
            devshell = self'.devShells.default;
            # Secrets stay on each host; the repository is public, so not even ciphertext goes in.
            no-committed-secrets = import ./unit-checks.nix { inherit lib pkgs; } {
              name = "no-committed-secrets";
              nativeBuildInputs = [ pkgs.ripgrep ];
              script = ''
                mapfile -t list <<<"$files"
                if rg --files-with-matches --text \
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
                mapfile -t list <<<"$files"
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
                  if rg --line-number --glob '*.{sh,py,nix}' \
                    -e '/run/secrets' \
                    -e '/run/agent-broker-' \
                    -e '/var/lib/(secrets|sops-nix)' \
                    -e '/mnt/gdrive' \
                    -e 'basalt-a3b/key' \
                    -e '\$runtime/basalt-a3b(/|[:,"[:space:]]|$)' \
                    -e '/var/cache/gdrive' \
                    -e '(src=|--volume "?|-v "?|mount_readonly "?)/(run|var|var/lib)?[:,"[:space:]]' \
                    ${../pkgs/agent-sandbox}; then
                    echo "the sandbox must never mount decrypted secrets, the encrypted file, the host key, Basalt's key or Google Drive" >&2
                    exit 1
                  else
                    status=$?
                    [ "$status" -eq 1 ] || exit "$status"
                  fi
                  touch "$out"
                '';
            gpu-scheduler = self'.packages.gpu-scheduler.tests.scheduler;
            basalt-a3b = self'.packages.basalt-a3b.tests.profile;
            basalt-a3b-ffmpeg = self'.packages.basalt-a3b.tests.ffmpeg;
            basalt-a3b-media = self'.packages.basalt-a3b.tests.media;
            gpu-undervolt = pkgs.callPackage ../hosts/home/gpu-undervolt/package.nix {
              expected = pkgs.writeText "gpu-undervolt-test-expected.json" "{}";
            };
            agent-egress = self'.packages.agent-egress.tests.egress;
            agent-github = self'.packages.agent-github.tests.github;
            agent-mail = self'.packages.agent-mail.tests.mail;
            media-inspect = self'.packages.media-inspect.tests.redaction;
            reddit-answers = self'.packages.reddit-answers.tests.cli;
            web-mcp = self'.packages.web-mcp.tests.lifecycle;
            agent-push = self'.packages.agent-push.tests.push;
            dev-bin = self'.packages.dev-bin.tests.install;
            target-sweep = self'.packages.target-sweep.tests.sweep;
            nix-health = self'.packages.nix-health.tests.sweep;
            game-stream = self'.packages.game-stream.tests.unit;
            betterleaks-allowlist = self'.packages.betterleaks-push-gate.tests.allowlist;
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
            rust-lints-fixture = self'.packages.rust-lints.tests.fixture;
            ts-lints = self'.packages.ts-lints;
            secrets-unlock = self'.packages.secret.tests.unlock;
            worktree-closeout = self'.packages.worktree-closeout.tests.closeout;
            tmp-sweep = self'.packages.tmp-sweep.tests.sweep;
            main-checkout-report = self'.packages.main-checkout-report.tests.report;
            zsh-claude-command = self'.packages.zsh-claude-command.tests.widget;
          }
          // lib.optionalAttrs (system == "x86_64-linux") {
            secrets-eval = import ../hosts/common/optional/secret-store-eval-test.nix { inherit inputs pkgs; };
            secrets-vm = vmTest { } (
              import ../hosts/common/optional/secret-store-test.nix { inherit inputs pkgs; }
            );
            gdrive-eval = import ../hosts/common/optional/gdrive-eval-test.nix {
              inherit pkgs;
              inherit (self.nixosConfigurations.home) config;
            };
            gdrive-vm = vmTest { } (import ../hosts/common/optional/gdrive-test.nix { inherit inputs pkgs; });
            agent-egress-vm = vmTest { } (
              import ../hosts/common/optional/agent-egress-test.nix { inherit inputs pkgs; }
            );
            agent-vault-vm = vmTest { } (
              import ../hosts/common/optional/agent-vault-test.nix { inherit inputs pkgs; }
            );
            crash-core-vm = vmTest { } (import ../hosts/home/crash-core-test.nix { inherit pkgs; });
            home-firewall-vm = vmTest { } (import ../hosts/home/firewall-test.nix { inherit pkgs; });
            gpu-undervolt-units-vm = vmTest { } (
              import ../hosts/home/gpu-undervolt-units-test.nix { inherit pkgs; }
            );
            gpu-undervolt-sleep-vm = vmTest { } (
              import ../hosts/home/gpu-undervolt-sleep-test.nix {
                inherit pkgs;
                suspend = self.nixosConfigurations.home.config.systemd.services.gpu-undervolt-suspend;
              }
            );
            memory-notifications =
              pkgs.runCommand "memory-notifications-tests" { nativeBuildInputs = [ pkgs.nodejs-slim ]; }
                ''
                  cp ${../hosts/common/optional/memory-notifications.ts} memory-notifications.ts
                  cp ${../hosts/common/optional/memory-notifications.test.ts} memory-notifications.test.ts
                  node --test memory-notifications.test.ts
                  touch "$out"
                '';
            local-models-activation =
              let
                home = self.nixosConfigurations.home.config.home-manager.users.jesse;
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
                  PATH_UNIT = pkgs.writeText "local-models-path.json" (
                    builtins.toJSON home.systemd.user.paths.local-models-sync
                  );
                  MODEL_ROOT = home.services.local-models.root;
                  AUTO_SYNC = if home.services.local-models.autoSync then "yes" else "no";
                  INSTALL_STORE = home.services.local-models.stores.install;
                  SYSTEMCTL = "${pkgs.systemd}/bin/systemctl";
                  TEST_BASH = "${pkgs.bash}/bin/bash";
                }
                ''
                  export XDG_RUNTIME_DIR="$TMPDIR/runtime"
                  mkdir -m700 "$XDG_RUNTIME_DIR"
                  mkdir units
                  cp ${
                    home.xdg.configFile."systemd/user/local-models-sync.service".source
                  } units/local-models-sync.service
                  cp ${home.xdg.configFile."systemd/user/local-models-sync.path".source} units/local-models-sync.path
                  for unit in basic.target shutdown.target paths.target; do
                    cat > "units/$unit" <<EOF
                  [Unit]
                  Description=Verification fixture
                  DefaultDependencies=no
                  EOF
                  done
                  SYSTEMD_LOG_TARGET=console SYSTEMD_UNIT_PATH="$PWD/units" systemd-analyze --user verify units/local-models-sync.service units/local-models-sync.path
                  node ${../pkgs/local-models/test/activation.ts}
                  touch "$out"
                '';
            agent-sandbox-credential-units =
              let
                home = self.nixosConfigurations.home.config.home-manager.users.jesse;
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
            council = self'.packages.council.tests.council;
            qwen-prompt = self'.packages.qwen-prompt.tests.launchers;
            basalt-pack-identity = self'.packages.basalt.tests.packIdentity;
            agent-sandbox-node = self'.packages.agent-sandbox.nodeTests;
            agent-sandbox-exec = self'.packages.agent-sandbox.execTests;
            agent-sandbox-codex = self'.packages.agent-sandbox.codexTests;
            agent-sandbox-launcher-opencode = self'.packages.agent-sandbox.launcherOpencodeTests;
            agent-sandbox-launcher = self'.packages.agent-sandbox.launcherTests;
            agent-sandbox-preview-ports = self'.packages.agent-sandbox.previewPortsTests;
            git-repo-guard = self'.packages.git-repo-guard.tests.guard;
            safe-git = self'.packages.safe-git.tests.safe-git;
            nix-land = self'.packages.nix-land.tests.landing;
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
                  otherChecks.host-switch-vm = null;
                };
              in
              assert
                mapped.value == [
                  "host-a"
                  "host-switch-vm"
                ];
              assert
                !(names {
                  hosts.switch-vm = host system;
                  hostSystems.switch-vm = system;
                  otherChecks.host-switch-vm = null;
                }).success;
              assert
                !(names {
                  hosts.a = host system;
                  hostSystems = { };
                  otherChecks = { };
                }).success;
              pkgs.writeText "host-check-mapping" "";
            repo-land = self'.packages.repo-land.tests.landing;
            bot-sandbox-refresh = self'.packages.bot-sandbox-refresh.tests.notify;
            orca-host-git = self'.packages.orca-ade.tests.hostGit;
            sandbox-display = self'.packages.agent-sandbox.displayTests;
            sandbox-steam = self'.packages.agent-sandbox.steamTests;
          }
          // lib.optionalAttrs (self'.packages ? host-switch) {
            host-switch = self'.packages.host-switch.tests.protocol;
            host-switch-vm = vmTest { } (import ../hosts/home/host-switch-test.nix { inherit pkgs; });
          };
        };
    };
}
