#!/bin/sh
if ! command -v node >/dev/null 2>&1; then
  echo "O KINO precisa do Node.js 20.10 ou mais novo: https://nodejs.org" >&2
  exit 1
fi
exec node "$(dirname "$0")/scripts/launch.mjs" "$@"
