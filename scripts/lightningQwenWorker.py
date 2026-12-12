#!/usr/bin/env python3
"""Lightning remote Qwen worker.

Pulls leased Qwen jobs from the production backend (authenticated claim /
heartbeat / idempotent-result interface), classifies them locally with the
L0->L1->L2 minimal-evidence ladder against the loopback llama.cpp sidecar,
and submits structured verdicts. Production owns the queue, Postgres and
routing decisions; this worker never touches the database and never decides
direct authority (the backend recomputes route actions from evidence text).

Configuration (environment):
  QWEN_BACKEND_URL       e.g. https://prod.example.com (required)
  QWEN_WORKER_TOKEN      shared secret (required)
  QWEN_WORKER_ID         this worker's lease identity (default: hostname)
  QWEN_SIDECAR_URL       llama-server chat completions URL (default loopback)
  QWEN_SSL_CERT_FILE     optional pinned CA/cert PEM for the backend TLS cert
"""
import hashlib
import unicodedata
import json
import os
import socket
import ssl
import threading
import time
import urllib.error
import urllib.request

import qwenStratumValidation as V

def _ssl_context():
    """TLS context honoring an optional pinned cert (prod Traefik presents a
    self-signed default cert for its sslip.io hostname, so pin that exact
    cert via QWEN_SSL_CERT_FILE or ./traefik-default-cert.pem). Falls back to
    the system bundle; never disables verification."""
    here = os.path.dirname(os.path.abspath(__file__))
    pinned = [os.environ.get("QWEN_SSL_CERT_FILE"),
              os.path.join(here, "traefik-default-cert.pem")]
    for path in pinned:
        if path and os.path.exists(path):
            # Pinning: verify the chain against this exact cert. Hostname
            # checking is disabled because the Traefik default cert carries
            # no SAN for the sslip.io hostname; the pinned anchor itself is
            # the trust decision, and any other cert fails verification.
            ctx = ssl.create_default_context(cafile=path)
            ctx.check_hostname = False
            return ctx
    system_bundle = "/etc/ssl/certs/ca-certificates.crt"
    if os.path.exists(system_bundle):
        return ssl.create_default_context(cafile=system_bundle)
    return ssl.create_default_context()


SSL_CONTEXT = _ssl_context()

BACKEND = os.environ.get("QWEN_BACKEND_URL", "").rstrip("/")
TOKEN = os.environ.get("QWEN_WORKER_TOKEN", "")
WORKER_ID = os.environ.get("QWEN_WORKER_ID") or socket.gethostname()
SIDECAR = os.environ.get("QWEN_SIDECAR_URL", "http://127.0.0.1:8099/v1/chat/completions")
QWEN_MODEL_VERSION = os.environ.get("QWEN_MODEL_VERSION", "qwen3-4b-instruct-2507-q4_k_m")


def tier_snapshot(evidence, tier):
    snap = dict(evidence)
    if tier == "L0":
        snap["titles"] = []
        snap["descriptions"] = []
        snap["playlists"] = []
    elif tier == "L1":
        snap["titles"] = (evidence.get("titles") or [])[:6]
        snap["descriptions"] = []
        snap["playlists"] = []
    elif tier in ("L2a", "L2b"):
        snap["titles"] = (evidence.get("titles") or [])[:6]
        snap["descriptions"] = (evidence.get("descriptions") or [])[:3]
        snap["playlists"] = (evidence.get("playlists") or [])[:4]
    return snap


