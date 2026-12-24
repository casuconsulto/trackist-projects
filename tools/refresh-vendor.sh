#!/bin/sh
# refresh the vendored synth engines from the trackist frontend.
#
# the bake-instrument api renders with the same js/synth-gen.js the
# browser runs, vendored here so the backend deploy is self-contained.
# drift between this copy and the frontend engine is a bug: re-run
# this script, run the tests, commit the result.
#
# usage: tools/refresh-vendor.sh [frontend-js-dir]
#   default dir: $TRACKIST_FRONTEND_JS or
#   ~/workspace/trackist-themes-build/renoise-tracker/js
set -eu
SRC="${1:-${TRACKIST_FRONTEND_JS:-$HOME/workspace/trackist-themes-build/renoise-tracker/js}}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATE="$(date +%Y-%m-%d)"
vendor() { # $1 = path under js/, $2 = path under server/vendor/
  src="$SRC/$1"; dst="$ROOT/server/vendor/$2"
  [ -f "$src" ] || { echo "missing source: $src" >&2; exit 1; }
  mkdir -p "$(dirname "$dst")"
  hash="$(sha256sum "$src" | cut -d' ' -f1)"
  {
    echo "// vendored copy — do not edit. source: renoise-tracker/js/$1"
    echo "// (trackist frontend repo), copied $DATE by tools/refresh-vendor.sh."
    echo "// source sha256: $hash"
    echo "// drift from the frontend engine is a bug: re-run"
    echo "// tools/refresh-vendor.sh and the tests, commit the result."
    echo "// --- vendored body begins ---"
    cat "$src"
  } > "$dst.tmp"
  mv "$dst.tmp" "$dst"
  echo "vendored $1 -> server/vendor/$2 ($hash)"
}
vendor synth-gen.js synth-gen.js
vendor interop/wav-helper.js interop/wav-helper.js
