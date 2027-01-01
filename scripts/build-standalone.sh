#!/bin/sh
set -eu

if [ "$(uname -s)" = Darwin ]; then
  sdk=$(env -u SDKROOT -u DEVELOPER_DIR /usr/bin/xcrun --sdk macosx --show-sdk-path)
  set -- -L "native=$sdk/usr/lib"
fi
exec cargo rustc --locked --release --manifest-path apps/api-rust/Cargo.toml --features standalone --bin snatch -- "$@"
