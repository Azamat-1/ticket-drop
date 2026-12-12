#!/usr/bin/env bash
# Exercise the same deploy script against a disposable, port-free Compose project.
set -eu
cd "$(dirname "$0")/.."
[ "$#" = 1 ] || { echo "Usage: scripts/drill.sh LOCAL_IMAGE" >&2; exit 2; }
DRILL_PW=$(openssl rand -hex 24)
export DRILL_PW
base=$(docker image inspect -f '{{.Id}}' "$1")
export COMPOSE_FILE="$PWD/scripts/drill.yml"
export COMPOSE_PROJECT_NAME="ticketdrop-drill-$$-$RANDOM"
export APP_IMAGE="$COMPOSE_PROJECT_NAME:trial"
pin="${COMPOSE_PROJECT_NAME}-rollback:${base#sha256:}"
fixture=""
cleanup() {
  docker compose down --timeout 5 -v
  if [ -n "$fixture" ]; then docker rm "$fixture" >/dev/null; fi
  docker image rm "$APP_IMAGE" >/dev/null
  if docker image inspect "$pin" >/dev/null 2>&1; then docker image rm "$pin" >/dev/null; fi
}
db_image=$(docker compose config --images db)
if ! docker image inspect "$db_image" >/dev/null 2>&1; then
  docker compose pull db
fi
docker image tag "$base" "$APP_IMAGE"
trap cleanup EXIT
docker compose up -d --pull never --wait --wait-timeout 45 api
before=$(docker compose ps -q api)
./scripts/deploy.sh "$APP_IMAGE"
[ "$before" = "$(docker compose ps -q api)" ]
echo "PASS unchanged container=$before"

# Create a local derivative without starting it, downloading a base or using
# a build engine. A real failed Docker health check must block this release.
# Accidentally using shell form in a scratch image requires the missing /bin/sh.
fixture=$(docker create --health-cmd '/app healthcheck' --health-interval 1s \
  --health-timeout 1s --health-retries 1 "$base")
broken=$(docker commit "$fixture" "$APP_IMAGE")
[ "$base" != "$broken" ]
[ "$(docker image inspect -f '{{index .Config.Healthcheck.Test 0}}' "$APP_IMAGE")" = CMD-SHELL ]
echo "Trial tag now points to broken image=$broken"
rc=0
./scripts/deploy.sh "$APP_IMAGE" || rc=$?
[ "$rc" = 1 ] || { echo "Expected a rejected deployment with recovery, got $rc" >&2; exit 1; }
after=$(docker compose ps -q api)
[ "$before" != "$after" ]
[ "$(docker inspect -f '{{.Image}} {{.State.Health.Status}}' "$after")" = "$base healthy" ]
echo "PASS rollback image=$base container=$after"

# The old, healthy version now has a different tag. Deploying it again must
# not replace the recovered container.
./scripts/deploy.sh "$pin"
[ "$after" = "$(docker compose ps -q api)" ]
echo "PASS unchanged after rollback container=$after"
