{ config, osConfig, ... }:
let
  scratchMount = "/mnt/scratch";
  scratchFs = osConfig.fileSystems.${scratchMount};
in
{
  imports = [ ../../features/local-models.nix ];

  services.local-models = {
    stores = {
      scratch = "${scratchMount}/models";
      install = "${config.xdg.dataHome}/model-stores/install";
      media = "/mnt/media-models";
    };
    defaultStore = "media";
    mountedStores = [ "media" ];
    storeMounts.media = {
      types = [
        "nfs"
        "nfs4"
      ];
      source = osConfig.fileSystems."/mnt/media-models".device;
    };
    # The media host's drive also takes its media downloads.
    storeReserves.media = 1024;
    cacheTiers = {
      scratch = {
        store = "scratch";
        mount = scratchMount;
        mountSpec = {
          types = [ scratchFs.fsType ];
          source = scratchFs.device;
        };
        maxBytes = 1200000000000;
        modelBelowBytes = 200000000000;
        freeBytes = 10000000000;
      };
      install = {
        store = "install";
        mount = "/";
        maxBytes = 200000000000;
        modelBelowBytes = 50000000000;
        freeBytes = 10000000000;
      };
    };
    evictIdleDays = 30;
  };
}
