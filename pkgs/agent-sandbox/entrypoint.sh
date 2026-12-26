#!/usr/bin/env bash

# Every sandbox holds the host nix-daemon's socket, and the daemon trusts root.
if [[ $(id -u) == 0 ]]; then
  echo "agent-sandbox: refusing to start as root, which nix-daemon would trust" >&2
  exit 1
fi

log_dir=$XDG_RUNTIME_DIR/logs
mkdir -p "$log_dir"

# Helpers outlive the agent's turn; started in the worktree, they would hold it against closeout.
workdir=$PWD
cd /

# On the internal network the broker's egress proxy is the only way out, and published ports
# arrive as Unix sockets that the host forwards its ports to. A Steam sandbox's own bridge also
# routes out directly.
if [[ ${AGENT_SANDBOX_EGRESS:-} == 1 || ${AGENT_SANDBOX_EGRESS:-} == direct ]]; then
  socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/agent-egress/proxy.sock \
    >"$log_dir/egress.log" 2>&1 &
fi
if [[ ${AGENT_SANDBOX_PARTICIPATION:-} == 1 ]]; then
  if [[ ${AGENT_SANDBOX_EGRESS:-} == 1 || ${AGENT_SANDBOX_EGRESS:-} == direct ]]; then
    for _ in {1..50}; do
      (: <"/dev/tcp/127.0.0.1/3128") 2>/dev/null && break
      sleep 0.02
    done
  fi
  cd "$workdir" || exit
  exec "$@"
fi
# OpenCode's local-basalt provider expects Basalt on loopback 8742; the host's bridge supplies the key.
if [[ -d /run/basalt-a3b-bridge ]]; then
  socat TCP-LISTEN:8742,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/basalt-a3b-bridge/http.sock \
    >"$log_dir/basalt-a3b.log" 2>&1 &
fi
if [[ -d /run/dory2 ]]; then
  socat TCP-LISTEN:8744,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/dory2/http.sock \
    >"$log_dir/dory2.log" 2>&1 &
fi
# OpenCode's venice-e2ee provider. The proxy starts on the first connection and exits when idle.
if [[ -n ${AGENT_SANDBOX_VENICE_E2EE:-} ]]; then
  venice_e2ee_env=()
  for name in HTTPS_PROXY HTTP_PROXY NO_PROXY https_proxy http_proxy no_proxy SSL_CERT_FILE NODE_EXTRA_CA_CERTS; do
    [[ -v $name ]] && venice_e2ee_env+=("--setenv=$name")
  done
  while true; do
    "$AGENT_SANDBOX_SOCKET_ACTIVATE" --listen="$AGENT_SANDBOX_VENICE_E2EE_ADDRESS" "${venice_e2ee_env[@]}" \
      "$AGENT_SANDBOX_VENICE_E2EE" || sleep 5
  done >"$log_dir/venice-e2ee.log" 2>&1 &
fi
if [[ -d /run/agent-ingress && -w /run/agent-ingress ]]; then
  for ingress_port in 5900 5901 ${AGENT_PREVIEW_PORTS:-}; do
    rm -f "/run/agent-ingress/$ingress_port.sock"
    socat "UNIX-LISTEN:/run/agent-ingress/$ingress_port.sock,fork,mode=600" "TCP:127.0.0.1:$ingress_port" \
      >>"$log_dir/ingress.log" 2>&1 &
  done
fi

