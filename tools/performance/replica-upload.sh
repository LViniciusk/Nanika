#!/usr/bin/env bash
# Only a disposable lab database, no external endpoints and no host data volume.
set -euo pipefail
cd "$(dirname "$0")/../.."
binary=$(realpath "${NANIKA_TEST_BINARY:-backend/build/savebox_tests}")
test -x "$binary"
runner=${NANIKA_TEST_IMAGE:-nanika-dev-backend:latest}
name=nanika_replica_lab
mounts=()
case "${1:-race}" in
    race) spec='[.replica_race]' ;;
    cost) spec='[.replica_cost]' ;;
    disk) spec='[.disk_lab]'; name=nanika_transfer_lab; mounts=(--tmpfs /fault:rw,size=10m) ;;
    *) echo 'Use race, cost or disk' >&2; exit 2 ;;
esac
sync=${NANIKA_FSYNC_CHUNKS:-true}
[[ "$sync" == true || "$sync" == false ]]
network=$(docker network create --internal "nanika-replicas-$$-$RANDOM")
database=
cleanup() {
    if [[ -n "$database" ]]; then docker stop -t 3 "$database" >/dev/null || true; fi
    docker network rm "$network" >/dev/null
}
trap cleanup EXIT
database=$(docker run --rm --network "$network" --network-alias data \
    -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB="$name" -d postgres:15-alpine)
for _ in {1..60}; do
    if docker exec "$database" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
    sleep 1
done
echo "profile=${1:-race} fsync=$sync"
docker run --rm --network "$network" -v "$binary:/tmp/replica-tests:ro" --ulimit core=0 "${mounts[@]}" \
    -e DB_NAME="$name" -e DB_USER=postgres -e DB_HOST=data -e DB_PORT=5432 -e DB_PASSWORD=lab \
    -e NANIKA_FSYNC_CHUNKS="$sync" --entrypoint /tmp/replica-tests "$runner" "$spec"
