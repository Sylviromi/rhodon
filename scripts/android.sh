#!/bin/sh
# Build the phone app (mobile/): the Rust core for one ABI, its Kotlin bindings, the
# web editor, then a signed APK in target/android/rhodon.apk.
# usage: scripts/android.sh [aarch64|x86_64]   default aarch64 (phones); x86_64 for the emulator
# RHODON_COMMIT names the build's commit for the update check (release-android.sh sets it).
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
TARGET=${1:-aarch64}
export JAVA_HOME=${JAVA_HOME:-/usr/lib/jvm/java-17-openjdk}
export ANDROID_HOME=${ANDROID_HOME:-$HOME/Android/Sdk}
export NDK_HOME=${NDK_HOME:-$(ls -d "$ANDROID_HOME"/ndk/* | tail -1)}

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

case $TARGET in
  aarch64) ABI=arm64-v8a ;;
  x86_64) ABI=x86_64 ;;
  *) echo "usage: scripts/android.sh [aarch64|x86_64]" >&2; exit 2 ;;
esac
TRIPLE=$TARGET-linux-android
CLANG=$NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/${TRIPLE}26-clang
ENV_TRIPLE=$(echo "$TRIPLE" | tr 'a-z-' 'A-Z_')
export "CARGO_TARGET_${ENV_TRIPLE}_LINKER=$CLANG" "CC_$(echo "$TRIPLE" | tr - _)=$CLANG" "AR_$(echo "$TRIPLE" | tr - _)=$NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-ar"
cd "$ROOT"
nice -n 19 cargo build --release -p rhodon-phone --target "$TRIPLE"
GEN=$ROOT/mobile/android/app/build/generated
JNI=$ROOT/mobile/android/app/src/main/jniLibs
rm -rf "$JNI" && mkdir -p "$JNI/$ABI"
cp "target/$TRIPLE/release/librhodon_phone.so" "$JNI/$ABI/"
# its Kotlin bindings, read from a host build (the release one is stripped)
nice -n 19 cargo build -p rhodon-phone --features bindgen
rm -rf "$GEN/uniffi"
./target/debug/uniffi-bindgen generate --library target/debug/librhodon_phone.so --language kotlin \
  --no-format --out-dir "$GEN/uniffi"

# the editor: the desktop's web UI, shown in a WebView
(cd app/ui && npm run -s build)
rm -rf "$GEN/assets" && mkdir -p "$GEN/assets"
cp -r app/ui/dist "$GEN/assets/ui"
cp app/ui/src/themes.json "$GEN/assets/ui/"

cd mobile/android
echo "sdk.dir=$ANDROID_HOME" > local.properties
nice -n 19 ./gradlew --no-daemon -q assembleRelease -PrhodonBuild="$(git -C "$ROOT" rev-list --count HEAD)" -PrhodonCommit="${RHODON_COMMIT:-}" -PrhodonAbi="$ABI"
mkdir -p "$ROOT/target/android"
cp app/build/outputs/apk/release/app-release.apk "$ROOT/target/android/rhodon.apk"
echo "built $ROOT/target/android/rhodon.apk"
