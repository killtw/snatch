#!/bin/sh
set -eu

if [ -n "${SNATCH_RUST_API_CHROMIUM:-}" ]; then
  /usr/bin/unshare --user --map-current-user --net --pid --fork --mount-proc --kill-child -- /usr/bin/true
fi

if [ "${SNATCH_RUST_API_SEED_ADMIN:-}" = auto ]; then
  if [ "${SINGLE_USER_MODE:-true}" = false ]; then
    export SNATCH_RUST_API_SEED_ADMIN=false
  else
    export SNATCH_RUST_API_SEED_ADMIN=true
  fi
fi

snatch-api migrate
exec snatch-api
