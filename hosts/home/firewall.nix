{ config, lib, ... }:
let
  lan = (import ../common/lan.nix).subnet;
  linkLocal = "fe80::/10";
  # Both sandbox launchers allocate fallback ports from 18080. Stable slots
  # occupy 19000–20999 by default.
  previews = "18080-20999";
  ssh = lib.concatMapStrings (port: ", ${toString port}") config.services.openssh.ports;
  lanTcp = "6768, 8070, 8071${ssh}";
in
{
  services.openssh.openFirewall = false;

  networking.firewall = {
    enable = true;
    extraInputRules = ''
      ip saddr ${lan} ip daddr ${lan} tcp dport { ${lanTcp}, ${previews}, 27036, 27037, 27040 } accept
      ip6 saddr ${linkLocal} ip6 daddr ${linkLocal} tcp dport { ${lanTcp} } accept

      # Steam Remote Play and game transfers use IPv4 discovery broadcasts.
      ip saddr ${lan} ip daddr { ${lan}, 255.255.255.255 } udp dport { 10400, 10401, 27031-27036 } accept

      # Avahi needs link-local multicast for printer discovery.
      ip saddr ${lan} ip daddr { ${lan}, 224.0.0.251 } udp dport 5353 accept
      ip6 saddr ${linkLocal} ip6 daddr { ${linkLocal}, ff02::fb } udp dport 5353 accept
    '';
  };

  networking.nftables = {
    enable = true;
    # Docker and the sandbox broker own separate tables.
    flushRuleset = false;
    tables.home-forward = {
      family = "inet";
      content = ''
        chain forward {
          type filter hook forward priority filter - 5; policy drop;

          ct state invalid drop
          # Check the published host port after DNAT. Docker still applies its
          # own filter in a later hook, including bridge isolation.
          ct direction original ct status dnat ip saddr ${lan} ct original ip daddr ${lan} tcp dport 8080-8084 ct original proto-dst ${previews} accept
          ct direction original ct status dnat counter drop
          ct state established,related accept
          iifname "docker0" accept
          iifname "br-*" accept
        }
      '';
    };
  };
}