def canonical_checksum(evidence):
    def canon(text):
        return " ".join(unicodedata.normalize("NFKC", str(text or "")).split()).strip().lower()

    def canon_set(values):
        # Multiset semantics (duplicates preserved), matching TS canonicalSet.
        return sorted(canon(v) for v in (values or []) if canon(v))

    languages = sorted({str(c).lower().split("-")[0].split("_")[0] for c in (evidence.get("languages") or []) if c})
    payload = {
        "channelName": canon(evidence.get("channelName")),
        "description": canon(evidence.get("description")),
        "titles": canon_set(evidence.get("titles")),
        "descriptions": canon_set(evidence.get("descriptions")),
        "playlists": canon_set(evidence.get("playlists")),
        "pinnedComment": canon(evidence.get("pinnedComment")),
        "languages": languages,
    }
    # Byte-identical to TS JSON.stringify in qwenEvidenceChecksum: insertion
    # order (channelName, description, titles, descriptions, playlists,
    # pinnedComment, languages), compact separators, raw UTF-8 (no \u escapes).
    return hashlib.sha256(json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")).hexdigest()


def api(path, body=None, method="POST"):
    req = urllib.request.Request(
        f"{BACKEND}{path}",
        data=json.dumps(body).encode() if body is not None else None,
        headers={
            "Content-Type": "application/json",
            "x-qwen-worker-token": TOKEN,
            "x-qwen-worker-id": WORKER_ID,
        },
        method=method,
    )
    with urllib.request.urlopen(req, timeout=120, context=SSL_CONTEXT) as resp:
        return json.loads(resp.read().decode())


def classify_text(system_prompt, user_text, max_tokens):
    parsed, latency, usage = V.call_sidecar(SIDECAR, user_text, system_prompt=system_prompt, max_tokens=max_tokens)
    return parsed, latency, usage


def ladder_verdict(evidence):
    """Run L0->L1->L2a->L2b locally; return (status, tier, signals, evidence_text, totals)."""
    snapshot = {
        "channel_name": evidence.get("channelName"),
        "about": evidence.get("description") or "",
        "titles": evidence.get("titles") or [],
        "descriptions": evidence.get("descriptions") or [],
        "playlists": evidence.get("playlists") or [],
        "pinned_comment": evidence.get("pinnedComment"),
        "languages": evidence.get("languages") or [],
    }
    bio = str(snapshot["about"] or "")
    bio_text = f"{snapshot['channel_name'] or ''} {bio}"
    narrow = any(word in bio_text.lower() for word in V.NARROW_WORDS)
    unrelated = any(word in bio_text.lower() for word in V.UNRELATED_WORDS)
    usable = len(bio.strip()) >= 40 or narrow or unrelated
    prompt_tokens = 0
    completion_tokens = 0
    started = time.time()

    def accrue(usage):
        nonlocal prompt_tokens, completion_tokens
        prompt_tokens += usage.get("prompt_tokens") or 0
        completion_tokens += usage.get("completion_tokens") or 0

    if usable and not (narrow and unrelated):
        parsed, _lat, usage = classify_text(V.LADDER_SYSTEM_PROMPT, V.ladder_user_text(snapshot, "L0"), 48)
        accrue(usage)
        ladder_parsed = V.parse_ladder_row(parsed)
        if ladder_parsed and ladder_parsed["status"] == "TRADING_CONFIRMED" and ladder_parsed["signals"] \
                and V._has_narrow_text(V.ladder_user_text(snapshot, "L0")):
            return "TRADING_CONFIRMED", "L0", ladder_parsed["signals"], V.ladder_user_text(snapshot, "L0"), prompt_tokens, completion_tokens, round((time.time() - started) * 1000)
    parsed, _lat, usage = classify_text(V.LADDER_SYSTEM_PROMPT, V.ladder_user_text(snapshot, "L1"), 64)
    accrue(usage)
    ladder_parsed = V.parse_ladder_row(parsed)
    if ladder_parsed and ladder_parsed["status"] == "TRADING_CONFIRMED" and ladder_parsed["signals"] \
            and V._has_narrow_text(V.ladder_user_text(snapshot, "L1")):
        # L1 never finalizes in production routing; still reported as its
        # verdict for backend recomputation (backend downgrades to ESCALATE).
        return "TRADING_CONFIRMED", "L1", ladder_parsed["signals"], V.ladder_user_text(snapshot, "L1"), prompt_tokens, completion_tokens, round((time.time() - started) * 1000)
    status = ladder_parsed["status"] if ladder_parsed else None
    signals = ladder_parsed["signals"] if ladder_parsed else []
    evidence_text = V.ladder_user_text(snapshot, "L1")
    for tier in ("L2a", "L2b"):
        evidence_text = V.ladder_user_text(snapshot, tier)
        parsed, _lat, usage = classify_text(V.LADDER_SYSTEM_PROMPT, evidence_text, 64)
        accrue(usage)
        ladder_parsed = V.parse_ladder_row(parsed)
        if ladder_parsed and ladder_parsed["status"] == "TRADING_CONFIRMED" and ladder_parsed["signals"] \
                and V._has_narrow_text(evidence_text):
            return "TRADING_CONFIRMED", tier, ladder_parsed["signals"], evidence_text, prompt_tokens, completion_tokens, round((time.time() - started) * 1000)
        if ladder_parsed:
            status = ladder_parsed["status"]
            signals = ladder_parsed["signals"]
        if tier == "L2a" and V.select_minimal(snapshot)[1] < 0:
            break
    return status, "L2a", signals, evidence_text, prompt_tokens, completion_tokens, round((time.time() - started) * 1000)


def heartbeat_loop(job_id, stop_event):
    while not stop_event.wait(60):
        try:
            api("/api/qwen-worker/heartbeat", {"jobId": job_id, "workerId": WORKER_ID})
        except Exception as exc:
            print(f"[worker] heartbeat failed for {job_id}: {exc}", flush=True)


def submit_with_retry(payload, attempts=5):
    delay = 5
    last_error = None
    for attempt in range(attempts):
        try:
            return api("/api/qwen-worker/result", payload)
        except urllib.error.HTTPError as exc:
            # Only transient statuses are worth retrying; 4xx is a contract
            # violation that will not fix itself.
            if exc.code < 500 and exc.code != 429:
                raise
            last_error = exc
        except Exception as exc:  # URLError/timeout: idempotent server-side, safe to retry
            last_error = exc
        if attempt < attempts - 1:
            print(f"[worker] result submit failed ({last_error}); retrying in {delay}s", flush=True)
            time.sleep(delay)
            delay = min(delay * 2, 120)
    raise last_error


def main():
    if not BACKEND or not TOKEN:
        raise SystemExit("QWEN_BACKEND_URL and QWEN_WORKER_TOKEN are required")
    print(f"[worker] {WORKER_ID} claiming from {BACKEND}", flush=True)
    while True:
        try:
            claimed = api("/api/qwen-worker/claim", {"workerId": WORKER_ID}).get("claim")
        except Exception as exc:
            print(f"[worker] claim failed ({exc}); backing off", flush=True)
            time.sleep(30)
            continue
        if not claimed:
            time.sleep(10)
            continue
        job_id = claimed["jobId"]
        evidence = claimed["evidence"]
        stop_event = threading.Event()
        heartbeat = threading.Thread(target=heartbeat_loop, args=(job_id, stop_event), daemon=True)
        heartbeat.start()
        phase = 'classification'
        try:
            status, tier, signals, evidence_text, prompt_tokens, completion_tokens, latency_ms = ladder_verdict(evidence)
            phase = 'submission'
            result = submit_with_retry({
                "jobId": job_id,
                "workerId": WORKER_ID,
                "evidenceText": evidence_text,
                "evidenceChecksum": canonical_checksum(tier_snapshot(evidence, tier)),
                "evidence": evidence,
                "status": status,
                "tierReached": tier,
                "financeSignals": signals if status == "TRADING_CONFIRMED" else [],
                "counterSignals": signals if status == "NON_TRADING" else [],
                "citedRefs": [],
                "languageGroup": V.language_group(evidence),
                "promptVersion": V.LADDER_PROMPT_VERSION,
                "modelVersion": QWEN_MODEL_VERSION,
                "latencyMs": latency_ms,
                "promptTokens": prompt_tokens,
                "completionTokens": completion_tokens,
            })
            print(f"[worker] job {job_id} -> route={result.get('routeAction')} tier={tier} duplicate={result.get('duplicate')}", flush=True)
        except Exception as exc:
            # No submission happened: the lease expires and the job is
            # reclaimed by stale-job recovery on the backend. Back off before
            # claiming more work so a sidecar outage cannot lease the queue.
            print(f"[worker] job {job_id} failed before submission: {exc} (lease will expire); backing off 30s", flush=True)
            time.sleep(30)
        finally:
            stop_event.set()


if __name__ == "__main__":
    main()
