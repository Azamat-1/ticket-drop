#!/usr/bin/env bash
# Interrupt the local Compose DB briefly. Do not run concurrently with k6.
set -euo pipefail
cd "$(dirname "$0")/.."
base="http://127.0.0.1:${PORT:-8080}"
db=$(docker compose ps -q db)
[ -n "$db" ]
status() { curl --max-time 4 -sS -o /dev/null -w '%{http_code}' "$base$1"; }
audit() { curl -fsS "$base/api/lab/audit" | jq -cS .; }
events() { curl -fsS "$base/control/status" | jq -r --argjson t "$start" '.events[] | select(.at >= $t and (.text|contains("DatabaseDown"))) | .text'; }
start=$(($(date +%s)*1000))
restore() { docker start "$db" >/dev/null; }
before=$(audit)
echo "$(date -u +%FT%TZ) stable $before"
trap restore EXIT
docker stop -t 8 "$db" >/dev/null
for _ in {1..20}; do
  if [ "$(status /ready)" = 503 ]; then break; fi
  sleep 1
done
echo "$(date -u +%FT%TZ) health=$(status /health) ready=$(status /ready) events=$(status /api/events)"
test "$(status /health)" = 200 && test "$(status /ready)" = 503
test "$(status /api/events)" = 503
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
echo "$(date -u +%FT%TZ) PASS ready=200, data unchanged $after"
