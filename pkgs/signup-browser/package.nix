{
  chrome ? google-chrome,
  google-chrome,
  lib,
  patchright-mcp,
  writeShellApplication,
  writeText,
}:
# The one browser used for account sign-ups and logins: real Google Chrome
# driven by Patchright instead of the headless Playwright Chromium.
#
# Sign-in state has to survive, so the profile is persistent. Two MCP clients
# (Claude and OpenCode, or two chats of one bot) cannot hold one profile at a
# time, because Chromium's own lock refuses the second, so access is serialized
# on a lock file. The browser closes with the client that owns it; the cookies
# stay on disk for the next one.
writeShellApplication {
  name = "signup-mcp";
  runtimeEnv.SIGNUP_BROWSER_CONFIG = writeText "signup-browser.json" (
    builtins.toJSON { browser.launchOptions.headless = false; }
  );
  text = ''
    umask 077
    profile="$HOME/.local/share/signup-browser/profile"
    if [[ -n ''${AGENT_SANDBOX_SIGNUP_BOT:-} ]]; then
      profile="$HOME/projects/.signup-profiles/$AGENT_SANDBOX_SIGNUP_BOT"
    fi
    mkdir -p "$profile"
    args=(
      --config "$SIGNUP_BROWSER_CONFIG"
      --executable-path ${lib.getExe chrome}
      --user-data-dir "$profile"
      --output-dir "$HOME/.cache/signup-browser"
    )
    if [[ -n ''${HTTPS_PROXY:-} ]]; then
      args+=(--proxy-server "$HTTPS_PROXY" --proxy-bypass "''${NO_PROXY:-}")
    fi
    exec 9> "$profile/.lock"
    if ! flock --wait "''${SIGNUP_LOCK_WAIT:-90}" 9; then
      echo "signup: the sign-up browser is busy in another chat; retry in a moment" >&2
      exit 1
    fi
    exec ${lib.getExe patchright-mcp} "''${args[@]}" "$@"
  '';
  meta = {
    description = "Headed Google Chrome and Patchright MCP for account sign-ups";
    platforms = lib.platforms.linux;
  };
}
