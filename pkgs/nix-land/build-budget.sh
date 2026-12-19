# shellcheck shell=bash
# Embedded in nix-land and the host-switch service at build time.
# shellcheck disable=SC2034,SC2154
daemon_group=agent.slice/agent-nix.slice/nix-daemon.service
declare -A cgroup_absent_said=()

# Room under a cgroup's limit: the lower of memory.high and memory.max that is set, less memory.current, plus
# the inactive page cache it can reclaim. Prints nothing for an uncapped cgroup.
cgroup_headroom_kib() {
  local dir=$1 high max limit current inactive
  high=$(<"$dir/memory.high") || return 1
  max=$(<"$dir/memory.max") || return 1
  [[ ($high == max || $high =~ ^[0-9]+$) && ($max == max || $max =~ ^[0-9]+$) ]] || return 1
  limit=$high
  [[ $limit == max || ($max != max && $max -lt $limit) ]] && limit=$max
  [[ $limit == max ]] && return 0
  current=$(<"$dir/memory.current") || return 1
  inactive=$(awk '$1 == "inactive_file" && $2 ~ /^[0-9]+$/ { print $2; found = 1; exit } END { exit !found }' "$dir/memory.stat" 2>/dev/null) || return 1
  [[ $limit =~ ^[0-9]+$ && $current =~ ^[0-9]+$ ]] || return 1
  echo $(((limit - current + inactive) / 1024))
}

# Record both the tightest usable headroom and any reasons to wait before a landing.
read_memory() {
  local available path need headroom
  short=''
  # shellcheck disable=SC2154
  available=$(awk '$1 == "MemAvailable:" && $2 ~ /^[0-9]+$/ { print $2; found = 1; exit } END { exit !found }' "$meminfo" 2>/dev/null) || {
    short="cannot read MemAvailable from $meminfo"
    return 1
  }
  usable_kib=$((available - 12 * 1048576))
  ((available >= 16 * 1048576)) || short="only $((available / 1048576)) GiB available"
  for path in "$daemon_group" agent.slice/agent-nix.slice agent.slice; do
    # shellcheck disable=SC2154
    if [[ ! -d $cgroup_root/$path ]]; then
      if [[ -z ${cgroup_absent_said[$path]:-} ]]; then
        echo "no cgroup $path; its memory limit is not checked" >&2
        cgroup_absent_said[$path]=1
      fi
      continue
    fi
    headroom=$(cgroup_headroom_kib "$cgroup_root/$path" 2>/dev/null) || {
      short="cannot read the memory of ${path##*/} from $cgroup_root/$path"
      return 1
    }
    [[ -n $headroom ]] || continue
    ((headroom < usable_kib)) && usable_kib=$headroom
    need=16
    [[ $path == "$daemon_group" ]] && need=8
    if ((headroom < need * 1048576)); then
      ((headroom < 0)) && headroom=0
      short="${short:+$short and }only $((headroom / 1048576)) GiB left under ${path##*/}'s limit, which needs $need"
    fi
  done
  return 0
}

# One core per usable GiB, capped at ~90% of CPU threads (minimum 4). Divide a batch among at most job_limit builders.
build_budget() {
  local job_limit=$1 threads=${2:-$(nproc)} budget=$((usable_kib / 1048576)) ceiling
  [[ $threads =~ ^[1-9][0-9]*$ ]] || threads=4
  ceiling=$((threads * 90 / 100))
  ((ceiling < 4)) && ceiling=4
  ((budget > ceiling)) && budget=$ceiling
  ((budget < 4)) && budget=4
  jobs=$((budget / 4))
  ((jobs < 1)) && jobs=1
  ((jobs > job_limit)) && jobs=$job_limit
  # shellcheck disable=SC2034
  cores=$((budget / jobs))
}

oom_count() {
  local events=$cgroup_root/$daemon_group/memory.events
  [[ -r $events ]] || return 0
  awk '/^oom(_group)?_kill [0-9]+$/ { total += $2; seen = 1 } END { if (seen) print total }' "$events" 2>/dev/null || true
}

hit_memory_limit() {
  local before=$1 errors=$2 after
  after=$(oom_count)
  if [[ -n $before && -n $after && $after -gt $before ]]; then
    return 0
  fi
  grep -Eq '(^|[[:space:]:(])(Killed|SIGKILL|signal 9)([^[:alnum:]]|$)|bad_alloc|memory allocation of [0-9]+ bytes failed' "$errors" ||
    grep -Eiq 'cannot allocate memory|(: |heap )out of memory|^out of memory' "$errors"
}
