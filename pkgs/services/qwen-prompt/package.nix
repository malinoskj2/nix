{
  basalt,
  blood-kit,
  curl,
  lib,
  llama-cpp-cuda,
  local-models,
  makeBinaryWrapper,
  nodejs-slim_24,
  python3,
  runCommand,
  unstable,
  util-linux,
}:
let
  tool = blood-kit.buildTool {
    pname = "qwen-prompt";
    directory = ./.;
    description = "Send a prompt to local Qwen through OpenCode and print the answer";
  };
  # The program decides what to do by the name it's called with.
  wrapped =
    name: commands:
    runCommand name
      {
        nativeBuildInputs = [ makeBinaryWrapper ];
        meta.mainProgram = (lib.head commands).command;
      }
      (
        lib.concatMapStrings (
          {
            command,
            calledAs ? command,
            arguments ? "",
          }:
          ''
            makeWrapper ${lib.getExe tool} "$out/bin/${command}" --argv0 ${calledAs} ${arguments}
          ''
        ) commands
      );
  supervisor = wrapped "qwen-supervise" [ { command = "qwen-supervise"; } ];
  programs = lib.makeBinPath [
    supervisor
    basalt
    local-models
    unstable.llama-swap
    python3
    unstable.opencode
    llama-cpp-cuda
    curl
  ];
  models = lib.concatStringsSep " " [
    "--set QWEN4_LLAMA_SERVER ${lib.getExe' llama-cpp-cuda "llama-server"}"
    ''--set QWEN_BASALT_PACK_IDENTITY "$(<${basalt.packIdentity})"''
    "--set QWEN_UNCENSORED_BASALT_SERVER ${lib.getExe' basalt "basalt-server"}"
  ];
  launcher = command: {
    inherit command;
    arguments = "--prefix PATH : ${programs} ${models}";
  };
  fixtureLaunchers = wrapped "qwen-prompt-fixture-launchers" [
    { command = "qwen-prompt"; }
    { command = "qwen-opencode"; }
    { command = "qwen-supervise"; }
    {
      command = "opencode-local";
      calledAs = "opencode";
    }
  ];
in
(wrapped "qwen-prompt" [
  (launcher "qwen-prompt")
  (launcher "qwen-opencode")
]).overrideAttrs
  {
    passthru = {
      inherit fixtureLaunchers;
      opencode = wrapped "opencode" [
        {
          command = "opencode";
          arguments = "${models} --set QWEN_LOCAL_TOOLS ${programs} --set QWEN_LOCAL_OPENCODE ${lib.getExe unstable.opencode}";
        }
      ];
      tests = {
        inherit (tool.tests) unit;
        launchers =
          runCommand "qwen-prompt-launcher-tests"
            {
              nativeBuildInputs = [
                curl
                nodejs-slim_24
                unstable.llama-swap
              ];
            }
            ''
              cp ${
                lib.fileset.toSource {
                  root = ./.;
                  fileset = lib.fileset.fileFilter (file: file.hasExt "ts") ./.;
                }
              }/*.ts .
              export QWEN_TEST_BIN=${fixtureLaunchers}/bin
              export QWEN_TEST_OPENCODE=${lib.getExe unstable.opencode}
              export QWEN_TEST_SCRIPT=${lib.getExe' util-linux "script"}
              node --test *.test.ts
              touch "$out"
            '';
      };
    };
    meta = {
      description = "Local Qwen through OpenCode: one-shot prompts and an idle-unloading interactive session";
      platforms = [ "x86_64-linux" ];
      mainProgram = "qwen-prompt";
    };
  }
