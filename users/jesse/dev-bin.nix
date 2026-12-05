{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.devBin;
  shadowPath = lib.concatMapStringsSep ":" (lib.replaceStrings
    [ "$HOME" ]
    [ config.home.homeDirectory ]
  ) config.home.sessionPath;
in
{
  options.devBin.dir = lib.mkOption {
    # No ':' (a PATH separator) and no '..' segment.
    type = lib.types.strMatching "/([^:/]+/)*[^:/]+";
    default = "${config.home.homeDirectory}/.local/dev-bin";
    defaultText = lib.literalExpression ''"''${config.home.homeDirectory}/.local/dev-bin"'';
    description = ''
      Where `dev-bin install` puts the binaries agents build, exported as DEV_BIN and appended to
      PATH. Sandboxes mount it read-only. Keep it on the install disk, not scratch or NFS.
    '';
  };

  config = {
    assertions = [
      {
        assertion =
          !lib.any (prefix: lib.hasPrefix prefix cfg.dir) [
            "/mnt/"
            "/tmp/"
            "/run/"
            "/nix/"
          ];
        message = "devBin.dir must be on the install disk, not ${cfg.dir}";
      }
      {
        assertion = !lib.elem ".." (lib.splitString "/" cfg.dir);
        message = "devBin.dir must not contain '..'";
      }
    ];

    home.packages = [ pkgs.dev-bin ];
    # dev-bin refuses names that sessionPath's directories already provide.
    home.sessionVariables = {
      DEV_BIN = cfg.dir;
      DEV_BIN_SHADOW_PATH = shadowPath;
    };
    # Sandbox launchers started by systemd read them from the user manager.
    systemd.user.sessionVariables = {
      DEV_BIN = cfg.dir;
      DEV_BIN_SHADOW_PATH = shadowPath;
    };
    # Last, after the Nix and Home Manager profiles, so a packaged command always wins.
    home.sessionVariablesExtra = ''
      export PATH="''${PATH:+$PATH:}$DEV_BIN"
    '';
    home.activation.devBin = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      run mkdir -p -m 0755 ${lib.escapeShellArg cfg.dir}
      run chmod 0755 ${lib.escapeShellArg cfg.dir}
    '';
  };
}
