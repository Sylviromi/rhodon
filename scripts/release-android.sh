#!/bin/sh
# Build the signed phone app and publish it where phones look for updates.
# usage: scripts/release-android.sh            publish to the sync server's --app-dir
#        RHODON_APP_DEST= scripts/release-android.sh   only build
RHODON_APP_DEST=${RHODON_APP_DEST-rivy-heart:/var/lib/rhodon/app}
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)

# the APK reports its commit to the update check, so it must be a committed tree
[ -z "$(git -C "$ROOT" status --porcelain)" ] || { echo "commit your changes first" >&2; exit 1; }
RHODON_COMMIT=$(git -C "$ROOT" rev-parse HEAD) "$ROOT/scripts/android.sh" aarch64

OUT=$ROOT/target/android
# the app lists every entry newer than its own commit as the changelog
git -C "$ROOT" log -50 --format='%H%x09%s' | python3 -c '
import json, sys
log = [l.rstrip("\n").split("\t", 1) for l in sys.stdin]
print(json.dumps({"commit": log[0][0], "log": log}))' > "$OUT/latest.json"

if [ -n "$RHODON_APP_DEST" ]; then
  HOST=${RHODON_APP_DEST%%:*} DIR=${RHODON_APP_DEST#*:}
  ssh "$HOST" "mkdir -p '$DIR/.upload'"
  scp "$OUT/rhodon.apk" "$OUT/latest.json" "$HOST:$DIR/.upload/"
  # swap the APK in before latest.json, so a phone never downloads a half-written or older APK
  ssh "$HOST" "mv '$DIR/.upload/rhodon.apk' '$DIR/rhodon.apk' && mv '$DIR/.upload/latest.json' '$DIR/latest.json'"
  echo "published to $RHODON_APP_DEST"
fi
