# Temporary mitigation for glibc CVE-2026-136270 (and GHSA-vhrm-pp68-rpx3):
# applies NixOS/nixpkgs#599597 (26.11 backport: NixOS/nixpkgs#599671) to the
# NixOS security wrapper source so setuid/setcap wrappers strip OUTPUT_CHARSET
# (plus PYTHONPATH, BASH_ENV, PERL5LIB) before execve.
#
# Drop this module and its patch once nixos-26.11 carries NixOS/nixpkgs#599671.
{
  lib,
  modulesPath,
  pkgs,
  ...
}@args:
let
  upstreamWrapperC = modulesPath + "/security/wrappers/wrapper.c";
  upstreamWrapperCStore = "${builtins.path {
    path = upstreamWrapperC;
    name = "wrapper.c";
  }}";
  patchedWrappers = pkgs.applyPatches {
    name = "security-wrappers-cve-2026-136270";
    src = builtins.path {
      path = modulesPath + "/security/wrappers";
      name = "security-wrappers-src";
    };
    patches = [ ./security-wrappers-cve-2026-136270.patch ];
  };
  wrappedPkgs = pkgs // {
    pkgsStatic = pkgs.pkgsStatic // {
      callPackage =
        fn: callArgs:
        (pkgs.pkgsStatic.callPackage fn callArgs).overrideAttrs (old: {
          installPhase =
            let
              replaced =
                builtins.replaceStrings [ upstreamWrapperCStore ] [ "${patchedWrappers}/wrapper.c" ]
                  old.installPhase;
            in
            assert lib.assertMsg (!(lib.hasInfix "OUTPUT_CHARSET" (builtins.readFile upstreamWrapperC)))
              "nixpkgs security/wrappers/wrapper.c already denies OUTPUT_CHARSET; drop hosts/common/security-wrappers.nix (NixOS/nixpkgs#599671)";
            assert lib.assertMsg (replaced != old.installPhase)
              "nixpkgs security/wrappers/wrapper.nix changed how wrapper.c is compiled; review hosts/common/security-wrappers.nix";
            replaced;
        });
    };
  };
  upstream = import (modulesPath + "/security/wrappers/default.nix") (
    args // { pkgs = wrappedPkgs; }
  );
in
{
  disabledModules = [ "security/wrappers/default.nix" ];
  inherit (upstream) imports options config;
}
