#!/bin/sh
# Hot-reload dev: Vite serves the UI, the debug app loads it from http://localhost:1420. Ctrl+C stops both.
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
(cd "$ROOT/app/ui" && exec npm run -s dev) & V=$!
trap 'kill $V 2>/dev/null' EXIT INT TERM
cargo run --manifest-path "$ROOT/Cargo.toml" -p rhodon-app --no-default-features
