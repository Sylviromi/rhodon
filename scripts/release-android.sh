#!/bin/sh
# Build the signed phone app and publish it where phones look for updates.
# usage: scripts/release-android.sh            publish to the sync server's --app-dir
#        RHODON_APP_DEST= scripts/release-android.sh   only build
RHODON_APP_DEST=${RHODON_APP_DEST-rivy-heart:/var/lib/rhodon/app}
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)

# the build number (versionCode) is the commit count, so it must be a committed tree
[ -z "$(git -C "$ROOT" status --porcelain)" ] || { echo "commit your changes first" >&2; exit 1; }
"$ROOT/scripts/android.sh" aarch64

OUT=$ROOT/target/android
BUILD=$(git -C "$ROOT" rev-list --count HEAD)
printf '{"build":%s,"abi":"aarch64","sha256":"%s"}\n' "$BUILD" "$(sha256sum "$OUT/rhodon.apk" | cut -d' ' -f1)" > "$OUT/build.json"
# phones from before build.json read latest.json and offer anything whose commit differs from theirs
# shortcut: drop once every phone runs a build.json release
printf '{"commit":"%s","log":[["%s","Updates now come as numbered builds"]]}\n' "$BUILD" "$BUILD" > "$OUT/latest.json"

if [ -n "$RHODON_APP_DEST" ]; then
  HOST=${RHODON_APP_DEST%%:*} DIR=${RHODON_APP_DEST#*:}
  ssh "$HOST" "mkdir -p '$DIR/.upload'"
  scp -q "$OUT/rhodon.apk" "$OUT/build.json" "$OUT/latest.json" "$HOST:$DIR/.upload/"
  # the APK goes in before build.json, so a phone never fetches a half-written or older APK
  ssh "$HOST" "chmod 644 '$DIR/.upload/'* && mv '$DIR/.upload/rhodon.apk' '$DIR/rhodon.apk' && mv '$DIR/.upload/build.json' '$DIR/build.json' && mv '$DIR/.upload/latest.json' '$DIR/latest.json'"
  echo "published build $BUILD to $RHODON_APP_DEST"
fi
