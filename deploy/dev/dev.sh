#!/usr/bin/env bash
# Atalho para o ambiente de desenvolvimento.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

COMPOSE=(docker compose -p nanika-dev --env-file .env.dev -f deploy/dev/docker-compose.dev.yml)

case "${1:-up}" in
    up)      "${COMPOSE[@]}" up -d --build ;;
    build)   "${COMPOSE[@]}" build ;;
    down)    "${COMPOSE[@]}" down ;;
    restart) "${COMPOSE[@]}" restart ;;
    ps)      "${COMPOSE[@]}" ps ;;
    logs)    shift; "${COMPOSE[@]}" logs -f --tail=100 "$@" ;;
    api)     "${COMPOSE[@]}" restart backend; "${COMPOSE[@]}" logs -f --tail=80 backend ;;
    *)       echo "uso: $0 {up|build|down|restart|ps|logs [servico]|api}" >&2; exit 1 ;;
esac
