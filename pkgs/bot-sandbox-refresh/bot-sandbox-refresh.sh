# shellcheck shell=bash
usage() {
  cat <<'USAGE'
Usage: bot-sandbox-refresh [--dry-run]

Stop the sandbox containers of idle Orca bots (agent-sandbox-sandbox-bot-<name>-*)
that run an older image than the current agent-sandbox one, so each bot's next
message relaunches it, session resumed, on the new image. A bot is idle when
`orca worktree ps` shows every workspace under its home with no working agent
and every agent there done. Busy bots and bots Orca can't report on are skipped.
Prints one line per bot: restarted, skipped or current. A restarted bot gets an Orca
note, which asks for no reply, with its preview URLs only when the restart cost it
something: a background job, server or preview, an app on its display, another
session in the container or an active worker in its home, or when it can't tell.
A note Orca refuses, such as to a bot waiting on the sender's answer, is logged
and skipped. Otherwise the restart would only wake its idle chat, so no note is
sent. A bot Orca can't name is logged and skipped.
USAGE
}

dry_run=''
case ${1:-} in
  '') ;;
  --dry-run) dry_run=1 ;;
  -h | --help)
    usage
    exit 0
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac

orca=${ORCA_CLI_COMMAND:-orca-ide}
bots_dir=${BOT_SANDBOX_REFRESH_BOTS:-$HOME/.orca/bots}
current=${AGENT_SANDBOX_IMAGE_REF:?}

declare -A containers=()
while read -r name image; do
  [[ $name =~ ^agent-sandbox-sandbox-bot-(.+)-h[0-9]+-[0-9]+$ ]] || continue
  bot=${BASH_REMATCH[1]}
  if [[ $image == "$current" ]]; then
    containers[$bot]+=''
  else
    containers[$bot]+="$name "
  fi
done < <(docker ps --filter name=^agent-sandbox-sandbox-bot- --format '{{.Names}} {{.Image}}')

