#!/bin/sh
# Headless GUI smoke test: debug app in a private weston, offline (no network), driven by the eval hook.
# usage: scripts/gui-test.sh <eval.js>   prints debug.log
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd); D=${TMPDIR:-/tmp}/rhodon-gui-test; B=$ROOT/target/debug
RT=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}; SOCK=wl-rhodon-$$
rm -rf "$D"; mkdir -p "$D/A" "$D/B" "$D/cfg/app.rhodon.notes"
(cd "$ROOT/app/ui" && npm run -s build)
touch "$ROOT/app/src-tauri/src/lib.rs"
cargo build -q -p rhodon-app -p rhodon-cli --manifest-path "$ROOT/Cargo.toml"
$B/rhodon init "$D/A" >/dev/null; $B/rhodon init "$D/B" >/dev/null
echo "# in A" > "$D/A/a.md"; echo "# in B" > "$D/B/b.md"
printf "$D/A\n$D/B" > "$D/cfg/app.rhodon.notes/vaults"; printf "$D/A" > "$D/cfg/app.rhodon.notes/last_vault"
export RHODON_TEST_DIR=$D RHODON_TEST_INVITE=$($B/rhodon invite "$D/B")
sed "s|@D@|$D|g; s|@INV@|$RHODON_TEST_INVITE|g" "$1" > "$D/cfg/app.rhodon.notes/eval.js"
XDG_RUNTIME_DIR=$RT weston --backend=headless --socket=$SOCK --no-config >"$D/weston.log" 2>&1 & W=$!
sleep 2
XDG_RUNTIME_DIR=$RT WAYLAND_DISPLAY=$SOCK GDK_BACKEND=wayland WEBKIT_DISABLE_COMPOSITING_MODE=1 XDG_CONFIG_HOME=$D/cfg \
  timeout ${WAIT:-20} unshare -rn $B/rhodon-app >"$D/app.log" 2>&1 || true
kill $W 2>/dev/null || true
cat "$D/cfg/app.rhodon.notes/debug.log" 2>/dev/null
