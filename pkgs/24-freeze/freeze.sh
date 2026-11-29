# shellcheck shell=bash
set +x
if (($# != 1)); then
  echo 'Usage: 24-freeze CUTOVER_SCRIPT_DIRECTORY' >&2
  exit 2
fi

here=$(realpath -e -- "$1")
steps=(20-app-cutover 21-app-rollback 22-app-pulumi-gate 25-social-hub-verify 30-social-hub-platform exposure)
for step in "${steps[@]}"; do
  [[ -f $here/$step.sh ]] || {
    echo "Missing $here/$step.sh" >&2
    exit 1
  }
done

# Stage in the destination filesystem and publish the environment last.
# Each environment refers to one complete set, even when freezes overlap.
stage=$(mktemp -d -- "$here/.freeze.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
stamp=sh-$(date -u +%Y%m%dT%H%M%SZ)-${stage##*.}
for step in "${steps[@]}"; do
  frozen=$step-frozen-$stamp.sh
  {
    printf '%s\n' '#!/usr/bin/env bash' 'set +x'
    for dependency in 'APP_CUTOVER_GATE:22-app-pulumi-gate' 'APP_CUTOVER_EXPOSURE:exposure' 'APP_CUTOVER_PLATFORM:30-social-hub-platform'; do
      var=${dependency%%:*}
      expected=$here/${dependency#*:}-frozen-$stamp.sh
      printf ': "%s{%s:?source frozen-env.sh or use run.sh}"\n' '$' "$var"
      printf 'if [[ "$%s" != %q ]]; then\n' "$var" "$expected"
      printf '  echo "%s does not match this freeze" >&2\n  exit 1\nfi\n' "$var"
    done
    # The source scripts already carry their own shebang and shell options.
    cat -- "$here/$step.sh"
  } >"$stage/$frozen"
  chmod 755 -- "$stage/$frozen"
  bash -n "$stage/$frozen"
  mv -T -- "$stage/$frozen" "$here/$frozen"
done

{
  printf 'export APP_CUTOVER_GATE=%q\n' "$here/22-app-pulumi-gate-frozen-$stamp.sh"
  printf 'export APP_CUTOVER_EXPOSURE=%q\n' "$here/exposure-frozen-$stamp.sh"
  printf 'export APP_CUTOVER_PLATFORM=%q\n' "$here/30-social-hub-platform-frozen-$stamp.sh"
  printf 'FROZEN_APP_ENTRY=%q\n' "$here/20-app-cutover-frozen-$stamp.sh"
  printf 'FROZEN_ROLLBACK_ENTRY=%q\n' "$here/21-app-rollback-frozen-$stamp.sh"
  printf 'FROZEN_VERIFY_ENTRY=%q\n' "$here/25-social-hub-verify-frozen-$stamp.sh"
} >"$stage/frozen-env.sh"
install -m 755 -- "$FROZEN_RUNNER" "$stage/run.sh"
bash -n "$stage/run.sh"
mv -T -- "$stage/run.sh" "$here/run.sh"
mv -T -- "$stage/frozen-env.sh" "$here/frozen-env.sh"
printf 'Run %s/run.sh <app|rollback|verify|platform> [step arguments]\n' "$here"
