{
  lib,
  pkgs,
  ...
}:
let
  artcraft = pkgs.callPackage ../../../pkgs/agent-sandbox/artcraft.nix { };
  # The harness starts stdio servers from its workspace. Use the enclosing worktree
  # even when the session starts from a project subdirectory.
  workspaceServer = name: server: {
    command = lib.getExe (
      pkgs.writeShellApplication {
        name = "${name}-workspace-mcp";
        runtimeInputs = [
          pkgs.coreutils
          pkgs.gitMinimal
        ];
        text = ''
          cwd=$(pwd -P)
          if ! home=$(realpath -e -- "$HOME") ||
            ! workspace=$(git rev-parse --show-toplevel 2>/dev/null) ||
            ! workspace=$(realpath -e -- "$workspace") ||
            [[ $workspace == / || $home == "$workspace" || $home == "$workspace/"* ]] ||
            [[ $cwd != "$workspace" && $cwd != "$workspace/"* ]]; then
            printf '%s MCP requires a Git project directory (started in %s).\n' \
              ${lib.escapeShellArg name} "$PWD" >&2
            exit 1
          fi
          cd -- "$workspace"
          exec ${lib.escapeShellArgs ([ server.command ] ++ server.args)} \
            --automation-read-root "$workspace" --automation-write-root "$workspace"
        '';
      }
    );
  };
  servers = lib.mapAttrs workspaceServer artcraft.rootedStdio;
in
{
  home.packages = artcraft.packages;

  programs.claude-code.mcpServers = servers;
  programs.codex.settings.mcp_servers = servers;
  programs.opencode.settings.mcp.servers = artcraft.toOpenCode servers;
  programs.antigravity.mcpServers = servers;
}
