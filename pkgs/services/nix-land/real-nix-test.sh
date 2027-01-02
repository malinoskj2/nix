# shellcheck shell=bash
# Needs a Nix daemon, so it runs by hand rather than in a build:
#   bash pkgs/services/nix-land/real-nix-test.sh pkgs/services/nix-land/nix-land.sh pkgs/services/nix-land/structure.nix pkgs/services/nix-land/build-budget.sh
# The first argument can also be the built nix-land program. git-repo-guard must be on PATH. It builds only trivial /bin/sh derivations of its own fixture.
set -euo pipefail

script_in=$(realpath "$1")
structure=$(realpath "$2")
budget=$(realpath "${3:-$(dirname "$script_in")/build-budget.sh}")
root=$(mktemp -d "${TMPDIR:-/tmp}/nix-land-real.XXXXXX")
trap 'chmod -R u+w "$root"; rm -rf "$root"' EXIT
cd "$root"
script=$root/nix-land
if [[ $script_in == *.sh ]]; then
  cat "$budget" "$script_in" >"$script"
else
  printf 'exec %q "$@"\n' "$script_in" >"$script"
fi
export HOME=$root/home GIT_CONFIG_NOSYSTEM=1 TMPDIR=$root/tmp NIX_LAND_STRUCTURE=$structure
mkdir -p "$HOME" "$TMPDIR"
git config --global user.name test
git config --global user.email test@example.com
git config --global init.defaultBranch main

# Each probe adds a check only when the evaluation can see something outside the pinned flake.
write_flake() {
  local extra_hosts=$1 extra_checks=$2 extra_pkgs=${3:-'{ }'} extra_apps=${4:-'{ }'}
  cat >nix/flake.nix <<NIX
{
  outputs = { self }:
    let
      drv = name: script: derivation { inherit name; system = "x86_64-linux"; builder = "/bin/sh"; args = [ "-c" script ]; };
      host = system: { pkgs.stdenv.hostPlatform.system = system; config.system.build.toplevel = drv "toplevel" "echo > \$out"; };
      probes =
        (if builtins ? currentSystem then { impure-current-system = drv "p1" "echo > \$out"; } else { })
        // (if builtins.getEnv "NIX_LAND_PURITY_PROBE" != "" then { impure-env = drv "p2" "echo > \$out"; } else { });
    in {
      packages.x86_64-linux = { a = drv "a" "echo > \$out"; } // $extra_pkgs;
      devShells.x86_64-linux.default = drv "shell" "echo > \$out";
      apps.x86_64-linux = { run = { type = "app"; program = "\${drv "run" "echo > \$out"}/bin/run"; }; } // $extra_apps;
      formatter.x86_64-linux = drv "fmt" "echo > \$out";
      overlays.x = final: prev: { };
      nixosConfigurations = { home = host "x86_64-linux"; pi = host "aarch64-linux"; } // $extra_hosts;
      checks.x86_64-linux = probes // {
        no-committed-secrets = drv "secrets" "echo > \$out";
        betterleaks-allowlist = drv "allowlist" "echo > \$out";
        rust-lints-library = drv "rust" "echo > \$out";
        ts-lints = drv "ts" "echo > \$out";
        optional-test = throw "evaluated a test";
        host-home = self.nixosConfigurations.home.config.system.build.toplevel;
      } // $extra_checks;
    };
}
NIX
}

rm -rf nix
git init --quiet nix
echo .tmp/ >nix/.gitignore
write_flake '{ }' '{ }'
git -C nix add -A
git -C nix commit --quiet -m base
rev=$(git -C nix rev-parse HEAD)
flake="git+file://$root/nix?rev=$rev"
export NIX_LAND_PURITY_PROBE=set

# nix-land's listing, as it runs it: pure, and blind to both probes.
listing=$(nix eval --json --pure-eval --no-update-lock-file \
  --expr "($(<"$structure")"$'\n'") { flake = \"$flake\"; system = \"x86_64-linux\"; }")
