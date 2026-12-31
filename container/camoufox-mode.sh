#!/bin/sh
# Switch live Camoufox engine between:
#   bidi  - default WebDriver BiDi + RDP + Neko WebRTC
#   pure  - zero debugging ports, pure OS-level Neko WebRTC + visual input
#   status - print current mode, running processes, and listening ports
set -e

CMD="${1:-status}"
PROFILE="${CAMOFOX_PROFILE_DIR:-/profile}"
BIDI_PORT="${BIDI_PORT:-9222}"
RDP_PORT="${RDP_PORT:-6000}"

sup() {
  supervisorctl -c /etc/neko/supervisord.conf "$@"
}

show_status() {
  ACTIVE=$(cat /tmp/camoufox-active-mode 2>/dev/null || echo "unknown")
  BIDI_STATE=$(sup status camoufox-bidi 2>/dev/null | awk '{print $2}')
  PURE_STATE=$(sup status camoufox-pure 2>/dev/null | awk '{print $2}')
  BIDI_LISTEN="no"
  if ss -tln 2>/dev/null | grep -qE "(127\.0\.0\.1|0\.0\.0\.0):${BIDI_PORT}\b"; then
    BIDI_LISTEN="yes"
  fi
  RDP_LISTEN="no"
  if ss -tln 2>/dev/null | grep -qE "(127\.0\.0\.1|0\.0\.0\.0):${RDP_PORT}\b"; then
    RDP_LISTEN="yes"
  fi
  printf '{"active_mode":"%s","camoufox_bidi":"%s","camoufox_pure":"%s","bidi_port":%s,"bidi_port_listening":"%s","rdp_port_listening":"%s"}\n' \
    "$ACTIVE" "${BIDI_STATE:-UNKNOWN}" "${PURE_STATE:-UNKNOWN}" "$BIDI_PORT" "$BIDI_LISTEN" "$RDP_LISTEN"
}

wait_exit() {
  i=0
  while [ $i -lt 30 ]; do
    if ! pgrep -f '(camoufox|camoucat)-bin' >/dev/null 2>&1; then
      return 0
    fi
    i=$((i + 1))
    sleep 0.25
  done
}

case "$CMD" in
  status)
    show_status
    ;;
  pure)
    sup stop camoufox-bidi >/dev/null 2>&1 || true
    sup stop tcp-forward >/dev/null 2>&1 || true
    wait_exit
    rm -f "$PROFILE/WebDriverBiDiServer.json" "$PROFILE/DevToolsActivePort"
    sup start camoufox-pure >/dev/null
    sleep 2
    show_status
    ;;
  bidi)
    sup stop camoufox-pure >/dev/null 2>&1 || true
    wait_exit
    sup start tcp-forward >/dev/null 2>&1 || true
    sup start camoufox-bidi >/dev/null
    # Wait for BiDi port to come up
    i=0
    while [ $i -lt 40 ]; do
      if ss -tln 2>/dev/null | grep -qE "127\.0\.0\.1:${BIDI_PORT}\b"; then
        break
      fi
      i=$((i + 1))
      sleep 0.25
    done
    show_status
    ;;
  *)
    echo "Usage: camoufox-mode {status|bidi|pure}" >&2
    exit 2
    ;;
esac
