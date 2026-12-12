{ flake, system }:
let
  inherit (builtins)
    attrNames
    concatMap
    elem
    filter
    isAttrs
    isFunction
    match
    ;
  inherit (builtins.getFlake flake) outputs;
  perSystem = [
    "apps"
    "checks"
    "devShells"
    "formatter"
    "legacyPackages"
    "packages"
  ];
  known = perSystem ++ [
    "nixosConfigurations"
    "nixosModules"
    "overlays"
  ];
  namesOf = output: attrNames (outputs.${output} or { });
  validSystem = name: match "[a-z0-9_]+-[a-z0-9_]+(-[a-z0-9_]+)?" name != null;
  validName = name: match "[A-Za-z0-9_][A-Za-z0-9_+-]*" name != null;
  onSystem = output: attrNames (outputs.${output}.${system} or { });
  targets = {
    apps = onSystem "apps";
    checks = onSystem "checks";
    devShells = onSystem "devShells";
    packages = onSystem "packages";
    hosts = namesOf "nixosConfigurations";
  };
  problems =
    map (name: "unknown flake output ${name}, which nix-land cannot check") (
      filter (name: !elem name known) (attrNames outputs)
    )
    ++ concatMap (
      output:
      map (name: "${output} has an invalid system name ${name}") (
        filter (name: !validSystem name) (namesOf output)
      )
    ) perSystem
    ++ map (name: "overlays.${name} is not a function") (
      filter (name: !isFunction outputs.overlays.${name}) (namesOf "overlays")
    )
    ++ map (name: "nixosModules.${name} is neither a function nor an attribute set") (
      filter (
        name:
        let
          module = outputs.nixosModules.${name};
        in
        !(isFunction module || isAttrs module)
      ) (namesOf "nixosModules")
    )
    ++ concatMap (
      kind:
      map (name: "${kind} has a name nix-land cannot address: ${name}") (
        filter (name: !validName name) targets.${kind}
      )
    ) (attrNames targets);
in
targets
// {
  inherit problems;
  formatter = outputs ? formatter && outputs.formatter ? ${system};
}
