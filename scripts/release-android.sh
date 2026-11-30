#!/bin/sh
# Build a signed Android APK and publish it where phones look for updates.
# usage: scripts/release-android.sh            publish to the sync server's --app-dir
#        RHODON_APP_DEST= scripts/release-android.sh   only build
RHODON_APP_DEST=${RHODON_APP_DEST-rivy-heart:/var/lib/rhodon/app}
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
export JAVA_HOME=${JAVA_HOME:-/usr/lib/jvm/java-17-openjdk}
export ANDROID_HOME=${ANDROID_HOME:-$HOME/Android/Sdk}
export NDK_HOME=${NDK_HOME:-$(ls -d "$ANDROID_HOME"/ndk/* | tail -1)}

# the APK reports its commit to the update check, so it must be a committed tree
[ -z "$(git -C "$ROOT" status --porcelain)" ] || { echo "commit your changes first" >&2; exit 1; }

KEYDIR=$HOME/.config/rhodon
PROPS=$KEYDIR/android-keystore.properties
if [ ! -f "$PROPS" ]; then
  mkdir -p "$KEYDIR"
  PW=$(head -c 24 /dev/urandom | base64 | tr -d '/+=')
  keytool -genkeypair -keystore "$KEYDIR/android-release.jks" -alias rhodon -keyalg RSA -keysize 4096 -validity 36500 -storepass "$PW" -keypass "$PW" -dname "CN=Rhodon"
  printf 'storeFile=%s\npassword=%s\nkeyAlias=rhodon\n' "$KEYDIR/android-release.jks" "$PW" > "$PROPS"
  chmod 600 "$PROPS" "$KEYDIR/android-release.jks"
  echo "created $KEYDIR/android-release.jks: back it up, phones only accept updates signed with it"
fi

(cd "$ROOT/app/ui" && npm run -s build)
cd "$ROOT/app/src-tauri"
cargo tauri android build --apk --target aarch64 --ci --config "{\"bundle\":{\"android\":{\"versionCode\":$(git rev-list --count HEAD)}}}"

OUT=$ROOT/target/android-release
mkdir -p "$OUT"
cp "$(find gen/android/app/build/outputs/apk -name '*release.apk' | head -1)" "$OUT/rhodon.apk"
# the app lists every entry newer than its own commit as the changelog
git log -50 --format='%H%x09%s' | python3 -c '
import json, sys
log = [l.rstrip("\n").split("\t", 1) for l in sys.stdin]
print(json.dumps({"commit": log[0][0], "log": log}))' > "$OUT/latest.json"
echo "built $OUT/rhodon.apk"

if [ -n "$RHODON_APP_DEST" ]; then
  HOST=${RHODON_APP_DEST%%:*} DIR=${RHODON_APP_DEST#*:}
  ssh "$HOST" "mkdir -p '$DIR/.upload'"
  scp "$OUT/rhodon.apk" "$OUT/latest.json" "$HOST:$DIR/.upload/"
  # swap the APK in before latest.json, so a phone never downloads a half-written or older APK
  ssh "$HOST" "mv '$DIR/.upload/rhodon.apk' '$DIR/rhodon.apk' && mv '$DIR/.upload/latest.json' '$DIR/latest.json'"
  echo "published to $RHODON_APP_DEST"
fi
