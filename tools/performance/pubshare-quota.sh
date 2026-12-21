#!/usr/bin/env bash
# Compare the SQL operations involved in reserving a name, reading quota and cancelling.
# The disposable database has no host mounts, ports or network.
set -euo pipefail
cd "$(dirname "$0")/../.."
lab=$(docker run --rm --network none --cpus=2 --memory=1g -e POSTGRES_HOST_AUTH_METHOD=trust -d postgres:15-alpine)
trap 'docker stop -t 3 "$lab" >/dev/null' EXIT
for _ in {1..60}; do
  if docker exec "$lab" pg_isready -U postgres -h 127.0.0.1 >/dev/null; then break; fi
  sleep 1
done
sql() { docker exec -i "$lab" psql -qXAt -v ON_ERROR_STOP=1 -U postgres -d "$1"; }
for mode in before after; do
  docker exec "$lab" createdb -U postgres "$mode"
  if [[ "$mode" == before ]]; then
    sed '/^-- BEGIN catalog hardening/,$d' backend/schema/baseline.sql | sql "$mode"
  else
    sql "$mode" <backend/schema/baseline.sql
  fi
  sql "$mode" <<'SQL'
INSERT INTO pubshare_items(public_id, name, size_bytes, encryption_key_wrapped)
SELECT 'p'||n, 'file-'||n, 1024, repeat('w',96) FROM generate_series(1,100000) n;
VACUUM (ANALYZE, PARALLEL 0) pubshare_items;
SQL
  {
    echo 'BEGIN;'
    if [[ "$mode" == before ]]; then
      cat <<'SQL'
SELECT id FROM pubshare_items WHERE parent_id IS NULL AND lower(name)=lower('lab-'||:client_id) AND status='ready';
SELECT pg_advisory_xact_lock(hashtext('pubshare_quota'));
SELECT capacity_bytes FROM pubshare_settings WHERE id=1;
SELECT COALESCE(SUM(size_bytes),0) FROM pubshare_items WHERE NOT is_folder AND status IN ('uploading','ready');
SQL
    fi
    cat <<'SQL'
INSERT INTO pubshare_items(public_id,name,status,size_bytes,encryption_key_wrapped)
VALUES ('lab-'||:client_id,'lab-'||:client_id,'uploading',4096,'fixture') RETURNING id \gset
COMMIT;
SQL
    if [[ "$mode" == before ]]; then
      echo "SELECT COALESCE(SUM(size_bytes),0) FROM pubshare_items WHERE NOT is_folder AND status IN ('uploading','ready');"
    else
      echo 'SELECT used_bytes,capacity_bytes FROM pubshare_settings WHERE id=1;'
    fi
    echo 'DELETE FROM pubshare_items WHERE id=:id;'
  } | docker exec -i "$lab" sh -c 'cat >/tmp/quota.sql'
  for clients in 1 8 32; do
    echo "profile=$mode clients=$clients"
    stats=$(docker exec -e LC_ALL=C "$lab" pgbench -n -r -U postgres -f /tmp/quota.sql \
      -c "$clients" -t $((192 / clients)) "$mode")
    printf '%s\n' "$stats"
    grep -q 'number of transactions actually processed: 192/192' <<<"$stats"
    grep -q 'number of failed transactions: 0 ' <<<"$stats"
  done
  test "$(echo 'SELECT count(*) FROM pubshare_items;' | sql "$mode")" = 100000
  if [[ "$mode" == after ]]; then
    test "$(echo 'SELECT used_bytes FROM pubshare_settings;' | sql "$mode")" = 102400000
    test "$(echo 'SELECT count(*) FROM pubshare_pending_deletes;' | sql "$mode")" = 576
  fi
done
