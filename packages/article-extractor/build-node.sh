#!/bin/sh
set -eu
cd "$(dirname "$0")"
case "$(uname -s)" in
  Darwin) extension=dylib ;;
  Linux) extension=so ;;
  *) echo 'The Snatch Rust extractor build supports macOS and Linux' >&2; exit 1 ;;
esac
cargo build --release --locked --features node --target-dir target
cp "target/release/libsnatch_article.$extension" target/release/snatch_article.node
