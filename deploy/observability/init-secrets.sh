#!/usr/bin/env bash
set -euo pipefail

directory=${NANIKA_MONITORING_DIR:-.dev-data/monitoring}
umask 077
mkdir -p "$directory"
chmod 700 "$directory"

create_secret() {
  local name=$1
  local length=$2
  local path="$directory/$name"
  if [[ ! -e "$path" ]]; then
    (set -o noclobber; openssl rand -hex "$length" > "$path")
  fi
  # Compose mounts these files for non-root service users. The parent stays private.
  chmod 444 "$path"
}

create_secret metrics-token 32
create_secret grafana-password 24
