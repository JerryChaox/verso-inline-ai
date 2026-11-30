#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <path-to-obsidian-vault> [--copy]"
  exit 1
fi

VAULT="$1"
MODE="${2:---symlink}"
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
DEST_DIR="$VAULT/.obsidian/plugins/verso-inline-ai"

mkdir -p "$DEST_DIR"

if [ "$MODE" = "--copy" ]; then
  cp "$SRC_DIR/main.js" "$SRC_DIR/manifest.json" "$SRC_DIR/styles.css" "$DEST_DIR/"
  echo "Copied verso-inline-ai files into: $DEST_DIR"
else
  ln -sf "$SRC_DIR/main.js" "$DEST_DIR/main.js"
  ln -sf "$SRC_DIR/manifest.json" "$DEST_DIR/manifest.json"
  ln -sf "$SRC_DIR/styles.css" "$DEST_DIR/styles.css"
  echo "Symlinked verso-inline-ai into: $DEST_DIR"
fi

echo "Done! Reload Community Plugins in Obsidian and enable 'Verso Inline AI'."
