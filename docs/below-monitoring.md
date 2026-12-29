# Crash monitoring on home

Below records every 30 seconds in `/var/log/below/store`. It uses zstd
compression and targets 24 hours (86400 seconds) in UTC day shards, with a 32 GiB size limit
enforced at rollover. At this interval a day of samples stays far below the limit.
The recorder and sensor sampler expire only whole UTC days. At the first
successful write after midnight they can drop the day before yesterday.
This normally leaves 24 to just under 48 hours of local samples. Disk, cgroup I/O, eBPF
exit stats, ethtool and traffic-control stats are enabled. The recorder checks
for Btrfs, KSM and resctrl at startup. An unsupported exitstats probe is
reported by Below while periodic recording continues. After a failure the
recorder waits 30 seconds before it restarts.

The separate `below-sensors` timer runs every 30 to 35 seconds and captures CPU and DIMM
temperatures from hwmon, plus NVIDIA GPU power, temperature, VRAM usage and utilization. Each
line in `sensors_*.jsonl` is one sample with a UTC timestamp. Unavailable
NVIDIA fields are `null`, and query errors appear in the `gpus` field.
`systemctl start below-sensors.service` takes an extra sample at once, and the
next timed one follows at least 30 seconds later. The two recorders aren't
synchronized, so a sensor line and the nearest Below sample can be up to about
20 seconds apart. A spike shorter than the interval can fall between samples.

The mirror wakes 30 to 35 seconds after each completed pass. It sends new bytes
to `/mnt/media/below/home/store` after verifying the existing NFSv4 mount
from `192.168.1.200:/media`. In steady state a sample reaches media within
about 40 seconds, so after a crash the archive can lack the last one or two
samples, and its newest one can be over a minute old. Each pass copies at most
16 MiB per file, so initial sync and outage recovery can take longer. The
mirror expires complete UTC days on its own seven-day schedule. Local expiry
never removes archived files. An outage longer than the local window can leave
gaps in the archive if samples expire before upload. The mirror uses its records in
`/var/lib/below-mirror` to identify the files it created. Keep that state
with the corresponding archive. If a local shard or sensor log is
replaced, truncated or no longer matches what was archived, the mirror moves
the archived copy into `retired_<shard>_<inode>/` beside it, logs a warning
and mirrors the local file again from the start. A retired directory is itself
a Below store, read the same way as the main one, and expires with its shard.
The archive directories are mode `0700`,
owned by Jesse, the UID used by the media export's squash mapping. If the
mirror lacks permission to create the directories, provision them as Jesse
on media under `/media/below/home/store`.
Every `home` agent sandbox can read the mirror through its read-only
`/mnt/media` mount, but can't change it.

## Replay from media

Prepare a temporary client config and start Below a little before the
incident. Replay steps through samples 30 seconds apart. The sensor lines
carry ISO UTC timestamps for correlation.

```sh
replay_dir=$(mktemp -d)
printf 'store_dir = "/mnt/media/below/home/store"\nlog_dir = "%s"\n' \
  "$replay_dir" > "$replay_dir/below.conf"
TZ=UTC below --config "$replay_dir/below.conf" replay -t '10m'
TZ=UTC below --config "$replay_dir/below.conf" dump system -b '10m' -e now \
  -f timestamp mem.total mem.available -O json
tail -n 10 /mnt/media/below/home/store/sensors_*.jsonl
```

Use an exact date and time in the replay command for an older incident.
The archive can be read from media itself by using `/media/below/home/store`
for `store_dir`.

## Verify recording, mirroring and outage recovery

After activation on home, inspect the timers, collector probes and mount.
Compare the most recent archived timestamp with the local store by running
the same dump command with the default Below configuration. Check that the
sensor files contain temperatures from `k10temp` and `spd5118` and values
from the NVIDIA query. Below's own timestamps should be about 30 seconds
apart, and the sensor lines 30 to 35 seconds apart.

```sh
systemctl list-timers below-mirror.timer below-sensors.timer
systemctl show below.service -p ExecStart --value | grep -o -- '--interval-s [0-9]*'
journalctl -b -u below.service -u below-mirror.service -u below-sensors.service
tail -n 5 /var/lib/below-sensors/sensors_*.jsonl | grep -o '"timestamp":"[^"]*"'
findmnt -rn -M /mnt/media -o TARGET,FSTYPE,SOURCE
```

During a planned media outage, check twice, at least 60 seconds apart, that
the local index and sensor shards are growing. The mirror can wait on the
hard NFS mount. After connectivity returns, replay from media across the
outage window and verify that the timestamps catch up.

```sh
systemctl is-active below.service
stat -c '%n %s bytes' /var/log/below/store/index_* /var/lib/below-sensors/sensors_*.jsonl
below dump system -b '5m' -e now -f timestamp -O json
```

The repository fixture suite checks rejection of a local fallback,
incremental copy, interrupted writes, rollover, retention and sensor
handling with `node --test hosts/home/below.test.mjs`.
