#!/bin/sh
# Headless GUI smoke test: debug app in a private weston, offline (no network), driven by the eval hook.
# usage: scripts/gui-test.sh <eval.js>   prints debug.log
# SHOT=out.png also captures the window (1280x800) after WAIT-3 seconds; APP=path runs another binary
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd); D=${TMPDIR:-/tmp}/rhodon-gui-test; B=$ROOT/target/debug
RT=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}; SOCK=wl-rhodon-$$
rm -rf "$D"; mkdir -p "$D/A" "$D/B" "$D/cfg/app.rhodon.notes"
(cd "$ROOT/app/ui" && npm run -s build)
touch "$ROOT/app/src-tauri/src/lib.rs"
cargo build -q -p rhodon-app -p rhodon-cli --manifest-path "$ROOT/Cargo.toml"
$B/rhodon init "$D/A" >/dev/null; $B/rhodon init "$D/B" >/dev/null
echo "# in A" > "$D/A/a.md"; echo "# in B" > "$D/B/b.md"
# GTKCSS=file stands in for the desktop's GTK 4 stylesheet ("System" theme colours)
[ -z "$GTKCSS" ] || { mkdir -p "$D/cfg/gtk-4.0"; cp "$GTKCSS" "$D/cfg/gtk-4.0/gtk.css"; }
printf "$D/A\n$D/B" > "$D/cfg/app.rhodon.notes/vaults"; printf "$D/A" > "$D/cfg/app.rhodon.notes/last_vault"
export RHODON_TEST_DIR=$D RHODON_TEST_INVITE=$($B/rhodon invite "$D/B")
sed "s|@D@|$D|g; s|@INV@|$RHODON_TEST_INVITE|g" "$1" > "$D/cfg/app.rhodon.notes/eval.js"
XDG_RUNTIME_DIR=$RT weston --backend=headless --width=1280 --height=800 --shell=kiosk --renderer=pixman --debug --socket=$SOCK --no-config >"$D/weston.log" 2>&1 & W=$!
sleep 2
XDG_RUNTIME_DIR=$RT WAYLAND_DISPLAY=$SOCK GDK_BACKEND=wayland WEBKIT_DISABLE_COMPOSITING_MODE=1 XDG_CONFIG_HOME=$D/cfg XDG_DATA_HOME=$D/data \
  timeout ${WAIT:-20} unshare -rn ${APP:-$B/rhodon-app} >"$D/app.log" 2>&1 &
A=$!
if [ -n "$SHOT" ]; then
  sleep $((${WAIT:-20} - 3))
  # the first capture makes weston repaint, the second records the current frame
  for _ in 1 2; do rm -f "$D"/wayland-screenshot-*.png; (cd "$D" && XDG_RUNTIME_DIR=$RT WAYLAND_DISPLAY=$SOCK timeout 10 weston-screenshooter >/dev/null 2>&1) || true; sleep 0.5; done
  cp "$(ls -t "$D"/wayland-screenshot-*.png | head -1)" "$SHOT"
fi
wait $A || true
kill $W 2>/dev/null || true
cat "$D/cfg/app.rhodon.notes/debug.log" 2>/dev/null
