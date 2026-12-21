#!/usr/bin/env bash
# Compila o backend e reinicia o servidor quando mudam fontes, schema ou CMake.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKEND_DIR="$ROOT/backend"
BUILD_DIR="$BACKEND_DIR/build"
BINARY="$BUILD_DIR/savebox_server"
COMPATIBLE_BINARY="$BUILD_DIR/savebox_server.dev-compatible"
SERVER_PID=""

cd "$BACKEND_DIR" || exit 1

stop_server() {
    if [ -n "${SERVER_PID}" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
        kill "$SERVER_PID" 2>/dev/null
        wait "$SERVER_PID" 2>/dev/null
    fi
    SERVER_PID=""
}

start_server() {
    # Roda a partir da raiz do repo para achar ./config e ./docs.
    ( cd "$ROOT" && exec "$1" ) &
    SERVER_PID=$!
    echo "[dev] servidor iniciado (pid $SERVER_PID)"
}

schema_matches() {
    (cd "$ROOT" && "$1" --check-schema)
}

remember_compatible_binary() {
    cp "$BINARY" "$COMPATIBLE_BINARY.tmp" && mv -f "$COMPATIBLE_BINARY.tmp" "$COMPATIBLE_BINARY"
}

build() {
    cmake --build "$BUILD_DIR" --target savebox_server --parallel "$(nproc)"
}

source_version() {
    find src include schema CMakeLists.txt -type f -printf '%p\t%T@\t%C@\t%s\0' |
        LC_ALL=C sort -z | sha256sum
}

trap 'echo "[dev] encerrando..."; stop_server; exit 0' INT TERM

if [ ! -f "$BUILD_DIR/CMakeCache.txt" ]; then
    echo "[dev] configurando CMake (primeira vez baixa dependencias)..."
    cmake -B "$BUILD_DIR" -DCMAKE_BUILD_TYPE=Debug -DBUILD_TESTS=OFF || exit 1
fi

if [[ "${NANIKA_BUILD_OTEL:-false}" == "true" ]] &&
   ! grep -qx 'NANIKA_ENABLE_OTEL:BOOL=ON' "$BUILD_DIR/CMakeCache.txt"; then
    cmake -B "$BUILD_DIR" -DBUILD_TESTS=OFF -DNANIKA_ENABLE_OTEL=ON || exit 1
fi

attempted_version=""
while true; do
    # Save the version before building so edits made during the build trigger another attempt.
    if version=$(source_version) && [[ "$version" != "$attempted_version" ]]; then
        attempted_version="$version"
        echo "[dev] compilando backend..."
        if build; then
            if schema_matches "$BINARY"; then
                remember_compatible_binary || echo "[dev] não foi possível guardar o binário compatível"
                stop_server
                start_server "$BINARY"
            elif [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
                echo "[dev] schema incompatível; mantendo o servidor em execução"
            elif [[ -x "$COMPATIBLE_BINARY" ]] && schema_matches "$COMPATIBLE_BINARY"; then
                echo "[dev] schema incompatível com o build novo; iniciando o último binário compatível"
                start_server "$COMPATIBLE_BINARY"
            else
                # Um banco vazio é inicializado pelo servidor. O servidor recusa schemas existentes desconhecidos.
                start_server "$BINARY"
            fi
        elif [[ -n "$SERVER_PID" ]]; then
            echo "[dev] build falhou; mantendo binario anterior"
        else
            echo "[dev] build inicial falhou; aguardando alteracoes..."
        fi
    fi
    sleep 1
done
