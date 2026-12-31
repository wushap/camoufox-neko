#!/usr/bin/env bash
# Auto-detect live exit IP via proxy (default http://127.0.0.1:7897),
# name the Docker container ending with the exit IP: camoufox-neko-<EXIT_IP>,
# bind a matching persistent profile volume, and launch via docker compose.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

HOST_PROXY="${1:-${HOST_PROXY:-http://127.0.0.1:7897}}"
NEKO_HTTP_PORT="${NEKO_HTTP_PORT:-8080}"
NEKO_MUX_PORT="${NEKO_MUX_PORT:-59000}"
BIDI_HOST_PORT="${BIDI_HOST_PORT:-9223}"
RDP_HOST_PORT="${RDP_HOST_PORT:-16001}"
NEKO_ADMIN_PASSWORD="${NEKO_ADMIN_PASSWORD:-admin}"
NEKO_USER_PASSWORD="${NEKO_USER_PASSWORD:-neko}"
BUILD_FLAG="${BUILD_FLAG:-}"

probe_ip() {
  local proxy="$1"
  local ip=""
  for url in "https://ipinfo.io/ip" "https://api.ipify.org" "https://ifconfig.me/ip"; do
    ip=$(curl -fsSL --max-time 6 --noproxy "" --proxy "$proxy" "$url" 2>/dev/null | tr -d '[:space:]' || true)
    if [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || [[ "$ip" =~ ^[0-9a-fA-F:]+$ ]]; then
      echo "$ip"
      return 0
    fi
  done
  return 1
}

echo "[up] Probing exit IP via proxy: $HOST_PROXY ..."
EXIT_IP="$(probe_ip "$HOST_PROXY" || true)"
if [[ -z "$EXIT_IP" ]]; then
  echo "[up] ERROR: Failed to probe exit IP via $HOST_PROXY" >&2
  exit 1
fi

# Sanitize IPv6 colons if any; IPv4 keeps exact dotted form (valid in Docker container names)
SAFE_IP="${EXIT_IP//:/-}"
CONTAINER_NAME="camoufox-neko-${SAFE_IP}"
PROFILE_VOLUME="camoufox-neko-profile-${SAFE_IP}"
COMPOSE_PROJECT="camoufox-neko-${SAFE_IP//./-}"

# Rewrite localhost/127.0.0.1 -> host.docker.internal for container use
CONTAINER_PROXY="$(echo "$HOST_PROXY" | sed -E 's#(://([^/@]+@)?)(127\.0\.0\.1|localhost|\[::1\])#\1host.docker.internal#')"

echo "[up] Exit IP:        $EXIT_IP"
echo "[up] Container Name: $CONTAINER_NAME"
echo "[up] Profile Volume: $PROFILE_VOLUME"
echo "[up] ContainerProxy: $CONTAINER_PROXY"
echo "[up] Ports:          Neko=127.0.0.1:${NEKO_HTTP_PORT} MUX=${NEKO_MUX_PORT} BiDi=127.0.0.1:${BIDI_HOST_PORT} RDP=127.0.0.1:${RDP_HOST_PORT}"

cat > "$SCRIPT_DIR/.env.runtime" <<EOF
EXIT_IP=${EXIT_IP}
CONTAINER_NAME=${CONTAINER_NAME}
PROFILE_VOLUME=${PROFILE_VOLUME}
CAMOUFOX_PROXY=${CONTAINER_PROXY}
NEKO_HTTP_PORT=${NEKO_HTTP_PORT}
NEKO_MUX_PORT=${NEKO_MUX_PORT}
BIDI_HOST_PORT=${BIDI_HOST_PORT}
RDP_HOST_PORT=${RDP_HOST_PORT}
NEKO_ADMIN_PASSWORD=${NEKO_ADMIN_PASSWORD}
NEKO_USER_PASSWORD=${NEKO_USER_PASSWORD}
EOF

export CONTAINER_NAME PROFILE_VOLUME CAMOUFOX_PROXY="$CONTAINER_PROXY"
export NEKO_HTTP_PORT NEKO_MUX_PORT BIDI_HOST_PORT RDP_HOST_PORT
export NEKO_ADMIN_PASSWORD NEKO_USER_PASSWORD

if [[ "$BUILD_FLAG" == "1" ]] || ! docker image inspect camoufox-neko:159-v3 >/dev/null 2>&1; then
  # Avoid WSL2 docker-credential-desktop.exe exec format error when pulling public ghcr base image
  if [[ -z "${DOCKER_CONFIG:-}" ]] && grep -q 'desktop\.exe' "${HOME}/.docker/config.json" 2>/dev/null; then
    ANON_CFG="$(mktemp -d)"
    printf '{}\n' > "${ANON_CFG}/config.json"
    DOCKER_CONFIG="$ANON_CFG" docker compose -p "$COMPOSE_PROJECT" build
    rm -rf "$ANON_CFG"
  else
    docker compose -p "$COMPOSE_PROJECT" build
  fi
fi

docker compose -p "$COMPOSE_PROJECT" up -d

echo "[up] Waiting for container services..."
for _ in $(seq 1 40); do
  if curl -fsS "http://127.0.0.1:${NEKO_HTTP_PORT}/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

echo "[up] Ready!"
echo "  - Neko WebRTC UI: http://127.0.0.1:${NEKO_HTTP_PORT} (admin / ${NEKO_ADMIN_PASSWORD})"
echo "  - WebDriver BiDi: ws://127.0.0.1:${BIDI_HOST_PORT}"
echo "  - DevTools RDP:   127.0.0.1:${RDP_HOST_PORT}"
echo "  - Mode Switch:    docker exec ${CONTAINER_NAME} camoufox-mode {status|bidi|pure}"
