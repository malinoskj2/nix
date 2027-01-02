# `bash` is the way back from `blood`, which sops-install-secrets.service runs by default.
{
  agentsDir,
  appEnvOwner,
  file,
  keyFile,
  lib,
  manifest,
  pkgs,
  sopsInstallSecrets,
  systemd,
}:
let
  withdrawLib = ''
    manifest=${manifest}
    file=${lib.escapeShellArg file}
    # sops-install-secrets puts a plain copy of the host key here and never deletes it.
    key_copy=/run/secrets.d/age-keys.txt

    # Deletes the named secrets from every sops-nix generation and stops their consumers.
    withdraw() {
      local names name unit
      names=$(printf '%s\n' "$@" | jq -R . | jq -cs .)
      while read -r unit; do
        # --no-block: consumers are ordered after this unit, whose job is still running.
        systemctl stop --no-block "$unit" || true
      done < <(jq -r --argjson names "$names" \
        '[.secrets[] | select(.name as $n | $names | index($n)) | .restartUnits[]] | unique[]' "$manifest")
      for name in "$@"; do
        rm -f -- /run/secrets.d/*/"$name"
      done
    }

    withdraw_app_env() {
      rm -rf -- /run/secrets.d/*/app-env
    }

    # Empties the agent mirror, but keeps the directory each sandbox mounts.
    withdraw_agents() {
      ${lib.optionalString (agentsDir != null) ''
        if [[ -d ${agentsDir} && ! -L ${agentsDir} ]]; then
          find ${agentsDir} -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
        fi
      ''}
      :
    }

    store_names() {
      jq -r --arg file "$file" '.secrets[] | select(.sopsFile == $file) | .name' "$manifest"
    }
  '';

  # A missing key or file withdraws every secret and skips deployment, instead of failing the switch.
  storeReady = pkgs.writeShellApplication {
    name = "secrets-ready";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.findutils
      pkgs.jq
      systemd
    ];
    text = ''
      ${withdrawLib}
      key=${lib.escapeShellArg keyFile}
      problem=
      [[ -s $key ]] || problem="no decryption key at $key"
      [[ -s $file ]] || problem="no encrypted file at $file"
      if [[ -n $problem ]]; then
        echo "secrets: $problem; every secret is withdrawn and its consumers stopped" >&2
        rm -f -- "$key_copy"
        mapfile -t names < <(store_names)
        withdraw "''${names[@]}"
        withdraw_app_env
        withdraw_agents
        exit 1
      fi
    '';
  };

  # sops keeps key names in plaintext, so this finds the declared secrets missing
  # from the file without decrypting it, and deploys the rest.
  install = pkgs.writeShellApplication {
    name = "secrets-install";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.findutils
      pkgs.jq
      pkgs.sops
      pkgs.yq-go
      systemd
    ];
    text = ''
      ${withdrawLib}
      owner=${lib.escapeShellArg (if appEnvOwner == null then "" else appEnvOwner)}
      present=$(yq -o json 'keys' "$file")
      entries='[]'
      if [[ -n $owner ]] && jq -e 'index("app-env")' <<<"$present" >/dev/null; then
        # The registry only lists app profiles, so this decrypts no value.
        registry=$(SOPS_AGE_KEY_FILE=${lib.escapeShellArg keyFile} sops decrypt --extract '["app-env"]' "$file") ||
          { echo "secrets: couldn't decrypt the app env registry; no app env variables are deployed" >&2; registry='[]'; }
        classified=$(jq -c -L ${pkgs.secret.jqLib} --argjson registry "$registry" --slurpfile manifest "$manifest" \
          'include "app-env"; [app_env(.; $registry; [$manifest[0].secrets[] | .key, .name])]' <<<"$present")
        jq -r '.[] | select(.skip) | "secrets: \(.name) is not deployed as an app env variable: \(.skip)"' <<<"$classified" >&2
        entries=$(jq -c --arg file "$file" --arg owner "$owner" '[.[] | select(.skip | not)
          | ("app-env/\(.app)/\(.profile)/\(.var)") as $name
          | {name: $name, key: .name, path: "/run/secrets/\($name)", owner: $owner, uid: 0, group: "root", gid: 0,
             mode: "0400", format: "yaml", sopsFile: $file, sopsFileHash: "", restartUnits: [], reloadUnits: [],
             neededForUsers: false}]' <<<"$classified")
      fi
      mapfile -t missing < <(jq -r --arg file "$file" --argjson present "$present" \
        '.secrets[] | select(.sopsFile == $file and (.key as $k | $present | index($k) | not)) | .name' "$manifest")
      if ((''${#missing[@]})); then
        echo "secrets: $file lacks ''${missing[*]}; only they stay undeployed, and their consumers stopped" >&2
        withdraw "''${missing[@]}"
      fi
      dir=$(mktemp -d /run/secrets-manifest.XXXXXX)
      trap 'rm -rf "$dir" "$key_copy"' EXIT
      jq --arg file "$file" --argjson present "$present" --argjson entries "$entries" \
        '.secrets |= map(select(.sopsFile != $file or (.key as $k | $present | index($k)))) + $entries' \
        "$manifest" >"$dir/manifest.json"
      ${sopsInstallSecrets} "$dir/manifest.json"
      current=$(readlink -f /run/secrets)
      # Earlier generations would keep variables removed since.
      for generation in /run/secrets.d/*; do
        [[ $generation == "$current" || $generation == "$key_copy" ]] || rm -rf -- "$generation/app-env"
      done
      # sops-install-secrets makes parent directories root:keys 0751, which the owner can't list.
      if [[ -d $current/app-env ]]; then
        find "$current/app-env" -mindepth 2 -maxdepth 2 -type d -exec chown "$owner:root" {} + -exec chmod 0500 {} +
      fi
    '';
  };

  bloodInstall = pkgs.secrets-install.override { inherit systemd; };
  settings = pkgs.writeText "secrets-install.json" (
    builtins.toJSON {
      inherit
        agentsDir
        appEnvOwner
        file
        keyFile
        ;
      manifest = "${manifest}";
      installer = sopsInstallSecrets;
      appEnvLib = "${pkgs.secret.jqLib}";
    }
  );
in
{
  blood = rec {
    install = "${lib.getExe bloodInstall} --config ${settings}";
    ready = "${install} --check";
  };
  bash = {
    install = lib.getExe install;
    ready = lib.getExe storeReady;
  };
}
