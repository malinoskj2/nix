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

  # Claude Code and Codex defer MCP tool definitions behind tool search, so they get REA's full
  # catalog of about 290 tools and 460 KB.
  reaFull = reaServer "full";
  # OpenCode sends every definition with each request; hot-cold advertises five tools and loads
  # the rest through discover_tools.
  reaHotCold = reaServer "hot-cold";
in
{
  antigravity.zword.command = zwordServer;

  claude = {
    rea.command = reaFull;
    ghidra.command = ghidra;
    radare2.command = radare2;
    zword.command = zwordServer;
  };

  # REA asks for its 330-second cold Ghidra start plus 120 seconds of headroom per call.
  codex = {
    rea = {
      command = reaFull;
      startup_timeout_sec = 30;
      tool_timeout_sec = 450;
      env_vars = [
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
      startup_timeout_sec = 30;
      tool_timeout_sec = 300;
    };
    radare2.command = radare2;
    zword.command = zwordServer;
  };

  opencode = {
    rea = {
      type = "local";
      command = [ reaHotCold ];
      timeout = {
        startup = 30000;
        execution = 450000;
      };
    };
    ghidra = {
      type = "local";
      command = [ ghidra ];
      timeout = {
        startup = 30000;
        execution = 300000;
      };
    };
    radare2 = {
      type = "local";
      command = [ radare2 ];
    };
    zword = {
      type = "local";
      command = [ zwordServer ];
    };
  };
}
