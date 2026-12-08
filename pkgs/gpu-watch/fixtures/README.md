`running-lease.json` is a read-only copy of a real scheduler record captured on
2026-12-08 from the shared scheduler directory. No lease was created or changed
to obtain it. `process.json` contains `/proc/self/stat` and `/proc/self/io` from
a short-lived Node process captured the same day, without loading a GPU model.

Tests replay those formats and explicitly vary state, counters and time to
represent queueing, slow storage reads, process activity and stale work. These
variants are scenarios derived from captured data, rather than claims that the
captured GPU workload stalled. Log progress in the adapter test is a sample of
the existing `local-models` message format. Sandbox captures cannot establish
host-wide process visibility; production monitoring requires the host.
