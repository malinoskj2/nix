pkgs:
{
  packages,
  version,
  hash,
}:
let
  inherit (pkgs.lib) versions versionAtLeast;
in
if versionAtLeast packages.kernel.version version then
  packages
else
  assert versions.majorMinor packages.kernel.version == versions.majorMinor version;
  pkgs.linuxPackagesFor (
    packages.kernel.override {
      argsOverride = {
        inherit version;
        modDirVersion = version;
        src = pkgs.fetchurl {
          url = "mirror://kernel/linux/kernel/v${versions.major version}.x/linux-${version}.tar.xz";
          inherit hash;
        };
      };
    }
  )
