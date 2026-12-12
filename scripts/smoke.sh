#!/usr/bin/env bash
# Only the hidden lab inventory may be changed by this test.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack.sh
base=$(service_url gateway 8080)
body=$(mktemp)
cleanup() {
  curl -qsS --noproxy '*' --max-time 8 -X POST "$base/api/lab/reset" >/dev/null || true
  rm -f "$body"
}
request() {
  local method="$1" path="$2" expected="$3" code
  shift 3
  code=$(curl -qsS --noproxy '*' --max-time 12 -X "$method" -o "$body" -w '%{http_code}' "$base$path" "$@")
  if [[ "$code" != "$expected" ]]; then
    echo "FAIL $method $path expected $expected, received $code" >&2
    exit 1
  fi
  echo "OK $method $path $code"
}
assert_json() {
  jq -e "$@" "$body" >/dev/null || { echo "FAIL JSON assertion: $*" >&2; exit 1; }
}
trap 'rm -f "$body"' EXIT
request GET /health 200
assert_json '.status=="ok" and (.version|length)>0 and (.revision|length)>0'
request GET /ready 200
for page in / /ops/; do
  request GET "$page" 200
  script=$(sed -n 's|.*<script type="module"[^>]*src="\(/assets/[a-zA-Z0-9_-]*\.js\)".*|\1|p' "$body")
  [[ -n "$script" ]] || { echo "Missing module on $page" >&2; exit 1; }
  mime=$(curl -qfsS --noproxy '*' --max-time 12 -o "$body" -w '%{content_type}' "$base$script")
  [[ -s "$body" && "$mime" == *javascript* ]] || { echo "Invalid module for $page" >&2; exit 1; }
  echo "OK $page loads $script"
done
request GET /api/events 200
assert_json '(.events|map([.id,.name]))==[["neon","NEON TIDE"],["orbit","ELDEN RING"],["pulse","LADY GAGA"]] and all(.events[];.total==96)'
request POST /api/lab/reset 204
trap cleanup EXIT
request GET /api/events/lab/seats 200
assert_json '.event_id=="lab" and (.seats|length)==96 and all(.seats[];.status=="free")'
key=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
header=(-H "Idempotency-Key: $key")
data=(-H 'Content-Type: application/json' -d '{"event_id":"lab","seat_id":"A1"}')
request POST /api/holds 201 "${header[@]}" "${data[@]}"
assert_json '.status=="held" and .event_id=="lab" and .seat_id=="A1" and .price==6500 and (.id|length)==36'
id=$(jq -r '.id' "$body")
request POST /api/holds 200 "${header[@]}" "${data[@]}"
assert_json --arg id "$id" '.id==$id and .status=="held"'
request POST /api/holds 409 -H "Idempotency-Key: other-$key" "${data[@]}"
assert_json '.code=="seat_taken"'
request GET "/api/holds/$id" 200 "${header[@]}"
assert_json --arg id "$id" '.id==$id and .status=="held"'
request POST "/api/holds/$id/confirm" 200 "${header[@]}"
assert_json --arg id "$id" '.id==$id and .status=="sold" and (.ticket_id|length)==36'
ticket=$(jq -r '.ticket_id' "$body")
request POST "/api/holds/$id/confirm" 200 "${header[@]}"
assert_json --arg ticket "$ticket" '.ticket_id==$ticket'
request GET "/api/tickets/$ticket" 200
assert_json --arg ticket "$ticket" '.ticket_id==$ticket and .event_id=="lab" and .seat_id=="A1" and .status=="sold"'
request GET /api/events/lab/seats 200
assert_json '[.seats[]|select(.id=="A1" and .status=="sold")]|length==1'
request GET /api/lab/audit 200
assert_json '.=={"sold":1,"held":0,"duplicates":0,"available":95}'
request POST /api/lab/reset 204
request GET /api/lab/audit 200
assert_json '.=={"sold":0,"held":0,"duplicates":0,"available":96}'
trap 'rm -f "$body"' EXIT
echo 'PASS reservation, duplicate submission, conflict, ticket, map and lab cleanup'
