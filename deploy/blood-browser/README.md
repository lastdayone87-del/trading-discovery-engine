# Blood Browser Isolated Deployment (Draft — Not Yet Deployed)

This directory contains the draft isolation config for running `blood-browser serve` alongside the app on the VPS without granting access to production databases, `.env` secrets, internal networks, or the host filesystem.

**Status:** Draft only. Do **not** start the container or set `BLOOD_ENABLED=true` until explicitly approved.

## Architecture & Boundaries
- **Image:** `ghcr.io/context-dot-dev/blood-browser@sha256:bb87b4988bb9b401605ebaa33114ca1c26c02b321ef3805c8f7cca2148653306` (`v0.1.12`, linux/amd64 — pre-JIT PR #826).
- **Listener:** `http://blood-browser:9222` on the private `blood-net` bridge only. Zero host ports published.
- **Auth:** `--token-file /run/secrets/blood_browser_token` (read-only secret file; app sends `BLOOD_BROWSER_TOKEN` as Bearer token).
- **Hardening:** non-root (`65534:65534`), `read_only: true`, `tmpfs` `/tmp` (`noexec,nosuid,nodev`), `cap_drop: [ALL]`, `no-new-privileges:true`, `pids_limit: 128`.
- **Resource caps:** `cpus: "1.5"`, `mem_limit: 1024m`, `memswap_limit: 1024m`, `--workers 2 --in-flight 2 --queue 16 --memory-mb 512 --max-pages 100 --timeout-ms 25000 --io-timeout 8000`.
- **Network isolation:** Never attach `blood-browser` to the `coolify` network. Only the app container joins `blood-net` as a client. `iptables-blood-egress.sh` atomically installs a dedicated `BLOOD-EGRESS` chain at position 1 of `DOCKER-USER` (ahead of any terminal `RETURN`, without deleting an active jump before inserting its replacement), plus an `nftables` `table bridge blood_l2` stateful L2 forward guard scoped to `br-blood` (`ct state established,related` via `nf_conntrack_bridge`, required because `br_netfilter` is not loaded on Ubuntu 24.04 so same-bridge frames otherwise bypass `DOCKER-USER`). Both source and destination rules are enforced on Blood's pinned IP (`172.30.99.2/32`) so other Blood ports are dropped while the app container's own traffic is unaffected even if attached to `blood-net`. It allows tracked replies and same-bridge TCP `9222` strictly to `172.30.99.2` (app -> Blood only), permits Blood outbound traffic to non-blocked public destinations, and drops new inbound (`INPUT`), non-`9222` / reverse same-bridge traffic (allowing `BLOOD_IP_V6:9222` + ICMPv6 ND only when `BLOOD_IP_V6` is set, otherwise dropping all forwarded IPv6 on `br-blood`), and Blood outbound traffic to RFC1918, RFC6890 special-use ranges, and the VPS public IP.
- **Reboot & crash safety:** `restart: "no"` in Compose; `blood-browser.service` runs `docker compose up` in the foreground (`Type=simple`, `Restart=on-failure`, `After=docker.service`) with `ExecStartPre=/opt/blood-browser/iptables-blood-egress.sh --apply`, so firewall and L2 `nftables` rules are applied before every boot, crash, or OOM restart.
- **Scope:** Public GET pages only — no logins, cookies, or credentials.

## Pre-launch Checklist (when approved)
1. **Preflight dependencies:** Confirm `nft` (`nftables`) and kernel `nf_conntrack_bridge` are available (`command -v nft && modinfo nf_conntrack_bridge`; install via `sudo apt-get install -y nftables` if missing). Then preview all generated firewall rules (`./iptables-blood-egress.sh --dry-run`; works without root and prints the full IPv4, IPv6, and `nftables` L2 rule bodies).
2. Create the token file outside the repo:
   ```bash
   sudo mkdir -p /etc/blood-browser
   sudo sh -c 'openssl rand -hex 32 > /etc/blood-browser/token'
   sudo chown 65534:65534 /etc/blood-browser/token && sudo chmod 0400 /etc/blood-browser/token
   ```
3. Verify the container's image UID and `read_only` compatibility on pull before starting.
4. Install the runtime files at `/opt/blood-browser` and enable the systemd unit (which runs `iptables-blood-egress.sh --apply` before foreground `docker compose up`):
   ```bash
   sudo mkdir -p /opt/blood-browser
   sudo cp docker-compose.blood.yml iptables-blood-egress.sh /opt/blood-browser/
   sudo chmod 0755 /opt/blood-browser/iptables-blood-egress.sh
   sudo cp blood-browser.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now blood-browser.service
   ```
5. Before attaching the app container to `blood-net`, add **`traefik.docker.network=coolify`** to the app's Coolify `custom_labels` and redeploy — without it, Traefik may select the `blood-net` IP (unreachable by `coolify-proxy`) when the app joins a second network. Then attach `blood-net`:
   - **Coolify persistence note:** In Coolify v4.7.13 `build_pack=dockerfile` (`StandaloneDocker`), generated `docker-compose.yaml` hardcodes only `$this->destination->network` (`coolify`), and `custom_docker_run_options` explicitly rejects `--network` (`unsupportedDockerRunOptions`). Keep the app attached across container recreates with a systemd `docker events` watcher filtered strictly to the app's Coolify UUID label, attaching with `--gw-priority -10` so `coolify` (default priority `0`) always keeps the default route:
     ```bash
     attach_if_needed() {
       local cid="$1" full_id
       full_id="$(docker inspect -f '{{.Id}}' "$cid" 2>/dev/null)" || return 0
       [ -n "$full_id" ] || return 0
       if docker inspect -f '{{if index .NetworkSettings.Networks "blood-net"}}attached{{end}}' "$full_id" 2>/dev/null | grep -qx "attached"; then
         return 0
       fi
       docker network connect --gw-priority -10 blood-net "$full_id"
     }
     for cid in $(docker ps -q --filter label=coolify.applicationUuid=<APP_UUID>); do
       attach_if_needed "$cid"
     done
     docker events --filter type=container --filter event=start \
       --filter label=coolify.applicationUuid=<APP_UUID> \
       --format '{{.Actor.ID}}' | while read -r cid; do
       attach_if_needed "$cid"
     done
     ```
     (Alternative: migrate the app to Coolify's `dockercompose` build pack.)
   - **Cold-start window:** Because `event=start` fires immediately after the container starts, any Blood request sent during the brief sub-second attach window falls back cleanly to Moli/Browserless via `server/bloodTier.ts` (`connect-failed` / retryable), then resumes using Blood automatically. Verify `eth0` (`coolify`, `10.0.1.1`) remains the default route via `/proc/net/route`.
   - Set:
     - `BLOOD_BASE_URL=http://blood-browser:9222`
     - `BLOOD_BROWSER_TOKEN=<matching token>`
     - `BLOOD_CONCURRENCY=2`
     - `BLOOD_PAGE_TIMEOUT_MS=20000`
     - `BLOOD_CONNECT_TIMEOUT_MS=3000`
6. Smoke-test isolation from inside `blood-browser-isolated`: confirm prod PG (`4anodpyfvgjn9ybl2jqs9eoa:5432`), `coolify-db:5432`, and `45.94.58.135` are **unreachable**, while `https://example.com` succeeds via authenticated `/v1/html`.
7. Only then flip `BLOOD_ENABLED=true`.

## Known Architectural Tradeoffs
- **Single-host HTTP bearer token:** `blood-net` is an internal single-host Linux bridge with zero published ports; if Blood is ever moved off-host, require HTTPS/mTLS.
- **Redirect-hop robots check:** Blood's `/v1/html` does not expose a per-hop robots callback; `server/bloodTier.ts` enforces `robotsAllowed` on both `seedUrl` (pre-request) and `finalUrl` (before accepting HTML).
- **DNS-rebinding defense:** Final destination checks cannot bind the worker's socket IP directly; protection relies on `BLOOD-EGRESS` / `INPUT` firewall rules, Blood's built-in private-IP blocklist, and optional `BLOOD_EGRESS_PROXY_URL`.

## Instant Rollback
- Set `BLOOD_ENABLED=false` in Coolify and restart/redeploy — traffic routes immediately back to `Moli -> Browserless` (with `LIGHTPANDA_ENABLED=false`).
- To disable and remove firewall rules: `sudo systemctl disable --now blood-browser.service && sudo ./iptables-blood-egress.sh --remove`.

## Note on PR #826 (JS JIT)
PR #826 (merged 2026-12-30 on upstream `main`) is **not** in `v0.1.12`. Wait for a tagged release (`v0.1.13+`), verify `W->RX` `mprotect(PROT_EXEC)` compatibility under Docker's default seccomp profile and peak RSS under `--memory-mb 512` in the isolated sandbox before updating the pinned digest.
