#!/bin/sh
# Build UI + app fresh and launch it (debug). usage: scripts/app.sh [-r|--release] [--no-run]
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
P=debug; R=; RUN=1
for a; do case $a in -r|--release) P=release; R=-r;; --no-run) RUN=;; *) echo "unknown arg: $a" >&2; exit 2;; esac; done
(cd "$ROOT/app/ui" && npm run -s build)
touch "$ROOT/app/src-tauri/src/lib.rs"
cargo build $R --manifest-path "$ROOT/Cargo.toml" -p rhodon-app -p rhodon-cli -p rhodon-server
if [ $P = release ]; then mkdir -p "$ROOT/dist-bin"; cp "$ROOT/target/release/rhodon-app" "$ROOT/dist-bin/"; fi
[ -z "$RUN" ] || exec "$ROOT/target/$P/rhodon-app"
