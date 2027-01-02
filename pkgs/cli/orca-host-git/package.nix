{
  blood-kit,
  bubblewrap,
  coreutils,
  findutils,
  lib,
  runtimeShell,
  socat,
  unstable,
  util-linux,
  writeScript,
  writeShellApplication,
}:
let
  git = lib.getExe unstable.git;
  hook = writeShellApplication {
    name = "pre-push";
    text = builtins.readFile ./pre-push.sh;
  };
  refGuard = writeShellApplication {
    name = "orca-host-git-ref-guard";
    runtimeInputs = [ coreutils ];
    text = builtins.readFile ./ref-guard.sh;
  };
  ssh = writeShellApplication {
    name = "orca-host-git-ssh";
    runtimeInputs = [
      coreutils
      socat
    ];
    text = builtins.readFile ./ssh.sh;
  };
  # These run where PATH is the caller's, and hand it on, so they name their own programs.
  script =
    name: source: programs:
    writeScript name ''
      #!${runtimeShell}
      ${lib.replaceStrings (map (program: "@${program}@") (
        lib.attrNames programs
      )) (lib.attrValues programs) (builtins.readFile source)}
    '';
  tool = blood-kit.buildTool {
    pname = "orca-host-git";
    directory = ./.;
    description = "Git for Orca on the host, which keeps repositories' own programs in a jail";
    passesArguments = true;
  };
in
# Repository hooks are switched off per event, which Git 2.56 added, and the jail binds by
# descriptor, which bubblewrap 0.9 added.
assert lib.versionAtLeast unstable.git.version "2.56";
assert lib.versionAtLeast bubblewrap.version "0.9";
tool.overrideAttrs {
  postUnpack = ''
    substituteInPlace src/tools.blood ${
      lib.concatStringsSep " " (
        lib.mapAttrsToList (name: path: "--replace-fail @${name}@ ${path}") {
          inherit git;
          bwrap = lib.getExe bubblewrap;
          mounts = script "orca-host-git-mounts" ./mounts.sh {
            mount = "${lib.getBin util-linux}/bin/mount";
          };
          prepush = "${hook}/bin";
          refguard = lib.getExe refGuard;
          seed = script "orca-host-git-seed" ./seed.sh {
            coreutils = "${coreutils}/bin";
            xargs = "${findutils}/bin/xargs";
          };
          setpriv = "${lib.getBin util-linux}/bin/setpriv";
          socat = lib.getExe socat;
          ssh = lib.getExe ssh;
          unshare = "${lib.getBin util-linux}/bin/unshare";
        }
      )
    }
  '';
}
