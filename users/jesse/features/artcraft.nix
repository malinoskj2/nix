{
  lib,
  pkgs,
  ...
}:
let
  artcraft = pkgs.callPackage ../../../pkgs/agent-sandbox/artcraft.nix { };
  # The harness starts stdio servers from its workspace. Use the enclosing worktree
  # even when the session starts from a project subdirectory.
  workspaceServer = useBubblewrap: name: server: {
    command = lib.getExe (
      pkgs.writeShellApplication {
        name = "${name}-workspace-mcp";
        runtimeInputs = [
          pkgs.coreutils
          pkgs.gitMinimal
        ];
        text = ''
          cwd=$(pwd -P)
          home=$(realpath -e -- "$HOME")
          if ! workspace=$(git rev-parse --show-toplevel 2>/dev/null) ||
            ! workspace=$(realpath -e -- "$workspace") ||
            [[ $cwd != "$workspace" && $cwd != "$workspace/"* ]]; then
            workspace=$cwd
          fi
          case "$workspace/" in
            /dev/* | /nix/* | /proc/* | /run/* | /sys/* | /tmp/) unsafe=1 ;;
            *) unsafe= ;;
          esac
          # Bot homes and other folders outside Git work as they are; $HOME, its ancestors
          # and system paths get a private scratch workspace instead of the whole tree.
          if [[ -n $unsafe || $workspace == / || $home == "$workspace" || $home == "$workspace/"* ]]; then
            workspace=''${XDG_STATE_HOME:-$home/.local/state}/artcraft-mcp/${name}
            mkdir -p -- "$workspace"
            workspace=$(realpath -e -- "$workspace")
            printf '%s MCP: no project directory in %s, using %s\n' \
              ${lib.escapeShellArg name} "$PWD" "$workspace" >&2
          fi
          cd -- "$workspace"
        ''
        + (
          if useBubblewrap then
            isolateWorkspace name server
          else
            ''
              exec ${lib.escapeShellArgs ([ server.command ] ++ server.args)} \
                --automation-read-root "$workspace" --automation-write-root "$workspace"
            ''
        );
      }
    );
  };
  isolateWorkspace =
    name: server:
    let
      runtime = pkgs.closureInfo { rootPaths = [ pkgs.unstable.${name} ]; };
    in
    ''
      case "$workspace/" in
        /dev/*|/nix/*|/proc/*|/run/*|/tmp/)
          printf '%s MCP cannot mount this workspace: %s\n' ${lib.escapeShellArg name} "$workspace" >&2
          exit 1
          ;;
      esac

      # Open the validated worktree before the launcher changes mount namespaces.
      exec {workspaceFd}<.
      cd /
      if [[ $(readlink "/proc/self/fd/$workspaceFd") != "$workspace" ]]; then
        printf '%s MCP workspace moved during startup: %s\n' ${lib.escapeShellArg name} "$workspace" >&2
        exit 1
      fi

      runtimeMounts=()
      while IFS= read -r path; do
        runtimeMounts+=(--ro-bind "$path" "$path")
      done < ${runtime}/store-paths

      exec ${lib.getExe pkgs.bubblewrap} \
        --unshare-all --unshare-user --disable-userns --die-with-parent --new-session \
        --dev /dev --proc /proc --remount-ro /proc --tmpfs /tmp \
        --tmpfs /run/artcraft-home --dir /run/artcraft-home/config --dir /run/artcraft-home/data \
        --dir /run/artcraft-home/cache --dir /run/artcraft-home/state \
        --clearenv --setenv HOME /run/artcraft-home --setenv LANG C.UTF-8 \
        --setenv XDG_CONFIG_HOME /run/artcraft-home/config --setenv XDG_DATA_HOME /run/artcraft-home/data \
        --setenv XDG_CACHE_HOME /run/artcraft-home/cache --setenv XDG_STATE_HOME /run/artcraft-home/state \
        --setenv TMPDIR /tmp \
        "''${runtimeMounts[@]}" --bind-fd "$workspaceFd" "$workspace" --remount-ro / --chdir "$workspace" \
        -- ${lib.escapeShellArgs ([ server.command ] ++ server.args)}
    '';
  servers = lib.mapAttrs artcraft.lazy (
    lib.mapAttrs (workspaceServer false) artcraft.rootedStdio
    // lib.mapAttrs (workspaceServer true) artcraft.unrootedStdio
  );
in
{
  home.packages = artcraft.packages;

  programs.claude-code.mcpServers = servers;
  programs.codex.settings.mcp_servers = servers;
  programs.opencode.settings.mcp.servers = artcraft.toOpenCode servers;
  programs.antigravity.mcpServers = servers;
}
