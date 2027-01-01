#!/usr/bin/env bash

usage() {
  cat <<'EOF'
Switch this host to its flake with nh. Running agent sandboxes keep their old image.

Usage: switch-and-reset-sandboxes [--reset-sandboxes]

Options:
      --reset-sandboxes  After the switch, restart the running agent-sandbox@ units on a new image
  -h, --help             Print help

Exit codes:
  0 done, 1 or nh's own code for a failure, 2 refused command line
EOF
}

say() { echo "switch-and-reset-sandboxes: $*" >&2; }

reset_sandboxes=
if (($# == 1)); then
  case $1 in
    -h | --help)
      usage
      exit 0
      ;;
    --reset-sandboxes) reset_sandboxes=1 ;;
    *)
      say "unexpected argument '$1'; run 'switch-and-reset-sandboxes --help'"
      exit 2
      ;;
  esac
elif (($# > 1)); then
  say "takes one option; run 'switch-and-reset-sandboxes --help'"
  exit 2
fi

# nh uses the checkout configured through programs.nh.flake.
nh os switch

if [[ -z $reset_sandboxes ]]; then
  exit 0
fi

active=$(systemctl --user list-units 'agent-sandbox@*' --plain --no-legend --state=active,activating,reloading |
  awk '{print $1}')
units=()
if [[ -n $active ]]; then
  mapfile -t units <<<"$active"
fi

start_again() {
  local code=$?
  trap '' HUP INT TERM
  if ! systemctl --user start "${units[@]}"; then
    say "some sandboxes did not start again; see 'systemctl --user --failed'"
    code=1
  fi
  exit "$code"
}

if ((${#units[@]} > 0)); then
  trap start_again EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  systemctl --user stop "${units[@]}"
fi

found=$(docker images -q agent-sandbox | sort -u)
if [[ -n $found ]]; then
  mapfile -t images <<<"$found"
  if ! docker rmi -f "${images[@]}"; then
    say "the old sandbox image stays, most likely because another sandbox still uses it"
    exit 1
  fi
fi
