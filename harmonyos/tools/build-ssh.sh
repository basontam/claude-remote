#!/bin/bash
# Rebuild the ARM64 libraries from pinned upstream releases.
set -euo pipefail
project=$(cd "$(dirname "$0")/.." && pwd)
sdk=${DEVECO_SDK_HOME:-/Applications/DevEco-Studio.app/Contents/sdk}/default/openharmony/native
cache=${CLAUDE_REMOTE_DEPS:-"$project/.native-cache"}
libout="$project/.native-deps"
mkdir -p "$cache" "$libout"
cd "$cache"
fetch() { if ! test -f "$1"; then curl -fLsS --retry 2 "$2" -o "$1.part"; mv "$1.part" "$1"; fi; echo "$3  $1" | shasum -a 256 -c -; }
fetch openssl.tar.gz https://github.com/openssl/openssl/releases/download/openssl-3.5.5/openssl-3.5.5.tar.gz b28c91532a8b65a1f983b4c28b7488174e4a01008e29ce8e69bd789f28bc2a89
fetch libssh.tar.xz https://www.libssh.org/files/0.11/libssh-0.11.3.tar.xz 7d8a1361bb094ec3f511964e78a5a4dba689b5986e112afabe4f4d0d6c6125c3
test -d openssl-3.5.5 || tar xzf openssl.tar.gz
test -d libssh-0.11.3 || tar xf libssh.tar.xz
export PATH="$sdk/llvm/bin:$sdk/build-tools/cmake/bin:$PATH"
if ! test -f "$libout/lib/libcrypto.a"; then
 ( cd openssl-3.5.5
 CC="aarch64-unknown-linux-ohos-clang --sysroot=$sdk/sysroot" AR=llvm-ar RANLIB=llvm-ranlib ./Configure linux-aarch64 no-asm no-shared no-tests no-apps no-module no-engine -fPIC --prefix="$libout" --libdir=lib
 make -j8 build_libs && make install_dev )
fi
# HAP native libraries use unversioned .so filenames.
python3 - "$cache/libssh-0.11.3/src/CMakeLists.txt" <<'PATCH'
import re,sys
from pathlib import Path
p=Path(sys.argv[1]);p.write_text(re.sub(r'(?m)^      VERSION\n        \$\{LIBRARY_VERSION\}\n      SOVERSION\n        \$\{LIBRARY_SOVERSION\}\n', '', p.read_text()))
PATCH
cmake -G Ninja -S libssh-0.11.3 -B libssh-build -DCMAKE_TOOLCHAIN_FILE="$sdk/build/cmake/ohos.toolchain.cmake" -DOHOS_ARCH=arm64-v8a -DCMAKE_BUILD_TYPE=Release -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DBUILD_SHARED_LIBS=ON -DWITH_EXAMPLES=OFF -DWITH_GSSAPI=OFF -DWITH_SERVER=OFF -DWITH_ZLIB=OFF -DWITH_SYMBOL_VERSIONING=OFF -DOPENSSL_CRYPTO_LIBRARY="$libout/lib/libcrypto.a" -DOPENSSL_INCLUDE_DIR="$libout/include" -DCMAKE_INSTALL_PREFIX="$libout"
cmake --build libssh-build -j8 && cmake --install libssh-build
