#!/usr/bin/env python3
"""Stratified Qwen validation runner (standalone, stdlib only).

Runs the production Qwen prompt + full stored-evidence projection against the
sidecar for a stratified historical sample, resumably, behind a load gate.
Writes per-call results JSONL and a stratum validation matrix JSON:

  tcPrecision = P(prod=TRADING_CONFIRMED | pred=TRADING_CONFIRMED) over
                channels whose production label is TC or NT (reference set)
  ntPrecision likewise. UNCERTAIN/NEEDS_REVIEW production labels are not
  treated as truth; they are reported separately as agreement only.

Usage:
  qwenStratumValidation.py --sample historical.json --out results.jsonl \
      --matrix matrix.json --limit 300 [--url http://127.0.0.1:8099/v1/chat/completions]
"""
import argparse
import hashlib
import json
import os
import time
import urllib.request
import urllib.error

SYSTEM_PROMPT = "\n".join([
    "You classify a YouTube creator's PRIMARY focus. Judge topic focus only — never quality, ethics, or whether content is good advice.",
    "TRADING_CONFIRMED means the primary focus is trading or investing markets: instruments, exchanges, chart/market analysis, execution, trading education, platforms/brokers, or trading community — in ANY language or script. Titles and bio in any language count equally; finance terms in any language are evidence.",
    "Market commentary, market news and trade reviews/roasts by a trader about markets or their own trades are trading-relevant. General commentary/news that merely mentions money, business or celebrities is not.",
    "NON_TRADING means the primary focus is unrelated (gaming, cooking, music, beauty, sports, travel, general education, religion, automotive, comedy) or consumer finance with no market-instrument focus (budgeting, debt payoff, credit cards, savings tips, make-money-online).",
    "Scam warnings or signal-quality criticism do not change topic focus by themselves.",
    "If the evidence is genuinely insufficient or signals conflict, output UNCERTAIN. Never guess.",
    "Raw confidence is not used for decisions; rely on the cited signals.",
    'Reply with ONE JSON object only: {"status":"TRADING_CONFIRMED|NON_TRADING|UNCERTAIN","primaryFocus":"LIVE_TRADING|TRADING_EDUCATION|MARKET_ANALYSIS|MARKET_NEWS|SIGNALS_COMMUNITY|PLATFORM_BROKER|INVESTING_EDUCATION|PERSONAL_FINANCE|BUSINESS_GENERAL|UNRELATED|OTHER","financeSignals":["..."],"counterSignals":["..."],"citedRefs":[0],"confidence":0}',
])

FOCUS_CONTENT = {
    "LIVE_TRADING": "live_trading", "TRADING_EDUCATION": "education",
    "MARKET_ANALYSIS": "analysis_commentary", "MARKET_NEWS": "analysis_commentary",
    "SIGNALS_COMMUNITY": "signals_community", "PLATFORM_BROKER": "platform",
    "INVESTING_EDUCATION": "investing", "PERSONAL_FINANCE": "personal_finance",
    "BUSINESS_GENERAL": "business_general", "UNRELATED": "unrelated", "OTHER": "other",
}


def trunc(text, limit):
    text = " ".join(str(text or "").split())
    return text[:limit] + "…" if len(text) > limit else text


def user_text(row):
    lines = []
    if row.get("channel_name"):
        lines.append(f"Channel: {trunc(row['channel_name'], 200)}")
    if row.get("about"):
        lines.append(f"About: {trunc(row['about'], 1000)}")
    titles = [t for t in (row.get("titles") or []) if t][:12]
    descriptions = [d for d in (row.get("descriptions") or []) if d][:3]
    playlists = [p for p in (row.get("playlists") or []) if p][:8]
    # Continuous numbering across lists, exactly like production policy.ts.
    ref = 0
    if titles:
        lines.append("Recent video titles:\n" + "\n".join(f"{ref + i}: {trunc(t, 200)}" for i, t in enumerate(titles)))
        ref += len(titles)
    if descriptions:
        lines.append("Video descriptions:\n" + "\n".join(f"{ref + i}: {trunc(d, 300)}" for i, d in enumerate(descriptions)))
        ref += len(descriptions)
    if playlists:
        lines.append("Playlists:\n" + "\n".join(f"{ref + i}: {trunc(p, 120)}" for i, p in enumerate(playlists)))
    pinned = row.get("pinned_comment") or row.get("pinnedComment")
    if pinned:
        lines.append(f"Pinned comment: {trunc(pinned, 500)}")
    joined = "\n".join(lines)
    return joined[:6000]


