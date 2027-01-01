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
  version = "1.6.3";
  build = "6235377506320384";

  artifact =
    {
      x86_64-linux = {
        path = "linux-x64/cli_linux_x64.tar.gz";
        sha512 = "8c7b8a46dd81cb66d1beae07705694959ca64646193e2fe55669fd754d761f93877745b91fe68ba2274d6bf4d2af12ad9d02ebf3771bdf75b7c610a3f20126e7";
      };
      aarch64-linux = {
        path = "linux-arm/cli_linux_arm64.tar.gz";
        sha512 = "7e5f3e918a84dd8fcc8ee1b9fc9014f90ffc858ebccb6034a3f1ade6be83e8f2d3af2a3139c7838c2c318b6aca9b1c0bbbcc9720f0fa8e268965e063c5fa59bf";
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
