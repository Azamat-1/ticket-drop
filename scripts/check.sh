#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
echo 'Go format, dependency integrity and static analysis'
go version
go mod verify
files=$(gofmt -l cmd internal)
[ -z "$files" ] || { printf 'Format with gofmt: %s\n' "$files" >&2; exit 1; }
go vet ./...
echo 'PASS go vet ./...'
docker compose config -q
docker compose run --rm --no-deps --entrypoint /bin/promtool -w /etc/prometheus prometheus test rules rules.test.yml
echo 'PASS Compose and Prometheus'
