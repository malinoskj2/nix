# shellcheck shell=bash
if (($# < 3)); then
  echo 'usage: media-gallery-hub PORT ARCHIVE ROOT...' >&2
  exit 2
fi
port=$1 archive=$2
shift 2
gallery=$(command -v media-gallery)

state=$HOME/.local/state
own=("$state/media-gallery" "$state/media-gallery-reviews" "$HOME/.cache/media-gallery")
lookup=${XDG_RUNTIME_DIR:-/nonexistent}/media-gallery-orca

mkdir -p -- "${own[0]}" "${own[2]}"
(umask 077 && mkdir -p -- "${own[1]}")

jail=(
  --unshare-all --share-net --die-with-parent --new-session --clearenv
  --setenv HOME "$HOME"
  --ro-bind /nix/store /nix/store --proc /proc --dev /dev
)
# The hub shows local times, and Node reads the zone's name from this link.
if [[ -L /etc/localtime ]]; then
  jail+=(--symlink "$(readlink /etc/localtime)" /etc/localtime --ro-bind-try /etc/zoneinfo /etc/zoneinfo)
fi

roots=()
for root in "$@"; do
  if [[ -d $root ]]; then
    jail+=(--ro-bind "$root" "$root")
    roots+=("$root")
  else
    echo "media-gallery-hub: no $root, so its galleries aren't served" >&2
  fi
done

args=(hub --port "$port")
# The archive is on a network share. Without it only archived files are missing, so don't wait long.
if timeout -k 1 12 test -d "$archive"; then
  jail+=(--ro-bind "$archive" "$archive")
  args+=(--archive "$archive")
fi
args+=(--discover "${roots[@]}")

if [[ -d $lookup ]]; then
  jail+=(--ro-bind "$lookup" "$lookup" --setenv MEDIA_GALLERY_REVIEW_SOCKET "$lookup/lookup.sock")
fi
for dir in "${own[@]}"; do
  jail+=(--bind "$dir" "$dir")
done

exec bwrap "${jail[@]}" --remount-ro / --chdir / -- "$gallery" "${args[@]}"
