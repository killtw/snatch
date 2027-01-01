#!/bin/sh
set -eu

if [ -n "${SNATCH_RUST_API_CHROMIUM:-}" ]; then
  /usr/bin/unshare --user --map-current-user --net --pid --fork --mount-proc --kill-child -- /usr/bin/true
fi

snatch-api migrate
exec snatch-api
