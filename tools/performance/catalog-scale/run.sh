#!/usr/bin/env bash
# Execute both plans without mounting a data directory or publishing ports.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
base="$here/../../../backend/schema/baseline.sql"
identity=$(python3 -c 'import json, sys
with open(sys.argv[1]) as source:
    schema = json.load(source)
print(schema["version"], schema["name"], schema["checksum"])' "$(dirname "$base")/authority.json")
read -r version name checksum <<<"$identity"
out=$(mktemp -d)
echo "Reports in $out"
lab=$(docker run --rm --network none -e POSTGRES_HOST_AUTH_METHOD=trust -d postgres:15-alpine)
trap 'docker stop "$lab" >/dev/null' EXIT
for attempt in {1..60}; do
  if docker exec "$lab" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  sleep 1
done
for count in 100000 1000000; do
  db=nanika_scale_$count
  docker exec "$lab" createdb -U postgres "$db"
  sql=(docker exec -i "$lab" psql -U postgres -d "$db" -X -v ON_ERROR_STOP=1)
  "${sql[@]}" <"$base" >"$out/schema-$count.log"
  "${sql[@]}" <"$here/previous-indexes.sql"
  "${sql[@]}" -v total="$count" -v version="$version" -v name="$name" -v checksum="$checksum" <"$here/seed.sql"
  python3 "$here/measure.py" "$lab" "$count" >"$out/before-$count.json"
  "${sql[@]}" <"$here/current-indexes.sql"
  python3 "$here/measure.py" "$lab" "$count" >"$out/after-$count.json"
done
python3 "$here/locks.py" "$lab" | tee "$out/locks.log"
