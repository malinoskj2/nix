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
        version = "615.78.08";
        sha256_64bit = "sha256-Pj9t3cLudnoIGFMAr3vjyyhuznZpjS3eNSRZl4LQf/4=";
        sha256_aarch64 = "sha256-UHYBE1AYHoGgMfD9AS/jX+S+N8eCDWUft6qolK9Eejc=";
        openSha256 = "sha256-HBINiOjL0ZJLIAJeNIBYHBnwgUXtNwPPtnFpAI1YwF4=";
        settingsSha256 = "sha256-inDRpG02sdDgHmlqgu/DsgK8OFdOt1fZIYyXdhlGC/c=";
        persistencedSha256 = "sha256-RzeR6Ldct6MUxjnXRyThdh5Y3jjMehTVg85MtwuWNX4=";
      };
      nvidiaSettings = false;
      open = true;
      powerManagement.enable = true;
    };
  };

  gpuUndervolt = {
    enable = true;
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
