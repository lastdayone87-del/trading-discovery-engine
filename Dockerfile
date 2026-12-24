FROM mcr.microsoft.com/playwright:v1.62.1-noble

# Community acquisition retry consumer loops: COMMUNITY_RETRY_WORKER_CONCURRENCY
# scales startCommunityRetryWorker only (default 1, cap 5); all other
# maintenance families (official recheck, country-boundary recovery,
# false-negative recovery, corpus pipeline) always run exactly one loop each.
# Set to 3 per measured capacity audit (Oct 2026): serial throughput
# ~9.7 attempts/h vs ~11.5/h arrivals; 3 loops ≈ 1.45x effective service
# within observed CPU/RAM headroom without touching the browser-lease,
# retry policy, or queue ordering. Takes effect on next deploy only.
# Search worker concurrency: SEARCH_WORKER_CONCURRENCY scales the
# SEARCH_YOUTUBE pool in startSearchWorkers. The code-owned production
# baseline is 4. Admission and quota reservations still bound downstream
# work; do not raise this without rechecking DB pool headroom
# (DATABASE_POOL_MAX default in server/dbCore.ts).
# Takes effect on next deploy only. An explicit runtime value still overrides
# this baked default.
# Phase 2 Option C: persist the append-only acquisition lane baseline so
# crawls/hour, gate wait, and the discovery share are measurable. The writer
# is observational only and can never change an acquisition result.
# The rendered-admission governor enforces the admission budget: 64/h
# nominal, 72/h emergency when queued demand exists, and a 35% DISCOVERY
# floor that binds while discovery demand is pending. Local/CI harnesses
# default it off. These defaults come from the Nov 2026 capacity
# experiment (docs/phase-2-rendered-capacity-experiment.md): the browser
# lease runs TWO Chromium slots under a memory-headroom guard, the
# rendered-crawl gate derives its concurrency from the same slot budget,
# and the sustained one-at-a-time rate measured ~41 crawls/hour — 64/72
# admits the burst capacity the two slots provide while the experiment
# doc tracks the two-slot sustained rate as pending post-merge
# measurement.
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PLAYWRIGHT_SKIP_BROWSER_GC=1 \
    COMMUNITY_RETRY_WORKER_CONCURRENCY=3 \
    ACQUISITION_LANE_TELEMETRY_ENABLED=true \
    BROWSER_RUNTIME_CONCURRENCY=2 \
    RENDERED_ADMISSION_GOVERNOR_ENABLED=true \
    RENDERED_ADMISSION_NOMINAL_PER_HOUR=64 \
    RENDERED_ADMISSION_EMERGENCY_PER_HOUR=72 \
    RENDERED_ADMISSION_DISCOVERY_FLOOR_PCT=35 \
    RENDERED_FALLBACK_MAX_WAIT_MS=90000 \
    SEARCH_WORKER_CONCURRENCY=4 \
    CRAWLEE_MEMORY_MBYTES=3072 \
    NODE_OPTIONS=--max-old-space-size=3072 \
    MOLI_EGRESS_PROXY_PORT=18080

WORKDIR /app
RUN chown pwuser:pwuser /app