[[ $(jq -c '[.problems, .checks]' <<<"$listing") == '[[],["betterleaks-allowlist","host-home","no-committed-secrets","optional-test","rust-lints-library","ts-lints"]]' ]] || {
  echo "the pure listing saw outside the flake or found problems: $listing" >&2
  exit 1
}
# An impure listing includes the probes, so their absence above comes from pure evaluation.
impure=$(nix eval --json --no-update-lock-file -f "$structure" \
  --apply "f: f { flake = \"$flake\"; system = \"x86_64-linux\"; }")
[[ $(jq -c .checks <<<"$impure") == '["betterleaks-allowlist","host-home","impure-current-system","impure-env","no-committed-secrets","optional-test","rust-lints-library","ts-lints"]' ]] || {
  echo "the impure probe did not fire: $impure" >&2
  exit 1
}
# Pure evaluation refuses to read a file outside the flake, even one beside it.
echo outside >outside
if nix eval --pure-eval --expr "builtins.readFile $root/outside" 2>/dev/null; then
  echo 'pure evaluation read a file outside the flake' >&2
  exit 1
fi

# The listing stays lazy on hosts and checks, while forcing packages/devShells/apps/formatter.
git -C nix switch --quiet -c lazy
write_flake '{ broken = throw "host evaluated"; }' '{ broken = throw "check evaluated"; }'
git -C nix commit --quiet -am lazy
lazy=$(nix eval --json --pure-eval --no-update-lock-file \
  --expr "($(<"$structure")"$'\n'") { flake = \"git+file://$root/nix?rev=$(git -C nix rev-parse HEAD)\"; system = \"x86_64-linux\"; }")
[[ $(jq -c '[.problems, .checks, .hosts]' <<<"$lazy") == '[[],["betterleaks-allowlist","broken","host-home","no-committed-secrets","optional-test","rust-lints-library","ts-lints"],["broken","home","pi"]]' ]] || {
  echo "the lazy listing failed: $lazy" >&2
  exit 1
}

# Batched eval catches a non-derivation package and a malformed app without evaluating broken hosts.
write_flake '{ broken = throw "host evaluated"; }' '{ }' '{ bad = { }; }' '{ bad = { type = "other"; program = "x"; }; }'
git -C nix commit --quiet -am bad-outputs
bad=$(nix eval --json --pure-eval --no-update-lock-file \
  --expr "($(<"$structure")"$'\n'") { flake = \"git+file://$root/nix?rev=$(git -C nix rev-parse HEAD)\"; system = \"x86_64-linux\"; }")
jq -e '.problems | index("packages.x86_64-linux.bad.drvPath must be a non-empty string") != null and index("apps.x86_64-linux.bad is not an app with a program") != null' <<<"$bad" >/dev/null || {
  echo "batched eval did not catch bad package/app: $bad" >&2
  exit 1
}

# Batched eval catches a throwing package.
write_flake '{ broken = throw "host evaluated"; }' '{ }' '{ boom = throw "pkg boom"; }' '{ }'
git -C nix commit --quiet -am boom-pkg
if nix eval --json --pure-eval --no-update-lock-file \
  --expr "($(<"$structure")"$'\n'") { flake = \"git+file://$root/nix?rev=$(git -C nix rev-parse HEAD)\"; system = \"x86_64-linux\"; }" 2>/dev/null; then
  echo 'batched eval did not force throwing package' >&2
  exit 1
fi
git -C nix switch --quiet main

# A whole dry run with the probe set lands nothing impure.
git -C nix branch work
git -C nix switch --quiet work
echo change >nix/README
git -C nix add -A
git -C nix commit --quiet -m work
git -C nix switch --quiet main
out=$(NIX_LAND_REPO=$root/nix bash "$script" --dry-run work --expect "$(git -C nix rev-parse work)" 2>stderr | tail -n 1) || true
[[ $out == "CHECKED $(git -C nix rev-parse work)" ]] || {
  echo "the dry run failed: $out" >&2
  cat stderr >&2
  exit 1
}
if grep -q 'impure-current-system\|impure-env' stderr; then
  echo 'the dry run built an impure probe' >&2
  exit 1
fi
grep -q 'building checks.x86_64-linux.host-home' stderr
for link in checks checks-1 checks-2 checks-3 home; do
  [[ -L $HOME/.local/state/nix-land/$link && -e $HOME/.local/state/nix-land/$link ]]
done
echo 'real-nix-test: ok'
