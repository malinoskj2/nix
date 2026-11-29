{
  lib,
  python3,
  runCommand,
  symlinkJoin,
  writeShellApplication,
}:
let
  server = writeShellApplication {
    name = "agent-mail-broker";
    text = ''exec ${lib.getExe python3} -I ${./broker.py} "$@"'';
  };

  client = writeShellApplication {
    name = "agent-mail";
    text = ''exec ${lib.getExe python3} -I ${./client.py} "$@"'';
  };
in
symlinkJoin {
  name = "agent-mail";
  paths = [
    server
    client
  ];
  passthru = {
    inherit client;
    tests.mail = runCommand "agent-mail-tests" { nativeBuildInputs = [ python3 ]; } ''
      cp ${./broker.py} broker.py
      cp ${./client.py} client.py
      cp ${./test_mail.py} test_mail.py
      HOME=$TMPDIR python -B test_mail.py -v
      touch "$out"
    '';
  };
  meta = {
    description = "Per-agent Fastmail JMAP broker and its client";
    platforms = lib.platforms.linux;
    mainProgram = "agent-mail";
  };
}
