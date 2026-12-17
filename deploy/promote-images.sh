#!/usr/bin/env bash
set -euo pipefail

[[ "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]]
api="ghcr.io/${OWNER,,}/nanika-backend"
ui="ghcr.io/${OWNER,,}/nanika-frontend"
tags=()
if [[ "$RELEASE_TAG" =~ ^v([0-9]+\.[0-9]+)\.[0-9]+$ ]]; then
  tags=("$RELEASE_TAG" "v${BASH_REMATCH[1]}" latest)
elif [[ -z "$RELEASE_TAG" || "$RELEASE_TAG" == latest ]]; then
  tags=(latest)
elif [[ "$RELEASE_TAG" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,114}$ && "$RELEASE_TAG" != sha-* && "$RELEASE_TAG" != *-self-hosted && "$RELEASE_TAG" != *-public ]]; then
  tags=("$RELEASE_TAG")
else
  echo "Invalid or reserved image tag" >&2
  exit 1
fi

verify() {
  local repo="$1" digest="$2" profile="$3" manifest ref arch platform labels
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]
  ref="$repo@$digest"
  manifest="$(docker buildx imagetools inspect --raw "$ref")"
  for arch in amd64 arm64; do
    platform="$(jq -er --arg arch "$arch" '
      [.manifests[] | select(.platform.os == "linux" and .platform.architecture == $arch)]
      | if length == 1 then .[0].digest else error("missing or duplicate architecture") end
    ' <<<"$manifest")"
    [[ "$platform" =~ ^sha256:[0-9a-f]{64}$ ]]
    docker pull --platform "linux/$arch" "$repo@$platform" >/dev/null
    labels="$(docker image inspect --format '{{json .Config.Labels}}' "$repo@$platform")"
    jq -e --arg sha "$GITHUB_SHA" --arg profile "$profile" '
      .["org.opencontainers.image.revision"] == $sha and
      .["org.nanika.nani-format"] == "nani-60-recovery-blake3" and
      ($profile == "" or .["org.nanika.profile"] == $profile)
    ' <<<"$labels" >/dev/null
  done
}
verify "$api" "$BACKEND" ""
verify "$ui" "$PUBLIC_UI" public
verify "$ui" "$PRIVATE_UI" self-hosted

# Release pointers are necessarily separate registry operations. Promote latest last.
for tag in "sha-$GITHUB_SHA" "${tags[@]}"; do
  docker buildx imagetools create -t "$ui:$tag-self-hosted" "$ui@$PRIVATE_UI"
  alias_args=()
  if [[ "$tag" != sha-* ]]; then alias_args=(-t "$ui:$tag"); fi
  docker buildx imagetools create -t "$ui:$tag-public" "${alias_args[@]}" "$ui@$PUBLIC_UI"
  docker buildx imagetools create -t "$api:$tag" "$api@$BACKEND"
done
