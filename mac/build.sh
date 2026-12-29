#!/bin/sh
# Builds Nova.app into mac/build and signs it.
#   ./build.sh            build and sign
#   ./build.sh --install  also copy it to ~/Applications
# NOVA_SIGN_IDENTITY names the signing identity: your Apple Development identity's SHA-1 hash (a hash, since two
# certificates can share a name; `security find-identity -v -p codesigning` lists them). Unset, the app is signed ad
# hoc: it builds and runs, but macOS may ask again for permissions such as the microphone after each rebuild.
set -eu
cd "$(dirname "$0")"
ROOT="$(cd .. && pwd)"
NODE="$(command -v node || echo /opt/homebrew/bin/node)"
IDENTITY="${NOVA_SIGN_IDENTITY:--}"
APP=build/Nova.app

swift build -c release --product Nova
mkdir -p build

# The icon and the sphere the app shows are Nova's sphere, drawn by tools/make-icon.swift and committed (AppIcon.png
# and Sphere.png): drawing them needs WebGL, packing them needs nothing but sips.
if [ ! -f build/AppIcon.icns ] || [ AppIcon.png -nt build/AppIcon.icns ]; then
  rm -rf build/AppIcon.iconset && mkdir build/AppIcon.iconset
  for s in 16 32 128 256 512; do
    sips -z $s $s AppIcon.png --out "build/AppIcon.iconset/icon_${s}x${s}.png" >/dev/null
    d=$((s * 2))
    sips -z $d $d AppIcon.png --out "build/AppIcon.iconset/icon_${s}x${s}@2x.png" >/dev/null
  done
  iconutil -c icns build/AppIcon.iconset -o build/AppIcon.icns
fi

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp .build/release/Nova "$APP/Contents/MacOS/Nova"
cp build/AppIcon.icns "$APP/Contents/Resources/AppIcon.icns"
cp Sphere.png "$APP/Contents/Resources/Sphere.png"
sed -e "s|@NOVA_ROOT@|$ROOT|" -e "s|@NOVA_NODE@|$NODE|" -e "s|@BUILD@|$(date +%Y%m%d%H%M)|" Info.plist.in > "$APP/Contents/Info.plist"
plutil -lint "$APP/Contents/Info.plist" >/dev/null

if [ "$IDENTITY" = "-" ]; then
  echo "Signing ad hoc. To keep macOS permissions across rebuilds, set NOVA_SIGN_IDENTITY to your Apple Development identity's SHA-1 hash." >&2
fi
codesign --force --sign "$IDENTITY" "$APP"
codesign --verify --strict "$APP"
echo "Built $(pwd)/$APP"

if [ "${1:-}" = "--install" ]; then
  mkdir -p "$HOME/Applications"
  rm -rf "$HOME/Applications/Nova.app"
  cp -R "$APP" "$HOME/Applications/Nova.app"
  echo "Installed $HOME/Applications/Nova.app"
fi
