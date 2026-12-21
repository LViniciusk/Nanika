#!/usr/bin/env bash
# Test the actual image selected by digest. No host ports or existing volumes.
set -euo pipefail
image=${1:?image}
profile=${2:?backend, public or self-hosted}
arch=${3:?amd64 or arm64}

case "$(uname -m)/$arch" in
  x86_64/amd64|aarch64/arm64|arm64/arm64) ;;
  *) echo "A native runner is required for linux/$arch" >&2; exit 1 ;;
esac
[[ "$(docker image inspect -f '{{.Os}}/{{.Architecture}}' "$image")" == "linux/$arch" ]]

network=
database=
app=
cleanup() {
  if [[ -n "$app" ]]; then docker rm -fv "$app" >/dev/null 2>&1 || true; fi
  if [[ -n "$database" ]]; then docker rm -fv "$database" >/dev/null 2>&1 || true; fi
  if [[ -n "$network" ]]; then docker network rm "$network" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
wait_for() {
  local _attempt
  for _attempt in {1..60}; do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "Timed out starting $profile ($arch)" >&2
  return 1
}

origin=https://upload.invalid
case "$profile" in
  backend)
    network=$(docker network create --internal "nanika-smoke-$(openssl rand -hex 10)")
    password=$(openssl rand -hex 20)
    database=$(docker run -d --network "$network" --network-alias db \
      --tmpfs /var/lib/postgresql/data -e POSTGRES_PASSWORD="$password" postgres:15-alpine)
    wait_for docker exec "$database" pg_isready -h 127.0.0.1 -U postgres
    app=$(docker run -d --pull never --network "$network" --network-alias api \
      -e DB_USER=postgres -e DB_NAME=postgres -e DB_HOST=db -e DB_PORT=5432 -e DB_PASSWORD="$password" \
      -e NANIKA_JWT_SECRET="$(openssl rand -hex 32)" -e PASS_PEPPER="$(openssl rand -hex 24)" \
      -e RESEND_API_KEY=fixture -e RESEND_FROM_EMAIL=qa@example.invalid -e EMAIL_VALIDATION_API_KEY=fixture \
      -e NANIKA_INSTANCE_URL=https://nanika.invalid -e NANIKA_UPLOAD_ORIGIN="$origin" \
      -e NANIKA_DEPLOYMENT_MODE=public -e NANIKA_STORAGE_PATH=/app/nanika_storage/ \
      -e PUBSHARE_ENABLED=false "$image")
    wait_for docker exec "$database" wget -T 2 -qO- http://api:8080/health
    docker exec "$database" wget -T 3 -qO- http://api:8080/api/config |
      jq -e --arg origin "$origin" '.upload_origin == $origin and .pubshare_enabled == false' >/dev/null
    [[ "$(docker exec "$app" id -u)" == 10001 ]]
    docker exec "$app" ./savebox_server --check-schema
    ;;
  public|self-hosted)
    app=$(docker run -d --pull never --network none --add-host backend:127.0.0.1 \
      -e NANIKA_UPLOAD_ORIGIN="$origin" "$image")
    wait_for docker exec "$app" wget -T 2 -qO- http://127.0.0.1/drive/home
    docker exec "$app" nginx -t
    docker exec "$app" sh -ec '
      root=/usr/share/nginx/html
      test -s "$root/index.html"
      grep -Fq "$NANIKA_UPLOAD_ORIGIN" /etc/nginx/conf.d/nanika-upload-origin.map
      wget -T 3 -qO /tmp/route.html http://127.0.0.1/drive/home
      cmp "$root/index.html" /tmp/route.html
      set -- "$1" "$root"/assets/KasumiVaultPage-*.js
      if [ "$1" = public ]; then test ! -e "$2"; else test -s "$2"; fi
    ' smoke "$profile"
    ;;
  *) echo "Unknown image profile" >&2; exit 1 ;;
esac
echo "Native smoke passed for $profile on linux/$arch"
