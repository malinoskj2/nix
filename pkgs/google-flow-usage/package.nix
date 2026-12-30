{
  bash,
  coreutils,
  curl,
  jq,
  runCommand,
  writeShellApplication,
}:

let
  script = ./google-flow-usage.sh;
in
writeShellApplication {
  name = "google-flow-usage";
  runtimeInputs = [
    coreutils
    curl
    jq
  ];
  text = builtins.readFile script;
  passthru.tests.responses =
    runCommand "google-flow-usage-responses"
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
  meta.description = "Show Google Flow credit usage";
}
