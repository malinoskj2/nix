# shellcheck shell=bash

# In a user namespace, files that root or anyone but the caller owns belong to nobody, and ssh
# refuses a config file nobody owns. So Git's ssh runs outside: Git inside starts this as its ssh,
# which hands the arguments and the stream to the broker the wrapper started outside, and exits
# with the status the broker reports.
sock=${ORCA_HOST_GIT_SSH_SOCKET:?}

if [[ ${1:-} != --serve ]]; then
  status=$(mktemp "$sock.XXXXXX")
  # Git ends its ssh when it gives up on the remote.
  trap 'rm -f -- "$status"' EXIT
  trap 'exit 143' TERM INT HUP
  # Only socat keeps Git's end of the output, so Git sees it close when ssh's does, even while
  # Git still holds the input open.
  exec 3>&1
  {
    printf '%s\0' "${status#"$sock".}" "${GIT_PROTOCOL-}" "$#" "$@"
    exec cat
  } <&0 3>&- |
    socat -t 86400 "STDIN!!STDOUT,shut-close" "UNIX-CONNECT:$sock,retry=500,interval=0.01" >&3 3>&- &
  exec 3>&- >/dev/null
  wait "$!" || true
  code=$(<"$status")
  exit "${code:-255}"
fi

# Bash reads a socket a byte at a time, so the stream after the header reaches ssh intact.
IFS= read -r -d '' id || exit 255
IFS= read -r -d '' protocol || exit 255
IFS= read -r -d '' count || exit 255
[[ $id =~ ^[A-Za-z0-9]{6}$ && $count =~ ^[0-9]{1,4}$ ]] || exit 255
args=()
for ((i = 0; i < count; i++)); do
  IFS= read -r -d '' arg || exit 255
  args+=("$arg")
done
command=$ORCA_HOST_GIT_SSH_COMMAND
[[ $command == *[![:space:]]* ]] || exit 255
for name in "${!GIT_@}" "${!ORCA_HOST_GIT_SSH_@}"; do
  unset "$name"
done
[[ -n $protocol ]] && export GIT_PROTOCOL=$protocol
code=0
sh -c "$command \"\$@\"" "$command" "${args[@]}" || code=$?
[[ -f $sock.$id ]] && echo "$code" >"$sock.$id"
