{ inputs, pkgs }:
let
  fixture = pkgs.writeText "agent-vault-fixture.mjs" ''
    import { execFileSync } from 'node:child_process';
    import { readFileSync } from 'node:fs';
    import { createServer } from 'node:https';
    import { createHmac } from 'node:crypto';
    const expected = readFileSync('/run/vault-test/password', 'utf8').trim();
    const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    const uri = 'otpauth://totp/test?secret=' + seed;
    const qr = execFileSync('${pkgs.lib.getExe pkgs.qrencode}', ['-o', '-'], { input: uri });
    const account = '<p id="signed-in">Signed in</p><form method="post" action="/verify"><input id="otp" name="otp"><button>Verify</button></form><a id="setup" href="' + uri + '">Set up TOTP</a><img id="qr" src="/qr.png" alt="QR code">';
    const verify = value => [-1, 0, 1].some(delta => {
      const counter = Buffer.alloc(8);
      counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + delta));
      const digest = createHmac('sha1', '12345678901234567890').update(counter).digest();
      const offset = digest.at(-1) % 16;
      const numeric = digest.readUInt32BE(offset) % (2 ** 31);
      return String(numeric % 1_000_000).padStart(6, '0') === value;
    });
    createServer({
      key: readFileSync('/run/vault-test/tls.key'),
      cert: readFileSync('/run/vault-test/tls.pem'),
    }, async (request, response) => {
      if (request.url === '/qr.png') {
        response.setHeader('Content-Type', 'image/png');
        return response.end(qr);
      }
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (request.url === '/setup') {
        return response.end('<a id="setup" href="' + uri + '">Set up TOTP</a>');
      }
      if (request.url === '/account') {
        return response.end(request.headers.cookie === 'fixture=yes' ? account : '<p>Session missing</p>');
      }
      if (request.method === 'POST') {
        let body = "";
        for await (const chunk of request) body += chunk;
        const form = new URLSearchParams(body);
        if (request.url === '/verify') {
          return response.end(verify(form.get('otp')) ? '<p id="verified">Verified</p>' : '<p>Invalid code</p>');
        }
        if (form.get('username') !== 'account-user' || form.get('password') !== expected)
          return response.end('<p>Sign-in failed</p>');
        response.setHeader('Set-Cookie', 'fixture=yes; Path=/; HttpOnly; Secure; Max-Age=3600');
        return response.end(account);
      }
      response.end('<form method="post"><label>User <input id="username" name="username" style="position:absolute;left:20px;top:20px"></label><label>Pass <input id="password" name="password" type="password" style="position:absolute;left:20px;top:60px"></label><button style="position:absolute;left:20px;top:110px">Sign in</button></form>');
    }).listen(443, '11.66.0.2');
  '';
