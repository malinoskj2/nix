# shellcheck shell=bash

count=$1
shift
for dir in "${@:1:count}"; do
  @mount@ --no-mtab --bind "$dir" "$dir" &&
    @mount@ --no-mtab -o remount,bind,nosymfollow "$dir" || exit 128
done
shift "$count"
exec "$@"
