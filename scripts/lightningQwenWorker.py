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
import re
import socket
import ssl
import threading
import time
import urllib.error
import urllib.request

import qwenStratumValidation as V

def _is_self_signed_cert(path):
    """True when the PEM is a self-signed leaf (subject == issuer).

    Only such an exact-cert pin may relax hostname checking (the prod
    Traefik default cert is self-signed and SAN-less). A CA bundle keeps
    full hostname verification.
    """
    try:
        decoded = ssl._ssl._test_decode_cert(path)
    except Exception:
        return False
    return decoded.get("subject") == decoded.get("issuer")


def _ssl_context():
    """TLS context for the backend connection; verification is never off.

    * QWEN_SSL_CERT_FILE, when set, must exist (fail loudly instead of
      silently falling back to different trust roots).
    * A configured CA file keeps hostname verification on, so a cert for
      another hostname signed by that CA still cannot receive the token.
    * Hostname checking is relaxed only for a self-signed leaf pin
      (subject == issuer, e.g. ./traefik-default-cert.pem), where the pinned
      cert itself is the trust decision and the cert carries no SAN.
    * Unpinned: honor SSL_CERT_FILE, then the system bundle, then Python
      defaults.
    """
    here = os.path.dirname(os.path.abspath(__file__))
    explicit = os.environ.get("QWEN_SSL_CERT_FILE")
    if explicit and not os.path.exists(explicit):
        raise RuntimeError(f"QWEN_SSL_CERT_FILE is set but does not exist: {explicit}")
    candidates = [explicit, os.path.join(here, "traefik-default-cert.pem")]
    for path in candidates:
        if path and os.path.exists(path):
            ctx = ssl.create_default_context(cafile=path)
            if _is_self_signed_cert(path):
                ctx.check_hostname = False
            return ctx
    env_bundle = os.environ.get("SSL_CERT_FILE")
    if env_bundle and os.path.exists(env_bundle):
        return ssl.create_default_context(cafile=env_bundle)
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


# ECMAScript whitespace (WhiteSpace + LineTerminator + BOM), matching the
# backend's /\s+/g and trim() semantics in canonicalContent.
JS_WHITESPACE = re.compile(
    "[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+"
)


def _utf16_sort_key(value):
    # JS Array.sort compares UTF-16 code units; Python compares code points.
    # UTF-16BE byte order is exactly code-unit order.
    return value.encode("utf-16-be", errors="surrogatepass")


def _js_json_string(value):
    """Serialize one string exactly like JSON.stringify (V8).

    Raw UTF-8 for well-formed characters; lone surrogates are emitted as
    lowercase unicode escapes instead of raising UnicodeEncodeError.
    """
    out = ['"']
    for ch in str(value):
        code = ord(ch)
        if ch == '"':
            out.append('\\"')
        elif ch == "\\":
            out.append("\\\\")
        elif ch == "\b":
            out.append("\\b")
        elif ch == "\f":
            out.append("\\f")
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        elif code < 0x20 or 0xD800 <= code <= 0xDFFF:
            out.append(f"\\u{code:04x}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def canonical_checksum(evidence):
    def canon(text):
        normalized = unicodedata.normalize("NFKC", str(text or "")) if text is not None else ""
        collapsed = JS_WHITESPACE.sub(" ", normalized)
        return collapsed.strip(" ").lower()

    def canon_set(values):
        # Multiset semantics (duplicates preserved), matching TS canonicalSet,
        # sorted by UTF-16 code units like JS Array.sort.
        items = []
        for v in values or []:
            c = canon(v)
            if c:
                items.append(c)
        return sorted(items, key=_utf16_sort_key)

    languages = sorted(
        {str(c).lower().split("-")[0].split("_")[0] for c in (evidence.get("languages") or []) if c},
        key=_utf16_sort_key,
    )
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
    # pinnedComment, languages), compact separators, V8 string escaping.
    parts = []
    for key, value in payload.items():
        encoded_key = _js_json_string(key)
        if isinstance(value, list):
            encoded_value = "[" + ",".join(_js_json_string(item) for item in value) + "]"
        else:
            encoded_value = _js_json_string(value)
        parts.append(encoded_key + ":" + encoded_value)
    return hashlib.sha256(("{" + ",".join(parts) + "}").encode("utf-8")).hexdigest()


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
