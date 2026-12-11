{ config, ... }:
{
  hardware = {
    nvidia-container-toolkit.enable = true;
    nvidia = {
      package = config.boot.kernelPackages.nvidiaPackages.mkDriver {
        version = "595.112.13";
        sha256_64bit = "sha256-eGve3LL+5T3KxifNve6aJfysUMesfGYLI5gzTCXMgz8=";
        sha256_aarch64 = "sha256-ToOLF5bbDkUxhbvxfw0qcztHU/72JKbNHnW2c4fWvjM=";
        openSha256 = "sha256-9n9MVztvpVGfCaJ5trPabAHq0ytU/lWpvaXULnauuW8=";
        settingsSha256 = "sha256-+z13OsbYs54GF9jkNizfwGoFmiymwlqRbv9mEKfXfcQ=";
        persistencedSha256 = "sha256-wTd0ScXLkbAX9AkL32+xJX2JHysDCJvL1WcyFJThVpo=";
      };
      nvidiaPersistenced = true;

      # The proprietary kernel modules give the widest NVENC compatibility.
      open = false;
    };
  };

  # The nvidia module keys off this even without an X server.
  services.xserver.videoDrivers = [ "nvidia" ];
}
