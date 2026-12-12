#!/usr/bin/env bash
# Only targets the loopback demonstration stack.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack.sh
base=$(service_url gateway 8080)
get() { curl -qfsS --noproxy '*' --max-time 18 "$@"; }
action() { get -X POST "$base/control/$1" -H "X-Ticket-Drop: lab"; }
seats() { get "$base/api/events/lab/seats" | jq '.seats | length'; }
echo "UTC $(date -u +%FT%TZ)"
echo "Stable seat count: $(seats)"
test "$(seats)" = 96
action release
started=$(get "$base/control/status" | jq -er 'first(.events[] | select(.text | startswith("Релиз rc.bad")) | .at)')
test "$(seats)" = 95
echo 'Canary: HTTP 200, 95 seats (expected defect)'
verified=false
for _ in {1..25}; do
  sleep 1
  snapshot=$(get "$base/control/status")
  if jq -e --argjson start "$started" '
    [.events[] | select(.at >= $start) | .text] as $log |
    .trial == false and
    ([$log[] | select(startswith("Проверка ") and endswith("95 из 96 мест"))] | length == 3) and
    any($log[]; startswith("Автооткат rc.bad")) and
    any($log[]; startswith("Стабильная версия · повторное чтение 96 из 96"))
  ' <<<"$snapshot" >/dev/null; then verified=true; break; fi
done
[[ "$verified" == true ]] || { echo "Automatic rollback not verified" >&2; exit 1; }
test "$(seats)" = 96
jq -r --argjson start "$started" '.events | reverse[] | select(.at >= $start) | [(.at / 1000|todate),.text] | @tsv' <<<"$snapshot"
echo 'PASS: route rolled back to 96 seats'
prev=$(docker compose ps -q api)
before=$(docker inspect -f '{{.RestartCount}}' "$prev")
action stop
echo "Stopped API 01, restart count before: $before"
for _ in {1..25}; do
 sleep 1
 count=$(docker inspect -f '{{.RestartCount}}' "$prev")
 test "$(seats)" = 96
 if [ "$count" -gt "$before" ] && get "$base/control/status" | jq -e '.ready==[true,true]' >/dev/null; then
   echo "PASS: 96 seats on all samples, restart count now: $count"
   exit 0
 fi
done
echo "Restart timed out" >&2
exit 1
