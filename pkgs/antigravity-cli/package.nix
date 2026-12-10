{
  fetchurl,
  lib,
  makeBinaryWrapper,
  stdenv,
  symlinkJoin,
  unstable,
}:
let
  # https://storage.googleapis.com/antigravity-public/antigravity-cli/latest names the version,
  # and <version>/manifest.json its build and each platform's sha512.
  version = "1.5.28";
  build = "5300824985960448";

  artifact =
    {
      x86_64-linux = {
        path = "linux-x64/cli_linux_x64.tar.gz";
        sha512 = "531de3d10db2123d5225be89beb713a805514901e60ccdf68076b0c45628072d9fe865a043b736bcb5c5a14438bfa2f379896c3e5adb05d669025c52c0fe6da1";
      };
      aarch64-linux = {
        path = "linux-arm/cli_linux_arm64.tar.gz";
        sha512 = "d002fa522ce8e2b13c894bfd4fd194bdea490b663d9f4e0a4c2969bde956664dea71f6edb469ec01a15f4990f299b2c874d79f03c740cfd71cc42959ed09019a";
      };
    }
    .${stdenv.hostPlatform.system};

  unwrapped = unstable.antigravity-cli.overrideAttrs {
    inherit version;
    src = fetchurl {
      url = "https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-${build}/${artifact.path}";
      inherit (artifact) sha512;
    };
  };
in
# A store binary can't replace itself, so agy's background updater only fails.
symlinkJoin {
  pname = "antigravity-cli";
  inherit version;
  paths = [ unwrapped ];
  nativeBuildInputs = [ makeBinaryWrapper ];
  postBuild = ''
    wrapProgram $out/bin/agy --set AGY_CLI_DISABLE_AUTO_UPDATE true
  '';
  meta = unwrapped.meta // {
    platforms = lib.platforms.linux;
  };
}