if ((${#containers[@]} == 0)); then
  echo 'bot-sandbox-refresh: no bot sandboxes running'
  exit 0
fi

# Prints why the bot isn't idle, or nothing when it is.
busy_reason() {
  local home=$bots_dir/$1 ps
  ps=$("$orca" worktree ps --json --limit 1000 2>/dev/null) || {
    echo 'orca worktree ps failed'
    return
  }
  jq -r --arg home "$home" '
    [.result.worktrees[] | select(.path == $home or (.path | startswith($home + "/")))] as $rows
    | if ($rows | length) == 0 then "Orca lists no workspace for it"
      elif any($rows[]; .status == "working") then "working"
      else ([$rows[].agents[] | select(.state != "done") | .state] | unique | join(",")) as $s
        | if $s == "" then empty else "agent " + $s end
      end' <<<"$ps" 2>/dev/null || echo 'cannot read orca worktree ps'
}

preview_tool=${AGENT_SANDBOX_PREVIEW_PORTS_TOOL:?}
preview_address=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p') || true
preview_address=${preview_address:-127.0.0.1}
bot_names=

port_open() {
  (: <"/dev/tcp/127.0.0.1/$1") 2>/dev/null
}

block_free() {
  local port
  for ((port = $1; port < $1 + 5; port++)); do
    if port_open "$port"; then
      return 1
    fi
  done
}

# Sends the bot a note that its sandbox restarted. Its relaunch takes the bot's own preview ports
# only if they are free then, so the mail names them only once the stopped sandbox has let
# go of every one, and leaves the session's AGENT_PREVIEW_URL_* as the final word.
notify() {
  local bot=$1 name base port urls body free='' sent
  if [[ -z $bot_names ]]; then
    bot_names=$("$orca" bot list --json 2>/dev/null | jq -r '.result.bots[].name' 2>/dev/null) || bot_names=
  fi
  name=$(grep -ixF -m1 -- "$bot" <<<"$bot_names") || {
    echo "notify $bot skipped (Orca lists no bot by that name)"
    return 0
  }
  body="Your sandbox was restarted onto the new agent-sandbox image. Servers you had running in it and its /tmp are gone; start them again if you still need them."
  if base=$("$preview_tool" "bot:$bot" 2>/dev/null); then
    for _ in {1..40}; do
      if block_free "$base"; then
        free=1
        break
      fi
      sleep "${BOT_SANDBOX_REFRESH_PORT_WAIT:-0.25}"
    done
  fi
  if [[ -n $free ]]; then
    urls=
    for port in {0..4}; do
      urls+="- AGENT_PREVIEW_URL_$((8080 + port)): http://$preview_address:$((base + port))"$'\n'
    done
    body+=" Your sandbox keeps these preview URLs across restarts, and should have them again; if a port was taken meanwhile, AGENT_PREVIEW_URL_* in the new session has the ones it got:
$urls"
  else
    body+=" Your usual preview ports weren't free yet, so the new session may have others: use AGENT_PREVIEW_URL_* there."
  fi
  if sent=$("$orca" orchestration send --to "bot:$name" --type note \
    --subject 'Sandbox restarted' --body "$body" 2>&1); then
    echo "notified $bot"
  else
    sent=$(tr -s '[:space:][:cntrl:]' ' ' <<<"$sent")
    echo "notify $bot failed (orca orchestration send: ${sent:0:400})"
  fi
}

# Agent runtimes and wrappers whose children are judged like the agent's own.
is_agent_runtime() {
  [[ $1 =~ ^(claude|\.claude-wrapped|codex|\.codex-wrapped|opencode|\.opencode-wrapp|agy|\.agy-wrapped)$ ]]
}

store='/nix/store/[a-z0-9]{32}-'
codex_daemon_release='/[^ ]+/packages/app-server-daemon/releases/[^/ ]+'

# Codex's app-server daemon and its update loop, which outlive the session that
# started them and run from the copy of the package Codex stages in its home.
# A later session starts them again and resumes the turns they were running.
is_codex_daemon() {
  [[ $1 == codex && $2 =~ ^${codex_daemon_release}/bin/codex\ app-server(\ --listen\ unix://(\ --[a-z-]+)*|\ daemon\ pid-update-loop)$ ]]
}

# Prints the role of one of the sandbox's own services or MCP servers, which the
# next session starts again, from the invocation the entrypoint or the agent's
# config gives it, or nothing for anything else.
agent_service() {
  local comm=$1 args=$2 bin="(${store}[^/ ]+/bin/)?"
  case $comm in
    socat)
      if [[ $args =~ ^${bin}socat\ TCP-LISTEN:8744,bind=127\.0\.0\.1,fork,reuseaddr\ UNIX-CONNECT:/run/dory2/http\.sock$ ]]; then
        echo dory_proxy
      elif [[ $args =~ ^${bin}socat\ (TCP-LISTEN:3128,bind=127\.0\.0\.1,fork,reuseaddr\ UNIX-CONNECT:/run/agent-egress/proxy\.sock|TCP-LISTEN:8742,bind=127\.0\.0\.1,fork,reuseaddr\ UNIX-CONNECT:/run/basalt-a3b-bridge/http\.sock|UNIX-LISTEN:/run/agent-ingress/([0-9]+)\.sock,fork,mode=600\ TCP:127\.0\.0\.1:([0-9]+)|TCP-LISTEN:[0-9]+,bind=127\.0\.0\.1,fork,reuseaddr\ TCP:127\.0\.0\.1:808[0-4])$ ]] &&
        [[ -z ${BASH_REMATCH[3]} || ${BASH_REMATCH[3]} == "${BASH_REMATCH[4]}" ]]; then
        echo socat
      fi
      ;;
    pipewire | pipewire-pulse) [[ $args =~ ^${bin}$comm$ ]] && echo audio ;;
    wireplumber) [[ $args =~ ^${bin}wireplumber\ --profile\ sandbox$ ]] && echo audio ;;
    codex-code-mode) [[ $args =~ ^(${store}codex-[^/\ ]+|${codex_daemon_release})/bin/codex-code-mode-host(\ --(listen|otel-trace-listen|otel-trace-exporter)\ [^\ ]+)*$ ]] && echo mcp ;;
    .arxiv-mcp-serv) [[ $args =~ ^${store}python3-[^/\ ]+/bin/python3\.[0-9]+\ ${store}arxiv-mcp-server-[^/\ ]+/bin/\.arxiv-mcp-server-wrapped( |$) ]] && echo mcp ;;
    .mcp-nixos-wrap) [[ $args =~ ^${store}python3-[^/\ ]+/bin/python3\.[0-9]+\ ${store}mcp-nixos-[^/\ ]+/bin/\.mcp-nixos-wrapped$ ]] && echo mcp ;;
    *craft-cli) [[ $args =~ ^${store}([a-z]+craft)-[^/\ ]+/bin/([a-z]+craft)-cli\ mcp( |$) && ${BASH_REMATCH[1]} == "${BASH_REMATCH[2]}" ]] && echo mcp ;;
    r2mcp) [[ $args =~ ^${store}r2mcp-[^/\ ]+/bin/r2mcp$ ]] && echo mcp ;;
    mcp-lazy) [[ $args =~ ^${store}mcp-lazy-[^/\ ]+/bin/mcp-lazy\ --manifest\ ${store}[a-z0-9-]+-lazy/share/mcp-lazy/[a-z0-9-]+\.json\ --\ ${store}[^\ ]+(\ [^\ ]+)*$ ]] && echo lazy ;;
    node | MainThread)
      if [[ $args =~ ^${store}nodejs-[^/\ ]+/bin/node\ ${store}playwright-mcp-[^/\ ]+/ ]]; then
        echo browser
      elif [[ $args =~ ^${store}nodejs-[^/\ ]+/bin/node\ --\ ${store}agent-sandbox-node-[^/\ ]+/lib/agent-sandbox/dist/mcp-lazy-http\.js\  ]]; then
        echo mcp
      # Sandboxes from before mcp-lazy was a binary.
      elif [[ $args =~ ^${store}nodejs-[^/\ ]+/bin/node\ ${store}mcp-lazy/lib/mcp-lazy\.mjs\ --manifest\ ${store}[a-z0-9-]+-lazy/share/mcp-lazy/[a-z0-9-]+\.json\ --\ ${store}[^\ ]+(\ [^\ ]+)*$ ]]; then
        echo lazy
      fi
      ;;
  esac
  return 0
}

