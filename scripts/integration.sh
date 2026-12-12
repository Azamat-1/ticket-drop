#!/usr/bin/env bash
# Start a disposable test database. No development database is reused.
set -euo pipefail
cd "$(dirname "$0")/.."
pw=$(openssl rand -hex 24)
export POSTGRES_PASSWORD="$pw"
container=$(docker run --rm -d -p 127.0.0.1::5432 -e POSTGRES_PASSWORD postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67)
trap 'docker rm -f "$container" >/dev/null' EXIT
port=$(docker port "$container" 5432/tcp | awk -F: 'NR==1{print $NF}')
for _ in {1..60}; do
 if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then
   TEST_DATABASE_URL="postgres://postgres:$pw@127.0.0.1:$port/postgres?sslmode=disable" go test -v -race -count=1 -coverprofile=coverage.out ./...
   go tool cover -func=coverage.out | tail -1
   exit 0
 fi
 sleep 1
done
echo "PostgreSQL did not start" >&2
exit 1
