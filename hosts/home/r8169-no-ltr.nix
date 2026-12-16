{
  lib,
  stdenv,
  kernel,
  kernelModuleMakeFlags,
}:
let
  kernelBuildDir = "${kernel.dev}/lib/modules/${kernel.modDirVersion}/build";
  patch = ./revert-r8169-ltr-9ab94a32af7.patch;
in
stdenv.mkDerivation {
  pname = "r8169-no-ltr";
  inherit (kernel) version src;

  hardeningDisable = [ "pic" ];

  nativeBuildInputs = kernel.moduleBuildDependencies;

  unpackPhase = ''
    runHook preUnpack

    mkdir -p src
    if [ -d "$src" ]; then
      mkdir -p src/drivers/net/ethernet
      cp -r "$src/drivers/net/ethernet/realtek" src/drivers/net/ethernet/realtek
      chmod -R u+w src/drivers/net/ethernet/realtek
    else
      tar --strip-components=1 --wildcards -xf "$src" -C src '*/drivers/net/ethernet/realtek/*'
    fi
    sourceRoot=src

    runHook postUnpack
  '';

  patches = [ patch ];
  patchFlags = [
    "-p1"
    "--fuzz=0"
  ];

  # Keep only the r8169 rules from the upstream directory Makefile so kbuild
  # compiles the exact same object list and CONFIG_R8169_* options as in-tree
  # without also building and overriding 8139cp, 8139too, or rtase.
  postPatch = ''
    grep -E '^(r8169-|obj-\$\(CONFIG_R8169\)|CFLAGS_r8169|ccflags-)' \
      drivers/net/ethernet/realtek/Makefile > drivers/net/ethernet/realtek/Kbuild
    grep -qxF 'obj-$(CONFIG_R8169) += r8169.o' drivers/net/ethernet/realtek/Kbuild
    grep -q '^r8169-y += ' drivers/net/ethernet/realtek/Kbuild
  '';

  preBuild = ''
    if ! grep -qxF 'CONFIG_R8169=m' "${kernelBuildDir}/.config"; then
      echo "expected CONFIG_R8169=m in ${kernelBuildDir}/.config" >&2
      exit 1
    fi
    makeFlagsArray+=("M=$PWD/drivers/net/ethernet/realtek")
  '';

  enableParallelBuilding = true;

  makeFlags = kernelModuleMakeFlags ++ [
    "-C"
    kernelBuildDir
    "INSTALL_MOD_PATH=${placeholder "out"}"
    "INSTALL_MOD_DIR=updates"
  ];

  buildTargets = [ "modules" ];
  installTargets = [ "modules_install" ];

  postInstall = ''
    if [ ! -f "$out/lib/modules/${kernel.modDirVersion}/updates/r8169.ko" ] \
      && [ ! -f "$out/lib/modules/${kernel.modDirVersion}/updates/r8169.ko.xz" ] \
      && [ ! -f "$out/lib/modules/${kernel.modDirVersion}/updates/r8169.ko.zst" ]; then
      echo "r8169 module missing from $out/lib/modules/${kernel.modDirVersion}/updates" >&2
      exit 1
    fi
  '';

  passthru = {
    inherit kernel patch;
  };

  meta = {
    description = "In-tree r8169 module rebuilt out-of-tree with LTR support (commit 9ab94a32af7) reverted";
    license = lib.licenses.gpl2Only;
    platforms = lib.platforms.linux;
  };
}
