{
  imports = [ ../common/optional/openssh-hardening.nix ];

  services.openssh = {
    ports = [ 2222 ];
    openFirewall = false;
    settings.AllowUsers = [ "jesse" ];
  };

  # Media's Social Hub container calls gflow here over SSH; the key stays off the other hosts.
  users.users.jesse.openssh.authorizedKeys.keys = [
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBPWWBxdn8zKLsGHhHV7iyOQBZKfDzn0cg537/4H5my2 social-hub-gflow"
  ];
}
