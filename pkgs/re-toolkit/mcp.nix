{
  coreutils,
  lib,
  mcp-lazy,
  pyghidra-mcp,
  r2mcp,
  rea,
  writeShellApplication,
  zword,
  # Codex starts MCP servers with a filtered environment, so variables the agent sandbox's image
  # sets for REA, such as REA_BROWSER_NO_SANDBOX, are passed on by name.
  codexEnvVars ? [ ],
}:
let
  # Every agent session starts these servers. Behind mcp-lazy, REA's 210 MB Node process and
  # pyghidra-mcp's 440 MB JVM start only when a session first calls one of their tools.
  reaServer =
    profile:
    lib.getExe (
      mcp-lazy.wrap {
        name = "rea-mcp";
        command = lib.getExe rea;
        args = [ "mcp" ];
        env.REA_MCP_TOOL_CATALOG_PROFILE = profile;
      }
    );
  ghidra = lib.getExe (
    mcp-lazy.wrap {
      name = "ghidra-mcp";
      command = lib.getExe pyghidra-mcp;
    }
  );
  radare2 = lib.getExe (
    mcp-lazy.wrap {
      name = "radare2-mcp";
      command = lib.getExe r2mcp;
    }
  );
  zwordCommand = writeShellApplication {
    name = "zword-server";
    runtimeInputs = [ coreutils ];
    text = ''
      umask 077
      mkdir -p -- "$HOME/zword/samples"
      exec ${lib.getExe' zword "zword-mcp"} \
        --store "$HOME/zword/store" --import-root "$HOME/zword/samples" --tools compact \
        --idle-shutdown-secs 15
    '';
  };
  # The server can make its /proc entries unreadable. Avoid starting it in every idle chat.
  lazyZword = mcp-lazy.wrap {
    name = "zword-mcp";
    command = lib.getExe zwordCommand;
  };
  zwordServer = lib.getExe (writeShellApplication {
    name = "zword-mcp";
    text = ''
      cd /
      exec ${lib.getExe lazyZword}
    '';
  });

  # Antigravity has no tool search, so it gets only the one compact server.
  programs = [
    "claude"
    "codex"
    "opencode"
  ];
in
{
  mcpServers = {
    rea = {
      # Claude Code and Codex defer MCP tool definitions behind tool search, so they get REA's full
      # catalog of about 290 tools and 460 KB.
      command = reaServer "full";
      # OpenCode sends every definition with each request; hot-cold advertises five tools and loads
      # the rest through discover_tools.
      overrides.opencode.command = [ (reaServer "hot-cold") ];
      inherit programs;
      startupTimeout = 30;
      # REA asks for its 330-second cold Ghidra start plus 120 seconds of headroom per call.
      toolTimeout = 450;
      envVars = [
        "HTTP_PROXY"
        "HTTPS_PROXY"
        "ALL_PROXY"
        "NO_PROXY"
        "SSL_CERT_FILE"
        "NIX_SSL_CERT_FILE"
        "NODE_EXTRA_CA_CERTS"
      ]
      ++ codexEnvVars;
    };
    ghidra = {
      command = ghidra;
      inherit programs;
      startupTimeout = 30;
      toolTimeout = 300;
    };
    radare2 = {
      command = radare2;
      inherit programs;
    };
    zword.command = zwordServer;
  };
}
