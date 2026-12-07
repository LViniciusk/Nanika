#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

if [ ! -f .env ]; then
  echo "FAIL: .env de produção não encontrado em $ROOT_DIR" >&2
  exit 1
fi

BRANCH="$(git branch --show-current)"
if [ "$BRANCH" != "develop" ]; then
  echo "AVISO: branch atual é '$BRANCH' (esperado 'develop')." >&2
fi

python3 - <<'PY'
from pathlib import Path
import base64, sys

env = {}
for line in Path('.env').read_text().splitlines():
    line = line.strip()
    if not line or line.startswith('#') or '=' not in line:
        continue
    key, value = line.split('=', 1)
    env[key.strip()] = value.strip()

raw_pubshare = env.get('PUBSHARE_ENABLED', 'true').strip().lower()
if raw_pubshare in ('', 'true', '1'):
    pubshare_enabled = True
elif raw_pubshare in ('false', '0'):
    pubshare_enabled = False
else:
    sys.exit('FAIL: PUBSHARE_ENABLED deve ser true/false ou 1/0 no .env de produção')

if pubshare_enabled:
    key = env.get('PUBSHARE_MASTER_KEY', '')
    if not key:
        sys.exit('FAIL: PUBSHARE_MASTER_KEY ausente no .env de produção')
    try:
        decoded = base64.b64decode(key, validate=True)
    except Exception:
        sys.exit('FAIL: PUBSHARE_MASTER_KEY não é base64 válido')
    if len(decoded) != 32:
        sys.exit(f'FAIL: PUBSHARE_MASTER_KEY deve ter 32 bytes; tem {len(decoded)}')

    if not env.get('PUBSHARE_ADMIN_USERNAMES', '').strip():
        sys.exit('FAIL: PUBSHARE_ADMIN_USERNAMES vazio no .env de produção')
PY

docker tag nanika-backend:latest nanika-backend:previous 2>/dev/null || true
docker tag nanika-frontend:latest nanika-frontend:previous 2>/dev/null || true

echo "Buildando backend de produção..."
DOCKER_BUILDKIT=1 docker build --network=host --progress=plain \
  -f Dockerfile -t nanika-backend:latest .

echo "Buildando frontend de produção..."
DOCKER_BUILDKIT=1 docker build --network=host --progress=plain \
  -f frontend/Dockerfile -t nanika-frontend:latest frontend

echo "Recriando backend e frontend..."
docker compose up -d --no-build backend frontend

echo "Aguardando API responder..."
for _ in $(seq 1 30); do
  if [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/health)" = "200" ]; then
    break
  fi
  sleep 2
done

if ! bash deploy/prod/smoke.sh; then
  echo "" >&2
    echo "Smoke de produção falhou. Use as imagens anteriores somente após verificar que elas aceitam o schema atual." >&2
    echo "Se o schema mudou, restaure o backup pré-release em banco e storage isolados e valide a leitura antes da troca." >&2
    echo "Para uma troca de imagens com schema compatível:" >&2
  echo "  docker tag nanika-backend:previous nanika-backend:latest" >&2
  echo "  docker tag nanika-frontend:previous nanika-frontend:latest" >&2
  echo "  docker compose up -d --no-build backend frontend" >&2
  exit 1
fi

echo "Deploy de produção concluído e validado."