# Prints the role of a server that mcp-lazy started on first use, or nothing for one that
# holds more than the next session starts again, such as a sign-up browser, a 3D engine's open
# models or a goal plan.
lazy_server() {
  local comm=$1 args=$2 role
  case $comm in
    .php-wrapped) [[ $args =~ ^${store}php-with-extensions-[^/\ ]+/bin/php\ artisan\ boost:mcp$ ]] && echo mcp ;;
    *)
      if [[ $comm =~ ^(node|MainThread)$ && $args =~ ^${store}nodejs-[^/\ ]+/bin/node\ ${store}rea-[^/\ ]+/lib/node_modules/rea-agents/scripts/rea\.mjs\ mcp$ ]]; then
        echo mcp
        return
      fi
      role=$(agent_service "$comm" "$args")
      [[ $role == @(mcp|browser) ]] && echo "$role"
      ;;
  esac
  return 0
}

# The sccache server a build leaves behind (SCCACHE_START_SERVER re-runs the binary with
# no arguments). Only its cache statistics are lost; one compiling something is work.
is_idle_sccache() {
  [[ $1 == sccache && $2 =~ ^${store}sccache-[^/\ ]+/bin/sccache$ && -z ${3// /} ]]
}

# Chromium's processes under the Playwright MCP server.
is_browser() {
  [[ $1 =~ ^(\.?chromium(-wrapp)?|chrome|\.chrome-wrapped|chrome_crashpad|headless_shell|\.headless_shell)$ ]]
}

is_display_service() {
  [[ $1 =~ ^(sway|\.?swaybg(-wrapped)?|Xwayland|wayvnc|novnc|\.?websockify(-wra)?|agent-sandbox-n|\.?Hyprland(-wrapp)?|hyprctl|jq|sleep)$ ]]
}

# Prints why the container's network namespace may hold a server on one of the
# sandbox's preview ports, 8080 to 8084, or nothing when it holds none.
preview_listener() {
  local file table local_address state port
  for file in "${BOT_SANDBOX_REFRESH_PROC:-/proc}/$1/net/tcp" "${BOT_SANDBOX_REFRESH_PROC:-/proc}/$1/net/tcp6"; do
    table=$(cat -- "$file" 2>/dev/null) && [[ $table == *local_address* ]] || {
      echo "cannot read ${file##*/net/}"
      return
    }
    while read -r _ local_address _ state _; do
      port=${local_address##*:}
      [[ $state == 0A && $port =~ ^[0-9A-Fa-f]{4}$ ]] || continue
      if ((16#$port >= 8080 && 16#$port <= 8084)); then
        echo "a server on preview port $((16#$port))"
        return
      fi
    done <<<"$table"
  done
}

# Prints what stopping the container would lose, or nothing when only the idle
# agent and the sandbox's own services run in it. Read from the host with docker
# top and the container's /proc, so nothing runs inside the container; names there
# are the agent's to choose, which only lets it decline its own mail.
container_work() {
  local container=$1 init top pid ppid comm args agent='' daemons='' child stack listener
  local -A parent=() name=() cmdline=() children=() role=()
  init=$(docker inspect --format '{{.State.Pid}}' "$container" 2>/dev/null) && [[ $init =~ ^[1-9][0-9]*$ ]] || {
    echo 'cannot inspect the container'
    return
  }
  top=$(docker top "$container" -eo pid,ppid,comm,args 2>/dev/null) || {
    echo 'cannot list its processes'
    return
  }
  while read -r pid ppid comm args; do
    [[ $pid =~ ^[0-9]+$ && $ppid =~ ^[0-9]+$ ]] || continue
    parent[$pid]=$ppid
    name[$pid]=$comm
    cmdline[$pid]=$args
  done <<<"$top"
  if [[ -z ${name[$init]+set} ]]; then
    echo 'cannot list its processes'
    return
  fi
  listener=$(preview_listener "$init")
  if [[ -n $listener ]]; then
    echo "$listener"
    return
  fi
  for pid in "${!parent[@]}"; do
    ppid=${parent[$pid]}
    if [[ $pid == "$init" ]]; then
      continue
    elif [[ -z ${name[$ppid]+set} ]]; then
      echo "another session (${name[$pid]})"
      return
    fi
    children[$ppid]+="$pid "
  done
  for child in ${children[$init]:-}; do
    case ${name[$child]} in
      dbus-daemon | wayvnc | novnc | sway | sccache) ;;
      *)
        if is_codex_daemon "${name[$child]}" "${cmdline[$child]}"; then
          daemons+="$child "
        elif [[ -z $agent ]] || ((child < agent)); then
          agent=$child
        fi
        ;;
    esac
  done
  for child in ${children[$init]:-}; do
    case ${name[$child]} in
      dbus-daemon) ;;
      wayvnc | novnc | sway)
        stack=${children[$child]:-}
        while read -r pid stack <<<"$stack" && [[ -n $pid ]]; do
          if ! is_display_service "${name[$pid]}"; then
            echo "an app on its display (${name[$pid]})"
            return
          fi
          stack+=" ${children[$pid]:-}"
        done
        ;;
      *)
        if [[ $child != "$agent" && " $daemons" != *" $child "* ]] && ! is_idle_sccache "${name[$child]}" "${cmdline[$child]}" "${children[$child]:-}"; then
          echo "a detached process (${name[$child]})"
          return
        fi
        ;;
    esac
  done
  stack=
  for pid in $agent $daemons; do
    role[$pid]=runtime
    stack+=" ${children[$pid]:-}"
  done
  while read -r pid stack <<<"$stack" && [[ -n $pid ]]; do
    comm=${name[$pid]}
    args=${cmdline[$pid]}
    case ${role[${parent[$pid]}]:-} in
      runtime)
        if is_agent_runtime "$comm"; then
          role[$pid]=runtime
        else
          role[$pid]=$(agent_service "$comm" "$args")
        fi
        ;;
      socat) [[ $comm == socat && $args == "${cmdline[${parent[$pid]}]}" ]] && role[$pid]=socat ;;
      browser) is_browser "$comm" && role[$pid]=browser ;;
      # Whatever a started server runs in turn is work, except Playwright's browser.
      lazy) role[$pid]=$(lazy_server "$comm" "$args") ;;
    esac
    if [[ -z ${role[$pid]:-} ]]; then
      echo "a background job or server ($comm)"
      return
    fi
    stack+=" ${children[$pid]:-}"
  done
}

