#!/bin/bash
# Build the same upstream releases as the HarmonyOS client for Apple platforms.
set -euo pipefail
cd "$(dirname "$0")/.."
cache="$PWD/.build"
mkdir -p "$cache"
cd "$cache"
fetch() {
  if [[ ! -f "$1" ]]; then
    curl -fLsS --retry 3 "$2" -o "$1.part"
    mv "$1.part" "$1"
  fi
  echo "$3  $1" | shasum -a 256 -c -
}
fetch openssl.tar.gz https://github.com/openssl/openssl/releases/download/openssl-3.5.5/openssl-3.5.5.tar.gz b28c91532a8b65a1f983b4c28b7488174e4a01008e29ce8e69bd789f28bc2a89
fetch libssh.tar.xz https://www.libssh.org/files/0.11/libssh-0.11.3.tar.xz 7d8a1361bb094ec3f511964e78a5a4dba689b5986e112afabe4f4d0d6c6125c3
[[ -d openssl-3.5.5 ]] || tar xzf openssl.tar.gz
[[ -d libssh-0.11.3 ]] || tar xf libssh.tar.xz
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
if ! command -v cmake >/dev/null; then
  export PATH="/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/native/build-tools/cmake/bin:$PATH"
fi
if [[ "$#" -eq 0 ]]; then set -- iphoneos iphonesimulator; fi
for platform in "$@"; do
    case "$platform" in iphoneos|iphonesimulator) ;; *) echo "Unsupported SDK: $platform" >&2; exit 1 ;; esac
    prefix="$cache/$platform"
    [[ ! -f "$prefix/lib/libssh.a" ]] || continue
    triple=arm64-apple-ios17.0
    [[ "$platform" != iphonesimulator ]] || triple+=-simulator
    sysroot="$(xcrun --sdk "$platform" --show-sdk-path)"
    mkdir -p "$prefix" "$cache/crypto-$platform"
    (cd "$cache/crypto-$platform"
      CFLAGS="-target $triple -isysroot $sysroot" LDFLAGS="-target $triple -isysroot $sysroot" CC="$(xcrun -f clang)" "$cache/openssl-3.5.5/Configure" darwin64-arm64-cc no-shared no-tests no-apps no-module no-engine no-asm no-async --prefix="$prefix" --libdir=lib
      make -j8 build_libs
      make install_dev
    )
    cmake -S "$cache/libssh-0.11.3" -B "$cache/ssh-$platform" \
      -DCMAKE_SYSTEM_NAME=iOS -DCMAKE_OSX_SYSROOT="$sysroot" -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_DEPLOYMENT_TARGET=17.0 \
      -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$prefix" -DCMAKE_INSTALL_LIBDIR=lib \
      -DOPENSSL_INCLUDE_DIR="$prefix/include" -DOPENSSL_CRYPTO_LIBRARY="$prefix/lib/libcrypto.a" \
      -DBUILD_SHARED_LIBS=OFF -DWITH_EXAMPLES=OFF -DWITH_SERVER=OFF -DWITH_GSSAPI=OFF -DWITH_ZLIB=OFF -DWITH_SYMBOL_VERSIONING=OFF
    cmake --build "$cache/ssh-$platform" -j8
    cmake --install "$cache/ssh-$platform"
done
