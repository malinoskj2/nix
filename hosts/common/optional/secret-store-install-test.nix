{ pkgs }:
let
  inherit (pkgs) lib;
  file = "/var/lib/secrets/secrets.yaml";
  secret = name: sopsFile: restartUnits: {
    inherit name restartUnits sopsFile;
    key = name;
  };
  installers = import ./secret-store-install.nix {
    inherit file lib pkgs;
    keyFile = "/run/key.txt";
    appEnvOwner = "root";
    agentsDir = "/run/secrets-agents";
    manifest = pkgs.writeText "manifest.json" (
      builtins.toJSON {
        keepGenerations = 1;
        secrets = [
          (secret "token" file [
            "shared.service"
            "token.service"
          ])
          (secret "broker" file [
            "broker.service"
            "shared.service"
          ])
          (secret "elsewhere" "/other.yaml" [ "other.service" ])
        ];
        logging.keyImport = true;
      }
    );
    systemd = pkgs.writeShellScriptBin "systemctl" ''
      echo "$*" >>/out/units.raw
      sort /out/units.raw >/out/units
      if [[ $* == *token* ]]; then
        echo "Failed to stop token.service" >&2
        exit 5
      fi
    '';
    sopsInstallSecrets = pkgs.writeShellScript "sops-install-secrets" ''
      PATH=${
        lib.makeBinPath [
          pkgs.coreutils
          pkgs.jq
        ]
      }
      [[ $(stat -c %a "$(dirname "$1")") == 700 ]] || echo "open manifest folder" >>/out/log
      jq -S . "$1" >/out/manifest.json
      echo "sops-install-secrets ran" >&2
      mkdir -p /run/secrets.d
      cat /run/key.txt >/run/secrets.d/age-keys.txt
      ((FAIL == 0)) || exit "$FAIL"
      umask 022
      new=/run/secrets.d/3
      mkdir -p "$new"
      jq -r '.secrets[].name' "$1" | while read -r name; do
        mkdir -p -m 0751 "$(dirname "$new/$name")"
        echo "$name" >"$new/$name"
      done
      ln -sfn "$new" /run/secrets
    '';
  };
  command = version: step: pkgs.writeText "${version}-${step}" installers.${version}.${step};
in
pkgs.runCommand "secrets-install-parity"
  {
    nativeBuildInputs = [
      pkgs.age
      pkgs.bubblewrap
      pkgs.sops
    ];
  }
  ''
    mkdir commands
    ${lib.concatMapStrings
      (version: ''
        cp ${command version "ready"} commands/${version}-ready
        cp ${command version "install"} commands/${version}-install
      '')
      [
        "bash"
        "blood"
      ]
    }
    bash ${./secret-store-install-test.sh}
    touch "$out"
  ''
