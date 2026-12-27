#!/bin/sh
# Render an http-context upstream from the running Compose service.
set -eu
binding=$(docker compose -f "$(dirname "$0")/compose.yaml" port runner 3000)
port=${binding#127.0.0.1:}
case "$port" in
  ''|*[!0-9]*) echo 'Expected one IPv4 loopback binding for the runner' >&2; exit 1 ;;
esac
test "$binding" = "127.0.0.1:$port" && test "$port" -ge 1 && test "$port" -le 65535 || exit 1
printf 'upstream pi_runner { server %s; }\n' "$binding"
