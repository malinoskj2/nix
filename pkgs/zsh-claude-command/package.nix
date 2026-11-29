{
  claude-code,
  codex,
  coreutils,
  jq,
  lib,
  nodejs-slim,
  replaceVarsWith,
  runCommand,
  zsh,
}:

replaceVarsWith {
  src = ./zsh-claude-command.plugin.zsh;
  dir = "share/zsh-claude-command";
  replacements = {
    claude = lib.getExe claude-code;
    codex = lib.getExe codex;
    jq = lib.getExe jq;
    mktemp = lib.getExe' coreutils "mktemp";
    rm = lib.getExe' coreutils "rm";
  };
  passthru.tests.widget =
    runCommand "zsh-claude-command-tests"
      {
        nativeBuildInputs = [
          coreutils
          jq
          nodejs-slim
          zsh
        ];
        PLUGIN_TEMPLATE = ./zsh-claude-command.plugin.zsh;
      }
      ''
        cp ${./tests/plugin.test.ts} plugin.test.ts
        cp ${./tests/provider-fixture.ts} provider-fixture.ts
        cp ${./tests/widget-fixture.ts} widget-fixture.ts
        node --test plugin.test.ts
        touch "$out"
      '';
  meta.description = "Turn natural-language requests into zsh commands with Claude Code or Codex";
}
