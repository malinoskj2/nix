{ inputs, ... }:
{
  home-manager = {
    backupFileExtension = "hm-bak";
    extraSpecialArgs = { inherit inputs; };
    sharedModules = [
      inputs.catppuccin.homeModules.catppuccin
      {
        # Only the ports a module enables are themed.
        catppuccin = {
          enable = true;
          autoEnable = false;
        };
      }
    ];
    useGlobalPkgs = true;
    useUserPackages = true;
  };
}