in
{
  name = "agent-vault";
  node.specialArgs = { inherit inputs; };

  nodes.machine = {
    imports = [
      ./agent-broker.nix
      ./agent-mail.nix
      ./agent-vault.nix
    ];
    virtualisation.memorySize = 1800;
    virtualisation.cores = 2;
    environment.systemPackages = [
      pkgs.age
      pkgs.curl
      pkgs.imagemagick
      pkgs.iproute2
      pkgs.jq
      pkgs.nodejs-slim_24
      pkgs.nssTools
      pkgs.openssl
      pkgs.procps
      pkgs.sops
      pkgs.util-linux
    ];
    users.users.jesse.isNormalUser = true;
    users.users.worker.isNormalUser = true;
    agentBroker = {
      clients = [ "jesse" ];
      vault = {
        enable = true;
        agents = [
          "kanna"
          "elma"
        ];
        viewers = [ "jesse" ];
      };
    };
    networking.hosts."11.66.0.2" = [
      "site.example"
      "other.example"
    ];
    networking.useDHCP = false;
  };

  testScript = ''
    import shlex

    machine.wait_for_unit("multi-user.target")
    machine.fail("test -S /run/agent-broker/vault/owner.sock")
    machine.succeed("age-keygen -pq=false -o /var/lib/sops-nix/key.txt")
    machine.succeed("systemctl start agent-broker-vault.service")
    machine.wait_for_unit("agent-broker-vault.service")
    machine.wait_until_succeeds("test -S /run/agent-broker/vault/agent/kanna/vault.sock")

    def as_bot(bot, args):
        return f"runuser -u jesse -- agent-vault --host-bot {bot} {args}"

    origin = "https://site.example"
    kanna_create = as_bot("kanna", f"create test {origin} account-user")
    machine.fail(kanna_create)
    machine.succeed(f"secret agent-vault grant kanna {origin} 600 1")
    machine.fail(as_bot("kanna", "create test https://other.example account-user"))
    machine.fail(as_bot("elma", f"create test {origin} account-user"))
    result = machine.succeed(kanna_create)
    assert "account-user" not in result
    machine.fail(as_bot("kanna", f"create another {origin} other-user"))
    machine.succeed(as_bot("kanna", "list") + " | jq -e 'length == 1 and .[0].name == \"test\"'")
    machine.succeed(as_bot("elma", "list") + " | jq -e 'length == 0'")
    namespace = (
        "mount --bind /run/agent-broker/vault/agent/kanna /run/agent-vault; "
        "mount -t tmpfs tmpfs /run/agent-broker; "
        "runuser -u jesse -- agent-vault list | jq -e '.[0].bot == \"kanna\"' && "
        "! runuser -u jesse -- agent-vault --host-bot elma list && "
        "test ! -S /run/agent-broker/vault/owner.sock"
    )
    machine.succeed(
        "mkdir -p /run/agent-vault && unshare --mount --propagation private bash -e -o pipefail -c "
        + shlex.quote(namespace)
    )

    machine.fail("runuser -u worker -- agent-vault --host-bot kanna list")
    machine.fail("runuser -u jesse -- agent-vault --owner list")
    machine.fail("runuser -u jesse -- cat /var/lib/agent-broker-vault/vault.age-key")
    machine.fail("runuser -u agent-vault -- test -w /var/lib/secrets")
    machine.fail("runuser -u agent-vault-browser -- cat /var/lib/agent-broker-vault/vault.age-key")
    machine.fail("runuser -u agent-broker -- cat /var/lib/agent-broker-vault/vault.age-key")
    machine.fail("runuser -u jesse -- test -w /run/agent-vault-browser/control.sock")
    machine.succeed("printf '%s\\n' recovery-fixture | " + as_bot("kanna", "store test recovery"))
    machine.succeed(
        "secret agent-vault show kanna test | jq -e "
        "'(.password | length >= 32) and .username == \"account-user\" and .recovery == [\"recovery-fixture\"]'"
    )
    machine.fail("grep -q account-user /var/lib/agent-broker-vault/agents.yaml")
    machine.succeed(
        "SOPS_AGE_KEY_FILE=/var/lib/sops-nix/key.txt sops decrypt /var/lib/agent-broker-vault/agents.yaml "
        "| grep -q recovery-fixture"
    )

    machine.succeed("systemctl restart agent-broker-vault.service")
    machine.wait_until_succeeds(as_bot("kanna", "list") + " | jq -e '.[0].hasRecovery'")
    machine.succeed("secret agent-vault export /root/vault.json")
    machine.succeed("stat -c %a /root/vault.json | grep -x 600")
    machine.fail("secret agent-vault export /root/vault.json")
    machine.fail(as_bot("kanna", "navigate https://127.0.0.1"))
    machine.fail(as_bot("kanna", "navigate https://sub.localhost"))
    machine.fail(as_bot("kanna", "fill test password '#password'"))
    machine.succeed("test -S /run/agent-vault-browser/views/kanna.vnc")
    machine.fail("runuser -u worker -- test -w /run/agent-vault-browser/views/kanna.vnc")
    viewer_probe = shlex.quote(
        "const socket = require('node:net').createConnection(process.argv[1]);"
        "socket.setTimeout(15000, () => socket.destroy(new Error('viewer timed out')));"
        "socket.once('data', data => { process.exitCode = data.toString().startsWith('RFB ') ? 0 : 1;"
        "socket.destroy(); });"
        "socket.once('end', () => { process.exitCode = 1; });"
    )
    machine.succeed(f"runuser -u jesse -- node -e {viewer_probe} /run/agent-vault-browser/views/kanna.vnc")
    machine.succeed("pgrep -x x11vnc")
    assert '"x11vnc"' not in machine.succeed("ss -H -ltnp")

    with subtest("Broker fills and captures only on the entry origin"):
        machine.succeed("mkdir -m 0700 /run/vault-test")
        machine.succeed("jq -r '.[0].password' /root/vault.json > /run/vault-test/password")
        machine.succeed(
            "openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=Vault test CA' "
            "-addext 'basicConstraints=critical,CA:TRUE' "
            "-keyout /run/vault-test/ca.key -out /run/vault-test/ca.pem 2>/dev/null && "
            "openssl req -new -newkey rsa:2048 -nodes -subj /CN=site.example "
            "-addext 'subjectAltName=DNS:site.example,DNS:other.example' "
            "-keyout /run/vault-test/tls.key -out /run/vault-test/tls.csr 2>/dev/null && "
            "openssl x509 -req -in /run/vault-test/tls.csr -CA /run/vault-test/ca.pem "
            "-CAkey /run/vault-test/ca.key -copy_extensions copy -days 1 -out /run/vault-test/tls.pem"
        )
        machine.succeed(
            "install -d -o agent-vault-browser -g agent-vault-browser -m 0700 /var/lib/agent-vault-browser/.pki/nssdb"
        )
        machine.succeed(
            "runuser -u agent-vault-browser -- certutil -d sql:/var/lib/agent-vault-browser/.pki/nssdb "
            "-N --empty-password"
        )
        machine.succeed(
            "install -m 0444 /run/vault-test/ca.pem /run/vault-fixture.pem && "
            "runuser -u agent-vault-browser -- certutil -d sql:/var/lib/agent-vault-browser/.pki/nssdb "
            "-A -t 'C,,' -n vault-fixture -i /run/vault-fixture.pem"
        )
        machine.succeed("ip netns add fixture")
        machine.succeed("ip link add fixture-host type veth peer name fixture-web")
        machine.succeed("ip link set fixture-web netns fixture")
        machine.succeed("ip address add 11.66.0.1/24 dev fixture-host && ip link set fixture-host up")
        machine.succeed(
            "ip -n fixture address add 11.66.0.2/24 dev fixture-web && "
            "ip -n fixture link set fixture-web up"
        )
        machine.succeed(
            "systemd-run --unit=vault-fixture ip netns exec fixture ${pkgs.lib.getExe pkgs.nodejs-slim_24} ${fixture}"
        )
        machine.wait_until_succeeds("curl --fail --silent --cacert /run/vault-fixture.pem https://site.example/ >/dev/null")
        machine.succeed("systemctl restart agent-vault-browser.service")
        machine.wait_until_succeeds("test -S /run/agent-vault-browser/control.sock")
        machine.succeed(as_bot("kanna", "navigate https://other.example/"))
        machine.fail(as_bot("kanna", "fill test password '#password'"))
        machine.succeed(as_bot("kanna", "navigate https://other.example/setup"))
        machine.fail(as_bot("kanna", "capture test '#setup'"))
        machine.succeed(as_bot("kanna", "navigate https://site.example/"))
        machine.succeed(as_bot("kanna", "fill test username '#username' password '#password'"))
        machine.fail(as_bot("kanna", "wait '#password[value]'"))
        result = machine.succeed(as_bot("kanna", "tree"))
        assert "account-user" not in result
        machine.succeed(as_bot("kanna", "screenshot /tmp/sign-in.png"))
        machine.succeed(
            "magick /tmp/sign-in.png -depth 8 -format '%[hex:p{30,30}] %[hex:p{30,70}]' info: "
            "| grep -Fx 'FF00FF FF00FF'"
        )
        machine.succeed(as_bot("kanna", "click button"))
        machine.succeed(as_bot("kanna", "wait '#signed-in'"))
        result = machine.succeed(as_bot("kanna", "capture test '#setup'"))
        assert "otpauth:" not in result and '"hasTotp": true' in result
        machine.succeed(as_bot("kanna", "capture test '#qr'") + " | jq -e '.hasTotp'")
        machine.succeed(as_bot("kanna", "fill test totp '#otp'"))
        machine.succeed(as_bot("kanna", "click button"))
        machine.succeed(as_bot("kanna", "wait '#verified'"))
        machine.succeed("systemctl restart agent-vault-browser.service")
        machine.wait_until_succeeds("test -S /run/agent-vault-browser/control.sock")
        machine.succeed(as_bot("kanna", "navigate https://site.example/account"))
        machine.succeed(as_bot("kanna", "wait '#signed-in'"))

    with subtest("One bot's failed startup preserves the other bot's browser"):
        browser_pid = machine.succeed("systemctl show -p MainPID --value agent-vault-browser.service")
        machine.succeed("mkdir /var/lib/agent-vault-browser/elma.xauth")
        status, output = machine.execute(as_bot("elma", "navigate https://site.example/account") + " 2>&1")
        assert status != 0 and "browser startup failed" in output, (status, output)
        machine.wait_until_succeeds(
            "journalctl -o cat -u agent-vault-browser.service "
            "| grep -Fc '\"op\":\"browser-startup-failed\",\"bot\":\"elma\"' | grep -Fx 2"
        )
        assert machine.succeed("systemctl show -p MainPID --value agent-vault-browser.service") == browser_pid
        machine.succeed(as_bot("kanna", "wait '#signed-in'"))
        machine.succeed("rmdir /var/lib/agent-vault-browser/elma.xauth")
        machine.succeed(as_bot("elma", "navigate https://site.example/account"))
        assert "Session missing" in machine.succeed(as_bot("elma", "text"))
        machine.fail(as_bot("elma", "fill test password '#password'"))

    machine.succeed("secret agent-vault audit | grep -q '\"op\":\"use\"'")
    machine.succeed("secret agent-vault audit | grep -q '\"op\":\"create\"'")
    machine.fail("secret agent-vault audit | grep -q account-user")
    machine.succeed("secret agent-vault remove kanna test")
    machine.fail("secret agent-vault show kanna test")
  '';
}