# Install and build directly as pwuser to eliminate the expensive recursive
# `chown -R pwuser:pwuser /app` (and duplicate node_modules layer).
# Prefer IPv4-first DNS with bounded npm retries so `--network host` builds
# survive IPv6 ECONNRESET bursts against npm.
USER pwuser
COPY --chown=pwuser:pwuser package.json package-lock.json ./
RUN NODE_OPTIONS="--dns-result-order=ipv4first --max-old-space-size=3072" \
    NPM_CONFIG_CACHE=/tmp/.npm \
    ONNXRUNTIME_NODE_INSTALL_CUDA=skip \
    npm ci \
      --fetch-retries=8 \
      --fetch-retry-mintimeout=2000 \
      --fetch-retry-maxtimeout=30000 \
      --maxsockets=8 \
    && rm -rf /tmp/.npm \
    && arch="$(uname -m)" \
    && case "$arch" in x86_64|amd64) keep="x64" ;; aarch64|arm64) keep="arm64" ;; *) keep="" ;; esac \
    && if [ -n "$keep" ] && [ -d node_modules/onnxruntime-node/bin ]; then \
         rm -rf node_modules/onnxruntime-node/bin/napi-v*/darwin node_modules/onnxruntime-node/bin/napi-v*/win32; \
         for d in node_modules/onnxruntime-node/bin/napi-v*/linux/*; do \
           [ "$(basename "$d")" = "$keep" ] || rm -rf "$d"; \
         done; \
         rm -f node_modules/onnxruntime-node/bin/napi-v*/linux/*/libonnxruntime_providers_cuda* \
               node_modules/onnxruntime-node/bin/napi-v*/linux/*/libonnxruntime_providers_tensorrt* \
               node_modules/onnxruntime-node/bin/napi-v*/linux/*/libonnxruntime_providers_shared*; \
         echo "ORT_PRUNED_KEEP=linux/$keep"; \
       fi

ARG CLASSIFIER_V13_MODEL_URL=""
ARG CLASSIFIER_V13_ALLOW_MISSING_MODEL=""
COPY --chown=pwuser:pwuser . ./
RUN if [ "$CLASSIFIER_V13_ALLOW_MISSING_MODEL" = "1" ] || [ "$CLASSIFIER_V13_ALLOW_MISSING_MODEL" = "true" ]; then \
      NODE_OPTIONS="--dns-result-order=ipv4first" CLASSIFIER_V13_MODEL_URL="$CLASSIFIER_V13_MODEL_URL" node scripts/fetchClassifierV13Model.mjs --allow-missing; \
    else \
      NODE_OPTIONS="--dns-result-order=ipv4first" CLASSIFIER_V13_MODEL_URL="$CLASSIFIER_V13_MODEL_URL" node scripts/fetchClassifierV13Model.mjs; \
    fi
RUN npm run build

USER root
RUN apt-get update \
    && apt-get install --no-install-recommends -y tini curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Phase 2: pinned Moli lightweight renderer (native Linux aarch64 + x86_64, CDP).
# Build-time install is fail-open by design: failures leave the binary
# absent (markers: MOLI_DOWNLOAD_OR_CHECKSUM_FAILED, MOLI_INSTALL_DEGRADED,
# MOLI_UNSUPPORTED_ARCH) so the container still starts and acquisition
# falls back to Chromium. The entrypoint supervisor
# (scripts/moliSupervisor.sh) owns process lifecycle at runtime.
ARG MOLI_VERSION=1.1.31
ARG MOLI_SHA256_AARCH64=a836509e9428ea9d77bb3b384ccb28b507e9abdac70e29272432fe3f7b25315c
ARG MOLI_SHA256_X86_64=53fdb093864b67a645225cedf95f91ffd0243b000984ab80a48ddbdb43828f8b
RUN arch="$(uname -m)"; \
    case "$arch" in \
      aarch64|arm64) asset="moli-aarch64-unknown-linux-gnu.tar.gz"; sha="$MOLI_SHA256_AARCH64" ;; \
      x86_64|amd64) asset="moli-x86_64-unknown-linux-gnu.tar.gz"; sha="$MOLI_SHA256_X86_64" ;; \
      *) asset=""; sha="" ;; \
    esac; \
    if [ -n "$asset" ]; then \
      url="https://github.com/lexmount/moli/releases/download/v${MOLI_VERSION}/${asset}"; \
      if curl -fsSL -m 900 -o /tmp/moli.tar.gz "$url" && echo "${sha}  /tmp/moli.tar.gz" | sha256sum -c -; then \
        mkdir -p /tmp/moli-dist && tar xzf /tmp/moli.tar.gz -C /tmp/moli-dist; \
        BIN="$(find /tmp/moli-dist -name moli -type f | head -1)"; \
        if [ -n "$BIN" ] && [ "$(head -c 4 "$BIN" | od -An -tx1 | tr -d ' \n')" = "7f454c46" ] && chmod 0755 "$BIN" && "$BIN" --version >/dev/null 2>&1; then \
          install -m 0755 "$BIN" /usr/local/bin/moli && /usr/local/bin/moli --version && echo MOLI_INSTALLED_OK "$arch"; \
        else echo MOLI_INSTALL_DEGRADED: binary failed arch/exec check; Chromium fallback only; fi; \
      else echo MOLI_DOWNLOAD_OR_CHECKSUM_FAILED: Chromium fallback only; fi; \
      rm -rf /tmp/moli.tar.gz /tmp/moli-dist; \
    else echo MOLI_UNSUPPORTED_ARCH "$arch": Chromium fallback only; fi; \
    true

# Phase 3: pinned Lightpanda local JS tier (fail-open like Moli above).
ARG LIGHTPANDA_VERSION=1.0.9
ARG LIGHTPANDA_SHA256_AARCH64=af6c0a208abc64420b9d328e7eda5cf5da8e46d61862a74a4358b2368859a6b5
ARG LIGHTPANDA_SHA256_X86_64=539417b087307056f3291b0792bfc4e50bec3cb408415b1fbc9af8ad66d58b06
RUN arch="$(uname -m)"; \
    case "$arch" in \
      aarch64|arm64) asset="lightpanda-aarch64-linux"; sha="$LIGHTPANDA_SHA256_AARCH64" ;; \
      x86_64|amd64) asset="lightpanda-x86_64-linux"; sha="$LIGHTPANDA_SHA256_X86_64" ;; \
      *) asset=""; sha="" ;; \
    esac; \
    if [ -n "$asset" ]; then \
      url="https://github.com/lightpanda-io/browser/releases/download/${LIGHTPANDA_VERSION}/${asset}"; \
      if curl -fsSL -m 900 -o /tmp/lightpanda-bin "$url" && echo "${sha}  /tmp/lightpanda-bin" | sha256sum -c -; then \
        chmod 0755 /tmp/lightpanda-bin && /tmp/lightpanda-bin --version >/dev/null 2>&1 && install -m 0755 /tmp/lightpanda-bin /usr/local/bin/lightpanda && /usr/local/bin/lightpanda --version && echo LIGHTPANDA_INSTALLED_OK "$arch" \
        || echo LIGHTPANDA_INSTALL_DEGRADED: binary failed arch/exec check; \
      else echo LIGHTPANDA_DOWNLOAD_OR_CHECKSUM_FAILED; fi; \
      rm -f /tmp/lightpanda-bin; \
    else echo LIGHTPANDA_UNSUPPORTED_ARCH "$arch"; fi; \
    true

USER pwuser

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bash", "scripts/containerStart.sh"]
