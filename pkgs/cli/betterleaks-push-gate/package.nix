{
  bash,
  betterleaks,
  blood-kit,
  callPackage,
  coreutils,
  gh,
  gh-write-check,
  git,
  git-lfs,
  lib,
  symlinkJoin,
  writeShellApplication,
}:

let
  config = ./betterleaks.toml;

  wrap =
    {
      package,
      bin,
      script,
      replacements ? { },
    }:
    let
      vars = {
        ${bin} = "${package}/bin/${bin}";
      }
      // replacements;
      wrapper = writeShellApplication {
        name = bin;
        text = lib.replaceStrings (map (name: "@${name}@") (lib.attrNames vars)) (lib.attrValues vars) (
          builtins.readFile script
        );
      };
    in
    symlinkJoin {
      inherit (package) version;
      pname = "${package.pname}-push-gate";
      paths = [ package ];
      postBuild = ''
        rm "$out/bin/${bin}"
        ln -s ${lib.getExe wrapper} "$out/bin/${bin}"
      '';
      passthru.unwrapped = package;
      meta = package.meta // {
        mainProgram = bin;
      };
    };

  gateWith =
    lfs:
    (blood-kit.buildTool {
      pname = "betterleaks-pre-push";
      directory = ./.;
      description = "Git pre-push hook that refuses commits Betterleaks flags as secrets";
      runtimeInputs = [
        bash
        betterleaks
        coreutils
        git
      ]
      ++ lfs;
    }).overrideAttrs
      {
        postPatch = "substituteInPlace src/scan.blood --replace-fail @config@ ${config}";
      };
  gate = gateWith [ git-lfs ];
in
gate.overrideAttrs (old: {
  passthru = old.passthru // {
    inherit betterleaks config;
    tests = old.passthru.tests // {
      allowlist = callPackage ./tests.nix {
        inherit gate;
        gateNoLfs = gateWith [ ];
      };
    };
    git = wrap {
      package = git;
      bin = "git";
      script = ./git.sh;
    };
    gh = wrap {
      package = gh;
      bin = "gh";
      script = ./gh.sh;
      replacements.check = lib.getExe gh-write-check;
    };
  };
})
