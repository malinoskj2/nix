{ pkgs }:
let
  mediaShare = import ./media-share.nix { inherit (pkgs) lib; };
  image = pkgs.dockerTools.buildImage {
    name = "firewall-probe";
    tag = "test";
    copyToRoot = pkgs.busybox;
    config.Cmd = [
      "/bin/httpd"
      "-f"
      "-p"
      "8080"
      "-h"
      "/"
    ];
  };
in
{
  name = "home-firewall";
  requiredFeatures.kvm = false;

  nodes = {
    home = {
      imports = [
        ./firewall.nix
        mediaShare
        ../common/optional/docker.nix
      ];
      environment.systemPackages = [ pkgs.socat ];
      virtualisation.fileSystems = mediaShare.fileSystems;
    };
    peer = {
      environment.systemPackages = [ pkgs.curl ];
      services.nfs.server = {
        enable = true;
        exports = "/mnt/media3 192.168.1.1(ro,insecure,no_subtree_check)";
      };
      systemd.tmpfiles.rules = [
        "d /mnt/media3 0755 root root"
        "f /mnt/media3/probe 0644 root root - nfs-ok"
      ];
      networking.firewall.allowedTCPPorts = [ 2049 ];
    };
  };

  testScript = ''
    def configure_addresses(machine, lan, outside, v6):
        machine.succeed(f"ip addr replace 192.168.1.{lan}/24 dev eth1")
        machine.succeed(f"ip addr replace 192.0.2.{outside}/24 dev eth1")
        machine.succeed(f"ip -6 addr replace 2001:db8::{v6}/64 dev eth1 nodad")
        machine.succeed(f"ip -6 addr replace fe80::{v6}/64 dev eth1 nodad")

    def get(source, endpoint):
        return f"curl -gfsS --noproxy '*' --interface {source} --max-time 3 http://{endpoint}"

    start_all()
    home.wait_for_unit("nftables.service")
    home.wait_for_unit("docker.service")
    peer.wait_for_unit("nfs-server.service")
    configure_addresses(home, 1, 1, 1)
    configure_addresses(peer, 200, 2, 2)

    with subtest("NFSv4.2 automount works without client-side rpcbind"):
        home.wait_for_unit("mnt-media3.automount")
        assert peer.succeed("cat /mnt/media3/probe").strip() == "nfs-ok"
        assert home.succeed("cat /mnt/media3/probe").strip() == "nfs-ok"
        home.fail("systemctl is-active rpcbind.socket rpcbind.service")

    with subtest("default-deny input allows gallery and brokered preview clients on the LAN"):
        home.succeed(r"printf 'HTTP/1.0 200 OK\r\n\r\ninput-ok' > /tmp/http")
        home.succeed(
            "systemd-run --unit gallery-probe socat -U TCP6-LISTEN:8070,ipv6only=0,reuseaddr,fork OPEN:/tmp/http,rdonly"
        )
        home.succeed(
            "systemd-run --unit preview-probe socat -U TCP4-LISTEN:19120,reuseaddr,fork OPEN:/tmp/http,rdonly"
        )
        peer.wait_until_succeeds(get("192.168.1.200", "192.168.1.1:8070"), timeout=60)
        assert peer.succeed(get("192.168.1.200", "192.168.1.1:19120")) == "input-ok"
        assert peer.succeed(get("eth1", "[fe80::1%25eth1]:8070")) == "input-ok"
        peer.fail(get("192.0.2.2", "192.0.2.1:8070"))
        peer.fail(get("2001:db8::2", "[2001:db8::1]:8070"))

    with subtest("Docker forwards LAN previews, while other publishes and sources are blocked"):
        home.succeed("docker load -i ${image}")
        home.succeed(
            "docker run -d --name probe -p 18080:8080 -p 28080:8080 firewall-probe:test"
        )
        preview = "192.168.1.1:18080/etc/hostname"
        peer.wait_until_succeeds(get("192.168.1.200", preview), timeout=60)
        peer.fail(get("192.0.2.2", preview))
        peer.fail(get("2001:db8::2", "[2001:db8::1]:18080/etc/hostname"))
        peer.fail(get("192.168.1.200", "192.168.1.1:28080/etc/hostname"))
        home.succeed("systemctl reload nftables.service")
        peer.succeed(get("192.168.1.200", preview))
  '';
}
