{ pkgs, ... }:
let
  # The release's copy predates upstream's fix for Discord's current webpack layout.
  bridgeMod =
    pkgs.runCommand "bridge_mod.js"
      {
        src = pkgs.fetchurl {
          url = "https://raw.githubusercontent.com/OpenAsar/arrpc/3c4e1ce3c49926bfeb9febbaa04327b06b3a4c2c/examples/bridge_mod.js";
          hash = "sha256-xw8H4nnyQzl9WJB6ubPdGr8kjx1kA+G7ceb6jJ1eijI=";
        };
        nativeBuildInputs = [ pkgs.patch ];
      }
      ''
        cp $src bridge_mod.js
        # Discord's i18n messages are a Proxy that answers every property with a function, so the
        # duck-typed dispatcher search picks it and the activity goes nowhere.
        patch -p1 < ${./bridge-mod.patch}
        cp bridge_mod.js $out
      '';
  bridge =
    pkgs.runCommand "arrpc-firefox-bridge"
      {
        nativeBuildInputs = [ pkgs.jq ];
      }
      ''
        mkdir $out
        {
          printf 'const BRIDGE = '
          sed -e '/@bridgeMod@/{r ${bridgeMod}' -e 'd}' ${./bridge.js} | jq -Rs .
          printf ';\n\n'
          cat ${./ArrpcBridgeChild.sys.mjs}
        } > $out/ArrpcBridgeChild.sys.mjs
      '';
in
{
  services.arrpc = {
    enable = true;
    package = pkgs.arrpc.overrideAttrs (old: {
      postPatch = (old.postPatch or "") + ''
        substituteInPlace src/bridge.js \
          --replace-fail 'new WebSocketServer({ port })' 'new WebSocketServer({ port, host: "127.0.0.1" })'
      '';
    });
  };

  # The scan matches every process against Discord's whole game list every 5 seconds, which spikes
  # the CPU. arRPC only checks that the variable is non-empty, so "0" would turn it off too.
  systemd.user.services.arRPC.Service.Environment = [ "ARRPC_NO_PROCESS_SCANNING=1" ];

  # Discord in Firefox has no IPC socket of its own; arRPC stands in for it, and this AutoConfig
  # feeds arRPC's activity into the discord.com tab the way its bridge mod does from the console.
  # Release Firefox only loads signed extensions, so AutoConfig is the declarative route.
  programs.firefox = {
    localAutoConfig = [ (pkgs.replaceVars ./autoconfig.js { inherit bridge; }) ];
    # Local Network Access would otherwise prompt before the tab reaches arRPC on loopback.
    policies.LocalNetworkAccess.SkipDomains = [
      "discord.com"
      "*.discord.com"
    ];
  };
}
