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
  removeAttrs args [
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
    cargoBuildFlags = lib.concatMap (p: [
      "-p"
      p
    ]) packages;

    # Upstream's suites write fixtures beside the sources and some drive Blender; the smoke tests in
    # the sandbox cover the installed binaries instead.
    doCheck = false;

    meta = {
      inherit description license mainProgram;
      homepage = "https://github.com/wrong-nebula/${pname}";
      platforms = lib.platforms.linux;
    };
  }
)
