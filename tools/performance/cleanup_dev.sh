#!/usr/bin/env bash
# Remove os dados criados pelos benchmarks do Nanika no ambiente de dev:
# usuários bench_*/benchr_*, arquivos/pastas em cascata e arquivos físicos
# órfãos em .dev-data/storage.
#
# Uso:
#   tools/performance/cleanup_dev.sh           # mostra o que seria removido
#   tools/performance/cleanup_dev.sh --yes     # executa
#
# Nunca execute contra produção: o script exige o container nanika_dev_postgres.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STORAGE_DIR="$ROOT_DIR/.dev-data/storage"
PG_CONTAINER="nanika_dev_postgres"
CONFIRM=0

for arg in "$@"; do
    case "$arg" in
        --yes|-y) CONFIRM=1 ;;
        -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "opção desconhecida: $arg" >&2; exit 2 ;;
    esac
done

if ! docker ps --format '{{.Names}}' | grep -qx "$PG_CONTAINER"; then
    echo "container $PG_CONTAINER não está rodando; este script é só para dev" >&2
    exit 1
fi

export DB_USER_VAL="nanika_dev"
export DB_NAME_VAL="nanika_dev"
if [[ -f "$ROOT_DIR/.env.dev" ]]; then
    DB_USER_VAL="$(grep -E '^DB_USER=' "$ROOT_DIR/.env.dev" | cut -d= -f2- | tr -d '\r' || echo nanika_dev)"
    DB_NAME_VAL="$(grep -E '^DB_NAME=' "$ROOT_DIR/.env.dev" | cut -d= -f2- | tr -d '\r' || echo nanika_dev)"
fi

query() {
    docker exec "$PG_CONTAINER" psql -U "$DB_USER_VAL" -d "$DB_NAME_VAL" -qtAc "$1"
}

WHERE_BENCH="left(username, 6) = 'bench_' OR left(username, 7) = 'benchr_' OR left(username, 5) = 'life_' OR left(username, 5) = 'soak_'"
USER_COUNT="$(query "SELECT count(*) FROM users WHERE $WHERE_BENCH;")"
FILE_COUNT="$(query "SELECT count(*) FROM files f JOIN users u ON u.id = f.user_id WHERE left(u.username, 6) = 'bench_' OR left(u.username, 7) = 'benchr_' OR left(u.username, 5) = 'life_' OR left(u.username, 5) = 'soak_';")"
echo "usuários de benchmark: $USER_COUNT"
echo "arquivos de benchmark: $FILE_COUNT"

ORPHANS="$(
    python3 - "$STORAGE_DIR" <<'PY'
import glob
import os
import subprocess
import sys

storage = sys.argv[1]
if not os.path.isdir(storage):
    print(0)
    raise SystemExit(0)

query = (f'psql -U "{os.environ.get("DB_USER_VAL", "nanika_dev")}" '
         f'-d "{os.environ.get("DB_NAME_VAL", "nanika_dev")}" -qtAc '
         '"select id from files union select id from storage_move_items;"')
out = subprocess.check_output(
    ["docker", "exec", "nanika_dev_postgres", "sh", "-c", query], text=True)
valid = {f"{line.strip()}.dat" for line in out.splitlines() if line.strip()}
orphans = [p for p in glob.glob(os.path.join(storage, "*.dat"))
           if os.path.basename(p) not in valid]
print(len(orphans))
PY
)"
echo "arquivos físicos órfãos: $ORPHANS"

if [[ "$CONFIRM" -ne 1 ]]; then
    echo "modo dry-run; use --yes para remover" >&2
    exit 0
fi

query "DELETE FROM users WHERE $WHERE_BENCH;" >/dev/null
query "DELETE FROM banned_ips;" >/dev/null

python3 - "$STORAGE_DIR" <<'PY'
import glob
import os
import subprocess
import sys

storage = sys.argv[1]
query = (f'psql -U "{os.environ.get("DB_USER_VAL", "nanika_dev")}" '
         f'-d "{os.environ.get("DB_NAME_VAL", "nanika_dev")}" -qtAc '
         '"select id from files union select id from storage_move_items;"')
out = subprocess.check_output(
    ["docker", "exec", "nanika_dev_postgres", "sh", "-c", query], text=True)
valid = {f"{line.strip()}.dat" for line in out.splitlines() if line.strip()}
removed = 0
for path in glob.glob(os.path.join(storage, "*.dat")):
    if os.path.basename(path) not in valid:
        try:
            os.remove(path)
            removed += 1
        except FileNotFoundError:
            pass
print(f"arquivos físicos removidos: {removed}")
PY

echo "limpeza concluída"
