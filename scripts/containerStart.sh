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
      # Lightpanda local tier daemon (single-context CDP on 9222), if installed.
      if [ -x /usr/local/bin/lightpanda ]; then
        nohup /usr/local/bin/lightpanda serve --host 127.0.0.1 --port 9222 >/tmp/lightpanda.log 2>&1 &
        echo "[container-start] lightpanda launched (pid $!)"
      fi
    else
      echo "[container-start] moli binary absent; Chromium fallback only"
    fi
    ;;
esac

exec npm run start
