# shellcheck shell=bash
# Needs a Nix daemon, so it runs by hand rather than in a build:
#   bash pkgs/nix-land/real-nix-test.sh pkgs/nix-land/nix-land.sh pkgs/nix-land/structure.nix
# git-repo-guard must be on PATH. It builds only trivial /bin/sh derivations of its own fixture.
set -euo pipefail

script=$(realpath "$1")
structure=$(realpath "$2")
root=$(mktemp -d "${TMPDIR:-/tmp}/nix-land-real.XXXXXX")
trap 'chmod -R u+w "$root"; rm -rf "$root"' EXIT
cd "$root"
export HOME=$root/home GIT_CONFIG_NOSYSTEM=1 TMPDIR=$root/tmp NIX_LAND_STRUCTURE=$structure NIX_LAND_LINT=/nonexistent
mkdir -p "$HOME" "$TMPDIR"
git config --global user.name test
git config --global user.email test@example.com
git config --global init.defaultBranch main

# Each probe adds a check only when the evaluation can see something outside the pinned flake.
write_flake() {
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
      packages.x86_64-linux.a = drv "a" "echo > \$out";
      devShells.x86_64-linux.default = drv "shell" "echo > \$out";
      formatter.x86_64-linux = drv "fmt" "echo > \$out";
      overlays.x = final: prev: { };
      nixosConfigurations = { home = host "x86_64-linux"; pi = host "aarch64-linux"; } // $1;
      checks.x86_64-linux = probes // {
        nix-land = drv "nix-land-ok" "echo > \$out";
        host-home = self.nixosConfigurations.home.config.system.build.toplevel;
      } // $2;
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
listing=$(nix eval --max-jobs 1 --json --pure-eval --no-update-lock-file \
  --expr "($(<"$structure")"$'\n'") { flake = \"$flake\"; system = \"x86_64-linux\"; }")
[[ $(jq -c .checks <<<"$listing") == '["host-home","nix-land"]' ]] || {
  echo "the pure listing saw outside the flake: $listing" >&2
  exit 1
}
# The probes work: the impure form that nix-land used to run lists them.
impure=$(nix eval --max-jobs 1 --json --no-update-lock-file -f "$structure" \
  --apply "f: f { flake = \"$flake\"; system = \"x86_64-linux\"; }")
[[ $(jq -c .checks <<<"$impure") == '["host-home","impure-current-system","impure-env","nix-land"]' ]] || {
  echo "the impure probe did not fire: $impure" >&2
  exit 1
}
# Pure evaluation refuses to read a file outside the flake, even one beside it.
echo outside >outside
if nix eval --max-jobs 1 --pure-eval --expr "builtins.readFile $root/outside" 2>/dev/null; then
  echo 'pure evaluation read a file outside the flake' >&2
  exit 1
fi

# The listing stays lazy: hosts and checks that throw are named but never evaluated.
git -C nix switch --quiet -c lazy
write_flake '{ broken = throw "host evaluated"; }' '{ broken = throw "check evaluated"; }'
git -C nix commit --quiet -am lazy
lazy=$(nix eval --max-jobs 1 --json --pure-eval --no-update-lock-file \
  --expr "($(<"$structure")"$'\n'") { flake = \"git+file://$root/nix?rev=$(git -C nix rev-parse HEAD)\"; system = \"x86_64-linux\"; }")
[[ $(jq -c '[.checks, .hosts]' <<<"$lazy") == '[["broken","host-home","nix-land"],["broken","home","pi"]]' ]] || {
  echo "the lazy listing failed: $lazy" >&2
  exit 1
}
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
if grep -q 'building checks.x86_64-linux.impure' stderr; then
  echo 'the dry run built an impure probe' >&2
  exit 1
fi
grep -q 'building checks.x86_64-linux.host-home' stderr
echo 'real-nix-test: ok'
