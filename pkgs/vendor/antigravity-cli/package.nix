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
  version = "1.6.8";
  build = "6591656015822848";

  artifact =
    {
      x86_64-linux = {
        path = "linux-x64/cli_linux_x64.tar.gz";
        sha512 = "b0d4534e2dd9046cf95463dd8322f2c9eaa52ac17e5cafa2999c190c722ad3c617d369fac4025ee8e962c848ea5c9cf081d8be41eb857a59e6e78abe63413e3f";
      };
      aarch64-linux = {
        path = "linux-arm/cli_linux_arm64.tar.gz";
        sha512 = "d0d5063c787ed885cbcc1dd86a33a6f9824e932bccc0d5f048f1306198e7c9efbe42fb1557f61fe36dfa3900436fb089e9343690f4191126eb5c472073bea4ec";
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
