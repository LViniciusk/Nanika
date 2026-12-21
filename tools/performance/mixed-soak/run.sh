#!/usr/bin/env bash
# Synthetic Linux laboratory. Use locally built images only, without host ports.
set -euo pipefail
cd "$(dirname "$0")/../../.."
seconds=${1:?duration in seconds, 300 or 28800}
out=${2:?new output directory}
[[ "$seconds" =~ ^[1-9][0-9]{1,4}$ ]] && ((seconds>=30 && seconds<=86400)) || exit 2
api_image=${NANIKA_SOAK_API_IMAGE:?local backend image}
ui_image=${NANIKA_SOAK_WEB_IMAGE:?local frontend image}
runner=${NANIKA_TEST_IMAGE:-nanika-dev-backend:latest}
fixture=$(realpath "${NANIKA_SOAK_FIXTURE:-backend/build/nanika_e2e_fixture}")
test -x "$fixture"
for image in "$api_image" "$ui_image" "$runner" postgres:15-alpine; do docker image inspect "$image" >/dev/null; done
umask 077
mkdir "$out"
temp=$(mktemp -d)
net='' db='' api='' web=''
cleanup() {
  for id in "$web" "$api" "$db"; do
    if [[ -n "$id" ]]; then docker rm -fv "$id" >/dev/null 2>&1 || true; fi
  done
  if [[ -n "$net" ]]; then docker network rm "$net" >/dev/null || true; fi
  rm -rf -- "$temp"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
"${NANIKA_FFMPEG_BIN:-ffmpeg}" -nostdin -loglevel error -f lavfi -i testsrc2=size=640x360:rate=24 \
  -f lavfi -i sine=frequency=440:sample_rate=48000 -t 12 -c:v libx264 -preset ultrafast -threads 2 \
  -c:a aac -b:a 96k -pix_fmt yuv420p -g 48 -keyint_min 48 -sc_threshold 0 -b:v 3500k -minrate 3500k \
  -maxrate 3500k -bufsize 3500k -x264-params nal-hrd=cbr -movflags +faststart "$temp/media.mp4"
net=$(docker network create --internal "nanika-mixed-$(openssl rand -hex 8)")
run=(docker run --pull never --network "$net" --log-driver none)
export DB_NAME=nanika_e2e_mixed DB_USER=postgres DB_HOST=db DB_PORT=5432
DB_PASSWORD=$(openssl rand -hex 24)
NANIKA_JWT_SECRET=$(openssl rand -hex 32)
PASS_PEPPER=$(openssl rand -hex 24)
PUBSHARE_MASTER_KEY=$(openssl rand -base64 32)
export DB_PASSWORD NANIKA_JWT_SECRET PASS_PEPPER PUBSHARE_MASTER_KEY
export POSTGRES_PASSWORD="$DB_PASSWORD" POSTGRES_DB="$DB_NAME"
db=$("${run[@]}" -d --network-alias db --memory 1g --cpus 1 --tmpfs /var/lib/postgresql/data:rw,size=640m \
  -e POSTGRES_PASSWORD -e POSTGRES_DB postgres:15-alpine)
for _ in {1..60}; do docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 && break; sleep 1; done
openssl rand -hex 32 > "$temp/metrics"
chmod 444 "$temp/metrics"
common=(-e DB_NAME -e DB_USER -e DB_PASSWORD -e DB_HOST -e DB_PORT -e NANIKA_JWT_SECRET -e PASS_PEPPER)
api=$("${run[@]}" -d --network-alias backend --memory 1g --cpus 1.5 "${common[@]}" \
  -e RESEND_API_KEY=fixture -e RESEND_FROM_EMAIL=qa@example.invalid -e EMAIL_VALIDATION_API_KEY=fixture \
  -e NANIKA_INSTANCE_URL=https://nanika.invalid -e NANIKA_UPLOAD_ORIGIN=https://upload.invalid \
  -e NANIKA_DEPLOYMENT_MODE=self-hosted -e NANIKA_LOCAL_UPLOADS=true -e NANIKA_DB_POOL_SIZE=3 \
  -e NANIKA_DB_ACQUIRE_TIMEOUT_MS=500 -e PUBSHARE_ENABLED=true -e PUBSHARE_MASTER_KEY \
  -e NANIKA_STORAGE_PATH=/app/nanika_storage/ -e PUBSHARE_ROOT=/app/nanika_storage/pubshare \
  --tmpfs /app/nanika_storage:rw,uid=10001,gid=10001,mode=0700,size=256m \
  -v "$temp/metrics:/run/metrics:ro" -e NANIKA_METRICS_TOKEN_FILE=/run/metrics "$api_image")
for _ in {1..60}; do docker exec "$db" wget -T 2 -qO- http://backend:8080/health >/dev/null 2>&1 && break; sleep 1; done
docker exec "$db" wget -T 2 -qO- http://backend:8080/health >/dev/null
mkdir "$temp/fixture"
identity=$(openssl rand -hex 32)
printf %s "$identity" >"$temp/fixture/.nanika-e2e-storage-id"
printf '{"username":"nanika_e2e_mixed","email":"mixed@example.test","password":"Aa1!%s"}' "$(openssl rand -hex 16)" >"$temp/user"
"${run[@]}" -i --rm "${common[@]}" -v "$fixture:/tmp/fixture:ro" -v "$temp/fixture:/scratch:ro" \
  -e NANIKA_E2E_STORAGE_ID="$identity" -e NANIKA_E2E_STORAGE_PATH=/scratch -e NANIKA_E2E_FIXTURE=1 \
  --entrypoint /tmp/fixture "$runner" provision <"$temp/user" >/dev/null
web=$("${run[@]}" -d --network-alias web -e NANIKA_UPLOAD_ORIGIN=https://upload.invalid "$ui_image")
for _ in {1..15}; do docker exec "$db" wget -T 2 -qO- http://web/ >/dev/null 2>&1 && break; sleep 1; done
node tools/performance/mixed-soak/run.mjs "$seconds" "$out" "$temp" "$net" "$db" "$api" "$web"
