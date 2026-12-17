#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${BASE_URL:-${NANIKA_INSTANCE_URL:-}}"
if [ -z "$BASE_URL" ]; then
  BASE_URL="$(docker compose config --format json | python3 -c 'import json, sys; print(json.load(sys.stdin)["services"]["backend"]["environment"]["NANIKA_INSTANCE_URL"])')"
fi
BASE_URL="${BASE_URL%/}"
: "${BASE_URL:?Defina NANIKA_INSTANCE_URL ou BASE_URL}"
UPLOAD_URL="${UPLOAD_URL:-${NANIKA_UPLOAD_ORIGIN:-}}"
ORIGIN="${ORIGIN:-$BASE_URL}"
UA="${SMOKE_USER_AGENT:-NanikaDeploySmoke/1.0}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

http_code() {
  curl -sS -A "$UA" -o /dev/null -w '%{http_code}' "$@"
}

echo "[1/6] frontend público"
[ "$(http_code "$BASE_URL/")" = "200" ] || fail "frontend não respondeu 200 em $BASE_URL/"

echo "[2/6] health da API"
[ "$(http_code "$BASE_URL/backend/ready")" = "200" ] || fail "API não respondeu 200 em $BASE_URL/backend/ready"

API_CONFIG="$(curl -fsS -A "$UA" "$BASE_URL/backend/api/config")" \
  || fail "não foi possível ler $BASE_URL/backend/api/config"
if [ -z "$UPLOAD_URL" ]; then
  UPLOAD_URL="$(printf '%s' "$API_CONFIG" |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["upload_origin"] or "")')" \
    || fail "não foi possível descobrir a origem de upload"
fi
UPLOAD_URL="${UPLOAD_URL%/}"
[[ "$UPLOAD_URL" == https://?* ]] || fail "configure uma origem HTTPS de upload"

PUBSHARE_FLAG="$(printf '%s' "$API_CONFIG" |
  python3 -c 'import json, sys; v = json.load(sys.stdin)["pubshare_enabled"]; print("true" if v else "false")')"

if [ "$PUBSHARE_FLAG" = "true" ]; then
  echo "[3/6] Pubshare habilitado"
  CONFIG="$(curl -sS -A "$UA" "$BASE_URL/backend/pubshare/config")"
  python3 - "$CONFIG" <<'PY' || fail "Pubshare desabilitado ou config inválida em produção"
import json, sys
cfg = json.loads(sys.argv[1])
if not cfg.get('enabled'):
    raise SystemExit('pubshare.enabled=false')
if int(cfg.get('capacity_bytes') or 0) <= 0:
    raise SystemExit('pubshare.capacity_bytes<=0')
PY
else
  echo "[3/6] Pubshare desabilitado (esperado 503)"
  PUBSHARE_STATUS="$(http_code "$BASE_URL/backend/pubshare/config")"
  [ "$PUBSHARE_STATUS" = "503" ] || fail "Pubshare desabilitado retornou $PUBSHARE_STATUS (esperado 503)"
fi

echo "[4/6] lote grande aceito pelo ingress de upload"
python3 - "$TMP_DIR/large-batch.json" <<'PY'
import json, sys
folders = [
    {
        'client_ref': f'ref-{i}',
        'parent_client_ref': None,
        'encrypted_name': 'a' * 900,
        'name_hash': 'b' * 64,
    }
    for i in range(1200)
]
with open(sys.argv[1], 'w', encoding='utf-8') as handle:
    json.dump({'root_parent_id': None, 'folders': folders}, handle)
PY
BATCH_STATUS="$(http_code -X POST "$UPLOAD_URL/backend/folders/batch-create" \
  -H "Origin: $ORIGIN" -H 'Content-Type: application/json' \
  --data-binary @"$TMP_DIR/large-batch.json")"
case "$BATCH_STATUS" in
  401) ;;
  413) fail "ingress de upload cortou o lote em 413; o limite de body continua ativo" ;;
  *) fail "batch-create sem token retornou $BATCH_STATUS (esperado 401)" ;;
esac

echo "[5/6] CORS do chunk do Pubshare"
PREFLIGHT="$(curl -sS -A "$UA" -D - -o /dev/null -X OPTIONS \
  "$UPLOAD_URL/backend/pubshare/uploads/1/chunks/0" \
  -H "Origin: $ORIGIN" \
  -H 'Access-Control-Request-Method: PUT' \
  -H 'Access-Control-Request-Headers: authorization,content-type')"
echo "$PREFLIGHT" | grep -qiE '^HTTP/[0-9.]+ 204' || fail "preflight do chunk do Pubshare não retornou 204"
echo "$PREFLIGHT" | grep -qiE '^access-control-allow-headers:.*authorization' \
  || fail "preflight não permite Authorization"
ALLOW_ORIGIN="$(printf '%s\n' "$PREFLIGHT" | awk 'tolower($1) == "access-control-allow-origin:" {gsub(/\r/, "", $2); print $2}')"
[ "$ALLOW_ORIGIN" = "$ORIGIN" ] || fail "preflight não devolveu a origem esperada"
DENIED_STATUS="$(http_code -X OPTIONS "$UPLOAD_URL/backend/pubshare/uploads/1/chunks/0" \
  -H 'Origin: https://nanika-smoke.invalid' \
  -H 'Access-Control-Request-Method: PUT' \
  -H 'Access-Control-Request-Headers: authorization,content-type')"
[ "$DENIED_STATUS" = 403 ] || fail "preflight de origem não autorizada retornou $DENIED_STATUS (esperado 403)"

echo "[6/6] rota desconhecida responde 404 pelo proxy"
[ "$(http_code "$BASE_URL/backend/__nanika_smoke_missing__")" = "404" ] \
  || fail "rota desconhecida da API não respondeu 404"

echo "PASS: produção respondeu aos checks de frontend, API, Pubshare e upload."
