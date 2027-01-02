{
  blood-kit,
  broker-client,
  git,
  nodejs-slim,
  runCommand,
  util-linux,
}:
blood-kit.buildTool {
  pname = "dev-bin";
  directory = ./.;
  description = "Install agent-built binaries into DEV_BIN as dev-<name>, one copy each, with provenance";
  libraries = [ broker-client ];
  tests = tool: {
    install =
      runCommand "dev-bin-install-tests"
        {
          nativeBuildInputs = [
            git
            nodejs-slim
            util-linux
          ];
          DEV_BIN_TOOL = "${tool}/bin/dev-bin";
        }
        ''
          HOME=$TMPDIR node --test ${./test.mjs}
          touch "$out"
        '';
  };
}
