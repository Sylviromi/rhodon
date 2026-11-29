#!/bin/sh
# Build a release and install Rhodon for this user: binary, launcher entry, icon, and default app for .md files.
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
BIN=${XDG_BIN_HOME:-$HOME/.local/bin}
DATA=${XDG_DATA_HOME:-$HOME/.local/share}
"$ROOT/scripts/app.sh" -r --no-run
install -Dm755 "$ROOT/target/release/rhodon-app" "$BIN/rhodon"
install -Dm644 "$ROOT/app/src-tauri/icons/icon.png" "$DATA/icons/hicolor/128x128/apps/rhodon.png"
mkdir -p "$DATA/applications"
cat > "$DATA/applications/rhodon.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Rhodon
GenericName=Notes
Comment=End-to-end encrypted markdown notes
Exec=$BIN/rhodon %f
Icon=rhodon
Terminal=false
Categories=Office;TextEditor;Utility;
MimeType=text/markdown;text/x-markdown;
Keywords=notes;markdown;vault;
StartupWMClass=rhodon
EOF
update-desktop-database "$DATA/applications" 2>/dev/null || true
xdg-mime default rhodon.desktop text/markdown text/x-markdown
echo "installed $BIN/rhodon; Rhodon is now the default app for .md files"
