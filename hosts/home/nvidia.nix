{ config, pkgs, ... }:
{
  # Chromium decodes on the direct backend from 0.0.18, and 0.0.19 decodes AV1 frames smaller
  # than the sequence maximum, which a WebRTC stream sends after a resolution change. An overlay,
  # because the nvidia module installs the driver too.
  nixpkgs.overlays = [
    (_: prev: {
      nvidia-vaapi-driver = prev.nvidia-vaapi-driver.overrideAttrs {
        version = "0.0.19";
        src = prev.fetchFromGitHub {
          owner = "elFarto";
          repo = "nvidia-vaapi-driver";
          rev = "v0.0.19";
          hash = "sha256-UBrQMVqATt/T/gNuPcZN/Z6ftFHIV/WmlQ8Ug43TAo0=";
        };
      };
    })
  ];

  hardware = {
    graphics = {
      enable32Bit = true;
      extraPackages = [ pkgs.nvidia-vaapi-driver ];
    };
    nvidia-container-toolkit = {
      enable = true;
      # That hook mounts over /proc/driver/nvidia/params, and a mount on a
      # file stops Proton's pressure-vessel from mounting a fresh /proc in the
      # agent sandbox.
      disable-hooks = [
        "create-symlinks"
        "disable-device-node-modification"
      ];
    };
    nvidia = {
      package = config.boot.kernelPackages.nvidiaPackages.mkDriver {
        version = "620.85.02";
        sha256_64bit = "sha256-fk2KHmkMo9S5vVZQ0ZRQuGTvlw600Kizp038uEOV5TQ=";
        sha256_aarch64 = "sha256-h30YwEDEoCJG7wpY3zQ9xgajWTrbn8NCvEnm/Tb4vfI=";
        openSha256 = "sha256-pMAfJikevW482raBJdRBfqMwP9tJemA2znTVJRumPCo=";
        settingsSha256 = "sha256-FNI2CPrH4Bwde4lHH4jiR8veuZLkz9mzJqnYfRRkMws=";
        persistencedSha256 = "sha256-VpnStvOPKS7teaUY3enObBuDSaS4F1p71ZyXBV8T8as=";
      };
      nvidiaSettings = false;
      open = true;
      powerManagement.enable = true;
    };
  };

  gpuUndervolt = {
    # Retain the tuned profile for comparison while running at stock.
    enable = false;
    memoryOffset = 6000;
  };

  # The nvidia module keys off this even without an X server.
  services.xserver.videoDrivers = [ "nvidia" ];

  environment.sessionVariables = {
    CUDA_CACHE_MAXSIZE = "4294967296";
    GBM_BACKEND = "nvidia-drm";
    LIBVA_DRIVER_NAME = "nvidia";
    __GLX_VENDOR_LIBRARY_NAME = "nvidia";

    # Firefox's RDD sandbox blocks NVIDIA VA-API decoding.
    MOZ_DISABLE_RDD_SANDBOX = "1";

    # nvidia-vaapi-driver's EGL backend doesn't work with current drivers.
    NVD_BACKEND = "direct";
  };
}
