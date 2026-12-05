#!/usr/bin/env bash

log_dir=$XDG_RUNTIME_DIR/logs
nested_socket=$XDG_RUNTIME_DIR/nested-sway.sock
vnc_port=${SANDBOX_DISPLAY_VNC_PORT:-5900}
novnc_port=${SANDBOX_DISPLAY_NOVNC_PORT:-6080}
# The launcher mounts this from the host, where Orca finds wayvnc's socket to show the display.
display_dir=${SANDBOX_DISPLAY_DIR:-/run/agent-display}
vnc_socket=$display_dir/vnc.sock
# Behind the egress proxy the host's ports arrive over ingress sockets to loopback, so nothing
# listens on the bridge that every sandbox shares. Docker's own publishing needs the bridge address.
bind=0.0.0.0
if [[ ${AGENT_SANDBOX_EGRESS:-} == 1 ]]; then
  bind=127.0.0.1
fi

usage() {
  echo 'usage: sandbox-display up [--hyprland] | status' >&2
  exit 2
}

# Daemons leave the caller's session and output, so they outlive an agent's
# shell command and don't hold its pipes open. They also leave the lock behind,
# or a later up would wait on it for the session's lifetime.
spawn() {
  local log=$1
  shift
  setsid "$@" </dev/null >"$log_dir/$log" 2>&1 9>&- &
}

wait_for_server() {
  local pid=$1
  shift
  for _ in {1..100}; do
    if ! kill -0 "$pid" 2>/dev/null; then
      return 1
    fi
    if "$@" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.1
  done
  kill "$pid" 2>/dev/null
  return 1
}

sway_ready() {
  [[ -S $XDG_RUNTIME_DIR/$WAYLAND_DISPLAY ]] && swaymsg -t get_version
}

nested_ready() {
  swaymsg --socket "$nested_socket" -t get_version
}

listening() {
  (: <"/dev/tcp/127.0.0.1/$1") 2>/dev/null
}

socket_live() {
  socat -u OPEN:/dev/null "UNIX-CONNECT:$vnc_socket" 2>/dev/null
}

display_socket() {
  [[ -d $display_dir && -w $display_dir ]]
}

# wayvnc and noVNC can die on their own while sway keeps running, so up checks them every time.
start_vnc() {
  if display_socket; then
    # wayvnc leaves its socket behind when it exits, and won't bind over it.
    if ! socket_live; then
      rm -f -- "$vnc_socket"
      spawn wayvnc.log wayvnc --log-level=warning -u "$vnc_socket"
      if ! wait_for_server $! socket_live; then
        echo "sandbox-display: wayvnc failed to start; see $log_dir/wayvnc.log" >&2
        return 1
      fi
    fi
    if ! listening "$vnc_port"; then
      spawn vnc-port.log socat "TCP-LISTEN:$vnc_port,bind=$bind,fork,reuseaddr" "UNIX-CONNECT:$vnc_socket"
      if ! wait_for_server $! listening "$vnc_port"; then
        echo "sandbox-display: the VNC port failed to open; see $log_dir/vnc-port.log" >&2
        return 1
      fi
    fi
  elif ! listening "$vnc_port"; then
    spawn wayvnc.log wayvnc --log-level=warning "$bind" "$vnc_port"
    if ! wait_for_server $! listening "$vnc_port"; then
      echo "sandbox-display: wayvnc failed to start; see $log_dir/wayvnc.log" >&2
      return 1
    fi
  fi
  if ! listening "$novnc_port"; then
    spawn novnc.log novnc --listen "$bind:$novnc_port" --vnc "localhost:$vnc_port"
    if ! wait_for_server $! listening "$novnc_port"; then
      echo "sandbox-display: noVNC failed to start; see $log_dir/novnc.log" >&2
      return 1
    fi
  fi
}

hyprland_ready() {
  [[ -S $XDG_RUNTIME_DIR/hyprland-1 ]]
}

start_sway() {
  local renderer
  for renderer in ${AGENT_SANDBOX_RENDERERS:-gles2 pixman}; do
    spawn "sway-$renderer.log" env -u WAYLAND_DISPLAY WLR_RENDERER="$renderer" sway
    if wait_for_server $! sway_ready; then
      echo "$renderer" >"$XDG_RUNTIME_DIR/renderer"
      return 0
    fi
  done
  echo "sandbox-display: sway failed to start; see $log_dir" >&2
  return 1
}

# A second sway hosts a persistent Hyprland; it never takes $WAYLAND_DISPLAY or $SWAYSOCK.
start_nested_hyprland() {
  local renderer
  if ! nested_ready >/dev/null 2>&1; then
    renderer=$(<"$XDG_RUNTIME_DIR/renderer")
    spawn nested-sway.log env -u WAYLAND_DISPLAY SWAYSOCK="$nested_socket" WLR_RENDERER="$renderer" \
      sway --config /etc/sway/nested
    if ! wait_for_server $! nested_ready; then
      echo "sandbox-display: nested sway failed to start; see $log_dir" >&2
      return 1
    fi
    swaymsg --socket "$nested_socket" exec agent-sandbox-nested-hyprland >/dev/null
  fi
  for _ in {1..300}; do
    hyprland_ready && return 0
    sleep 0.1
  done
  echo "sandbox-display: Hyprland didn't come up; see $log_dir/hyprland.log and hyprland-restarts.log" >&2
  return 1
}

up() {
  local hyprland=
  case ${1:-} in
    --hyprland) hyprland=1 ;;
    '') ;;
    *) usage ;;
  esac
  mkdir -p "$log_dir"
  exec 9>"$XDG_RUNTIME_DIR/sandbox-display.lock"
  flock 9
  if ! sway_ready >/dev/null 2>&1; then
    start_sway || return 1
  fi
  start_vnc || return 1
  if [[ -n $hyprland ]] && ! hyprland_ready; then
    start_nested_hyprland || return 1
  fi
  status
}

status() {
  if sway_ready >/dev/null 2>&1; then
    echo "sway: up on $WAYLAND_DISPLAY with the $(<"$XDG_RUNTIME_DIR/renderer") renderer; VNC at ${AGENT_SANDBOX_VNC_URL:-port 5900}"
  else
    echo 'sway: down'
  fi
  if display_socket && socket_live && listening "$vnc_port"; then
    echo "wayvnc: up on container port $vnc_port; Orca shows the display as in use"
  elif ! display_socket && listening "$vnc_port"; then
    echo "wayvnc: up on container port $vnc_port"
  else
    echo 'wayvnc: down; sandbox-display up restarts it'
  fi
  if listening "$novnc_port"; then
    echo "noVNC: up on container port $novnc_port"
  else
    echo 'noVNC: down; sandbox-display up restarts it'
  fi
  if hyprland_ready; then
    echo 'nested Hyprland: up on hyprland-1; VNC on container port 5901'
  else
    echo 'nested Hyprland: down'
  fi
}

case ${1:-} in
  up)
    shift
    up "$@"
    ;;
  status) status ;;
  *) usage ;;
esac
