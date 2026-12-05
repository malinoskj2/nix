{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.devBin;
in
{
  options.devBin.dir = lib.mkOption {
    type = lib.types.strMatching "/.*[^/]";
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
    ];

    home.packages = [ pkgs.dev-bin ];
    home.sessionVariables.DEV_BIN = cfg.dir;
    # Sandbox launchers started by systemd read it from the user manager.
    systemd.user.sessionVariables.DEV_BIN = cfg.dir;
    # Last, after the Nix and Home Manager profiles, so a packaged command always wins.
    home.sessionVariablesExtra = ''
      export PATH="''${PATH:+$PATH:}$DEV_BIN"
    '';
    home.activation.devBin = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      run mkdir -p ${lib.escapeShellArg cfg.dir}
    '';
  };
}
