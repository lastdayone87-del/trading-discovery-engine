#!/usr/bin/env bash
# Moli lightweight-tier supervisor (Phase 2, 2026-12-14).
#
# Runs the pinned Moli CDP daemon on 127.0.0.1:9223 with:
#   - health checks every 15s (hung process detection with one grace re-check)
#   - automatic restart with exponential backoff (1s..60s)
#   - restart budget: max 20 restarts/hour, then the tier stays DOWN and the
#     app falls back to Chromium (no endless restart loop)
#   - periodic recycle every MOLI_RECYCLE_SECONDS (default 90m) to bound
#     accumulated per-context state (sustained-load crash observed 2026-12-14)
# In-flight CDP sessions lost to a recycle/crash fail open in the app: the
# Moli tier returns null and the governed Chromium path handles the seed.
set -u

BIN="${MOLI_BIN:-/usr/local/bin/moli}"
PORT="${MOLI_PORT:-9223}"
URL="http://127.0.0.1:${PORT}/json/version"
RECYCLE_SECONDS="${MOLI_RECYCLE_SECONDS:-5400}"
MAX_RESTARTS_PER_HOUR=20
LOG_PREFIX="[moli-supervisor]"

if [ ! -x "$BIN" ]; then
  echo "$LOG_PREFIX binary absent at $BIN; lightweight tier disabled, Chromium fallback active"
  sleep infinity
fi

pid=""
started_at=0
restarts=0
window_start=$(date +%s)
backoff=1

start_moli() {
  # All daemon traffic egresses through the app's DNS-pinning proxy when
  # configured (MOLI_EGRESS_PROXY_URL), matching Chromium SSRF protections.
  local proxy_args=()
  # Single source of truth: derive the proxy URL from the port (the app
  # binds the same port); an explicit URL override wins when set.
  local proxy_url="${MOLI_EGRESS_PROXY_URL:-http://127.0.0.1:${MOLI_EGRESS_PROXY_PORT:-18080}}"
  proxy_args=(--http-proxy "$proxy_url")
  # NO_PROXY is cleared so no hostname can bypass the egress proxy via the
  # container environment (IP-literal destinations are additionally denied
  # pre-request by the in-app route guard; Moli connects for literals direct).
  env -u NO_PROXY -u no_proxy "$BIN" serve --host 127.0.0.1 --port "$PORT" ${proxy_args[@]+"${proxy_args[@]}"} >>/tmp/moli.log 2>&1 &
  pid=$!
  started_at=$(date +%s)
  echo "$LOG_PREFIX started pid=$pid port=$PORT proxy=$proxy_url"
}

stop_moli() {
  # Bounded shutdown: SIGTERM, 10s grace, then SIGKILL escalation. A hung
  # daemon that ignores SIGTERM must never wedge the supervisor's wait.
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || true
    local waited=0
    while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt 10 ]; do
      sleep 1
      waited=$((waited + 1))
    done
    if kill -0 "$pid" 2>/dev/null; then
      echo "$LOG_PREFIX SIGTERM grace exhausted; SIGKILL pid=$pid"
      kill -9 "$pid" 2>/dev/null || true
    fi
    wait "$pid" 2>/dev/null || true
    pid=""
  fi
}

healthy() {
  # --noproxy: the loopback probe must never route through any configured
  # egress proxy (the daemon itself egresses via --http-proxy when set).
  curl --noproxy '*' -fsS -m 5 "$URL" >/dev/null 2>&1
}

while true; do
  now=$(date +%s)
  if [ $((now - window_start)) -ge 3600 ]; then
    restarts=0
    window_start=$now
  fi

  if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then
    if [ "$restarts" -ge "$MAX_RESTARTS_PER_HOUR" ]; then
      echo "$LOG_PREFIX restart budget exhausted (${MAX_RESTARTS_PER_HOUR}/h); tier down, Chromium fallback active"
      sleep 300
      continue
    fi
    start_moli
    restarts=$((restarts + 1))
    sleep "$backoff"
    if [ $((backoff * 2)) -gt 60 ]; then backoff=60; else backoff=$((backoff * 2)); fi
    continue
  fi

  if [ $((now - started_at)) -ge "$RECYCLE_SECONDS" ]; then
    echo "$LOG_PREFIX periodic recycle after ${RECYCLE_SECONDS}s"
    stop_moli
    backoff=1
    continue
  fi

  # Sustained healthy uptime clears the crash backoff for next time.
  if [ $((now - started_at)) -ge 600 ]; then
    backoff=1
  fi

  if ! healthy; then
    sleep 10
    if ! healthy; then
      echo "$LOG_PREFIX unhealthy (hung?); restarting"
      stop_moli
    fi
  fi
  sleep 15
done
