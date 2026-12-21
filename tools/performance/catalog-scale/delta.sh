#!/usr/bin/env bash
# Exercise the real routes and native mutation code against disposable data.
set -euo pipefail
cd "$(dirname "$0")/../../.."
binary=$(realpath "${NANIKA_TEST_BINARY:-backend/build/savebox_tests}")
test -x "$binary"
runner=${NANIKA_TEST_IMAGE:-nanika-dev-backend:latest}
extra=()
case "${1:-100000}" in
    100000) ;;
    1000000) extra=(-e NANIKA_MILLION_ROWS=1) ;;
    *) echo "Expected 100000 or 1000000" >&2; exit 2 ;;
esac
network=$(docker network create --internal "nanika-delta-$$-$RANDOM")
database=
cleanup() {
    if [[ -n "$database" ]]; then docker stop -t 3 "$database" >/dev/null || true; fi
    docker network rm "$network" >/dev/null
}
trap cleanup EXIT
database=$(docker run --rm --network "$network" --network-alias data \
    --cpus=2 --memory=2g -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=nanika_catalog_lab \
    -d postgres:15-alpine postgres -c shared_preload_libraries=pg_stat_statements)
for _ in {1..60}; do
    if docker exec "$database" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
    sleep 1
done
docker exec "$database" psql -X -v ON_ERROR_STOP=1 -U postgres -d nanika_catalog_lab \
    -c 'CREATE SCHEMA bench; CREATE EXTENSION pg_stat_statements SCHEMA bench'
docker run --rm --network "$network" -v "$binary:/tmp/catalog-tests:ro" \
    -e DB_NAME=nanika_catalog_lab -e DB_USER=postgres -e DB_HOST=data -e DB_PORT=5432 -e DB_PASSWORD=lab \
    "${extra[@]}" --entrypoint /tmp/catalog-tests "$runner" '[.catalog_delta]'
