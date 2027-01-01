#!/usr/bin/env bash
# Opt-in only: bash packages/worker/scripts/probe-muse-code.sh /absolute/output/directory
# Requires Docker and a locally available node:24-bookworm-slim. Never used by tests/CI.
# No host environment, mounts, login, keys or model prompts enter the container.
set -euo pipefail
[[ $# == 1 && $1 == /* ]] || { echo 'absolute output directory required' >&2; exit 2; }
script_dir=$(cd -- "$(dirname -- "$0")" && pwd)
name="t1055-u1-probe-$(cat /proc/sys/kernel/random/uuid)"
created=false
output=$1
cleanup() {
  local rc=$?
  if $created; then
    docker cp "$name:/tmp/contract/." "$output/" || true
    # A container that was never created needs no removal; a failed removal fails the probe.
    if docker container inspect "$name" >/dev/null 2>&1 && ! docker rm -f "$name" >/dev/null; then
      echo "cleanup failed: container $name was not removed" >&2
      [[ $rc == 0 ]] && rc=1
    fi
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
mkdir -p -- "$1"
created=true
docker create --pull never --name "$name" --env HOME=/tmp/muse-empty-home node:24-bookworm-slim sleep infinity
docker start "$name"
docker exec "$name" timeout 180 sh -c 'apt-get update -qq && apt-get install -y -qq --no-install-recommends curl ca-certificates'
docker cp "$script_dir/muse-code-capture.mjs" "$name:/tmp/"
docker cp "$script_dir/muse-code-verify.mjs" "$name:/tmp/"
docker exec "$name" node /tmp/muse-code-capture.mjs install
docker network disconnect bridge "$name"
docker inspect --format '{{json .NetworkSettings.Networks}}' "$name"
docker exec "$name" node /tmp/muse-code-capture.mjs offline
docker cp "$name:/tmp/contract/." "$1/"
