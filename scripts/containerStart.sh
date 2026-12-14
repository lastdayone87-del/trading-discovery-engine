#!/usr/bin/env bash
# Container start (Phase 2): launch the Moli supervisor in the background
# (skipped silently when the binary is absent or MOLI_ENABLED=false; the app
# tier then falls back to Chromium), then hand off to the Node server.
set -u

MOLI_BIN="${MOLI_BIN:-/usr/local/bin/moli}"
case "$(printf '%s' "${MOLI_ENABLED:-true}" | tr '[:upper:]' '[:lower:]')" in
  false|0|off|no|disabled) ;;
  *)
    if [ -x "$MOLI_BIN" ]; then
      nohup bash scripts/moliSupervisor.sh >>/tmp/moli-supervisor.log 2>&1 &
      echo "[container-start] moli supervisor launched (pid $!)"
    else
      echo "[container-start] moli binary absent; Chromium fallback only"
    fi
    ;;
esac

exec npm run start
