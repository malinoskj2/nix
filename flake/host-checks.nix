{
  lib,
  system,
  hosts,
  hostSystems,
  otherChecks,
}:
let
  systemOf =
    name:
    hostSystems.${name}
      or (throw "nixosConfigurations.${name} has no system in nixosHosts in flake.nix, so it gets no host check; add ${name} = \"<system>\"; to nixosHosts");
  hostChecks = lib.mapAttrs' (
    name: host:
    lib.nameValuePair "host-${name}" (
      assert lib.assertMsg (host.pkgs.stdenv.hostPlatform.system == system)
        "nixosHosts in flake.nix declares ${name} as ${system}, but it builds for ${host.pkgs.stdenv.hostPlatform.system}";
      host.config.system.build.toplevel
    )
  ) (lib.filterAttrs (name: _: systemOf name == system) hosts);
  collisions = lib.intersectLists (lib.attrNames hostChecks) (lib.attrNames otherChecks);
in
assert lib.assertMsg (collisions == [ ])
  "checks ${lib.concatStringsSep ", " collisions} would be both a host's check and another check, and one would hide the other; rename the host or the check";
hostChecks // otherChecks