def sufficiency(row):
    titles = len([t for t in (row.get("titles") or []) if str(t or "").strip()])
    desc_len = len(str(row.get("about") or "").strip())
    has_desc = any(str(d or "").strip() for d in (row.get("descriptions") or []))
    if titles >= 6 and (desc_len >= 300 or has_desc):
        return "rich"
    if titles >= 3 or desc_len >= 150:
        return "medium"
    return "sparse"


def language_group(row):
    codes = []
    for lang in (row.get("languages") or []):
        code = str(lang or "").lower().split("-")[0].split("_")[0]
        if code and code not in codes:
            codes.append(code)
    if not codes:
        return "unknown"
    return "mixed" if len(codes) > 1 else codes[0]


def load_gate(max_load=6.0, force_after_s=1800):
    waited = 0
    while True:
        try:
            load1 = float(open("/proc/loadavg").read().split()[0])
        except Exception:
            return waited
        if load1 <= max_load or waited >= force_after_s:
            return waited
        time.sleep(15)
        waited += 15


def call_sidecar(url, prompt_text, timeout_s=900):
    body = {
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": prompt_text},
        ],
        "temperature": 0,
        "max_tokens": 320,
        "response_format": {"type": "json_object"},
    }
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    started = time.time()
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        payload = json.load(resp)
    content = payload["choices"][0]["message"]["content"] or ""
    usage = payload.get("usage") or {}
    parsed = None
    try:
        parsed = json.loads(content)
    except Exception:
        start, end = content.find("{"), content.rfind("}")
        if start >= 0 and end > start:
            try:
                parsed = json.loads(content[start:end + 1])
            except Exception:
                parsed = None
    if not isinstance(parsed, dict):
        parsed = None
    return parsed, round(time.time() - started, 1), usage


def stratum_of(row, parsed):
    focus = str((parsed or {}).get("primaryFocus") or "OTHER").upper()
    return f"{language_group(row)}|{sufficiency(row)}|{FOCUS_CONTENT.get(focus, 'other')}"


