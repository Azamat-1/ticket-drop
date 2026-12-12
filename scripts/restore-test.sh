#!/usr/bin/env bash
# A fresh Compose project. Never reads the main compose file, .env or volumes.
set -euo pipefail
umask 077
unset TD_TEMP_PASSWORD
export RESTORE_IMAGE=${1:-ticketdrop-api:dev}
docker image inspect "$RESTORE_IMAGE" >/dev/null
work=$(mktemp -d "${TMPDIR:-/tmp}/ticketdrop-restore.XXXXXXXX")
project="td-restore-$(openssl rand -hex 6)"
export RESTORE_DB=source
compose() {
  docker compose --env-file "$work/lab.env" -p "$project" -f "$work/compose.yml" "$@"
}
cleanup() {
  local result=$?
  trap - EXIT
  compose down --volumes --timeout 5 >&2 || result=1
  for file in archive.dump lab.env compose.yml body; do
    if [ -f "$work/$file" ]; then unlink "$work/$file"; fi
  done
  rmdir "$work"
  exit "$result"
}
printf 'TD_TEMP_PASSWORD=%s\n' "$(openssl rand -hex 24)" >"$work/lab.env"
cat >"$work/compose.yml" <<'YAML'
services:
  db:
    image: postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67
    environment:
      POSTGRES_USER: ticket
      POSTGRES_DB: source
      POSTGRES_PASSWORD: ${TD_TEMP_PASSWORD:?}
    tmpfs:
      - /var/lib/postgresql/data
    healthcheck:
      test: [CMD, pg_isready, -h, 127.0.0.1, -U, ticket, -d, postgres]
      interval: 1s
      timeout: 2s
      retries: 30
  api:
    image: ${RESTORE_IMAGE:?}
    pull_policy: never
    environment:
      DATABASE_URL: postgres://ticket:${TD_TEMP_PASSWORD:?}@db:5432/${RESTORE_DB:?}?sslmode=disable
      LAB_ENABLED: "false"
    depends_on:
      db: {condition: service_healthy}
    ports: ["127.0.0.1::8080"]
    read_only: true
    cap_drop: [ALL]
YAML
trap cleanup EXIT
trap 'exit 130' INT TERM
start_api() {
  compose up -d --wait --wait-timeout 60 api >&2
  local addr
  addr=$(compose port api 8080)
  [[ "$addr" == 127.0.0.1:* ]] || exit 1
  base="http://$addr"
}
http() {
  curl -q --noproxy '*' -sS --max-time 10 -w '%{http_code}' -o "$work/body" "$@"
}
db() { compose exec -T db "$@"; }
date -u '+UTC %FT%TZ'
start_api
key=$(openssl rand -hex 20)
payload=(-H 'Content-Type: application/json' -d '{"event_id":"neon","seat_id":"A1"}')
test "$(http "$base/api/holds" -H "Idempotency-Key: $key" "${payload[@]}")" = 201
hold=$(jq -er 'select(.status=="held") | .id' "$work/body")
test "$(http -X POST "$base/api/holds/$hold/confirm" -H "Idempotency-Key: $key")" = 200
ticket=$(jq -er 'select(.status=="sold") | .ticket_id | select(length==36)' "$work/body")
echo 'Source API: neon A1 reserved (201), confirmed (200), ticket issued'

db pg_dump -U ticket -Fc -d source >"$work/archive.dump"
test -s "$work/archive.dump"
echo "pg_dump custom archive bytes: $(wc -c <"$work/archive.dump" | tr -d ' ')"
db createdb -U ticket -T template0 recovered
query() { db psql -X -U ticket -d recovered -At -v ON_ERROR_STOP=1 -c "$1"; }
test "$(query "SELECT to_regclass('public.holds') IS NULL")" = t
echo 'Target: clean database recovered, no holds table'
compose stop api >&2
query 'ALTER DATABASE source ALLOW_CONNECTIONS false' >/dev/null
echo 'Source API stopped and new source database connections disabled'
restore_start=$SECONDS
db pg_restore -U ticket -d recovered --single-transaction --exit-on-error <"$work/archive.dump"
test "$(query "SELECT count(*) FROM holds WHERE event_id='neon' AND seat_id='A1' AND status='sold'")" = 1
test "$(query "SELECT count(*) FROM holds")" = 1
echo 'pg_restore: 1 row, exactly 1 sold seat neon A1'
export RESTORE_DB=recovered
start_api
test "$(http "$base/api/tickets/$ticket")" = 200
jq -e --arg t "$ticket" '.ticket_id==$t and .event_id=="neon" and .seat_id=="A1" and .status=="sold"' "$work/body" >/dev/null
test "$(http -X POST "$base/api/holds/$hold/confirm" -H "Idempotency-Key: $key")" = 200
jq -e --arg t "$ticket" '.ticket_id==$t and .status=="sold"' "$work/body" >/dev/null
test "$(http "$base/api/holds" -H "Idempotency-Key: other-$key" "${payload[@]}")" = 409
jq -e '.code=="seat_taken"' "$work/body" >/dev/null
test "$(query 'SELECT count(*) FROM holds')" = 1
echo "Time from pg_restore start through API checks: $((SECONDS - restore_start)) s"
echo 'Recovered API: same ticket (200), idempotent confirmation (200), second buyer rejected (409 seat_taken)'
echo 'PASS: one sale, unchanged ticket, no duplicate after restore'
