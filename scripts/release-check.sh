#!/usr/bin/env bash
# Run with a clean, committed checkout. Creates local version tags and tests reloading with disposable tags.
set -euo pipefail
cd "$(dirname "$0")/.."
changes=$(git status --porcelain --untracked-files=all -- Dockerfile .dockerignore web cmd internal go.mod go.sum)
if [ -n "$changes" ]; then
  echo "Commit build inputs before packaging" >&2
  printf '%s\n' "$changes" >&2
  exit 2
fi
rev=$(git rev-parse HEAD)
version=${1:-sha-$(git rev-parse --short=12 HEAD)}
[[ "$version" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || exit 2
tmpdir=$(mktemp -d)
trap 'rm -rf "$tmpdir"' EXIT
mkdir "$tmpdir/context"
git archive "$rev" Dockerfile .dockerignore go.mod go.sum cmd internal web | tar -x -C "$tmpdir/context"
for name in api gateway; do
  tag=ticketdrop-$name:$version
  docker build --target "$name" --build-arg VERSION="$version" --build-arg REVISION="$rev" -t "$tag" "$tmpdir/context" >&2
  docker image ls --no-trunc "$tag"
  test "$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.title"}}' "$tag")" = "ticketdrop-$name"
  test "$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$tag")" = "$rev"
  docker image inspect -f 'bytes={{.Size}} revision={{index .Config.Labels "org.opencontainers.image.revision"}} user={{.Config.User}}' "$tag"
  portable="ticketdrop-$name:transfer-$$"
  docker tag "$tag" "$portable"
  docker save "$portable" -o "$tmpdir/$name.tar"
  docker image rm "$portable"
  before=$(docker inspect -f '{{.Id}}' "$tag")
  docker load -i "$tmpdir/$name.tar"
  test "$(docker image inspect -f '{{.Id}}' "$portable")" = "$before"
  docker tag "$portable" "$tag"
  docker image rm "$portable"
  echo "PASS docker save/load $tag"
done
export APP_IMAGE=ticketdrop-api:$version GATEWAY_IMAGE=ticketdrop-gateway:$version
export PORT=18380 GRAFANA_PORT=18300 PROM_PORT=18390 ALERT_PORT=18393 LOKI_PORT=18310
export COMPOSE_PROJECT_NAME=ticketdrop-release-$$
trap 'docker compose down -v >&2; rm -rf "$tmpdir"' EXIT
docker compose up -d --no-build --wait --wait-timeout 150 >&2
curl -fsS http://127.0.0.1:18380/health | jq -e --arg rev "$rev" --arg v "$version" 'select(.version==$v and .revision==$rev)'
curl -fsS http://127.0.0.1:18380/api/events/neon/seats | jq -e '.seats | length==96'
./scripts/smoke.sh
echo 'PASS version, revision and all seats in fresh deployment'
