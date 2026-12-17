#!/usr/bin/env bash
usage() {
  cat <<'EOF'
Usage: secret <command> [args]

  agent-vault --help        Manage agent entries and account grants

  init <recovery-recipient>  Create the host key and .sops.yaml for this host
  list                       Show each name, its consumer kind, whether it's in
                             the file and deployed, and whether agents may read it
  add <name> [--file PATH] [--env <app> <profile>] [--allow-agents]
                             Add a secret, read from PATH, stdin or a prompt;
                             --env makes <app>-<profile>-<var> one of the app
                             profile's variables; --allow-agents also mirrors it
                             read-only to agent sandboxes on the next apply
  allow-agents <name>        Mirror a secret read-only to /run/secrets-agents,
                             which agent sandboxes mount
  deny-agents <name>         Stop mirroring a secret and delete its copy now
  rotate <name> [--file PATH]
                             Replace an existing secret's value
  remove <name>              Delete a secret from the file
  show <name>                Print one secret's value (shows the value)
  edit                       Open the decrypted file in $EDITOR (shows values)
  import <app> <profile> <file|-> [--replace] [--var-prefix PREFIX_]
                             Add each NAME=value of a dotenv file as the secret
                             <app>-<profile>-<name>, kebab-case, and register the
                             app profile for env; --var-prefix drops PREFIX_
                             from names that start with it, and env restores it
  env <app> <profile>        Print the app profile's deployed variables as dotenv
                             (shows values)
  run [--quiet] <app> <profile> -- <command...>
                             Run a command with the app profile's variables added,
                             unless ./.env exists; variables already set win
  recipients                 Print the public keys the file is encrypted to
  recipient-add <recipient>  Add an age public key, then re-encrypt
  rekey [--identity PATH]    Re-encrypt to the recipients in .sops.yaml
  apply                      Decrypt the file into /run/secrets now, and mirror
                             the secrets agents may read
  unlock                     Unwrap the host key with the login password, then apply
  lock                       Forget the unwrapped key and withdraw every secret
  rewrap                     Wrap the host key with a new login password
  migrate                    Wrap an existing plain host key, unchanged, then
                             delete the plain copy
  reset-key --identity PATH  Replace a host key nobody can unwrap, using the
                             recovery key
  backup <dir>               Copy the encrypted file and .sops.yaml to <dir>
  restore <file> [--identity PATH]
                             Install a backed-up encrypted file and re-encrypt it
                             for this host

Values are never printed, except by show, edit and env.
EOF
}

die() {
  echo "secret: $*" >&2
  exit 1
}

