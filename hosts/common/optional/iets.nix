{ inputs, pkgs, ... }:
{
  imports = [ inputs.iets.nixosModules.default ];

  iets.classic = {
    enable = true;
    nix = pkgs.nixVersions.nix_2_36;
  };
}