# sshd starts sessions with a bare environment, so hand them this one. sshd
# honours only the first SetEnv line, so every variable goes on one.
write_sshd_config() {
  local config=$XDG_RUNTIME_DIR/sshd_config
  local entry name value setenv=SetEnv
  while IFS= read -r -d '' entry; do
    name=${entry%%=*}
    case $name in
      HOME | USER | LOGNAME | SHELL | TERM | COLORTERM | PWD | OLDPWD | SHLVL | HOSTNAME | _) continue ;;
    esac
    value=${entry#*=}
    value=${value//\\/\\\\}
    value=${value//\"/\\\"}
    setenv+=" \"$name=$value\""
  done < <(env -0)
  cat >"$config.tmp" <<EOF
HostKey /run/agent-sandbox-ssh/host_ed25519
AuthorizedKeysFile /run/agent-sandbox-ssh/authorized_keys
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
PidFile none
LogLevel ERROR
Subsystem sftp internal-sftp
$setenv
EOF
  mv "$config.tmp" "$config"
}

# Reserve stdout exclusively for the agent protocol during container setup.
# Keep stdin open for Codex app-server and Claude's stream-json transport.
exec 3>&1
exec 1>&2

dbus-daemon --config-file="$DBUS_SESSION_BUS_CONFIG" --address="$DBUS_SESSION_BUS_ADDRESS" --fork --nopidfile

# Proton games crash in XAudio2 without an audio device, and voice tests need the virtual
# microphone and speaker that pipewire.conf declares.
pipewire >"$log_dir/pipewire.log" 2>&1 &
for _ in {1..50}; do
  [[ -S $XDG_RUNTIME_DIR/pipewire-0 ]] && break
  sleep 0.1
done
wireplumber --profile sandbox >"$log_dir/wireplumber.log" 2>&1 &
pipewire-pulse >"$log_dir/pipewire-pulse.log" 2>&1 &

# The game stream page answers on 8084 from the start; the display, capture and encoder start
# only when a page with the key opens it.
if [[ " ${AGENT_PREVIEW_PORTS:-} " == *" 8084 "* ]]; then
  install -d -m 700 "$XDG_RUNTIME_DIR/game-stream"
  game-stream listen >>"$XDG_RUNTIME_DIR/game-stream/game-stream.log" 2>&1 &
fi

# Answer each preview port's host URL here too, so one link works in the sandbox and on the host.
for preview_port in ${AGENT_PREVIEW_PORTS:-}; do
  preview_url_var=AGENT_PREVIEW_URL_$preview_port
  preview_url=${!preview_url_var:-}
  preview_host_port=${preview_url##*:}
  if [[ $preview_host_port =~ ^[0-9]+$ && $preview_host_port != "$preview_port" ]]; then
    socat "TCP-LISTEN:$preview_host_port,bind=127.0.0.1,fork,reuseaddr" "TCP:127.0.0.1:$preview_port" \
      >"$log_dir/preview-$preview_port.log" 2>&1 &
  fi
done

if ! unreal-sandbox sync-harnesses; then
  echo "agent-sandbox: Unreal MCP config refresh failed;" \
    "fix the reported config and run unreal-sandbox sync-harnesses" >&2
fi

if [[ -n ${AGENT_SANDBOX_ANTIGRAVITY_MCP:-} ]] &&
  ! "$ANTIGRAVITY_MERGE_JSON" "$AGENT_SANDBOX_ANTIGRAVITY_MCP" "$HOME/.gemini/config/mcp_config.json"; then
  echo "agent-sandbox: Antigravity MCP config refresh failed" >&2
fi

# Without --display at launch, agents start the displays with sandbox-display when they need them.
if [[ -n ${AGENT_SANDBOX_DISPLAY:-} ]]; then
  sandbox-display up --hyprland || true
fi

# After the image's tools, so a packaged command always wins over an installed dev- one.
if [[ -n ${DEV_BIN:-} && -d $DEV_BIN ]]; then
  export PATH="$PATH:$DEV_BIN"
fi

# Written last so that SSH sessions, which wait for it, find any display up.
write_sshd_config

# Report from inside the running container, after setup succeeds.
if [[ -z ${ORCA_STRUCTURED_SESSION:-} && -n ${ORCA_PANE_KEY:-} && ${AGENT_SANDBOX_INSTANCE:-} =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]]; then
  printf '\033]777;orca-container;name=%s\033\134' "$AGENT_SANDBOX_INSTANCE"
fi
exec 1>&3 3>&-
cd "$workdir" || exit
exec "$@"
