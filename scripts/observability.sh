#!/usr/bin/env bash
# Exercise the provisioned dashboard, scrape targets and a real log round trip.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack.sh
base=$(service_url gateway 8080)
prom=$(service_url prometheus 9090)
grafana=$(service_url grafana 3000)
alerts=$(service_url alertmanager 9093)
loki=$(service_url loki 3100)
get() { curl -qfs --noproxy '*' --max-time 4 "$@"; }
ready() {
  get "$grafana/api/dashboards/uid/ticketdrop" |
    jq -e '.dashboard.uid=="ticketdrop" and (.dashboard.panels|length)==14' >/dev/null &&
  get "$prom/api/v1/targets" |
    jq -e '[.data.activeTargets[] | select(.health=="up") | .labels.instance] | sort == ["api:8080","gateway:8080","standby:8080"]' >/dev/null &&
  get "$alerts/-/ready" >/dev/null && get "$loki/ready" >/dev/null
}
for _ in {1..75}; do
  if ready; then break; fi
  sleep 1
done
ready || { echo 'Monitoring stack not ready' >&2; exit 1; }
echo 'PASS Grafana dashboard (14 panels), Prometheus (3 targets), Alertmanager and Loki readiness'
rid=$(get -D - -o /dev/null "$base/api/events" | awk 'tolower($1)=="x-request-id:" {gsub(/\r/,"",$2); print $2}')
[[ "$rid" =~ ^[0-9a-f]{24}$ ]]
for _ in {1..25}; do
  if get -G "$loki/loki/api/v1/query_range" --data-urlencode "query={job=\"ticketdrop\"} |= \"$rid\"" |
    jq -e --arg rid "$rid" 'any(.data.result[].values[][1] | fromjson; .request_id==$rid and .code==200)' >/dev/null; then
    echo "PASS gateway request $rid found in Loki"
    exit 0
  fi
  sleep 1
done
echo "No matching gateway request in Loki" >&2
exit 1
