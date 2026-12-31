#!/usr/bin/env bash
# Check (and optionally apply) upstream updates for:
#   1. m1k1o/neko
#   2. daijro/camoucat (formerly daijro/camoufox)
#   3. camoufox-js (npm)
#
# Usage:
#   ./scripts/check-updates.sh           # check only
#   ./scripts/check-updates.sh --apply   # update versions.json and Dockerfile ARGs
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
VERSIONS_FILE="$ROOT_DIR/versions.json"
DOCKERFILE="$ROOT_DIR/Dockerfile"
APPLY=0
if [[ "${1:-}" == "--apply" ]]; then
  APPLY=1
fi

gh_api() {
  local url="$1"
  if [[ -n "${GITHUB_TOKEN:-}" ]]; then
    curl -fsSL -H "Accept: application/vnd.github+json" -H "Authorization: Bearer ${GITHUB_TOKEN}" "$url"
  else
    curl -fsSL -H "Accept: application/vnd.github+json" "$url"
  fi
}

CUR_NEKO_REPO="$(jq -r '.neko.repo' "$VERSIONS_FILE")"
CUR_NEKO_TAG="$(jq -r '.neko.tag' "$VERSIONS_FILE")"
CUR_FOX_REPO="$(jq -r '.camoufox.repo' "$VERSIONS_FILE")"
CUR_FOX_TAG="$(jq -r '.camoufox.tag' "$VERSIONS_FILE")"
CUR_JS_PKG="$(jq -r '.camoufox_js.package' "$VERSIONS_FILE")"
CUR_JS_VER="$(jq -r '.camoufox_js.version' "$VERSIONS_FILE")"

NEW_NEKO_TAG="$(gh_api "https://api.github.com/repos/${CUR_NEKO_REPO}/releases/latest" | jq -r '.tag_name')"
# Camoufox/Camoucat publishes beta tags frequently, so read the newest release with a lin.x86_64.zip asset
NEW_FOX_TAG="$(gh_api "https://api.github.com/repos/${CUR_FOX_REPO}/releases?per_page=10" | jq -r '[.[] | select(.draft == false and any(.assets[]; .name | endswith("lin.x86_64.zip")))][0].tag_name')"
NEW_JS_VER="$(curl -fsSL "https://registry.npmjs.org/${CUR_JS_PKG}/latest" | jq -r '.version')"

printf "%-20s %-20s %-20s %s\n" "UPSTREAM" "CURRENT" "LATEST" "STATUS"
printf "%-20s %-20s %-20s %s\n" "--------" "-------" "------" "------"

CHANGED=0
report_row() {
  local name="$1" cur="$2" lat="$3"
  if [[ -n "$lat" && "$lat" != "null" && "$cur" != "$lat" ]]; then
    printf "%-20s %-20s %-20s %s\n" "$name" "$cur" "$lat" "UPDATE AVAILABLE"
    CHANGED=1
  else
    printf "%-20s %-20s %-20s %s\n" "$name" "$cur" "$lat" "up-to-date"
  fi
}

report_row "$CUR_NEKO_REPO" "$CUR_NEKO_TAG" "$NEW_NEKO_TAG"
report_row "$CUR_FOX_REPO" "$CUR_FOX_TAG" "$NEW_FOX_TAG"
report_row "$CUR_JS_PKG" "$CUR_JS_VER" "$NEW_JS_VER"

if [[ "$APPLY" -eq 1 && "$CHANGED" -eq 1 ]]; then
  tmp="$(mktemp)"
  jq \
    --arg neko "$NEW_NEKO_TAG" \
    --arg fox "$NEW_FOX_TAG" \
    --arg js "$NEW_JS_VER" \
    '.neko.tag = $neko | .camoufox.tag = $fox | .camoufox_js.version = $js' \
    "$VERSIONS_FILE" > "$tmp"
  mv "$tmp" "$VERSIONS_FILE"

  sed -i -E \
    -e "s|^ARG CAMOUFOX_TAG=.*|ARG CAMOUFOX_TAG=${NEW_FOX_TAG}|" \
    -e "s|^ARG CAMOUFOX_JS_VERSION=.*|ARG CAMOUFOX_JS_VERSION=${NEW_JS_VER}|" \
    "$DOCKERFILE"

  echo "[check-updates] Updated versions.json and Dockerfile."
fi

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  {
    echo "changed=${CHANGED}"
    echo "cur_neko=${CUR_NEKO_TAG}"
    echo "new_neko=${NEW_NEKO_TAG}"
    echo "cur_fox=${CUR_FOX_TAG}"
    echo "new_fox=${NEW_FOX_TAG}"
    echo "cur_js=${CUR_JS_VER}"
    echo "new_js=${NEW_JS_VER}"
  } >> "$GITHUB_OUTPUT"
fi