# Prints a reason when Orca has an active worker whose workspace is in the bot's home.
home_workers() {
  local home=$bots_dir/$1 page cursor='' found
  for _ in {1..10}; do
    page=$("$orca" orchestration worker-list --json --terminal-state active --limit 100 ${cursor:+--cursor "$cursor"} 2>/dev/null) || {
      echo 'orca worker-list failed'
      return
    }
    found=$(jq -r --arg home "$home" '
      if .ok != true then "cannot read orca worker-list"
      elif any(.result.workers[]; (.workspace // "" | sub("^[^:]*::"; "")) as $p
        | $p == $home or ($p | startswith($home + "/"))) then "an active worker"
      else empty end' <<<"$page" 2>/dev/null) || found='cannot read orca worker-list'
    if [[ -n $found ]]; then
      echo "$found"
      return
    fi
    cursor=$(jq -r '.result.nextCursor // .result.page.nextCursor // empty' <<<"$page" 2>/dev/null) || cursor=
    [[ -n $cursor ]] || return 0
  done
  echo 'too many active workers to check'
}

# Prints what the bot would lose to a restart of these containers, or nothing.
restart_cost() {
  local bot=$1 container work
  shift
  for container; do
    work=$(container_work "$container")
    if [[ -n $work ]]; then
      echo "$work"
      return
    fi
  done
  home_workers "$bot"
}

status=0
for bot in $(printf '%s\n' "${!containers[@]}" | sort); do
  read -ra stale <<<"${containers[$bot]}"
  if ((${#stale[@]} == 0)); then
    echo "current $bot"
    continue
  fi
  reason=$(busy_reason "$bot")
  if [[ -n $reason ]]; then
    echo "skipped $bot ($reason)"
    continue
  fi
  cost=$(restart_cost "$bot" "${stale[@]}")
  if [[ -n $dry_run ]]; then
    echo "would restart $bot (${stale[*]}; ${cost:-nothing to lose, no mail})"
    continue
  fi
  # The containers run with --rm, so a stop removes them; Orca relaunches the bot on its next message.
  if docker stop --time 30 "${stale[@]}" >/dev/null; then
    echo "restarted $bot (${#stale[@]} container(s))"
    if [[ -n $cost ]]; then
      echo "keeping $bot's notice ($cost)"
      notify "$bot"
    else
      echo "notify $bot skipped (nothing running to lose)"
    fi
  else
    echo "failed $bot (docker stop)"
    status=1
  fi
done
exit "$status"
