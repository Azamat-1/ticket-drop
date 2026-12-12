#!/usr/bin/env bash
# Only targets the loopback demonstration stack.
set -euo pipefail
base="http://127.0.0.1:${PORT:-8080}"
action() { curl -fsS -X POST "$base/control/$1" -H "X-Ticket-Drop: lab"; }
seats() { curl -fsS "$base/api/events/lab/seats" | jq '.seats | length'; }
echo "UTC $(date -u +%FT%TZ)"
echo "Stable seat count: $(seats)"
test "$(seats)" = 96
action release
test "$(seats)" = 95
echo 'Canary: HTTP 200, 95 seats (expected defect)'
for _ in {1..25}; do
  sleep 1
  if curl -fsS "$base/control/status" | jq -e '.trial==false' >/dev/null; then break; fi
done
test "$(seats)" = 96
curl -fsS "$base/control/status" | jq -r '.events[:6] | reverse[] | [(.at / 1000|todate),.text] | @tsv'
echo 'PASS: route rolled back to 96 seats'
prev=$(docker compose ps -q api)
before=$(docker inspect -f '{{.RestartCount}}' "$prev")
action stop
echo "Stopped API 01, restart count before: $before"
for _ in {1..25}; do
 sleep 1
 count=$(docker inspect -f '{{.RestartCount}}' "$prev")
 test "$(seats)" = 96
 if [ "$count" -gt "$before" ] && curl -fsS "$base/control/status" | jq -e '.ready==[true,true]' >/dev/null; then
   echo "PASS: 96 seats on all samples, restart count now: $count"
   exit 0
 fi
done
echo "Restart timed out" >&2
exit 1
