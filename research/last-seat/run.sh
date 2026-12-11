#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
image=postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67
go version
docker version --format 'Docker Engine {{.Server.Version}} ({{.Server.Os}}/{{.Server.Arch}})'
docker info --format 'Docker resources: {{.NCPU}} CPU / {{.MemTotal}} B'
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
test -n "$POSTGRES_PASSWORD"
cid=$(docker run --rm -d -p 127.0.0.1::5432 -e POSTGRES_PASSWORD -e POSTGRES_DB=seat_lab "$image")
trap 'docker rm -f "$cid" >/dev/null 2>&1 || true' EXIT
export PGHOST=127.0.0.1 PGUSER=postgres PGPASSWORD="$POSTGRES_PASSWORD" PGDATABASE=seat_lab
PGPORT=$(docker port "$cid" 5432/tcp | awk -F: 'NR==1{print $NF}')
export PGPORT
test -n "$PGPORT"
for i in {1..60}; do
  if docker exec "$cid" pg_isready -h 127.0.0.1 -U postgres -d seat_lab >/dev/null 2>&1; then
    go run . "$@"
    exit $?
  fi
  sleep 1
done
echo 'Database did not become ready' >&2
exit 1
