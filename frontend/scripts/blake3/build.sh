#!/usr/bin/env bash
# Rebuild the checked-in asset with Clang/LLD 18 and Emscripten's SSE compatibility headers.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"
curl -fsSL https://codeload.github.com/BLAKE3-team/BLAKE3/tar.gz/refs/tags/1.8.2 -o source.tar.gz
echo '6b51aefe515969785da02e87befafc7fdc7a065cd3458cf1141f29267749e81f  source.tar.gz' | sha256sum -c -
tar xzf source.tar.gz BLAKE3-1.8.2/c
SYSROOT="${SYSROOT:-/usr/share/emscripten/cache/sysroot}"
clang-18 -O3 --target=wasm32-unknown-emscripten -fuse-ld="$(command -v wasm-ld-18)" \
  -nostdlib --sysroot="$SYSROOT" -isystem "$SYSROOT/include/compat" -isystem "$SYSROOT/include" \
  -I BLAKE3-1.8.2/c -DNDEBUG -D__SSE__ -D__SSE2__ -D__SSE3__ -D__SSSE3__ -D__SSE4_1__ \
  -msimd128 -mbulk-memory -Wl,--no-entry,--strip-all -o blake3.wasm "$here/adapter.c"
install -m 644 blake3.wasm "$here/../../src/shared/crypto/blake3-simd.wasm"
