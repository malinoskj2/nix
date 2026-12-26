{
  config,
  lib,
  osConfig,
  pkgs,
  ...
}:
let
  shared = import ../agent-shared.nix {
    inherit lib;
    isHome = (osConfig.networking.hostName or null) == "home";
    extraRules = config.agentInstructions.extraRules or { };
  };
  tomlFormat = pkgs.formats.toml { };
  claudeAgents = ../claude/agents;
  agents = {
    laravel-builder = {
      description = "Implements Laravel/PHP features, fixes and requested refactors using Jesse's architecture, abstraction and aesthetics standards.";
      source = claudeAgents + "/laravel-builder.md";
      skill = "laravel-build-jesse";
    };
    laravel-orchestrator = {
      description = "Coordinates autonomous Laravel/PHP implementation and independent review through laravel-builder and laravel-reviewer.";
      source = claudeAgents + "/laravel-orchestrator.md";
      skill = "laravel-orchestrator";
    };
    laravel-reviewer = {
      description = "Reviews Laravel/PHP changes for requirements, correctness, design, abstraction and aesthetics without applying changes.";
      source = claudeAgents + "/laravel-reviewer.md";
      skill = "laravel-review-jesse";
      sandbox_mode = "read-only";
    };
    rust-builder = {
      description = "Implements Rust features, fixes and refactors using repository-specific standards and idiomatic Rust design.";
      source = claudeAgents + "/rust-builder.md";
      skill = "rust-build-jesse";
    };
    rust-reviewer = {
      description = "Reviews Rust changes for requirements, correctness, failure safety, bounded operation and design without applying changes.";
      source = claudeAgents + "/rust-reviewer.md";
      skill = "rust-review-jesse";
      sandbox_mode = "read-only";
    };
  };
  mkAgent =
    name: agent:
    lib.nameValuePair ".codex/agents/${name}.toml" {
      source = tomlFormat.generate "codex-agent-${name}.toml" (
        removeAttrs agent [
          "skill"
          "source"
        ]
        // {
          inherit name;
          developer_instructions = ''
            Load and follow the `''$${agent.skill}` skill before doing the assigned work.
            The shared definition below includes Claude Code YAML front matter. Treat
            that front matter as metadata and follow the Markdown instructions.

            ${builtins.readFile agent.source}
          '';
        }
      );
    };
  modelSettings = {
    model = "gpt-6.1-sol";
    model_reasoning_effort = "medium";
  };
  pstackSrc = pkgs.fetchFromGitHub {
    owner = "michael-denyer";
    repo = "pstack-claude";
    rev = "d4a3f166b64e61ce0bbbb530238d3f6d13c772f2";
    hash = "sha256-ayLofPUW/+JQ6FtJdTp6cp4ZN9S3FxjDzmO20HvW8VM=";
  };
  pstackModels = pkgs.writeText "codex-pstack-models.md" ''
    session hook: off
  '';
  pstackSettings = {
    marketplaces.pstack-claude = {
      source_type = "local";
      source = toString pstackSrc;
    };
    plugins."pstack@pstack-claude".enabled = true;
  };
  codexModelConfig = import ../../../pkgs/agent-sandbox/codex-model-config.nix { inherit lib; };
  codex = pkgs.unstable.codex;
  codexWrapper = pkgs.writeShellApplication {
    name = "codex";
    text = ''
      CODEX=${lib.getExe codex}
    ''
    + codexModelConfig.shellFunction
    + builtins.readFile ../../../pkgs/agent-sandbox/codex-model.sh
    + builtins.readFile ../../../pkgs/agent-sandbox/codex-tui-log.sh
    + ''
      exec "$CODEX" "$@"
    '';
  };
  settings = tomlFormat.generate "codex-settings.toml" config.programs.codex.settings;
  # The container provides isolation; Codex should not add another sandbox inside it.
  sandboxSettings = tomlFormat.generate "codex-sandbox-settings.toml" (
    modelSettings
    // pstackSettings
    // {
      sandbox_mode = "danger-full-access";
      approval_policy = "never";
    }
  );
  # Codex saves folder trust and model choices to its own config.toml, so it
  # has to be a writable file with these settings merged in, not a store link.
  mergeSettings = pkgs.writers.writePython3 "codex-merge-settings" {
    libraries = [ pkgs.python3Packages.tomlkit ];
    # Ruff formats this repository at 120 columns; retain the other checks.
    flakeIgnore = [ "E501" ];
  } (builtins.readFile ./merge-settings.py);
in
{
  programs.codex = {
    enable = true;
    package = pkgs.symlinkJoin {
      name = "codex-${codex.version}";
      inherit (codex) version meta;
      paths = [
        codexWrapper
        codex
      ];
    };
    skills = shared.skillSet;
    settings =
      modelSettings
      // {
        # On by default since 0.180, it sends the install ID, OS and locale to OpenAI for rollout
        # flags. A -c override would stop every TUI at a prompt about its app-server daemon.
        features.statsig_gates = false;
        tui.alternate_screen = "never";
        sandbox_mode = "danger-full-access";
        approval_policy = "never";
      }
      // pstackSettings;
    context = shared.context + ''

      # Codex

      - Do not use the asynchronous question tool (`request_user_input_async`) that requires Shift+Enter to view a pending question. Make reasonable assumptions and continue. If clarification is essential, ask directly in chat.
      - In Codex code-mode cells, bound a value before returning it with `text()`.
      - Until Codex fixes stray SIGTERM on Linux, use `tty: true` for commands that may run longer than about a minute.
        For a job that must outlive the call, use `setsid -f` with stdin from `/dev/null` and stdout and stderr redirected to a log.
        Have the job write its own completion file and clean up after itself.
        An unexpected exit 143 may be this bug. Check whether the job is still running before restarting it.
    '';
  };

  home.file = lib.mapAttrs' mkAgent agents // {
    ".codex/config.toml".enable = lib.mkForce false;
    ".codex/pstack-models.md".source = pstackModels;
  };

  home.activation.codexSettings = lib.hm.dag.entryAfter [ "linkGeneration" ] ''
    run mkdir -p "$HOME/.codex"
    run ${mergeSettings} ${settings} "$HOME/.codex/config.toml"
    run env CODEX_HOME="$HOME/.codex" ${lib.getExe config.programs.codex.package} plugin add pstack@pstack-claude --json
    # The agent sandbox seeds its config.toml from this one only once.
    sandboxCodexHome="${config.xdg.dataHome}/agent-sandbox/home/.codex"
    sandboxConfig="$sandboxCodexHome/config.toml"
    if [ -s "$sandboxConfig" ]; then
      run ${mergeSettings} ${sandboxSettings} "$sandboxConfig"
      run ${lib.getExe' pkgs.coreutils "install"} -m 0644 ${pstackModels} "$sandboxCodexHome/pstack-models.md"
      run env CODEX_HOME="$sandboxCodexHome" ${lib.getExe config.programs.codex.package} plugin add pstack@pstack-claude --json
    fi
  '';
}
