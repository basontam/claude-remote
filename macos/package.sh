#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -sm)" == "Darwin arm64" ]] || { echo "Build on an Apple Silicon Mac with the macOS 26 SDK." >&2; exit 1; }
mkdir -p .build/vendor dist/macos dist/mutagen
dotnet="${DOTNET:-dotnet}"
node_headers="${NODE_HEADERS:-$(node -p "require('path').resolve(require('path').dirname(process.execPath), '../include/node')")}"
xcrun clang -target arm64-apple-macos26.0 -I"$node_headers" -c macos/glass_bridge.c -o .build/glass_bridge.o
xcrun swiftc -target arm64-apple-macos26.0 -O -emit-library macos/Glass.swift .build/glass_bridge.o \
  -Xlinker -undefined -Xlinker dynamic_lookup -o dist/macos/glass.node
xcrun swiftc -target arm64-apple-macos26.0 -O macos/UpdateHelper.swift -o dist/macos/update-helper
"$dotnet" publish engine/Workbench.Engine -r osx-arm64 -c Release --self-contained true -o dist/engine --nologo
xcrun swiftc -target arm64-apple-macos26.0 -O -whole-module-optimization macos/ServerSync/*.swift -o dist/engine/serversync-native
archive=mutagen_darwin_arm64_v0.18.1.tar.gz
if [[ ! -f ".build/vendor/$archive" ]]; then
  curl -fLSs --retry 3 "https://github.com/mutagen-io/mutagen/releases/download/v0.18.1/$archive" -o ".build/vendor/$archive.part"
  mv ".build/vendor/$archive.part" ".build/vendor/$archive"
fi
echo "6f810416d9e5fc4fd5e18431146f8b3c5a2056ba5a24f76c1e66da86eb3257e2  .build/vendor/$archive" | shasum -a 256 -c -
tar -xzf ".build/vendor/$archive" -C dist/mutagen mutagen mutagen-agents.tar.gz
curl -fLSs --retry 3 https://raw.githubusercontent.com/mutagen-io/mutagen/a225ae50aee3d7ebb59139203cb84e8a6a3ff4bf/LICENSE -o dist/mutagen/LICENSE
# The upstream npm archive ships its macOS PTY launcher with mode 0644.
chmod +x node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper
cp resources/icon-1024.png dist/macos/icon-1024.png
npm run build
# Build outside file-provider managed folders: macOS signing rejects their Finder metadata.
staging=$(mktemp -d /private/tmp/claude-remote-dmg.XXXXXXXX)
trap 'rm -rf "$staging"' EXIT
COPYFILE_DISABLE=1 npm exec -- electron-builder --mac dmg --arm64 --publish never --config.directories.output="$staging"
mkdir -p release
for image in "$staging"/*.dmg; do
  name=$(basename "$image")
  cp "$image" "release/.$name.tmp"
  mv "release/.$name.tmp" "release/$name"
  node tools/write-mac-update-manifest.mjs "release/$name"
done
