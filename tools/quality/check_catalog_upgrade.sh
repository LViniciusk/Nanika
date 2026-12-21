#!/usr/bin/env bash
# Run only in our own isolated, ephemeral PostgreSQL instance. No host ports or volumes.
set -euo pipefail
cd "$(dirname "$0")/../.."
lab=$(docker run --rm -d --network none -e POSTGRES_HOST_AUTH_METHOD=trust postgres:15-alpine)
trap 'docker stop -t 3 "$lab" > /dev/null' EXIT
for _ in {1..60}; do
  if docker exec "$lab" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
sql() { docker exec -i "$lab" psql -XqAt -U postgres -v ON_ERROR_STOP=1 "$@"; }
upgrade() {
  python3 tools/operations/upgrade_catalog.py --container "$lab" --database "$1" --user postgres "${@:2}"
}
sed '/^-- BEGIN catalog hardening/,$d' backend/schema/baseline.sql | sql
sql <<'SQL'
INSERT INTO nanika_schema(singleton,version,name,checksum)
VALUES (true,1,'nanika','2870f67e015d304bc12a7947a9e67a72927c46b359e4a34103f9c2fafbbfb0db');
INSERT INTO pubshare_items(public_id,name,encryption_key_wrapped,size_bytes)
VALUES ('file1','Teste','fixture',100),('file2','teste','fixture',123);
SQL
if upgrade postgres --apply; then echo 'Expected name conflict' >&2; exit 1; fi
test "$(sql -c 'SELECT count(*) FROM pubshare_items')" = 2
sql -c "UPDATE pubshare_items SET name='outro' WHERE public_id='file2'"
sql <<'SQL'
INSERT INTO users(username,email) VALUES('fixture','fixture@example.invalid');
INSERT INTO folders(user_id,encrypted_name,name_hash) VALUES (1,'cipher','same');
INSERT INTO files(user_id,encrypted_name,name_hash,encrypted_fdk,size_bytes,total_chunks)
VALUES(1,'cipher','same','fdk',100,1);
SQL
if upgrade postgres --apply; then echo 'Expected Drive name conflict' >&2; exit 1; fi
test "$(sql -c 'SELECT count(*) FROM files')" = 1
sql -c "UPDATE files SET name_hash='fixed',is_upload_complete=true WHERE user_id=1"
upgrade postgres
test "$(sql -c "SELECT to_regclass('pubshare_pending_deletes') IS NULL")" = t
upgrade postgres --apply
upgrade postgres --apply
test "$(sql -c 'SELECT count(*) FROM pubshare_items')" = 2
test "$(sql -c 'SELECT used_bytes FROM pubshare_settings WHERE id=1')" = 223
sql -c "UPDATE files SET encrypted_name='updated' WHERE user_id=1"
test "$(sql -c 'SELECT change_weight>0 FROM drive_heads WHERE user_id=1')" = t
docker exec "$lab" createdb -U postgres restored
docker exec "$lab" pg_dump -U postgres --no-owner --no-privileges postgres | sql -d restored >/dev/null
upgrade restored
sql -d restored -c "ALTER TABLE pubshare_items ADD COLUMN unexpected text"
if upgrade restored --apply; then echo 'Expected drift rejection' >&2; exit 1; fi
echo 'Catalog upgrade and restore OK'
