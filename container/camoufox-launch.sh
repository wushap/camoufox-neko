#!/bin/sh
# Unified Camoufox launcher inside m1k1o/neko Xorg environment.
# Supports two mutually exclusive modes managed by supervisord:
#   bidi: default high-speed mode with WebDriver BiDi (9222) + DevTools RDP (6000)
#   pure: zero-protocol stealth mode with NO remote-debugging-port and NO debugger-server
set -e

MODE="${1:-${CAMOUFOX_MODE:-bidi}}"
export CAMOUFOX_MODE="$MODE"

PROFILE="${CAMOFOX_PROFILE_DIR:-/profile}"
CAMOUFOX_DIR="${CAMOUFOX_INSTALL_DIR:-/opt/camoufox-cache/camoufox}"
BIN=""
for candidate in camoufox-bin camoucat-bin firefox-bin camoufox camoucat; do
  if [ -x "$CAMOUFOX_DIR/$candidate" ]; then
    BIN="$CAMOUFOX_DIR/$candidate"
    break
  fi
done
if [ -z "$BIN" ]; then
  echo "[camoufox-launch] ERROR: No browser binary found in $CAMOUFOX_DIR" >&2
  exit 1
fi

mkdir -p "$PROFILE" "$PROFILE/.cache" "$PROFILE/.config"
export HOME="$PROFILE"
export XDG_CACHE_HOME="$PROFILE/.cache"
export XDG_CONFIG_HOME="$PROFILE/.config"
export DISPLAY="${DISPLAY:-:99.0}"

# Wait for Neko's Xorg server to become ready
i=0
while [ $i -lt 40 ]; do
  if xrandr --display "$DISPLAY" >/dev/null 2>&1; then
    break
  fi
  i=$((i + 1))
  sleep 0.25
done

# Generate/load proxy-aligned full-stack anti-detect fingerprint
ENV_FILE="/tmp/camoufox-runtime-${MODE}.env"
rm -f "$ENV_FILE"
node /usr/local/bin/gen-camoufox-env.mjs "$PROFILE" "$ENV_FILE"
. "$ENV_FILE"
rm -f "$ENV_FILE"

# Clean stale cross-OS font.system.whitelist in prefs.js
if [ -f "$PROFILE/prefs.js" ] && grep -q 'user_pref("font\.system\.whitelist",' "$PROFILE/prefs.js"; then
  grep -v 'user_pref("font\.system\.whitelist",' "$PROFILE/prefs.js" > "$PROFILE/prefs.js.tmp" || true
  if [ -s "$PROFILE/prefs.js.tmp" ]; then
    mv "$PROFILE/prefs.js.tmp" "$PROFILE/prefs.js"
  else
    rm -f "$PROFILE/prefs.js.tmp"
  fi
fi

# Clean stale BiDi/Marionette lock artifacts when entering pure mode
if [ "$MODE" = "pure" ]; then
  rm -f "$PROFILE/WebDriverBiDiServer.json" "$PROFILE/DevToolsActivePort"
fi

# Align Neko's Xorg display resolution to Camoufox's fingerprint SCREEN_W x SCREEN_H
if [ -n "$SCREEN_W" ] && [ -n "$SCREEN_H" ]; then
  OUTPUT_NAME=$(xrandr --display "$DISPLAY" 2>/dev/null | awk '/ connected/{print $1; exit}')
  if [ -n "$OUTPUT_NAME" ]; then
    TARGET_MODE="${SCREEN_W}x${SCREEN_H}"
    if xrandr --display "$DISPLAY" 2>/dev/null | grep -q " ${TARGET_MODE} "; then
      xrandr --display "$DISPLAY" --output "$OUTPUT_NAME" --mode "$TARGET_MODE" >/dev/null 2>&1 || true
    else
      MODELINE=$(cvt "$SCREEN_W" "$SCREEN_H" 30 2>/dev/null | awk '/Modeline/{$1=""; sub(/^ /,""); print}')
      MODE_LABEL=$(printf '%s\n' "$MODELINE" | awk '{print $1}' | tr -d '"')
      if [ -n "$MODELINE" ] && [ -n "$MODE_LABEL" ]; then
        # shellcheck disable=SC2086
        xrandr --display "$DISPLAY" --newmode $MODELINE >/dev/null 2>&1 || true
        xrandr --display "$DISPLAY" --addmode "$OUTPUT_NAME" "$MODE_LABEL" >/dev/null 2>&1 || true
        xrandr --display "$DISPLAY" --output "$OUTPUT_NAME" --mode "$MODE_LABEL" >/dev/null 2>&1 || true
      fi
    fi
    echo "[camoufox-launch] mode=${MODE} xorg=${OUTPUT_NAME} aligned=${TARGET_MODE}"
  fi
fi

# Start local auth proxy relay if upstream proxy has credentials
if [ -n "$UPSTREAM_PROXY_URL" ]; then
  pkill -f '/usr/local/bin/proxy-relay.js' 2>/dev/null || true
  node /usr/local/bin/proxy-relay.js &
  sleep 0.3
fi

export MOZ_DISABLE_CONTENT_SANDBOX=1
export MOZ_DISABLE_GMP_SANDBOX=1

# Wait briefly if a previous Firefox/Camoufox/Camoucat instance is still releasing .parentlock
j=0
while [ $j -lt 20 ]; do
  if ! pgrep -f '(camoufox|camoucat)-bin' >/dev/null 2>&1; then
    break
  fi
  j=$((j + 1))
  sleep 0.25
done

# Record active mode for status checks
printf '%s\n' "$MODE" > /tmp/camoufox-active-mode

cd "$CAMOUFOX_DIR"

if [ "$MODE" = "pure" ]; then
  echo "[camoufox-launch] starting PURE mode (0 debugging ports, 0 RemoteAgent)"
  exec "$BIN" \
    -profile "$PROFILE" \
    -no-remote \
    -foreground
else
  echo "[camoufox-launch] starting BIDI mode (BiDi:${BIDI_PORT:-9222}, RDP:${RDP_PORT:-6000})"
  exec "$BIN" \
    -profile "$PROFILE" \
    --remote-debugging-port "${BIDI_PORT:-9222}" \
    --start-debugger-server "${RDP_PORT:-6000}" \
    -no-remote \
    -foreground
fi
