#!/usr/bin/env bash
# Only the api service changes. The caller may select an isolated project via
# COMPOSE_FILE and COMPOSE_PROJECT_NAME. Run deploys serially, one per project.
set -eu
cd "$(dirname "$0")/.."
fail() { echo "$*" >&2; exit 2; }
[ "$#" = 1 ] || fail "Usage: scripts/deploy.sh LOCAL_IMAGE"
candidate=$1
export APP_IMAGE="$candidate"
target=$(docker image inspect -f '{{.Id}}' "$candidate") || fail "Missing local image: $candidate"
role=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.title"}}' "$target")
[ "$role" = ticketdrop-api ] || fail "Expected an image labelled ticketdrop-api. For older releases restore the complete versioned bundle."
current=$(docker compose ps -q api) || fail "Cannot inspect the Compose project"
[ -n "$current" ] && [[ "$current" != *$'\n'* ]] || fail "Expected one running api. Start the stack first."

# Compare the actual content ID, never a mutable tag or a version string.
healthy() {
  local state
  state=$(docker inspect -f '{{.Image}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$1") || return 1
  [ "$state" = "$2 running healthy" ]
}
previous=$(docker inspect -f '{{.Image}}' "$current") || fail "Cannot read current image"
healthy "$current" "$previous" || fail "Refusing deployment without a healthy baseline"
echo "baseline=$previous candidate=$target"
if [ "$previous" = "$target" ]; then
  echo "UNCHANGED healthy container=$current"
  exit 0
fi

# Hold a reference to the exact old image throughout recreation, even if the
# original tag has already been reassigned to the candidate.
project=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$current")
pin="${project}-rollback:${previous#sha256:}"
docker image tag "$previous" "$pin" || fail "Cannot pin the baseline"

activate() {
  local cid
  APP_IMAGE="$1" docker compose up -d --no-deps --no-build --pull never \
    --wait --wait-timeout 45 api || return 1
  cid=$(APP_IMAGE="$1" docker compose ps -q api) || return 1
  healthy "$cid" "$2" || return 1
  echo "HEALTHY image=$2 container=$cid"
}

if activate "$candidate" "$target"; then
  echo "DEPLOYED previous=$pin"
  exit 0
fi
failed=$(docker compose ps -aq api || true)
if [ -n "$failed" ]; then
  docker inspect -f 'observed={{.Image}} status={{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$failed" >&2 || true
fi
echo "REJECTED candidate=$target. Restoring $pin" >&2
if activate "$pin" "$previous"; then
  echo "RESTORED image=$previous. Deployment failed." >&2
  exit 1
fi
echo "RECOVERY FAILED. Inspect docker compose logs api and restore $pin" >&2
exit 3
