#!/usr/bin/env bash
# Container start (Phase 2): launch the Moli supervisor in the background
# (skipped silently when the binary is absent or MOLI_ENABLED=false; the app
# tier then falls back to Chromium), then hand off to the Node server.
set -u

MOLI_BIN="${MOLI_BIN:-/usr/local/bin/moli}"
case "$(printf '%s' "${MOLI_ENABLED:-true}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')" in
  false|0|off|no|disabled) ;;
  *)
    if [ -x "$MOLI_BIN" ]; then
      # Keep supervisor port in sync with an explicit CDP URL when provided.
      if [ -n "${MOLI_CDP_URL:-}" ]; then
        cdp_port="$(printf '%s' "$MOLI_CDP_URL" | sed -n 's|.*:\([0-9][0-9]*\)\(/.*\)\?$|\1|p')"
        if [ -n "$cdp_port" ]; then
          export MOLI_PORT="$cdp_port"
        fi
      fi
      # Supervisor logs go to container stdout (docker logs / Coolify logs).
      nohup bash scripts/moliSupervisor.sh &
      echo "[container-start] moli supervisor launched (pid $!)"

    else
      echo "[container-start] moli binary absent; Chromium fallback only"
    fi
    ;;
esac

# Lightpanda local tier daemon: independent of Moli enablement/binary.
case "$(printf '%s' "${LIGHTPANDA_ENABLED:-true}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')" in
  false|0|off|no|disabled) ;;
  *)
    if [ -x /usr/local/bin/lightpanda ]; then
      lp_port=9222
      lp_host=127.0.0.1
      if [ -n "${LIGHTPANDA_CDP_URL:-}" ]; then
        lp_port="$(printf '%s' "$LIGHTPANDA_CDP_URL" | sed -n 's|.*:\([0-9][0-9]*\)\(/.*\)\?$|\1|p')"
        [ -n "$lp_port" ] || lp_port=9222
        lp_rest="${LIGHTPANDA_CDP_URL#*://}"
        case "$lp_rest" in
          \[*\]*) lp_host="$(printf '%s' "$lp_rest" | sed -n 's|^\(\[[^]]*\]\).*|\1|p')" ;;
          *) lp_host="${lp_rest%%[:/]*}" ;;
        esac
        # The bundled daemon binds 127.0.0.1 only; reject IPv6 loopback and
        # non-loopback hosts so an explicit [::1] URL skips the daemon instead
        # of connecting to an empty IPv4 socket.
        case "$lp_host" in
          127.0.0.1|localhost) ;;
          *) lp_port="" ;;
        esac
      fi
      if [ -n "$lp_port" ]; then
        nohup /usr/local/bin/lightpanda serve --host 127.0.0.1 --port "$lp_port" >/tmp/lightpanda.log 2>&1 &
        echo "[container-start] lightpanda launched (pid $!, port $lp_port)"
      else
        echo "[container-start] external LIGHTPANDA_CDP_URL configured; bundled daemon skipped"
      fi
    fi
    ;;
esac

exec npm run start
