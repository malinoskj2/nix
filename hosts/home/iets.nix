{ inputs, pkgs, ... }:
{
  imports = [ inputs.iets.nixosModules.default ];

  iets.classic = {
    enable = true;
    nix = pkgs.nixVersions.nix_2_36;
  };

  # The daemon and switching run the real Nix behind the classic names: a switch gates on what the
  # daemon's own Nix evaluates, not on iets's divergences.
  systemd.services.host-switch.environment.IETS_NIX_FALLBACK = "always";
  systemd.services.nix-daemon.environment.IETS_NIX_FALLBACK = "always";
}
