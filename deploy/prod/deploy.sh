#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

if [ ! -f .env ]; then
  echo "FAIL: .env de produção não encontrado em $ROOT_DIR" >&2
  exit 1
fi

ACTION="${1:-build}"
case "$ACTION" in
  build|pull|rollback) ;;
  *) echo "Uso: deploy.sh [build|pull|rollback]" >&2; exit 2 ;;
esac

# Resolve overrides, interpolation and shell environment exactly as Compose does.
profile="$(docker compose config --format json | python3 -c '
import base64, json, sys
from urllib.parse import urlsplit
env = json.load(sys.stdin)["services"]["backend"]["environment"]
mode = env.get("NANIKA_DEPLOYMENT_MODE", "public")
if mode not in ("public", "self-hosted"):
    sys.exit("FAIL: NANIKA_DEPLOYMENT_MODE inválido")
instance = urlsplit(env.get("NANIKA_INSTANCE_URL", ""))
upload = urlsplit(env["NANIKA_UPLOAD_ORIGIN"])
if not instance.hostname or upload.scheme != "https" or not upload.hostname or upload.hostname.rstrip(".") == instance.hostname.rstrip("."):
    sys.exit("FAIL: configure domínios distintos para a instância e o upload HTTPS")
raw_pubshare = env.get("PUBSHARE_ENABLED", "true").strip().lower()
if raw_pubshare in ("", "true", "1"):
    pubshare_enabled = True
elif raw_pubshare in ("false", "0"):
    pubshare_enabled = False
else:
    sys.exit("FAIL: PUBSHARE_ENABLED deve ser true/false ou 1/0 no .env de produção")

if pubshare_enabled:
    key = env.get("PUBSHARE_MASTER_KEY", "")
    if not key:
        sys.exit("FAIL: PUBSHARE_MASTER_KEY ausente no .env de produção")
    try:
        decoded = base64.b64decode(key, validate=True)
    except Exception:
        sys.exit("FAIL: PUBSHARE_MASTER_KEY não é base64 válido")
    if len(decoded) != 32:
        sys.exit(f"FAIL: PUBSHARE_MASTER_KEY deve ter 32 bytes; tem {len(decoded)}")

    if not env.get("PUBSHARE_ADMIN_USERNAMES", "").strip():
        sys.exit("FAIL: PUBSHARE_ADMIN_USERNAMES vazio no .env de produção")
print(mode)
')"

rollback_image() {
  NANIKA_IMAGE_TAG="rollback-$profile" docker compose config --format json |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["services"][sys.argv[1]]["image"])' "$1"
}

check_pair() {
  local backend_format frontend_format ui_profile
  backend_format="$(docker image inspect --format '{{ index .Config.Labels "org.nanika.nani-format" }}' "$1")"
  frontend_format="$(docker image inspect --format '{{ index .Config.Labels "org.nanika.nani-format" }}' "$2")"
  ui_profile="$(docker image inspect --format '{{ index .Config.Labels "org.nanika.profile" }}' "$2")"
  if [[ "$backend_format" != nani-60-recovery-blake3 || "$frontend_format" != "$backend_format" || "$ui_profile" != "$profile" ]]; then
    echo "FAIL: formato NANI ou perfil incompatível ou ausente. Verifique o backup em ambiente isolado antes de migrar." >&2
    exit 1
  fi
}

check_target() {
  local pair
  pair="$(docker compose config --format json | python3 -c '
import json, sys
services = json.load(sys.stdin)["services"]
print(services["backend"]["image"], services["frontend"]["image"])
')"
  check_pair "${pair%% *}" "${pair#* }"
}

# Snapshot the image IDs actually running, even when the active tags were overwritten.
if [ "$ACTION" = rollback ]; then
  export NANIKA_IMAGE_TAG="rollback-$profile"
  check_target
  docker compose run --rm --no-deps --pull never backend ./savebox_server --check-schema
else
  previous_api="$(docker compose ps -q backend)"
  previous_ui="$(docker compose ps -q frontend)"
  if [ -n "$previous_api" ] && [ -n "$previous_ui" ]; then
    running_ui="$(docker inspect --format '{{.Config.Image}}' "$previous_ui")"
    if [[ "$running_ui" != *-"$profile" ]]; then
      echo "FAIL: o frontend em execução não corresponde ao perfil $profile. Confira a configuração antes de atualizar." >&2
      exit 1
    fi
    api_image="$(docker inspect --format '{{.Image}}' "$previous_api")"
    ui_image="$(docker inspect --format '{{.Image}}' "$previous_ui")"
    check_pair "$api_image" "$ui_image"
    docker image tag "$api_image" "$(rollback_image backend)"
    docker image tag "$ui_image" "$(rollback_image frontend)"
  fi
  if [ "$ACTION" = build ]; then
    docker compose build backend frontend
  else
    docker compose pull backend frontend
  fi
  check_target
  docker compose up -d --wait --no-recreate postgres-db
  if [ -n "$previous_api" ]; then
    docker compose run --rm --no-deps --pull never backend ./savebox_server --check-schema
  fi
fi

docker compose up -d --no-deps --no-build --pull never backend frontend
ready=false
for _ in $(seq 1 30); do
  if curl -fsS --max-time 3 http://127.0.0.1:8080/ready >/dev/null; then ready=true; break; fi
  sleep 2
done
if ! "$ready" || ! bash deploy/prod/smoke.sh; then
  echo "Smoke falhou. Para imagens com formato NANI e schema compatíveis, use bash deploy/prod/deploy.sh rollback." >&2
  echo "Em caso de incompatibilidade restaure o backup em ambiente isolado." >&2
  exit 1
fi
echo "Deploy concluído e validado."
