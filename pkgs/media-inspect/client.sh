# shellcheck shell=bash
usage() {
  echo 'Usage: media-inspect ps | media-inspect {inspect|logs} CONTAINER_NAME'
}

verb=${1:-}
name=${2:-}
case $verb in
  ps) (($# == 1)) || {
    usage >&2
    exit 2
  } ;;
  inspect | logs)
    if (($# != 2)) || [[ ! $name =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]]; then
      usage >&2
      exit 2
    fi
    ;;
  --help | -h)
    usage
    exit 0
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac

snapshot=/run/media-inspect/status.json
[[ -r $snapshot ]] || snapshot=/mnt/media3/.media-inspect/status.json
[[ -r $snapshot ]] || {
  echo 'media-inspect: media snapshot is unavailable' >&2
  exit 1
}

jq -e --arg verb "$verb" --arg name "$name" '
  .capturedAt as $at
  | (now - ($at | fromdateiso8601)) as $age
  | if $age < -30 then
      error("media snapshot is more than thirty seconds ahead of this clock")
    elif $age > 300 then
      error("media snapshot is older than five minutes")
    elif $verb == "ps" then
      {capturedAt: $at, containers: [.containers[] | {name, state: .inspect.state}]}
    else
      ([.containers[] | select(.name == $name)][0] // error("no such container")) as $entry
      | {capturedAt: $at, name: $entry.name, summary: ($entry[$verb] // error("summary unavailable"))}
    end
' "$snapshot"
