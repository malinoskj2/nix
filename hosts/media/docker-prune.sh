# shellcheck shell=bash
docker image prune --all --force
docker builder prune --all --force

# `docker network prune` ignores stopped containers, which then can't start.
networks=$(docker network ls --no-trunc --filter type=custom --format '{{.ID}} {{.Name}}')
while read -r id name; do
  [ -n "$id" ] || continue
  users=$(docker ps --all --quiet --filter "network=$id" --filter "network=$name")
  [ -n "$users" ] || docker network rm "$id"
done <<<"$networks"
