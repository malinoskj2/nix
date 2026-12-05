{ inputs, pkgs }:
let
  probe = pkgs.dockerTools.buildImage {
    name = "egress-probe";
    tag = "latest";
    copyToRoot = pkgs.buildEnv {
      name = "egress-probe-root";
      paths = [
        pkgs.busybox
        pkgs.curl
        pkgs.socat
      ];
    };
  };

  failedRules = pkgs.writeText "agent-sandbox-failed.nft" ''
    destroy table inet agent_sandbox
    create table inet agent_sandbox
    create table inet agent_sandbox
  '';

  launchProbe = pkgs.writeShellScript "launch-egress-probe" ''
    set -eu
    source ${../../../pkgs/agent-sandbox/egress.sh}
    runtime=$(mktemp -d)
    sandbox_instance=sbx-ctr
    preview_address=192.168.1.1
    workdir=$PWD
    steam=
    AGENT_SANDBOX_EGRESS_ENV=/dev/null
    trap egress_cleanup EXIT
    egress_init
    egress_publish --publish 18080:8080
    docker run --rm --name ctr --user "$(id -u):$(id -g)" --tmpfs /tmp:mode=1777 \
      "''${egress_args[@]}" "''${publish_args[@]}" egress-probe:latest sh -ec '
        mkdir /tmp/preview
        echo inside > /tmp/preview/index.html
        httpd -f -p 127.0.0.1:8080 -h /tmp/preview &
        socat UNIX-LISTEN:/run/agent-ingress/8080.sock,fork TCP:127.0.0.1:8080 &
        exec socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/agent-egress/proxy.sock
      '
  '';

  # A credential-bound host the proxy has to decrypt, trusted through the unit's upstream bundle.
  tls = pkgs.runCommand "egress-test-tls" { nativeBuildInputs = [ pkgs.openssl ]; } ''
    mkdir $out
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 \
      -subj /CN=egress-test-ca -keyout ca.key -out $out/ca.pem
    openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
      -subj /CN=api.test -addext subjectAltName=DNS:api.test -keyout $out/key.pem -out leaf.csr
    openssl x509 -req -in leaf.csr -CA $out/ca.pem -CAkey ca.key -days 3650 -copy_extensions copy -out $out/cert.pem
    cat ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt $out/ca.pem > $out/bundle.pem
  '';

  echoAuth = pkgs.writeText "echo-auth.py" ''
    import http.server, json, ssl

    class Echo(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            body = json.dumps({"authorization": self.headers.get("Authorization")}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = http.server.HTTPServer(("0.0.0.0", 8443), Echo)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain("${tls}/cert.pem", "${tls}/key.pem")
    server.socket = ctx.wrap_socket(server.socket, server_side=True)
    server.serve_forever()
  '';
in
{
  name = "agent-egress";

  node.specialArgs = { inherit inputs; };

  nodes.outside = {
    environment.systemPackages = [ pkgs.curl ];
    networking.firewall.enable = false;
    # The machine's default gateway, which stays refused although allowPrivate lists it, and a
    # public address behind it.
    networking.interfaces.eth1.ipv4.addresses = [
      {
        address = "192.168.1.3";
        prefixLength = 24;
      }
      {
        address = "11.0.0.2";
        prefixLength = 24;
      }
    ];
    systemd.services.web = {
      wantedBy = [ "multi-user.target" ];
      script = "exec ${pkgs.python3}/bin/python3 -m http.server 8000 --bind 0.0.0.0 --directory /etc";
    };
    systemd.services.web-lan = {
      wantedBy = [ "multi-user.target" ];
      script = "exec ${pkgs.python3}/bin/python3 -m http.server 8001 --bind 0.0.0.0 --directory /etc";
    };
    systemd.services.api = {
      wantedBy = [ "multi-user.target" ];
      script = "exec ${pkgs.python3}/bin/python3 ${echoAuth}";
    };
  };

  nodes.machine =
    { lib, ... }:
    {
      imports = [
        ./agent-broker.nix
        ./agent-egress.nix
        ./docker.nix
        ../../home/firewall.nix
      ];

      virtualisation.memorySize = 2048;
      networking.firewall.allowedTCPPorts = [ 8000 ];

      environment.systemPackages = [
        pkgs.curl
        pkgs.jq
        pkgs.nftables
        pkgs.openssl
        pkgs.python3
        pkgs.socat
      ];

      users.users = {
        jesse = {
          isNormalUser = true;
          extraGroups = [ "docker" ];
        };
        other.isNormalUser = true;
      };

      agentBroker = {
        clients = [ "jesse" ];
        egress = {
          enable = true;
          allow = [ "allowed.test:8000" ];
          allowPrivate = [
            "192.168.1.2:8000"
            "192.168.1.3:8000"
            "lan.test:8001"
            "api.test:8443"
          ];
          hostPorts = [ 8002 ];
        };
        services.egress-proxy.environment.AGENT_EGRESS_UPSTREAM_CA = lib.mkForce "${tls}/bundle.pem";
      };

      networking.defaultGateway = {
        address = "192.168.1.3";
        interface = "eth1";
      };

      networking.hosts = {
        "11.0.0.2" = [ "unlisted.test" ];
        "192.168.1.2" = [
          "allowed.test"
          "range.test"
          "lan.test"
          "api.test"
        ];
        "::ffff:192.168.1.1" = [ "mapped.test" ];
      };
    };

  testScript = ''
    import json
    import shlex

    def as_user(user, cmd):
        return f"su -s /bin/sh {user} -c {shlex.quote(cmd)}"

    def control(user, request):
        script = (
            "import json, socket, sys; s = socket.socket(socket.AF_UNIX); "
            "s.connect('/run/agent-broker/egress-gate/control.sock'); "
            "s.sendall(sys.argv[1].encode() + b'\\n'); print(s.makefile().readline())"
        )
        return json.loads(machine.succeed(as_user(user, f"python3 -c {shlex.quote(script)} {shlex.quote(json.dumps(request))}")))

    def raw(request):
        script = (
            "import socket, sys; s = socket.create_connection(('127.0.0.1', 13128)); "
            "s.sendall(sys.argv[1].encode()); print(s.recv(200).decode().split(chr(13))[0])"
        )
        return machine.succeed(f"python3 -c {shlex.quote(script)} {shlex.quote(request)}").strip()

    def records():
        lines = machine.succeed("journalctl -u agent-broker-egress-proxy.service -o cat").splitlines()
        return [json.loads(line) for line in lines if line.startswith("{")]

    outside.wait_for_open_port(8000)
    outside.wait_for_open_port(8001)
    outside.wait_for_open_port(8443)
    machine.wait_for_unit("multi-user.target")
    machine.wait_for_unit("agent-broker-egress-proxy.service")
    machine.wait_for_unit("agent-broker-egress-gate.service")
    machine.wait_for_unit("agent-broker-push.service")
    machine.wait_for_file("/run/agent-broker/egress-gate/control.sock")
    machine.wait_for_open_port(3128, "127.0.0.1")

    with subtest("the host boots with every unit up"):
        machine.succeed("test -z \"$(systemctl --failed --no-legend)\"")
        machine.succeed("systemctl is-active agent-sandbox-netfilter.service agent-sandbox-network.service")

    with subtest("the CA's key stays with agent-broker and only its certificate is published"):
        machine.succeed("test \"$(stat -c '%a' /run/agent-broker/egress-proxy/ca.pem)\" = 644")
        machine.succeed(as_user("jesse", "openssl x509 -noout -in /run/agent-broker/egress-proxy/ca.pem"))
        machine.fail(as_user("jesse", "ls /var/lib/agent-broker-egress/mitmproxy"))
        machine.fail(as_user("jesse", "grep -l PRIVATE /run/agent-broker/egress-proxy/ca.pem"))

    with subtest("the sandbox network is internal and its bridge is filtered"):
        network = json.loads(machine.succeed("docker network inspect agent-sandbox"))[0]
        assert network["Internal"] is True, network
        assert network["Options"]["com.docker.network.bridge.name"] == "br-asb", network
        machine.succeed("nft list table inet agent_sandbox | grep -q br-asb")
        gateway = network["IPAM"]["Config"][0]["Gateway"]

    machine.succeed("python3 -m http.server 8000 --bind 0.0.0.0 --directory /etc >/dev/null 2>&1 &")
    machine.succeed("python3 -m http.server 8002 --bind 0.0.0.0 --directory /etc >/dev/null 2>&1 &")
    machine.wait_for_open_port(8000)
    machine.wait_for_open_port(8002)
    machine.succeed("sleep infinity >/dev/null 2>&1 & echo $! > /tmp/launcher.pid")
    pid = int(machine.succeed("cat /tmp/launcher.pid"))

    with subtest("only broker clients register sandboxes"):
        assert not control("other", {"op": "register", "name": "sbx-other", "pid": pid})["ok"]
        reply = control("jesse", {"op": "register", "name": "sbx-test", "pid": pid})
        assert reply["ok"], reply
        machine.succeed("test \"$(stat -c '%G %a' /run/agent-broker/egress-gate/sandbox/sbx-test)\" = 'agent-broker-clients 2750'")
        machine.fail(as_user("other", "ls /run/agent-broker/egress-gate/sandbox/sbx-test"))

    machine.succeed(as_user("jesse", "socat TCP-LISTEN:13128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/agent-broker/egress-gate/sandbox/sbx-test/proxy.sock >/dev/null 2>&1 &"))
    machine.wait_for_open_port(13128, "127.0.0.1")
    via_sandbox = "curl -s -o /dev/null -w '%{http_code}' -x http://127.0.0.1:13128 "

    with subtest("log mode lets unlisted hosts through and records them"):
        assert machine.succeed(via_sandbox + "http://allowed.test:8000/hostname") == "200"
        assert machine.succeed(via_sandbox + "http://unlisted.test:8000/hostname") == "200"
        decisions = {(r.get("sandbox"), r.get("host"), r.get("decision")) for r in records()}
        assert ("sbx-test", "allowed.test", "allow") in decisions, decisions
        assert ("sbx-test", "unlisted.test", "would-deny") in decisions, decisions

    with subtest("the host's own addresses are refused even in log mode"):
        assert machine.succeed(via_sandbox + "http://127.0.0.1:8000/hostname") == "502"
        assert machine.succeed(via_sandbox + "http://localhost:8000/hostname") == "502"
        assert machine.succeed(via_sandbox + "http://192.168.1.1:8000/hostname") == "502"
        assert machine.succeed(via_sandbox + f"http://{gateway}:8000/hostname") == "502"
        for target in ("[::ffff:192.168.1.1]", "[::ffff:c0a8:101]", "[::192.168.1.1]", "[::ffff:127.0.0.1]", "mapped.test", "3232235777"):
            assert machine.succeed(via_sandbox + f"http://{target}:8000/hostname") == "502", target
        assert ("sbx-test", "192.168.1.1", "deny-internal") in {(r.get("sandbox"), r.get("host"), r.get("decision")) for r in records()}

    with subtest("private addresses need an allowPrivate entry, even in log mode"):
        assert machine.succeed(via_sandbox + "http://lan.test:8001/hostname") == "200"
        assert machine.succeed(via_sandbox + "http://allowed.test:8001/hostname") == "502"
        assert machine.succeed(via_sandbox + "http://192.168.1.2:8001/hostname") == "502"
        assert machine.succeed(via_sandbox + "http://[::ffff:192.168.1.2]:8001/hostname") == "502"
        assert machine.succeed(via_sandbox + "http://[64:ff9b::c0a8:102]:8001/hostname") == "502"
        assert machine.succeed(via_sandbox + "http://10.20.30.40:8000/hostname") == "502"
        assert machine.succeed(via_sandbox + "http://169.254.169.254/latest/meta-data/") == "502"
        decisions = {(r.get("sandbox"), r.get("host"), r.get("decision")) for r in records()}
        assert ("sbx-test", "allowed.test", "deny-private") in decisions, decisions
        assert ("sbx-test", "10.20.30.40", "deny-private") in decisions, decisions
        assert ("sbx-test", "169.254.169.254", "deny-internal") in decisions, decisions

    with subtest("the host's default gateway is refused although allowPrivate lists it"):
        assert machine.succeed(via_sandbox + "http://192.168.1.2:8000/hostname") == "200"
        assert machine.succeed(via_sandbox + "http://192.168.1.3:8000/hostname") == "502"
        assert ("sbx-test", "192.168.1.3", "deny-internal") in {(r.get("sandbox"), r.get("host"), r.get("decision")) for r in records()}

    with subtest("every sandbox reaches every sandbox's preview ports and the listed host ports, and no other host port"):
        assert machine.succeed(via_sandbox + "http://192.168.1.1:8002/hostname") == "502"
        machine.succeed("sleep infinity >/dev/null 2>&1 & echo $! > /tmp/preview-launcher.pid")
        reply = control("jesse", {"op": "register", "name": "sbx-preview", "pid": int(machine.succeed("cat /tmp/preview-launcher.pid")), "preview": {"address": "192.168.1.1", "ports": [8000]}})
        assert reply["ok"], reply
        machine.succeed(as_user("jesse", "socat TCP-LISTEN:13129,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/agent-broker/egress-gate/sandbox/sbx-preview/proxy.sock >/dev/null 2>&1 &"))
        machine.wait_for_open_port(13129, "127.0.0.1")
        own = "curl -s -o /dev/null -w '%{http_code}' -x http://127.0.0.1:13129 "
        assert machine.succeed(own + "http://192.168.1.1:8000/hostname") == "200"
        assert machine.succeed(own + "http://[::ffff:192.168.1.1]:8000/hostname") == "502"
        assert machine.succeed(via_sandbox + "http://192.168.1.1:8000/hostname") == "200"
        assert machine.succeed(via_sandbox + "http://192.168.1.1:8002/hostname") == "200"
        assert machine.succeed(via_sandbox + "http://192.168.1.1:8001/hostname") == "502"
        assert ("sbx-test", "192.168.1.1", 8001, "deny-internal") in {(r.get("sandbox"), r.get("host"), r.get("port"), r.get("decision")) for r in records()}
        assert machine.succeed(via_sandbox + f"http://{gateway}:8002/hostname") == "502"
        control("jesse", {"op": "unregister", "name": "sbx-preview"})
        child = {"op": "register", "name": "sbx-child", "pid": pid, "owner": "sbx-test", "preview": {"address": "192.168.1.1", "ports": [8000]}}
        assert control("jesse", child)["ok"]
        assert machine.succeed(via_sandbox + "http://192.168.1.1:8000/hostname") == "200"
        control("jesse", {"op": "unregister", "name": "sbx-child"})
        assert machine.succeed(via_sandbox + "http://192.168.1.1:8000/hostname") == "502"
        assert machine.succeed(via_sandbox + "http://192.168.1.1:8002/hostname") == "502"

    with subtest("the Host header can't redirect a request past the allowlist"):
        assert machine.succeed(via_sandbox + "-H 'Host: allowed.test:8000' http://unlisted.test:8000/hostname") == "421"
        assert raw("GET https://allowed.test:8000/ HTTP/1.1\r\nHost: allowed.test:8000\r\n\r\n") == "HTTP/1.1 403 Forbidden"
        decisions = {(r.get("sandbox"), r.get("host"), r.get("decision")) for r in records()}
        assert ("sbx-test", "unlisted.test", "deny-misdirected") in decisions, decisions
        assert ("sbx-test", "allowed.test", "deny-absolute-https") in decisions, decisions

    with subtest("connections that don't come through a sandbox's socket are refused"):
        assert machine.succeed(as_user("other", "curl -s -o /dev/null -w '%{http_code}' -x http://127.0.0.1:3128 http://allowed.test:8000/hostname")) == "403"
        assert machine.succeed(as_user("other", "python3 -c 'import socket; s = socket.socket(); s.bind((\"127.77.0.2\", 0)); s.connect((\"127.0.0.1\", 3128)); s.sendall(b\"GET http://allowed.test:8000/hostname HTTP/1.1\\r\\nHost: allowed.test:8000\\r\\n\\r\\n\"); print(s.recv(12).decode())'")).strip() == "HTTP/1.1 403"

    with subtest("agent-egress report proposes the unlisted host"):
        machine.succeed("journalctl --sync")
        report = machine.succeed("agent-egress report --nix --since '1 hour ago'")
        assert '"unlisted.test:8000"' in report and "allowed.test" not in report, report

    with subtest("enforce mode denies unlisted hosts after a runtime allow expires, and admits names an allowPrivate address covers"):
        original = machine.succeed("readlink /etc/agent-broker/egress.json").strip()
        machine.succeed("jq '.mode = \"enforce\"' /etc/agent-broker/egress.json > /var/lib/egress-enforce.json")
        machine.succeed("ln -sfn /var/lib/egress-enforce.json /etc/agent-broker/egress.json")
        machine.wait_until_succeeds(via_sandbox + "http://unlisted.test:8000/hostname | grep -qx 403")
        assert machine.succeed(via_sandbox + "http://allowed.test:8000/hostname") == "200"
        assert machine.succeed(via_sandbox + "http://range.test:8000/hostname") == "200"
        assert machine.succeed(via_sandbox + "http://range.test:8001/hostname") == "403"
        machine.wait_until_succeeds(
            "journalctl -u agent-broker-egress-proxy.service -o cat "
            "| grep -F '\"sandbox\":\"sbx-test\",\"host\":\"range.test\",\"port\":8000' "
            "| grep -F '\"decision\":\"allow-private\"'"
        )
        machine.succeed("agent-egress allow unlisted.test:8000 --for 1h")
        assert machine.succeed(via_sandbox + "http://unlisted.test:8000/hostname") == "200"
        machine.succeed("agent-egress revoke unlisted.test:8000")
        assert machine.succeed(via_sandbox + "http://unlisted.test:8000/hostname") == "403"
        machine.succeed(f"ln -sfn {original} /etc/agent-broker/egress.json")

    with subtest("a credential-bound host is decrypted under the unit's hardening and gets the header"):
        show = machine.succeed("systemctl show -p NoNewPrivileges -p ProtectSystem -p SystemCallFilter agent-broker-egress-proxy.service")
        assert "NoNewPrivileges=yes" in show and "ProtectSystem=strict" in show, show
        machine.succeed("install -d -m 0700 -o agent-broker -g agent-broker /var/lib/egress-test")
        machine.succeed("echo venice-key > /var/lib/egress-test/venice && chown agent-broker: /var/lib/egress-test/venice && chmod 0400 /var/lib/egress-test/venice")
        original = machine.succeed("readlink /etc/agent-broker/egress.json").strip()
        binding = {"name": "venice", "hosts": ["api.test:8443"], "header": "Authorization", "format": "Bearer {}", "file": "/var/lib/egress-test/venice"}
        machine.succeed(f"jq --argjson b {shlex.quote(json.dumps(binding))} '.inject += [$b]' /etc/agent-broker/egress.json > /var/lib/egress-inject.json")
        machine.succeed("ln -sfn /var/lib/egress-inject.json /etc/agent-broker/egress.json")
        machine.succeed("printf 'Authorization: Bearer %s\\n' placeholder > /tmp/placeholder-headers")
        fetch = "curl -sS --cacert /run/agent-broker/egress-proxy/ca.pem -x http://127.0.0.1:13128 -H @/tmp/placeholder-headers https://api.test:8443/"
        body = json.loads(machine.succeed(fetch))
        assert body == {"authorization": "Bearer venice-key"}, body
        issuer = machine.succeed(f"{fetch.replace('-sS', '-sSv')} -o /dev/null 2>&1 | grep -i 'issuer:'")
        assert "agent-broker egress CA" in issuer, issuer
        assert ("sbx-test", "api.test", "venice") in {(r.get("sandbox"), r.get("host"), r.get("injected")) for r in records()}
        assert "Addon error" not in machine.succeed("journalctl -u agent-broker-egress-proxy.service -o cat")
        machine.succeed(f"ln -sfn {original} /etc/agent-broker/egress.json")

    with subtest("a container on the sandbox network gets out only through its socket"):
        machine.succeed("docker load < ${probe}")
        machine.succeed(
            "systemd-run --unit egress-test-container --uid=jesse "
            "--setenv PATH=/run/current-system/sw/bin ${launchProbe}"
        )
        machine.wait_until_succeeds("docker exec ctr sh -c 'nc -z 127.0.0.1 3128'", timeout=60)
        assert machine.succeed("docker exec ctr curl -s -o /dev/null -w '%{http_code}' -x http://127.0.0.1:3128 http://allowed.test:8000/hostname") == "200"
        machine.fail("docker exec ctr curl -s -m 5 http://192.168.1.1:8000/hostname")
        machine.fail("docker exec ctr curl -s -m 5 http://192.168.1.2:8000/hostname")
        machine.fail(f"docker exec ctr curl -s -m 5 http://{gateway}:8000/hostname")
        assert ("sbx-ctr", "allowed.test", "allow") in {(r.get("sandbox"), r.get("host"), r.get("decision")) for r in records()}

    with subtest("through the proxy a sandbox reaches its own network's containers, and no other sandbox does"):
        machine.succeed("docker run -d --name sibling --network agent-sandbox egress-probe:latest sh -c 'mkdir -p /srv && echo sibling > /srv/index.html && exec httpd -f -p 8081 -h /srv'")
        sibling = machine.succeed("docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' sibling").strip()
        machine.wait_until_succeeds(f"docker exec ctr nc -z {sibling} 8081")
        assert machine.succeed(f"docker exec ctr curl -s -x http://127.0.0.1:3128 http://{sibling}:8081/").strip() == "sibling"
        assert machine.succeed(via_sandbox + f"http://{sibling}:8081/") == "502"
        assert ("sbx-test", sibling, "deny-private") in {(r.get("sandbox"), r.get("host"), r.get("decision")) for r in records()}
        machine.succeed("docker rm -f sibling")

    with subtest("a stack's networks are reachable through the proxy for their owner only, until it comes down"):
        machine.succeed("docker network create --internal --opt com.docker.network.bridge.name=br-asb-test stack-net")
        stack_subnet = json.loads(machine.succeed("docker network inspect stack-net"))[0]["IPAM"]["Config"][0]["Subnet"]
        machine.succeed("docker run -d --name service --network stack-net egress-probe:latest sh -c 'mkdir -p /srv && echo service > /srv/index.html && exec httpd -f -p 8082 -h /srv'")
        machine.succeed("docker network connect stack-net ctr")
        service = machine.succeed("docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' service").strip()
        machine.wait_until_succeeds(f"docker exec ctr nc -z {service} 8082")
        assert machine.succeed(f"docker exec ctr curl -s -o /dev/null -w '%{{http_code}}' -x http://127.0.0.1:3128 http://{service}:8082/") == "502"
        assert not control("other", {"op": "networks", "name": "sbx-ctr", "networks": [stack_subnet]})["ok"]
        assert control("jesse", {"op": "networks", "name": "sbx-ctr", "networks": [stack_subnet]})["ok"]
        assert machine.succeed(f"docker exec ctr curl -s -x http://127.0.0.1:3128 http://{service}:8082/").strip() == "service"
        assert machine.succeed(via_sandbox + f"http://{service}:8082/") == "502"
        assert control("jesse", {"op": "networks", "name": "sbx-ctr", "networks": []})["ok"]
        assert machine.succeed(f"docker exec ctr curl -s -o /dev/null -w '%{{http_code}}' -x http://127.0.0.1:3128 http://{service}:8082/") == "502"
        machine.succeed("docker rm -f service && docker network disconnect stack-net ctr && docker network rm stack-net")

    with subtest("firewall reload preserves published previews, proxy access, and bridge isolation"):
        preview = "http://192.168.1.1:18080/"
        via_container = "docker exec ctr curl -fsS --max-time 5 --proxy http://127.0.0.1:3128 "
        table = "nft --stateless --handle list table inet agent_sandbox"
        before = machine.succeed(table)
        for reload in (False, True):
            if reload:
                machine.succeed("systemctl reload nftables.service")
                assert machine.succeed(table) == before
            assert outside.succeed(f"curl -fsS --max-time 5 {preview}").strip() == "inside"
            assert machine.succeed(via_container + preview).strip() == "inside"
            assert machine.succeed(via_container + "http://allowed.test:8000/hostname").strip() == "outside"
            machine.fail(f"docker exec ctr curl -fsS --max-time 3 --noproxy '*' http://{gateway}:18080/")

        machine.succeed("systemctl stop egress-test-container.service")

    with subtest("loopback Docker publishes can start on the sandbox network"):
        # Compose stacks keep their loopback ports: on internal networks, which must not fail to start.
        machine.succeed("docker run -d --name published --network agent-sandbox -p 127.0.0.1:18091:8080 egress-probe:latest sleep 60")
        machine.succeed("docker rm -f published")

    with subtest("a sandbox whose launcher exits loses its socket"):
        machine.succeed("kill $(cat /tmp/launcher.pid)")
        machine.succeed("systemctl restart agent-broker-egress-gate.service")
        machine.wait_for_file("/run/agent-broker/egress-gate/control.sock")
        machine.wait_until_fails("test -e /run/agent-broker/egress-gate/sandbox/sbx-test")
        assert "sbx-test" not in machine.succeed("cat /run/agent-broker/egress-gate/peers.json")

    with subtest("the push gateway refuses until the owner sets it up"):
        script = (
            "import json, socket; s = socket.socket(socket.AF_UNIX); s.connect('/run/agent-broker/push/push.sock'); "
            "s.sendall(json.dumps({'op': 'prepare', 'repo': 'owner/repo', 'branch': 'feature'}).encode() + b'\\n'); "
            "print(s.makefile().readline())"
        )
        reply = json.loads(machine.succeed(as_user("jesse", f"python3 -c {shlex.quote(script)}")))
        assert not reply["ok"] and "agentBroker.push.repos" in reply["error"], reply

    with subtest("the firewall keeps its last good rules across stop and failed replacement"):
        unit = "agent-sandbox-netfilter.service"
        stateless_rules = "nft --stateless list table inet agent_sandbox"
        original_rules = machine.succeed(stateless_rules)
        machine.succeed(f"curl -fsS http://{gateway}:8000/hostname")
        machine.succeed("docker run -d --name firewall-probe --network agent-sandbox egress-probe:latest sleep infinity")
        probe_gateway = f"docker exec firewall-probe curl --noproxy '*' -fsS -m 2 http://{gateway}:8000/hostname"

        def gateway_stays_blocked():
            assert machine.succeed(stateless_rules) == original_rules
            status, output = machine.execute(probe_gateway)
            assert status == 28, (status, output)

        machine.succeed("nft add chain inet agent_sandbox obsolete")
        machine.succeed(f"systemctl restart {unit}")
        gateway_stays_blocked()
        machine.succeed(f"systemctl reload {unit}")
        gateway_stays_blocked()
        machine.succeed(f"systemctl stop {unit}")
        gateway_stays_blocked()
        machine.succeed(f"systemctl start {unit}")

        dropin = f"/run/systemd/system/{unit}.d"
        load = "${pkgs.nftables}/bin/nft -f ${failedRules}"
        override = f"[Service]\nExecStart=\nExecStart={load}\nExecReload=\nExecReload={load}\n"
        machine.succeed(f"mkdir -p {dropin}; printf %s {shlex.quote(override)} > {dropin}/failed-rules.conf")
        machine.succeed("systemctl daemon-reload")
        machine.fail(f"systemctl reload {unit}")
        machine.succeed(f"systemctl is-active {unit}")
        gateway_stays_blocked()
        machine.fail(f"systemctl restart {unit}")
        gateway_stays_blocked()

        machine.succeed(f"rm {dropin}/failed-rules.conf; systemctl daemon-reload")
        machine.succeed(f"systemctl start {unit}")
        machine.succeed("docker rm -f firewall-probe")
  '';
}
