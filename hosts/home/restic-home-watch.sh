# shellcheck shell=bash
notify() {
  notify-send --urgency="$1" --app-name=Backup "$2" "$3"
}
for name in home home-reports; do
  unit=restic-backups-$name.service
  result=$STATE_DIR/$name.result
  stamp=$STATE_DIR/$name.last-success
  if [[ ! -e $result ]]; then
    notify critical "No backup yet" "$unit hasn't finished a run on this machine."
    continue
  fi
  read -r _ service_result exit_status <"$result"
  if [[ $service_result != success ]]; then
    notify critical "Backup failed" "$unit: $service_result, status $exit_status. See journalctl -u $unit."
  elif [[ $exit_status == 3 ]]; then
    notify normal "Backup incomplete" "$unit saved a snapshot, but some files couldn't be read. See journalctl -u $unit."
  fi
  if [[ -e $stamp ]]; then
    age=$(($(date +%s) - $(stat -c %Y "$stamp")))
    if ((age > STALE_HOURS * 3600)); then
      notify critical "Backup is $((age / 3600)) hours old" "$unit hasn't succeeded since $(date -d @"$(stat -c %Y "$stamp")" '+%a %d %b %H:%M')."
    fi
  fi
done
if [[ -s $MOUNT_WARNINGS ]]; then
  notify critical "Folders missing from the backup" "$(<"$MOUNT_WARNINGS")"
fi
if [[ -s $REPORTS_WARNINGS ]]; then
  notify normal "Backup warning" "restic-backups-home-reports: $(<"$REPORTS_WARNINGS")"
fi
