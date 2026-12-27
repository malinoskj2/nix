{
  fetchFromGitHub,
  lib,
  rustPlatform,
}:
{
  pname,
  rev,
  hash,
  cargoHash,
  packages,
  license,
  description,
  mainProgram,
  ...
}@args:
rustPlatform.buildRustPackage (
  {
    cargoBuildFlags = lib.concatMap (p: [
      "-p"
      p
    ]) packages;
  }
  // removeAttrs args [
    "rev"
    "hash"
    "packages"
    "license"
    "description"
    "mainProgram"
  ]
  // {
    src = fetchFromGitHub {
      owner = "wrong-nebula";
      repo = pname;
      inherit rev hash;
    };

    inherit cargoHash;
    doCheck = false;

    meta = {
      inherit description license mainProgram;
      homepage = "https://github.com/wrong-nebula/${pname}";
      platforms = lib.platforms.linux;
    };
  }
)
