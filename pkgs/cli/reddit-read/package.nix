{
  firecrawl-local,
  lib,
  nodejs_24,
  runCommand,
  util-linux,
  writeShellApplication,
}:
let
  sources =
    files:
    lib.fileset.toSource {
      root = ../.;
      fileset = lib.fileset.unions files;
    };
  appFiles = [
    ../reddit-answers/pace.ts
    ../reddit-answers/redact.ts
    ../reddit-answers/render.ts
    ../reddit-answers/session.ts
    ../reddit-answers/stream.ts
    ./cli.ts
    ./errors.ts
    ./firecrawl.ts
    ./html.ts
    ./parse.ts
    ./reader.ts
  ];
  app = sources appFiles;
  setpriv = lib.getExe' util-linux "setpriv";
  package = writeShellApplication {
    name = "reddit-read";
    text = ''
      no_proxy="127.0.0.1,''${no_proxy:-''${NO_PROXY:-}}"
      NO_PROXY="$no_proxy"
      export no_proxy NO_PROXY
      export NODE_USE_ENV_PROXY=1
      export REDDIT_READ_FIRECRAWL=${lib.getExe firecrawl-local}
      export REDDIT_READ_SETPRIV=${setpriv}
      exec ${lib.getExe nodejs_24} ${app}/reddit-read/cli.ts "$@"
    '';
    meta = {
      description = "Read subreddit listings and Reddit posts with comments, signed out";
      platforms = lib.platforms.linux;
    };
  };
  tests = runCommand "reddit-read-test" { } ''
    export HOME="$TMPDIR"
    export REDDIT_READ_SETPRIV=${setpriv}
    cd ${
      sources (
        appFiles
        ++ [
          ./cli.test.ts
          ./firecrawl.fixture.ts
          ./firecrawl.test.ts
          ./pages.fixture.ts
          ./parse.test.ts
        ]
      )
    }/reddit-read
    ${lib.getExe nodejs_24} --test cli.test.ts firecrawl.test.ts parse.test.ts
    touch "$out"
  '';
in
package.overrideAttrs (old: {
  passthru = (old.passthru or { }) // {
    tests.read = tests;
  };
})
