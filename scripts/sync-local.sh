#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECTS_DIR="$(cd "$ROOT_DIR/.." && pwd)"
CANVAS_SOURCE="${PI_CANVAS_SOURCE:-$PROJECTS_DIR/pi-canvas}"
MAGAZINE_SOURCE="${PI_MAGAZINE_SOURCE:-$PROJECTS_DIR/pi-magazine}"
EXTENSIONS_SOURCE="${PI_EXTENSIONS_SOURCE:-$HOME/.pi/agent/extensions}"

for path in \
  "$CANVAS_SOURCE/index.ts" \
  "$CANVAS_SOURCE/pi-canvas-server.mjs" \
  "$MAGAZINE_SOURCE/index.ts" \
  "$MAGAZINE_SOURCE/magazine-server.mjs" \
  "$MAGAZINE_SOURCE/render.mjs" \
  "$EXTENSIONS_SOURCE/split-fork.ts" \
  "$EXTENSIONS_SOURCE/session-breakdown.ts"; do
  if [[ ! -e "$path" ]]; then
    echo "Missing required source: $path" >&2
    exit 1
  fi
done

mkdir -p "$ROOT_DIR/extensions" "$ROOT_DIR/vendor/pi-canvas" "$ROOT_DIR/vendor/pi-magazine"
rm -rf "$ROOT_DIR/vendor/pi-canvas" "$ROOT_DIR/vendor/pi-magazine"
mkdir -p "$ROOT_DIR/vendor/pi-canvas" "$ROOT_DIR/vendor/pi-magazine"

cp "$EXTENSIONS_SOURCE/split-fork.ts" "$ROOT_DIR/extensions/split-fork.ts"
cp "$EXTENSIONS_SOURCE/session-breakdown.ts" "$ROOT_DIR/extensions/session-breakdown.ts"
cp "$CANVAS_SOURCE/index.ts" "$ROOT_DIR/vendor/pi-canvas/index.ts"
cp "$CANVAS_SOURCE/pi-canvas-server.mjs" "$ROOT_DIR/vendor/pi-canvas/pi-canvas-server.mjs"
cp "$MAGAZINE_SOURCE/index.ts" "$ROOT_DIR/vendor/pi-magazine/index.ts"
cp "$MAGAZINE_SOURCE/magazine-server.mjs" "$ROOT_DIR/vendor/pi-magazine/magazine-server.mjs"
cp "$MAGAZINE_SOURCE/render.mjs" "$ROOT_DIR/vendor/pi-magazine/render.mjs"

npm --prefix "$ROOT_DIR" run check