if [[ ${1-} == -h || ${1-} == --help || $# -eq 0 ]]; then
  usage
  exit 0
fi

umask 077
config=${SECRETS_CONFIG:-/etc/secrets/config.json}
vault_enabled=false
if [[ -r $config ]]; then
  file=$(jq -r .file "$config")
  key=$(jq -r .keyFile "$config")
  unlock=$(jq -r '.unlock.enable' "$config")
  sealed=$(jq -r '.unlock.sealedKeyFile' "$config")
  vault_enabled=$(jq -r '.vaultEnabled // false' "$config")
  agents_dir=$(jq -r '.agents.dir // empty' "$config")
  agents_owner=$(jq -r '.agents.owner // empty' "$config")
else
  agents_dir=
  agents_owner=
  unlock=false
  sealed=
  file=/var/lib/secrets/secrets.yaml
  key=/var/lib/sops-nix/key.txt
fi
dir=$(dirname "$file")
rules=$dir/.sops.yaml
legacy=/var/lib/sops-nix/key.txt

app_env_dir=/run/secrets/app-env
jq_lib=@jqLib@
app_pattern='^[a-z0-9]+(-[a-z0-9]+)*$'

need_app_profile() {
  [[ ${1-} =~ $app_pattern ]] || die "invalid app '${1-}': use lowercase letters, digits and single hyphens"
  [[ ${2-} =~ $app_pattern ]] || die "invalid profile '${2-}': use lowercase letters, digits and single hyphens"
}

# Sets env_files to the deployed variables of one app profile.
load_env_files() {
  local app=$1 profile=$2 d=$app_env_dir/$1/$2
  if [[ ! -d $d ]]; then
    systemctl is-active --quiet sops-install-secrets.service ||
      die "the secrets are locked; log in, or run 'secret unlock'"
    die "no variables for $app $profile are deployed; add them with 'secret import $app $profile FILE', then 'secret apply'"
  fi
  [[ -r $d && -x $d ]] || die "can't read $d: it belongs to secrets.appEnv.owner"
  shopt -s nullglob
  env_files=("$d"/*)
  shopt -u nullglob
  ((${#env_files[@]})) || die "no variables for $app $profile are deployed"
}

dotenv_line() {
  local name=$1 value=$2
  if [[ $value =~ ^[A-Za-z0-9_./:@%+,=-]*$ ]]; then
    printf '%s=%s\n' "$name" "$value"
  elif [[ $value == *\\* ]]; then
    # Compose and python-dotenv treat backslashes as escapes even in single quotes.
    die "$name's value holds a backslash, which no dotenv quoting keeps literal for Node's dotenv, python-dotenv and Docker Compose alike; nothing was printed. Use secret run, or secret show"
  elif [[ $value != *"'"* ]]; then
    printf "%s='%s'\n" "$name" "$value"
  elif [[ $value != *[\"\$]* && $value != *$'\n'* ]]; then
    printf '%s="%s"\n' "$name" "$value"
  else
    die "$name's value holds ' together with \", \$ or a newline, which no dotenv quoting keeps literal for Node's dotenv, python-dotenv and Docker Compose alike; nothing was printed. Use secret run, or secret show"
  fi
}

# env and run read the deployed files as their owner, without sudo.
case ${1-} in
  env)
    need_app_profile "${2-}" "${3-}"
    (($# == 3)) || die "usage: secret env <app> <profile>"
    load_env_files "$2" "$3"
    out=
    for f in "${env_files[@]}"; do
      IFS= read -r -d '' value <"$f" || true
      line=$(dotenv_line "${f##*/}" "$value")
      out+=$line$'\n'
    done
    if [[ -t 1 ]]; then
      echo "secret: values shown; they may stay in your scrollback" >&2
    fi
    printf '%s' "$out"
    exit 0
    ;;
  run)
    shift
    quiet=false
    positional=()
    while (($#)); do
      case $1 in
        -q | --quiet)
          quiet=true
          shift
          ;;
        --)
          shift
          break
          ;;
        -*) die "unknown argument $1" ;;
        *)
          positional+=("$1")
          shift
          ;;
      esac
    done
    ((${#positional[@]} == 2 && $# > 0)) || die "usage: secret run [--quiet] <app> <profile> -- <command...>"
    need_app_profile "${positional[@]}"
    if [[ -e .env ]]; then
      $quiet || echo "secret: ./.env exists, so nothing from ${positional[0]} ${positional[1]} is added" >&2
      exec "$@"
    fi
    load_env_files "${positional[@]}"
    for f in "${env_files[@]}"; do
      name=${f##*/}
      [[ $name =~ ^[A-Z][A-Z0-9_]*$ ]] || continue
      [[ -n ${!name+set} ]] && continue
      IFS= read -r -d '' value <"$f" || true
      export "$name=$value"
    done
    exec "$@"
    ;;
esac

if ((EUID != 0)) && [[ ! -w $dir ]]; then
  exec sudo -- "$(readlink -f "$0")" "$@"
fi
export SOPS_AGE_KEY_FILE=$key

# X25519 only: age 1.4's keygen makes post-quantum keys unless given -pq=false.
recipient_pattern='^age1[02-9ac-hj-np-z]{58}$'

valid_name() {
  [[ $1 =~ ^[A-Za-z0-9_-]+$ && $1 != sops ]] || die "invalid name '$1': use letters, digits, - and _"
  [[ $1 != app-env ]] || die "app-env is reserved for the app env registry"
  [[ $1 != agent-access ]] || die "agent-access is reserved for the list of secrets agents may read"
}

has_key() {
  [[ -s $file ]] && NAME=$1 yq -e 'has(strenv(NAME))' "$file" >/dev/null 2>&1
}

need_unlocked() {
  [[ -s $key ]] || die "the secrets are locked; log in, or run 'secret unlock'"
}

do_apply() {
  systemctl restart sops-install-secrets.service || die "sops-install-secrets failed; see journalctl -u sops-install-secrets"
  systemctl is-active --quiet sops-install-secrets.service ||
    die "skipped: $(journalctl -u sops-install-secrets -n 1 -o cat --no-pager)"
  echo "Deployed to /run/secrets" >&2
  if [[ -r $config ]]; then
    while read -r name path; do
      [[ -e $path ]] || echo "secret: $name isn't in $file, so it stays undeployed" >&2
    done < <(jq -r '.secrets | to_entries[] | "\(.value.key) \(.value.path)"' "$config")
    # Services skipped while their secrets were missing don't start on their own.
    mapfile -t units < <(jq -r '.units[]' "$config")
    for unit in "${units[@]}"; do
      systemctl start "$unit" || echo "secret: $unit didn't start; see journalctl -u $unit" >&2
    done
  fi
  sync_agents
}

need_rules() {
  [[ -s $rules ]] || die "no $rules yet; run secret init first"
}

run_sops() {
  sops --config "$rules" "$@"
}

# Prints the value as a JSON string on stdout, for piping straight into sops.
read_value() {
  local name=$1 source=$2 value confirm
  if [[ -n $source ]]; then
    [[ -r $source ]] || die "can't read $source"
    jq -Rs . <"$source"
  elif [[ -t 0 ]]; then
    read -rsp "Value for $name: " value </dev/tty
    echo >&2
    read -rsp "Again: " confirm </dev/tty
    echo >&2
    [[ $value == "$confirm" ]] || die "values differ"
    [[ -n $value ]] || die "empty value"
    printf '%s' "$value" | jq -Rs .
  else
    jq -Rs 'rtrimstr("\n")' | jq -e 'select(length > 0)' || die "empty value"
  fi
}

# Stores the JSON string on stdin as the value of one top-level name.
store_json() {
  local name=$1 tmp
  need_rules
  if [[ -s $file ]]; then
    run_sops set --value-stdin "$file" "[\"$name\"]"
  else
    tmp=$(mktemp "$dir/.secrets.XXXXXX")
    if ! jq --arg name "$name" '{($name): .}' |
      run_sops encrypt --filename-override "$file" --input-type json --output-type yaml /dev/stdin >"$tmp"; then
      rm -f "$tmp"
      die "encryption failed"
    fi
    mv "$tmp" "$file"
  fi
}

set_value() {
  local json
  json=$(read_value "$1" "$2")
  printf '%s' "$json" | store_json "$1"
}

# The registered app profiles, as a JSON array of {app, profile}; empty while locked.
registry_json() {
  if [[ -s $key ]] && has_key app-env; then
    sops decrypt --extract '["app-env"]' "$file" || die "couldn't decrypt the app env registry"
  else
    echo '[]'
  fi
}

declared_json() {
  if [[ -r $config ]]; then
    jq -c '[.secrets[].key]' "$config"
  else
    echo '[]'
  fi
}

present_json() {
  if [[ -s $file ]]; then
    yq -o json -I0 '[keys | .[] | select(. != "sops" and . != "app-env" and . != "agent-access")]' "$file"
  else
    echo '[]'
  fi
}

# Refuses members {rest: VAR} that would make the registry ambiguous; reads $registry.
check_registry() {
  local overlap clash
  overlap=$(printf '%s' "$registry" | jq -r --arg app "$1" --arg profile "$2" -L "$jq_lib" \
    'include "app-env"; overlaps($app; $profile)[]')
  [[ -z $overlap ]] || die "$1-$2- overlaps the registered app profile '$overlap', so names would be ambiguous; nothing was added"
  clash=$(printf '%s' "$registry" | jq -r --arg app "$1" --arg profile "$2" --argjson add "$3" -L "$jq_lib" \
    'include "app-env"; clashes($app; $profile; $add) | join(" ")')
  [[ -z $clash ]] || die "$1 $2 already gives $clash under another name; remove that one first. Nothing was added"
}

save_registry() {
  printf '%s' "$registry" | jq -c --arg app "$1" --arg profile "$2" --argjson add "$3" --argjson drop "$4" -L "$jq_lib" \
    'include "app-env"; register($app; $profile; $add; $drop)' | jq -Rs 'rtrimstr("\n")' | store_json app-env
}

# The names agents may read, as a JSON array; empty while locked.
agents_json() {
  if [[ -s $key ]] && has_key agent-access; then
    sops decrypt --extract '["agent-access"]' "$file" || die "couldn't decrypt the list of secrets agents may read"
  else
    echo '[]'
  fi
}

save_agents() {
  printf '%s' "$1" | jq -c 'unique' | jq -Rs 'rtrimstr("\n")' | store_json agent-access
}

need_agents() {
  [[ -n $agents_dir ]] || die "this host doesn't mirror secrets for agents; set secrets.agents.owner"
}

# The mirror itself is never replaced, since each sandbox mounts that directory.
agents_dir_ok() {
  [[ -n $agents_dir && -d $agents_dir && ! -L $agents_dir ]]
}

clear_agents() {
  agents_dir_ok || return 0
  find "$agents_dir" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
}

# Takes a name valid_name accepted, so it is one plain path component.
drop_agent() {
  agents_dir_ok || return 0
  rm -rf -- "${agents_dir:?}/$1"
}

# Mirrors exactly the opted-in secrets that are in the file, and deletes everything else there.
sync_agents() {
  [[ -n $agents_dir ]] || return 0
  agents_dir_ok || die "$agents_dir is missing or a link; it comes from secrets.agents in the host's configuration"
  if [[ ! -s $key || ! -s $file ]]; then
    clear_agents
    return 0
  fi
  local allowed path name tmp
  local -a keep
  local -A wanted=()
  allowed=$(agents_json)
  mapfile -t keep < <(jq -nr --argjson allowed "$allowed" --argjson present "$(present_json)" \
    '$allowed[] | strings | select(test("^[A-Za-z0-9_-]+$")) | select(. as $n | $present | index($n))')
  for name in "${keep[@]}"; do
    wanted[$name]=1
  done
  while IFS= read -r -d '' path; do
    name=${path##*/}
    if [[ -z ${wanted[$name]-} || -L $path || ! -f $path ]]; then
      rm -rf -- "$path"
    fi
  done < <(find "$agents_dir" -mindepth 1 -maxdepth 1 -print0)
  for name in "${keep[@]}"; do
    tmp=$(mktemp "$agents_dir/.$name.XXXXXX")
    if ! sops decrypt --extract "[\"$name\"]" "$file" >"$tmp"; then
      rm -f -- "$tmp"
      rm -f -- "${agents_dir:?}/$name"
      echo "secret: couldn't decrypt $name, so agents can't read it" >&2
      continue
    fi
    chown -- "$agents_owner" "$tmp"
    chmod 0400 "$tmp"
    mv -fT -- "$tmp" "$agents_dir/$name"
  done
  if ((${#keep[@]})); then
    echo "Mirrored for agents to $agents_dir: ${keep[*]}" >&2
  fi
}

# Prints the app env classification of the given names, as JSON lines.
classify() {
  local present registry declared
  present=$1
  registry=$(registry_json)
  declared=$(declared_json)
  jq -nc -L "$jq_lib" --argjson present "$present" --argjson registry "$registry" --argjson declared "$declared" \
    'include "app-env"; app_env($present; $registry; $declared)'
}

parse_source() {
  source=
  identity=
  env_app=
  env_profile=
  allow_agents=false
  while (($#)); do
    case $1 in
      --allow-agents)
        allow_agents=true
        shift
        ;;
      --file)
        source=${2:?--file needs a path}
        shift 2
        ;;
      --identity)
        identity=${2:?--identity needs a path}
        shift 2
        ;;
      --env)
        env_app=${2:?--env needs an app and a profile}
        env_profile=${3:?--env needs an app and a profile}
        shift 3
        ;;
      *) die "unknown argument $1" ;;
    esac
  done
}

host_recipient() {
  yq -r '.creation_rules[0].age' "$rules" | cut -d, -f1
}

# Finishes a migration whose shred was interrupted: the plain copy is no longer a key, so the
# wrap is authenticated and checked against the configuration and the file instead.
finish_migration() {
  local keydir host
  keydir=$(dirname "$key")
  mkdir -p "$keydir"
  stage=$(mktemp -d "$keydir/migrate.XXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  secret-unlock unwrap-to "$stage/key.txt" || die "not finished; $legacy is unchanged"
  host=$(age-keygen -y "$stage/key.txt")
  [[ $host == "$(host_recipient)" ]] || die "$sealed doesn't hold this host's recipient; $legacy is unchanged"
  if [[ -s $file ]]; then
    SOPS_AGE_KEY_FILE=$stage/key.txt sops decrypt "$file" >/dev/null 2>&1 ||
      die "$sealed doesn't decrypt $file; $legacy is unchanged"
  fi
  exec 9>"$keydir/.lock"
  flock 9
  if [[ -s $key ]]; then
    [[ $(age-keygen -y "$key") == "$host" ]] || die "a different host key is unlocked; $legacy is unchanged"
  else
    mv "$stage/key.txt" "$key"
  fi
  flock -u 9
}

remind_apply() {
  echo "Run 'secret apply' to deploy it; services that use it restart." >&2
}

cmd=$1
shift
case $cmd in
  agent-vault)
    ((EUID == 0)) || die "only root can manage the agent vault"
    if [[ ${1-} == audit ]]; then
      (($# == 1)) || die "usage: secret agent-vault audit"
      exec journalctl -o cat -u agent-broker-vault.service -u agent-vault-browser.service
    fi
    exec @agentVault@ --owner "$@"
    ;;
  init)
    recovery=${1:?usage: secret init <recovery-recipient>}
    [[ $recovery =~ $recipient_pattern ]] || die "not an age public key: $recovery"
    [[ -e $rules ]] && die "$rules exists; use recipient-add"
    mkdir -p "$dir" "$(dirname "$key")"
    chmod 0700 "$dir" "$(dirname "$key")"
    if [[ $unlock == true ]]; then
      [[ -e $sealed ]] && die "$sealed exists; use rewrap to change its password"
      mkdir -p "$(dirname "$sealed")"
      chmod 0700 "$(dirname "$sealed")"
      [[ -s $key ]] || age-keygen -pq=false -o "$key" 2>/dev/null
      secret-unlock init || die "the host key isn't wrapped yet; run init again"
      echo "Created the host key, wrapped in $sealed" >&2
    elif [[ ! -s $key ]]; then
      age-keygen -pq=false -o "$key" 2>/dev/null
      echo "Created the host key $key" >&2
    fi
    host=$(age-keygen -y "$key")
    HOST=$host RECOVERY=$recovery yq -n '.creation_rules = [{"path_regex": "secrets\\.yaml$", "age": strenv(HOST) + "," + strenv(RECOVERY)}]' >"$rules"
    echo "Host recipient: $host"
    echo "Wrote $rules"
    ;;
  list)
    if [[ $unlock == true && -e $legacy ]]; then
      echo "secret: the host key is still plain in $legacy; run 'secret migrate'" >&2
    fi
    if [[ $unlock == true && -e $(dirname "$sealed")/rewrap-pending ]]; then
      echo "secret: the login password changed but the key keeps its old wrap; run 'secret rewrap'" >&2
    fi
    declared=()
    if [[ -r $config ]]; then
      mapfile -t declared < <(jq -r '.secrets | to_entries[] | "\(.value.key) \(.value.kind) \(.value.path)"' "$config")
    fi
    present=()
    if [[ -s $file ]]; then
      mapfile -t present < <(yq -r 'keys | .[] | select(. != "sops" and . != "app-env" and . != "agent-access")' "$file")
    fi
    declare -A agent_ok=()
    agents_state=-
    if [[ -n $agents_dir ]]; then
      if [[ -s $key ]]; then
        agents_state=no
        while read -r name; do
          agent_ok[$name]=1
        done < <(agents_json | jq -r '.[]')
      else
        agents_state='?'
      fi
    fi
    agents_of() {
      if [[ -n ${agent_ok[$1]-} ]]; then echo yes; else echo "$agents_state"; fi
    }
    printf '%-32s %-7s %-8s %-8s %s\n' NAME KIND IN-FILE DEPLOYED AGENTS
    declare -A seen=()
    while read -r name app profile var; do
      seen[$name]=1
      deployed=no
      [[ $app != - && -e $app_env_dir/$app/$profile/$var ]] && deployed=yes
      kind="env"
      [[ $app == - ]] && kind=invalid
      printf '%-32s %-7s %-8s %-8s %s\n' "$name" "$kind" yes "$deployed" "$(agents_of "$name")"
    done < <(classify "$(present_json)" | jq -r 'select(.declared | not) | select(.skip | not) // {name, app: "-", profile: "-", var: "-"} | "\(.name) \(.app) \(.profile) \(.var)"')
    for entry in "${declared[@]}"; do
      read -r name kind path <<<"$entry"
      [[ -n ${seen[$name]-} ]] && continue
      seen[$name]=1
      in_file=no
      has_key "$name" && in_file=yes
      deployed=no
      [[ -e $path ]] && deployed=yes
      printf '%-32s %-7s %-8s %-8s %s\n' "$name" "$kind" "$in_file" "$deployed" "$(agents_of "$name")"
    done
    for name in "${present[@]}"; do
      [[ -n ${seen[$name]-} ]] || printf '%-32s %-7s %-8s %-8s %s\n' "$name" - yes - "$(agents_of "$name")"
    done
    ;;
  add)
    need_unlocked
    name=${1:?usage: secret add <name> [--file PATH] [--env <app> <profile>] [--allow-agents]}
    shift
    valid_name "$name"
    parse_source "$@"
    has_key "$name" && die "$name exists; use rotate"
    $allow_agents && need_agents
    if [[ -n $env_app ]]; then
      need_app_profile "$env_app" "$env_profile"
      rest=${name#"$env_app-$env_profile-"}
      [[ $rest != "$name" ]] || die "$name doesn't start with $env_app-$env_profile-"
      [[ $rest =~ ^[a-z][a-z0-9]*(-[a-z0-9]+)*$ ]] ||
        die "'$rest' isn't lowercase kebab-case starting with a letter, so it has no env name"
      var=${rest^^}
      var=${var//-/_}
      add=$(jq -nc --arg rest "$rest" --arg var "$var" '{($rest): $var}')
      registry=$(registry_json)
      check_registry "$env_app" "$env_profile" "$add"
    fi
    set_value "$name" "$source"
    if [[ -n $env_app ]]; then
      save_registry "$env_app" "$env_profile" "$add" '[]'
      echo "Added $name to $file as $env_app $env_profile's $var" >&2
    else
      echo "Added $name to $file" >&2
    fi
    if $allow_agents; then
      save_agents "$(agents_json | jq -c --arg n "$name" '. + [$n]')"
      echo "Agents may read $name once it is applied, at $agents_dir/$name" >&2
    fi
    remind_apply
    ;;
  rotate)
    need_unlocked
    name=${1:?usage: secret rotate <name> [--file PATH]}
    shift
    valid_name "$name"
    parse_source "$@"
    $allow_agents && die "use secret allow-agents $name"
    has_key "$name" || die "$name isn't in $file; use add"
    set_value "$name" "$source"
    echo "Replaced $name. Revoke the old value at its provider once the new one works." >&2
    remind_apply
    ;;
  remove)
    need_unlocked
    name=${1:?usage: secret remove <name>}
    valid_name "$name"
    has_key "$name" || die "$name isn't in $file"
    need_rules
    run_sops unset "$file" "[\"$name\"]"
    registry=$(registry_json)
    if printf '%s' "$registry" | jq -e --arg n "$name" -L "$jq_lib" \
      'include "app-env"; [.[] | prefix_of as $p | (.vars // {} | keys[]) | $p + .] | index($n)' >/dev/null; then
      save_registry - - '{}' "[\"$name\"]"
    fi
    drop_agent "$name"
    agents=$(agents_json)
    if printf '%s' "$agents" | jq -e --arg n "$name" 'index($n)' >/dev/null; then
      save_agents "$(printf '%s' "$agents" | jq -c --arg n "$name" '. - [$n]')"
    fi
    echo "Removed $name. Remove its declaration from the flake too, or its services stay stopped." >&2
    remind_apply
    ;;
  allow-agents)
    name=${1:?usage: secret allow-agents <name>}
    (($# == 1)) || die "usage: secret allow-agents <name>"
    valid_name "$name"
    need_agents
    need_unlocked
    has_key "$name" || die "$name isn't in $file"
    save_agents "$(agents_json | jq -c --arg n "$name" '. + [$n]')"
    sync_agents
    echo "Agents may read $name at $agents_dir/$name" >&2
    ;;
  deny-agents)
    name=${1:?usage: secret deny-agents <name>}
    (($# == 1)) || die "usage: secret deny-agents <name>"
    valid_name "$name"
    need_agents
    drop_agent "$name"
    need_unlocked
    agents=$(agents_json)
    if printf '%s' "$agents" | jq -e --arg n "$name" 'index($n)' >/dev/null; then
      save_agents "$(printf '%s' "$agents" | jq -c --arg n "$name" '. - [$n]')"
      echo "Agents can no longer read $name" >&2
    else
      echo "Agents weren't allowed to read $name" >&2
    fi
    ;;
  show)
    name=${1:?usage: secret show <name>}
    valid_name "$name"
    has_key "$name" || die "$name isn't in $file"
    need_unlocked
    if [[ -t 1 ]]; then
      echo "secret: value shown; it may stay in your scrollback" >&2
    fi
    sops decrypt --extract "[\"$name\"]" "$file" || die "couldn't decrypt $name"
    if [[ -t 1 ]]; then
      echo
    fi
    ;;
  import)
    need_unlocked
    need_rules
    (($# >= 3)) || die "usage: secret import <app> <profile> <file|-> [--replace] [--var-prefix PREFIX_]"
    app=$1 profile=$2 src=$3
    shift 3
    need_app_profile "$app" "$profile"
    replace=false
    var_prefix=
    while (($#)); do
      case $1 in
        --replace)
          replace=true
          shift
          ;;
        --var-prefix)
          var_prefix=${2:?--var-prefix needs a prefix, such as SOCIAL_HUB_}
          shift 2
          ;;
        *) die "unknown argument $1" ;;
      esac
    done
    [[ -z $var_prefix || $var_prefix =~ ^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*_$ ]] ||
      die "invalid --var-prefix '$var_prefix': use UPPER_SNAKE_CASE ending in _, such as SOCIAL_HUB_"
    [[ $src == - || -r $src ]] || die "can't read $src"
    if [[ $src == - ]]; then
      parsed=$(jq -Rs -c -L "$jq_lib" 'include "app-env"; try {vars: dotenv} catch {error: .}')
    else
      parsed=$(jq -Rs -c -L "$jq_lib" 'include "app-env"; try {vars: dotenv} catch {error: .}' <"$src")
    fi
    err=$(printf '%s' "$parsed" | jq -r '.error // empty')
    [[ -z $err ]] || die "$src: $err; nothing was imported"
    # Each line: the variable and the rest of its secret name after <app>-<profile>-.
    mapfile -t pairs < <(printf '%s' "$parsed" | jq -r --arg p "$var_prefix" '.vars | keys_unsorted[]
      | (if $p != "" and startswith($p) and length > ($p | length) then .[($p | length):] else . end) as $s
      | "\(.) \($s | ascii_downcase | gsub("_"; "-"))"')
    ((${#pairs[@]})) || die "$src has no variables"
    dupes=$(printf '%s\n' "${pairs[@]}" | cut -d' ' -f2 | sort | uniq -d | tr '\n' ' ')
    [[ -z $dupes ]] || die "two variables would share the secret $app-$profile-${dupes% }; nothing was imported"
    add=$(printf '%s\n' "${pairs[@]}" | jq -Rsc 'split("\n") | map(select(. != "") | split(" ") | {key: .[1], value: .[0]}) | from_entries')
    registry=$(registry_json)
    check_registry "$app" "$profile" "$add"
    declared_names=$(declared_json)
    names=()
    existing=()
    for pair in "${pairs[@]}"; do
      read -r var rest <<<"$pair"
      name=$app-$profile-$rest
      if printf '%s' "$declared_names" | jq -e --arg n "$name" 'index($n)' >/dev/null; then
        die "$var would be $name, which is declared as a host or broker secret; nothing was imported"
      fi
      has_key "$name" && existing+=("$name")
      names+=("$name")
    done
    if ((${#existing[@]})) && ! $replace; then
      die "already in the file: ${existing[*]}; pass --replace to overwrite them. Nothing was imported"
    fi
    for pair in "${pairs[@]}"; do
      read -r var rest <<<"$pair"
      printf '%s' "$parsed" | jq --arg k "$var" '.vars[$k]' | store_json "$app-$profile-$rest"
    done
    save_registry "$app" "$profile" "$add" '[]'
    echo "Imported ${#names[@]} variables for $app $profile: ${names[*]}" >&2
    if [[ $src != - ]]; then
      echo "Once 'secret run $app $profile' works, delete $src: while a .env sits in the working directory, secret run adds nothing." >&2
    fi
    remind_apply
    ;;
  edit)
    need_unlocked
    need_rules
    [[ -s $file ]] || die "no $file yet; use add"
    run_sops edit "$file"
    remind_apply
    ;;
  recipients)
    need_rules
    yq -r '.creation_rules[0].age' "$rules" | tr ',' '\n'
    ;;
  recipient-add)
    need_unlocked
    recipient=${1:?usage: secret recipient-add <recipient>}
    [[ $recipient =~ $recipient_pattern ]] || die "not an age public key: $recipient"
    need_rules
    if yq -r '.creation_rules[0].age' "$rules" | tr ',' '\n' | grep -qxF "$recipient"; then
      die "already a recipient"
    fi
    R=$recipient yq -i '.creation_rules[0].age += "," + strenv(R)' "$rules"
    [[ -s $file ]] && run_sops updatekeys --yes "$file"
    echo "Added $recipient" >&2
    ;;
  rekey)
    parse_source "$@"
    [[ -n $identity ]] && export SOPS_AGE_KEY_FILE=$identity
    [[ -n $identity ]] || need_unlocked
    need_rules
    [[ -s $file ]] || die "no $file yet"
    run_sops updatekeys --yes "$file"
    ;;
  apply)
    do_apply
    ;;
  unlock)
    [[ $unlock == true ]] || die "this host doesn't wrap its key"
    secret-unlock unlock || die "not unlocked"
    do_apply
    ;;
  lock)
    [[ $unlock == true ]] || die "this host doesn't wrap its key"
    if [[ $vault_enabled == true ]]; then
      systemctl stop agent-broker-vault.service agent-vault-browser.service
    fi
    clear_agents
    secret-unlock lock
    systemctl restart sops-install-secrets.service || true
    echo "Locked: every secret is withdrawn until the next login or 'secret unlock'" >&2
    ;;
  reset-key)
    [[ $unlock == true ]] || die "this host doesn't wrap its key"
    parse_source "$@"
    [[ -n $identity ]] || die "usage: secret reset-key --identity <recovery key file>"
    need_rules
    if [[ -s $file ]]; then
      SOPS_AGE_KEY_FILE=$identity sops decrypt "$file" >/dev/null 2>&1 ||
        die "$identity doesn't decrypt $file; nothing was changed"
    fi
    keydir=$(dirname "$key")
    mkdir -p "$keydir"
    # Staged on the key's ramfs; the live key, wrap, rules and file stay until everything checks out.
    stage=$(mktemp -d "$keydir/reset.XXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    age-keygen -pq=false -o "$stage/key.txt" 2>/dev/null
    secret-unlock wrap-into "$stage/key.txt" "$stage/key.sealed" || die "not wrapped; nothing was changed"
    old_host=$(yq -r '.creation_rules[0].age' "$rules" | cut -d, -f1)
    new_host=$(age-keygen -y "$stage/key.txt")
    mkdir "$stage/data"
    OLD=$old_host NEW=$new_host yq '.creation_rules[0].age |= sub(strenv(OLD), strenv(NEW))' "$rules" >"$stage/data/.sops.yaml"
    if [[ -s $file ]]; then
      cp "$file" "$stage/data/secrets.yaml"
      SOPS_AGE_KEY_FILE=$identity sops --config "$stage/data/.sops.yaml" updatekeys --yes "$stage/data/secrets.yaml" ||
        die "re-encryption failed; nothing was changed"
      SOPS_AGE_KEY_FILE=$stage/key.txt sops decrypt "$stage/data/secrets.yaml" >/dev/null 2>&1 ||
        die "the new host key doesn't decrypt the re-encrypted file; nothing was changed"
    fi
    # Every intermediate state stays decryptable with the recovery key, so an interrupted
    # commit is finished by running reset-key again.
    exec 9>"$keydir/.lock"
    flock 9
    cp "$stage/key.sealed" "$sealed.new"
    cp "$stage/data/.sops.yaml" "$rules.new"
    [[ -s $file ]] && cp "$stage/data/secrets.yaml" "$file.new"
    [[ -e $sealed ]] && cp "$sealed" "$sealed.old"
    [[ -s $file ]] && mv "$file.new" "$file"
    mv "$rules.new" "$rules"
    mv "$sealed.new" "$sealed"
    mv "$stage/key.txt" "$key"
    rm -f -- "$sealed.old"
    flock -u 9
    echo "Replaced the host key $old_host with $new_host" >&2
    if [[ $vault_enabled == true ]]; then
      systemctl try-restart agent-broker-vault.service
    fi
    do_apply
    ;;
  migrate)
    [[ $unlock == true ]] || die "this host doesn't wrap its key"
    [[ -e $legacy ]] || die "no plain host key at $legacy to migrate"
    need_rules
    if [[ -e $sealed ]] && ! age-keygen -y "$legacy" >/dev/null 2>&1; then
      finish_migration
      host=$(host_recipient)
    else
      host=$(age-keygen -y "$legacy") || die "$legacy isn't an age key"
      # The host recipient is always the first; the others, like the recovery key, must never be unwrapped here.
      [[ $(host_recipient) == "$host" ]] || die "$legacy isn't this host's recipient in $rules"
      if [[ -s $file ]]; then
        SOPS_AGE_KEY_FILE=$legacy sops decrypt "$file" >/dev/null 2>&1 || die "$legacy doesn't decrypt $file"
      fi
      secret-unlock migrate "$legacy" || die "not migrated; $legacy is unchanged"
      [[ $(age-keygen -y "$key") == "$host" ]] || die "the unlocked key isn't $host; $legacy is unchanged"
      if [[ -s $file ]]; then
        sops decrypt "$file" >/dev/null 2>&1 || die "the wrapped key doesn't decrypt $file; $legacy is unchanged"
      fi
    fi
    shred -u "$legacy" || die "wrapped, but $legacy wasn't deleted; run 'secret migrate' again"
    sync -f "$(dirname "$legacy")"
    echo "Wrapped the host key $host in $sealed and deleted $legacy" >&2
    do_apply
    ;;
  rewrap)
    [[ $unlock == true ]] || die "this host doesn't wrap its key"
    secret-unlock rewrap || die "not rewrapped; the key keeps its old wrap"
    echo "Rewrapped $sealed" >&2
    do_apply
    ;;
  backup)
    dest=${1:?usage: secret backup <dir>}
    [[ -d $dest ]] || die "$dest isn't a directory"
    [[ -s $file ]] || die "no $file yet"
    stamp=$(date +%Y%m%d-%H%M%S)
    host=$(cat /proc/sys/kernel/hostname)
    cp --no-clobber "$file" "$dest/secrets-$host-$stamp.yaml"
    [[ -s $rules ]] && cp --no-clobber "$rules" "$dest/sops-$host-$stamp.yaml"
    echo "Copied the encrypted file to $dest/secrets-$host-$stamp.yaml" >&2
    ;;
  restore)
    src=${1:?usage: secret restore <file> [--identity PATH]}
    shift
    parse_source "$@"
    [[ -n $identity ]] && export SOPS_AGE_KEY_FILE=$identity
    need_rules
    yq -e '.sops.mac' "$src" >/dev/null 2>&1 || die "$src isn't a sops-encrypted YAML file"
    staging=$(mktemp -d "$dir/.restore.XXXXXX")
    cp "$src" "$staging/secrets.yaml"
    if ! run_sops updatekeys --yes "$staging/secrets.yaml"; then
      rm -rf "$staging"
      die "re-encryption failed; pass --identity with a key the backup was encrypted to"
    fi
    [[ -e $file ]] && mv "$file" "$file.$(date +%Y%m%d-%H%M%S).bak"
    mv "$staging/secrets.yaml" "$file"
    rmdir "$staging"
    echo "Restored $file" >&2
    remind_apply
    ;;
  *)
    usage >&2
    exit 1
    ;;
esac
