#!/usr/bin/env bash

find_hyprland_socket() {
  local candidate
  local -a candidates

  if [[ -n "${HYPRLAND_INSTANCE_SIGNATURE:-}" ]]; then
    candidate="$XDG_RUNTIME_DIR/hypr/$HYPRLAND_INSTANCE_SIGNATURE/.socket2.sock"
    if [[ -S "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return
    fi
  fi

  shopt -s nullglob
  candidates=("$XDG_RUNTIME_DIR"/hypr/*/.socket2.sock)
  shopt -u nullglob
  if ((${#candidates[@]} == 1)); then
    printf '%s\n' "${candidates[0]}"
    return
  fi

  return 1
}

# Prints "<monitor> <yes|no>" per monitor, where yes means it has windows and should pause.
print_monitor_states() {
  jq -rn \
    --argjson monitors "$(hyprctl -j monitors)" \
    --argjson workspaces "$(hyprctl -j workspaces)" '
    ($workspaces | map({key: (.id | tostring), value: .windows}) | from_entries) as $count
    | $monitors[]
    | (($count[.activeWorkspace.id | tostring] // 0)
      + ($count[.specialWorkspace.id | tostring] // 0)) as $windows
    | "\(.name) \(if $windows > 0 then "yes" else "no" end)"'
}

apply_pause_states() {
  local locked

  # Every wallpaper stays paused behind the lock screen, and an unreadable hint counts as locked
  # so the video never plays unseen.
  locked="$(
    busctl --system get-property org.freedesktop.login1 "$session_path" \
      org.freedesktop.login1.Session LockedHint 2>/dev/null || true
  )"
  if [[ "$locked" == "b false" ]]; then locked=false; else locked=true; fi

  print_monitor_states | {
    failed=0
    while read -r monitor pause; do
      [[ "$locked" == true ]] && pause=yes
      tohru-wallpaper pause "$monitor" "$pause" >/dev/null 2>&1 || failed=1
    done
    ((failed == 0))
  }
}

# A (re)started mpvpaper maps its surface slightly before Tohru's owner can reach it, hence the
# retries. Instances start paused, so nothing plays in the meantime.
apply_to_new_instance() {
  for _ in {1..10}; do
    apply_pause_states && return
    sleep 0.5
  done
}

# The user unit can start before Hyprland's environment reaches systemd, so the script waits for
# the compositor socket and derives the signature from it when needed. On failure, systemd
# restarts the service.
socket=
for _ in {1..30}; do
  socket="$(find_hyprland_socket)" && break
  sleep 1
done
[[ -n "$socket" ]] || exit 1

if [[ -z "${HYPRLAND_INSTANCE_SIGNATURE:-}" ]]; then
  instance_dir="${socket%/.socket2.sock}"
  export HYPRLAND_INSTANCE_SIGNATURE="${instance_dir##*/}"
fi

session_id="${XDG_SESSION_ID:-$(loginctl show-user "$USER" --property=Display --value)}"
[[ -n "$session_id" ]] || exit 1
session_path="$(
  busctl --system --json=short call org.freedesktop.login1 /org/freedesktop/login1 \
    org.freedesktop.login1.Manager GetSession s "$session_id" | jq -r '.data[0]'
)"
[[ -n "$session_path" ]] || exit 1

# Hyprland's events cover new mpvpaper surfaces and changes to the visible workspaces and their
# windows, and logind's LockedHint covers locking and unlocking. A failed update is left for the
# next event to retry rather than ending the service.
#
# Tohru's owner only plays assigned monitors. Once the event listener is connected, which socat
# reports on stderr, every monitor without a playable assignment gets a random video; a monitor
# added after that arrives as an event. This also covers a monitor that appeared after the owner
# seeded its assignments, and runs again whenever this service restarts.
{
  socat -d -d -u "UNIX-CONNECT:$socket" - 2> >(
    while IFS= read -r notice; do
      if [[ "$notice" == *'starting data transfer loop'* ]]; then
        printf 'wallpaper-autopause>>connected\n'
        break
      fi
    done
    cat >/dev/null
  ) &
  socat_pid=$!
  gdbus monitor --system --dest org.freedesktop.login1 --object-path "$session_path" &
  gdbus_pid=$!
  # Exit with the compositor so the next Hyprland start can start a fresh unit; a lingering gdbus
  # would otherwise keep this instance active on a dead socket.
  wait "$socat_pid" || true
  kill "$gdbus_pid" 2>/dev/null || true
} | while read -r line; do
  case "$line" in
    wallpaper-autopause\>\>connected)
      wallpaper-randomize --missing &
      apply_to_new_instance
      ;;
    openlayer\>\>mpvpaper*) apply_to_new_instance ;;
    monitoradded\>\>*)
      wallpaper-randomize --missing "${line#*>>}" &
      apply_pause_states || true
      ;;
    workspace* | focusedmon* | activespecial* | monitor* | openwindow* | closewindow* | \
      movewindow* | changefloatingmode* | *LockedHint*)
      apply_pause_states || true
      ;;
  esac
done
