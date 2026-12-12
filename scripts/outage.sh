#!/usr/bin/env bash
# Interrupt the local Compose DB briefly. Do not run concurrently with k6.
set -euo pipefail
set +x  # Keep ticket IDs and responses out of trace logs.
cd "$(dirname "$0")/.."
source scripts/stack.sh
base=$(service_url gateway 8080)
db=$(docker compose ps -q db)
[ -n "$db" ]
status() { curl --max-time 4 -sS -o /dev/null -w '%{http_code}' "$base$1"; }
audit() { curl -qfsS --noproxy '*' --max-time 10 "$base/api/lab/audit" | jq -ceS .; }
read_ticket() {
  local response
  response=$(curl -qfsS --noproxy '*' --max-time 10 -w '%{http_code}' "$base/api/tickets/$ticket_id")
  [[ "$response" == *200 ]] || return 1
  jq -ceS --arg id "$ticket_id" '
    select(.ticket_id == $id and .status == "sold" and .event_id != "lab"
      and (.event_id | type == "string") and (.seat_id | type == "string")
      and (.price | type == "number"))' <<<"${response%200}"
}
events() { curl -fsS "$base/control/status" | jq -r --argjson t "$start" '.events[] | select(.at >= $t and (.text|contains("DatabaseDown"))) | .text'; }
start=$(($(date +%s)*1000))
restore() { docker start "$db" >/dev/null; }
before=$(audit)
ticket_id=$(docker exec "$db" psql -X -U ticket -d ticket -At -v ON_ERROR_STOP=1 -c \
  "SELECT ticket_id FROM holds WHERE status='sold' AND event_id<>'lab' ORDER BY event_id, seat_id LIMIT 1")
if [ -n "$ticket_id" ]; then
  ticket_before=$(read_ticket)
fi
echo "$(date -u +%FT%TZ) stable $before"
trap restore EXIT
docker stop -t 8 "$db" >/dev/null
for _ in {1..20}; do
  if [ "$(status /ready)" = 503 ]; then break; fi
  sleep 1
done
health_code=$(status /health)
ready_code=$(status /ready)
events_code=$(status /api/events)
echo "$(date -u +%FT%TZ) health=$health_code ready=$ready_code events=$events_code"
test "$health_code" = 200
test "$ready_code" = 503
test "$events_code" = 503
for _ in {1..35}; do
 if events | grep -q firing; then break; fi
 sleep 1
done
events | grep firing
echo "$(date -u +%FT%TZ) restarting database"
restore
trap - EXIT
for _ in {1..50}; do
 if [ "$(status /ready)" = 200 ] && events | grep -q resolved; then break; fi
 sleep 1
done
events | grep resolved
test "$(status /ready)" = 200
after=$(audit)
test "$before" = "$after"
result="lab counters unchanged $after"
if [ -n "$ticket_id" ]; then
  ticket_after=$(read_ticket)
  test "$ticket_before" = "$ticket_after" || { echo "FAIL public ticket changed" >&2; exit 1; }
  result="$result, one sold public ticket unchanged (HTTP 200)"
fi
echo "$(date -u +%FT%TZ) PASS ready=200, $result"