def write_matrix(results, matrix_path):
    stats = {}
    for rec in results:
        key = rec["stratum_key"]
        bucket = stats.setdefault(key, {"tc_pred": 0, "tc_correct": 0, "nt_pred": 0, "nt_correct": 0})
        if rec["prod_label"] not in ("TRADING_CONFIRMED", "NON_TRADING"):
            continue
        if "|sparse|" in rec["stratum_key"]:
            # Production direct authority requires sufficient evidence; sparse
            # strata never apply direct decisions, so exclude them from matrix.
            continue
        # Mirror production policy gates: uncited or signal-free verdicts and
        # self-contradictory focus never count as direct decisions.
        rendered = min(rec.get("title_count", 0), 12) + min(rec.get("description_count", 0), 3) + min(rec.get("playlist_count", 0), 8)
        refs = rec.get("citedRefs") or []
        cited_ok = bool(refs) and all(isinstance(r, int) and 0 <= r < max(rendered, 1) for r in refs)
        focus = str(rec.get("primaryFocus") or "").upper()
        trading_focuses = {"LIVE_TRADING", "TRADING_EDUCATION", "MARKET_ANALYSIS", "MARKET_NEWS", "SIGNALS_COMMUNITY", "PLATFORM_BROKER", "INVESTING_EDUCATION"}
        if rec["status"] == "TRADING_CONFIRMED":
            if not cited_ok or not (rec.get("financeSignals") or []) or focus not in trading_focuses:
                continue
            # Production conflict rule: counter-signals at/over finance signals -> CLOUD.
            if len(rec.get("counterSignals") or []) >= max(1, len(rec.get("financeSignals") or [])):
                continue
            bucket["tc_pred"] += 1
            if rec["prod_label"] == "TRADING_CONFIRMED":
                bucket["tc_correct"] += 1
        elif rec["status"] == "NON_TRADING":
            if not cited_ok or not (rec.get("counterSignals") or []) or (rec.get("financeSignals") or []) or focus in trading_focuses:
                continue
            bucket["nt_pred"] += 1
            if rec["prod_label"] == "NON_TRADING":
                bucket["nt_correct"] += 1
    matrix = {}
    for key, b in stats.items():
        entry = {}
        if b["tc_pred"] > 0:
            entry["tcPrecision"] = round(b["tc_correct"] / b["tc_pred"], 4)
            entry["tcSample"] = b["tc_pred"]
        if b["nt_pred"] > 0:
            entry["ntPrecision"] = round(b["nt_correct"] / b["nt_pred"], 4)
            entry["ntSample"] = b["nt_pred"]
        matrix[key] = entry
    with open(matrix_path, "w") as fh:
        json.dump(matrix, fh, indent=2, sort_keys=True)
    return matrix


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--sample", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--matrix", required=True)
    parser.add_argument("--limit", type=int, default=300)
    parser.add_argument("--url", default="http://127.0.0.1:8099/v1/chat/completions")
    args = parser.parse_args()

    raw = open(args.sample).read()
    try:
        rows = json.loads(raw)
    except Exception:
        line = next((entry for entry in raw.split("\n") if entry.strip().startswith("[")), None)
        if not line:
            raise SystemExit(f"--sample is not a JSON array: {args.sample}")
        rows = json.loads(line)
    # Stratify by production label x language group x evidence sufficiency
    # (content-type is an outcome, known only after classification). Round-robin
    # across strata so the picked sample covers the matrix keys directly.
    by_stratum = {}
    for row in rows:
        key = (row["prod_label"], language_group(row), sufficiency(row))
        by_stratum.setdefault(key, []).append(row)
    for bucket in by_stratum.values():
        bucket.sort(key=lambda r: hashlib.md5(r["channel_id"].encode()).hexdigest())
    picked = []
    strata = sorted(by_stratum)
    while len(picked) < args.limit and any(by_stratum.values()):
        for key in strata:
            bucket = by_stratum.get(key) or []
            if bucket and len(picked) < args.limit:
                picked.append(bucket.pop(0))

    sample_sha = hashlib.sha256(open(args.sample, "rb").read()).hexdigest()
    done_ids = set()
    results = []
    if os.path.exists(args.out):
        for entry in open(args.out):
            try:
                rec = json.loads(entry)
                if rec.get("status") and rec.get("prompt_version") == "qwen-classify-v4" and rec.get("sample_sha") == sample_sha:
                    done_ids.add(rec["channel_id"])
                results.append(rec)
            except Exception:
                pass

    with open(args.out, "a") as out_fh:
        for index, row in enumerate(picked):
            if row["channel_id"] in done_ids:
                continue
            waited = load_gate()
            text = user_text(row)
            try:
                parsed, latency, usage = call_sidecar(args.url, text)
            except Exception as exc:
                parsed, latency, usage = None, None, {}
                print(f"ERROR {row['channel_id']}: {exc}", flush=True)
            status_raw = str((parsed or {}).get("status") or "").upper().replace("-", "_").replace(" ", "_")
            status_aliases = {"TRADING": "TRADING_CONFIRMED", "CONFIRMED": "TRADING_CONFIRMED", "NOT_TRADING": "NON_TRADING", "UNRELATED": "NON_TRADING", "AMBIGUOUS": "UNCERTAIN", "NEEDS_REVIEW": "UNCERTAIN"}
            status_raw = status_aliases.get(status_raw, status_raw)
            status = status_raw if status_raw in ("TRADING_CONFIRMED", "NON_TRADING", "UNCERTAIN") else None
            rec = {
                "channel_id": row["channel_id"],
                "prod_label": row.get("prod_label"),
                "status": status,
                "primaryFocus": (parsed or {}).get("primaryFocus"),
                "stratum_key": stratum_of(row, parsed),
                "latency_s": latency,
                "gate_wait_s": waited,
                "financeSignals": (parsed or {}).get("financeSignals") or [],
                "counterSignals": (parsed or {}).get("counterSignals") or [],
                "citedRefs": (parsed or {}).get("citedRefs") or [],
                "title_count": len([t for t in (row.get("titles") or []) if str(t or "").strip()]),
                "description_count": len([d for d in (row.get("descriptions") or []) if str(d or "").strip()]),
                "playlist_count": len([p for p in (row.get("playlists") or []) if str(p or "").strip()]),
                "prompt_tokens": usage.get("prompt_tokens"),
                "completion_tokens": usage.get("completion_tokens"),
                "prompt_version": "qwen-classify-v4",
                "sample_sha": sample_sha,
                "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            }
            out_fh.write(json.dumps(rec) + "\n")
            out_fh.flush()
            results.append(rec)
            print(f"[{index + 1}/{len(picked)}] {row['channel_id']} prod={row.get('prod_label')} qwen={status} lat={latency}s gate={waited}s", flush=True)
            if len(results) % 25 == 0:
                write_matrix(results, args.matrix)
    write_matrix(results, args.matrix)
    print(f"DONE results={len(results)} matrix={args.matrix}")


if __name__ == "__main__":
    main()
