#!/usr/bin/env bash
# Get the actual mapping, including ports set only in Compose's .env.
# Abort before touching lab data if the requested project is not running.
service_url() {
  local address
  address=$(docker compose port "$1" "$2") || return 1
  if ! [[ "$address" =~ ^127\.0\.0\.1:[0-9]+$ ]]; then
    echo "Expected a single loopback port for $1" >&2
    return 1
  fi
  if [[ "$1" == gateway && -n "${PORT:-}" && "$address" != "127.0.0.1:$PORT" ]]; then
    echo "Refusing to test a gateway on a different port from PORT" >&2
    return 1
  fi
  printf 'http://%s\n' "$address"
}
