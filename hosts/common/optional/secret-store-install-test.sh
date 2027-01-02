# shellcheck shell=bash
# Runs the Blood and Bash installers on the same stores in a private /run and compares what each
# leaves there, what it hands sops-install-secrets, which units it stops and how it exits.
set -euo pipefail

store=/var/lib/secrets
age-keygen -o key.txt 2>/dev/null
age-keygen -o other.txt 2>/dev/null
cat >plain.yaml <<'YAML'
token: t
broker: b
app-dev-good-key: v
app-dev-bad: v
app-prod-same: v
app-prod-other-same: v
unregistered: v
app-env: '[{"app":"app","profile":"dev","vars":{"good-key":"GOOD_KEY","bad":"not valid","gone":"GONE"}},{"app":"app","profile":"prod","vars":{"same":"SAME","other-same":"SAME"}}]'
YAML
encrypt() { sops encrypt --age "$(age-keygen -y key.txt)" --input-type yaml --output-type yaml "$1"; }
encrypt plain.yaml >full.yaml
grep -v '^broker' plain.yaml >fewer.yaml
encrypt fewer.yaml >missing.yaml
grep -v '^app-env' plain.yaml >noapps.yaml
encrypt noapps.yaml >noapps.enc.yaml
: >empty
ln -s /run/key.txt linked
ln -s /nowhere dangling
echo 'root:x:0:0::/:/noshell' >passwd
echo 'root:x:0:' >group

# A systemctl, run as root of a user namespace, and an installer that leaves what the real one does.
run() {
  local version=$1 step=$2 key=$3 file=$4 fail=$5 before=$6 out=$PWD/out/$1 passwd=${7:-passwd}
  mkdir -p "$out" lib/secrets
  rm -rf lib/secrets/*
  [[ $file == none ]] || cp -P "$file" lib/secrets/secrets.yaml
  # shellcheck disable=SC2016
  bwrap --unshare-user --uid 0 --gid 0 --tmpfs / --ro-bind /nix/store /nix/store --dev /dev --proc /proc --dir /run --dir /tmp \
    --ro-bind "$passwd" /etc/passwd --ro-bind group /etc/group \
    --dir "$store" --bind lib/secrets "$store" --bind "$out" /out --setenv FAIL "$fail" --setenv HOME / \
    --ro-bind-try "$key" /run/key.txt \
    "$BASH" -c '
      set -u
      if [[ '"$before"' == deployed ]]; then
        mkdir -p /run/secrets.d/{1,2}/app-env/app/old /run/secrets-agents/nested
        for generation in 1 2; do
          for name in token broker elsewhere app-env/app/old/GONE; do echo "$generation" >"/run/secrets.d/$generation/$name"; done
        done
        ln -s /run/secrets.d/2 /run/secrets
        echo x >/run/secrets.d/age-keys.txt
        echo x >/run/secrets-agents/token
        echo x >/run/secrets-agents/.hidden
      fi
      echo "== '"$step"'" >>/out/log
      '"$(cat commands/"$version-$step")"' 2>>/out/stderr
      echo "exit $?" >>/out/log
      cd /run
      find . -mindepth 1 \( -name key.txt -prune -o -printf "%p %y %m %s %l\n" \) | sort >>/out/log'
}

compare() {
  local name=$1 version
  shift
  rm -rf out
  for version in bash blood; do run "$version" "$@"; done
  # Only Blood names the program that failed.
  sed -i -E -e 's/^(secrets|secrets-install): //' -e '/^sops-install-secrets exited with/d' out/*/stderr
  if ! diff -r -x stderr -x units.raw out/bash out/blood; then
    printf 'FAIL %s\n' "$name" >&2
    head -n 20 out/*/stderr >&2
    exit 1
  fi
  [[ $(grep -c . out/bash/stderr) == "$(grep -c . out/blood/stderr)" ]] || {
    printf 'FAIL %s: different messages\n' "$name" >&2
    head -n 20 out/*/stderr >&2
    exit 1
  }
  # Only a store that stays deployed keeps what was there before.
  if [[ $name != 'check: '* || $(grep ^exit out/blood/log) == 'exit 1' ]] && grep 'secrets.d/age-keys' out/*/log >&2; then
    printf 'FAIL %s: a copy of the host key was left behind\n' "$name" >&2
    exit 1
  fi
  printf 'ok %s (%s)\n' "$name" "$(grep ^exit out/blood/log)"
}

expect() {
  grep -qF -- "$1" out/blood/log || {
    printf 'FAIL expected in the log: %s\n' "$1" >&2
    cat out/blood/log >&2
    exit 1
  }
}

compare 'check: key and file' ready key.txt full.yaml 0 deployed
expect 'exit 0'
expect './secrets.d/2/token'
compare 'check: no key' ready none full.yaml 0 deployed
expect 'exit 1'
expect './secrets.d/2/elsewhere'
if grep -E '^\./.*(token|broker|app-env|hidden|nested)' out/blood/log; then
  echo 'FAIL secrets were left behind' >&2
  exit 1
fi
compare 'check: no file' ready key.txt none 0 deployed
compare 'check: empty file' ready key.txt empty 0 deployed
compare 'check: the file is a link' ready key.txt linked 0 deployed
expect 'exit 0'
compare 'check: the file is a dangling link' ready key.txt dangling 0 deployed
expect 'exit 1'
compare 'check: nothing deployed yet' ready none none 0 fresh

compare 'install: first deployment' install key.txt full.yaml 0 fresh
expect './secrets.d/3/app-env/app/dev/GOOD_KEY'
expect './secrets.d/3/app-env/app/dev d 500'
compare 'install: over an earlier one' install key.txt full.yaml 0 deployed
compare 'install: a declared secret is missing' install key.txt missing.yaml 0 deployed
grep -qx 'stop --no-block broker.service' out/blood/units
compare 'install: no app registry' install key.txt noapps.enc.yaml 0 deployed
compare 'install: registry for another key' install other.txt full.yaml 0 deployed
compare 'install: sops-install-secrets fails' install key.txt full.yaml 7 deployed
expect 'exit 7'
compare 'install: the app env owner is unknown' install key.txt full.yaml 0 deployed empty
expect './secrets.d/3/app-env/app/dev d 500'
expect 'exit 1'
