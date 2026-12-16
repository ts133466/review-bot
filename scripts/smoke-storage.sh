#!/bin/sh
# Exercise the built image without real credentials or the deployment volume.
set -eu
image=${1:-gitlab-bots:latest}
test_volume=$(docker volume create)
trap 'docker volume rm "$test_volume" >/dev/null' EXIT

for phase in interrupt recover; do
  docker run --rm --pull=never --network none -i \
    --mount "type=volume,source=$test_volume,target=/app/data" \
    "$image" node --input-type=module - "$phase" < "$(dirname "$0")/smoke-review.mjs"
done
echo "Non-root storage, provider failover and review recovery across container replacement passed."
