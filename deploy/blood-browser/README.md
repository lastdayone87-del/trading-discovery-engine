# Blood Browser Isolated Deployment (Draft — Not Yet Deployed)

This directory contains the draft isolation config for running `blood-browser serve` alongside the app on the VPS without granting access to production databases, `.env` secrets, internal networks, or the host filesystem.

**Status:** Draft only. Do **not** start the container or set `BLOOD_ENABLED=true` until explicitly approved.

## Architecture & Boundaries
- **Image:** `ghcr.io/context-dot-dev/blood-browser@sha256:bb87b4988bb9b401605ebaa33114ca1c26c02b321ef3805c8f7cca2148653306` (`v0.1.12`, linux/amd64 — pre-JIT PR #826).
- **Listener:** `http://blood-browser:9222` on the private `blood-net` bridge only. Zero host ports published.
- **Auth:** `--token-file /run/secrets/blood_browser_token` (read-only secret file; app sends `BLOOD_BROWSER_TOKEN` as Bearer token).
- **Hardening:** non-root (`65534:65534`), `read_only: true`, `tmpfs` `/tmp` (`noexec,nosuid,nodev`), `cap_drop: [ALL]`, `no-new-privileges:true`, `pids_limit: 128`.
- **Resource caps:** `cpus: "1.5"`, `mem_limit: 1024m`, `memswap_limit: 1024m`, `--workers 2 --in-flight 2 --queue 16 --memory-mb 512 --max-pages 100 --timeout-ms 25000 --io-timeout 8000`.
- **Network isolation:** Never attach `blood-browser` to the `coolify` network. Only the app container joins `blood-net` as a client. `iptables-blood-egress.sh` drops new inbound packets to the host (`INPUT`) and outbound traffic (`DOCKER-USER`) to RFC1918, loopback, link-local, CGNAT, multicast, reserved ranges, and the VPS public IP.
- **Scope:** Public GET pages only — no logins, cookies, or credentials.

## Pre-launch Checklist (when approved)
1. Confirm the `coolify` app container's outbound path to `blood-net` won't be blocked by `DOCKER-USER` (run `./iptables-blood-egress.sh --dry-run` first; note `DOCKER-USER` ordering matters if another rule already calls `RETURN`).
2. Create the token file outside the repo:
   ```bash
   sudo mkdir -p /etc/blood-browser
   sudo sh -c 'openssl rand -hex 32 > /etc/blood-browser/token'
   sudo chown 65534:65534 /etc/blood-browser/token && sudo chmod 0400 /etc/blood-browser/token
   ```
3. Verify the container's image UID and `read_only` compatibility on pull before starting.
4. Apply firewall rules (`sudo ./iptables-blood-egress.sh --apply`), then start `docker compose -f docker-compose.blood.yml up -d`.
5. Attach the app container to `blood-net` (Coolify custom Docker network / additional network config) and set:
   - `BLOOD_BASE_URL=http://blood-browser:9222`
   - `BLOOD_BROWSER_TOKEN=<matching token>`
   - `BLOOD_CONCURRENCY=2`
   - `BLOOD_PAGE_TIMEOUT_MS=20000`
   - `BLOOD_CONNECT_TIMEOUT_MS=3000`
6. Smoke-test isolation from inside `blood-browser-isolated`: confirm prod PG (`4anodpyfvgjn9ybl2jqs9eoa:5432`), `coolify-db:5432`, and `45.94.58.135` are **unreachable**, while `https://example.com` succeeds via authenticated `/v1/html`.
7. Only then flip `BLOOD_ENABLED=true`.

## Instant Rollback
- Set `BLOOD_ENABLED=false` in Coolify and restart/redeploy — traffic routes immediately back to `Moli -> Browserless` (with `LIGHTPANDA_ENABLED=false`).
- To tear down firewall rules: `sudo ./iptables-blood-egress.sh --remove`.

## Note on PR #826 (JS JIT)
PR #826 (merged 2026-12-30 on upstream `main`) is **not** in `v0.1.12`. Wait for a tagged release (`v0.1.13+`), verify `W->RX` `mprotect(PROT_EXEC)` compatibility under Docker's default seccomp profile and peak RSS under `--memory-mb 512` in the isolated sandbox before updating the pinned digest.
