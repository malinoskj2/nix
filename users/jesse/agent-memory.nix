{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.agent-memory;
in
{
  options.services.agent-memory = {
    close = lib.mkEnableOption "closing an agents' job when the PC's memory runs out. Without it the service only records which job it would close";
    jobs = lib.mkOption {
      type = lib.types.ints.between 1 64;
      # Sixteen jobs of the usual 5.6 GB fill the agents' 88 GB, so from there on memory is the limit.
      default = 16;
      description = "After memory ran out, fewer heavy jobs may run until memory has been free for a while. From this number on, the number stops counting again.";
    };
    automation = lib.mkOption {
      type = lib.types.str;
      default = "";
      description = "The Orca automation to start after a job was closed and when there is room again.";
    };
  };

  config = {
    home.packages = [ pkgs.agent-memory ];

    systemd.user.services.agent-memory = {
      Unit.Description = "Watch the PC's memory for the agents' jobs";
      Service = {
        ExecStart = lib.escapeShellArgs (
          [
            (lib.getExe pkgs.agent-memory)
            "watch"
            "--jobs=${toString cfg.jobs}"
          ]
          ++ lib.optional cfg.close "--close"
          ++ lib.optional (cfg.automation != "") "--automation=${cfg.automation}"
        );
        Environment = [ "ORCA_CLI_COMMAND=${config.home.profileDirectory}/bin/orca-ide" ];
        Restart = "always";
        RestartSec = 5;
        RuntimeDirectory = "agent-memory";
        RuntimeDirectoryMode = "0700";
        # Sandboxes bind-mount this folder, and a new one would not reach those already running.
        RuntimeDirectoryPreserve = true;
        # Anything that implies a user namespace, such as ProtectSystem, would hide the sandboxes'
        # environments and folders and make signals fail.
        NoNewPrivileges = true;
        MemoryMax = "512M";
      };
      Install.WantedBy = [ "default.target" ];
    };
  };
}
