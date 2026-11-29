{
  chromium,
  glibc,
  lib,
  nodejs_24,
  openssl,
  playwright-driver,
  runCommand,
  writeShellApplication,
}:
let
  app = runCommand "tiktok-search-app" { } ''
    mkdir -p "$out/node_modules"
    cp ${./arguments.ts} "$out/arguments.ts"
    cp ${./browser.ts} "$out/browser.ts"
    cp ${./diagnostics.ts} "$out/diagnostics.ts"
    cp ${./records.ts} "$out/records.ts"
    cp ${./search.ts} "$out/search.ts"
    ln -s ${playwright-driver} "$out/node_modules/playwright-core"
  '';
  package = writeShellApplication {
    name = "tiktok-search";
    runtimeInputs = [
      chromium
      glibc.getent
    ];
    text = ''
      exec ${lib.getExe nodejs_24} ${app}/search.ts "$@"
    '';
    meta.description = "Bounded browser-based TikTok video discovery with date and engagement filters";
  };
  test =
    name: file: inputs:
    runCommand "tiktok-search-${name}-test" { nativeBuildInputs = inputs; } ''
      export HOME="$TMPDIR"
      cp -R ${app}/. .
      cp ${file} ${name}.test.ts
      ${lib.getExe nodejs_24} --test ${name}.test.ts
      touch "$out"
    '';
in
package.overrideAttrs (old: {
  passthru = (old.passthru or { }) // {
    tests.search = test "search" ./search.test.ts [ glibc.getent ];
    tests.browser = test "browser" ./browser.test.ts [
      chromium
      openssl
    ];
  };
})
