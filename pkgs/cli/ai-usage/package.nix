{
  bash,
  coreutils,
  curl,
  jq,
  runCommand,
  writeShellApplication,
}:

let
  script = ./ai-usage.sh;
in
writeShellApplication {
  name = "ai-usage";
  runtimeInputs = [
    coreutils
    curl
    jq
  ];
  text = builtins.readFile script;
  passthru.tests.responses =
    runCommand "ai-usage-responses"
      {
        nativeBuildInputs = [
          bash
          jq
        ];
      }
      ''
        bash ${./test.sh} ${script}
        touch $out
      '';
  meta.description = "Show remaining Claude Code and Codex usage limits";
}
