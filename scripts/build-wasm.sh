#!/bin/sh
#
# Builds the SuperDB query engine for SuperLens as WebAssembly from a
# checkout of the super repo (default: ../super), with that repo's
# crates/superdb-wasm/build.sh.  README.md says what it needs installed.
#
#   SUPER_REPO   path to the super repo (default: ../super)
#   OUT          output directory (default: dist)

set -eu
cd "$(dirname "$0")/.."
SUPER_REPO=${SUPER_REPO:-../super}
OUT=${OUT:-dist}

if [ ! -f "$SUPER_REPO/crates/superdb-wasm/build.sh" ]; then
  echo "build-wasm: no super repo at $SUPER_REPO (set SUPER_REPO)" >&2
  exit 1
fi
SUPER_REPO=$(cd "$SUPER_REPO" && pwd)
mkdir -p "$OUT"

echo "building $OUT/super.wasm from $SUPER_REPO ($(git -C "$SUPER_REPO" describe --tags --always --dirty 2>/dev/null || echo unknown))"
pkg=$SUPER_REPO/target/superdb-wasm/pkg
sh "$SUPER_REPO/crates/superdb-wasm/build.sh" "$pkg"
cp "$pkg/superdb_wasm_bg.wasm" "$OUT/super.wasm"
cp "$pkg/superdb_wasm.js" "$OUT/superdb_wasm.js"
