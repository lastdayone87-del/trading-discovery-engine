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
import re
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

LADDER_SYSTEM_PROMPT = (
    "Classify the creator's primary focus. Topic only, any language. "
    "Market trading/investing focus = T. Unrelated or consumer-finance-only focus = N. "
    "If evidence is insufficient or conflicting reply U. Never guess. "
    'JSON only: {"v":"T|N|U","s":"<signals, max 3 short words>"}'
)
LADDER_PROMPT_VERSION = "qwen-ladder-v1"
NARROW_WORDS = ["trading", "trader", "forex", "futures", "options trading", "technical analysis",
                "price action", "order flow", "candlestick", "stocks", "crypto", "bitcoin",
                "day trading", "swing trading", "scalping", "intraday",
                "aktien", "börse", "acciones", "bolsa de valores", "bourse",
                "تداول", "أسهم", "فوركس", "بورصة", "акции", "биржа", "форекс", "трейдинг",
                "주식", "투자", "股票", "投资", "期货", "外汇", "株式", "先物", "トレード",
                "หุ้น", "เทรด", "ट्रेडिंग", "शेयर"]
UNRELATED_WORDS = ["minecraft", "gameplay", "walkthrough", "roblox", "fortnite", "recipe",
                   "cooking", "music video", "lyrics", "makeup", "vlog", "unboxing", "prank",
                   "anime", "manga", "sermon", "bible", "budgeting", "passive income",
                "سياحة", "سفر", "طعام", "طبخ", "رياضة", "موسيقى", "أزياء",
                "tourisme", "voyage", "cuisine", "turismo", "viaje", "cocina", "tourismus", "reisen", "kochen",
                "musique", "chanson", "football", "música", "deportes", "fútbol", "moda",
                "turystyka", "podróż", "kuchnia", "musik", "여행", "요리", "음악", "스포츠",
                "旅游", "烹饪", "菜谱", "音乐", "体育", "足球", "туризм", "кулинария", "музыка",
                "पर्यटन", "यात्रा", "खाना", "संगीत", "खेल", "turizm", "seyahat", "yemek",
                "wisata", "perjalanan", "memasak", "resep", "musik", "olahraga",
                "ท่องเที่ยว", "การเดินทาง", "อาหาร", "ดนตรี", "กีฬา", "du lịch", "nấu ăn", "âm nhạc"]


def _signal_score(text):
    lowered = str(text or "").lower()
    score = sum(3 for word in NARROW_WORDS if word in lowered)
    score += sum(3 for word in UNRELATED_WORDS if word in lowered)
    score += min(2, len(lowered) // 300)
    return score


def select_minimal(row):
    titles = row.get("titles") or []
    descriptions = row.get("descriptions") or []
    playlists = row.get("playlists") or []
    video_index, best = -1, -1
    for i in range(len(descriptions)):
        score = _signal_score(f"{titles[i] if i < len(titles) else ''} {descriptions[i]}")
        if score > best:
            best, video_index = score, i
    playlist_index, best_p = -1, -1
    for i, playlist in enumerate(playlists):
        score = _signal_score(playlist)
        if score > best_p:
            best_p, playlist_index = score, i
    return video_index, playlist_index


def ladder_user_text(row, tier):
    lines = []
    name = row.get("channel_name")
    if name:
        lines.append(f"Channel: {trunc(name, 120)}")
    if row.get("about"):
        lines.append(f"Bio: {trunc(row['about'], 300)}")
    ref = 0
    if tier in ("L1", "L2a", "L2b"):
        titles = [t for t in (row.get("titles") or []) if t][:6]
        if titles:
            lines.append("Titles:\n" + "\n".join(f"{ref + i}: {trunc(t, 160)}" for i, t in enumerate(titles)))
            ref += len(titles)
    if tier in ("L2a", "L2b"):
        video_index, playlist_index = select_minimal(row)
        descriptions = row.get("descriptions") or []
        if 0 <= video_index < len(descriptions):
            lines.append(f"Video description:\n{ref}: {trunc(descriptions[video_index], 400)}")
            ref += 1
        if tier == "L2b" and 0 <= playlist_index < len(row.get("playlists") or []):
            lines.append(f"Playlist:\n{ref}: {trunc(row['playlists'][playlist_index], 160)}")
    return "\n".join(lines)[:6000]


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


def call_sidecar(url, prompt_text, timeout_s=900, system_prompt=None, max_tokens=320):
    body = {
        "messages": [
            {"role": "system", "content": system_prompt or SYSTEM_PROMPT},
            {"role": "user", "content": prompt_text},
        ],
        "temperature": 0,
        "max_tokens": max_tokens,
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


FOCUS_CONTENT = {
    "LIVE_TRADING": "live_trading", "TRADING_EDUCATION": "education",
    "MARKET_ANALYSIS": "analysis_commentary", "MARKET_NEWS": "analysis_commentary",
    "SIGNALS_COMMUNITY": "signals_community", "PLATFORM_BROKER": "platform",
    "INVESTING_EDUCATION": "investing", "PERSONAL_FINANCE": "personal_finance",
    "BUSINESS_GENERAL": "business_general", "UNRELATED": "unrelated", "OTHER": "other",
}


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
        if "|sparse|" in rec["stratum_key"] or rec["stratum_key"].endswith("|sparse"):
            # Production direct authority requires sufficient evidence; sparse
            # strata never apply direct decisions, so exclude them from matrix.
            continue
        # Mirror production policy gates: uncited or signal-free verdicts and
        # self-contradictory focus never count as direct decisions.
        is_ladder_record = bool(rec.get("tier_reached"))
        rendered = min(rec.get("title_count", 0), 12) + min(rec.get("description_count", 0), 3) + min(rec.get("playlist_count", 0), 8)
        refs = rec.get("citedRefs") or []
        cited_ok = bool(refs) and all(isinstance(r, int) and 0 <= r < max(rendered, 1) for r in refs)
        if is_ladder_record:
            # Ladder contract carries signals, not citations: the structural
            # gate already required signals at record time.
            cited_ok = bool(rec.get("financeSignals") or rec.get("counterSignals"))
        focus = str(rec.get("primaryFocus") or "").upper()
        trading_focuses = {"LIVE_TRADING", "TRADING_EDUCATION", "MARKET_ANALYSIS", "MARKET_NEWS", "SIGNALS_COMMUNITY", "PLATFORM_BROKER", "INVESTING_EDUCATION"}
        if rec["status"] == "TRADING_CONFIRMED":
            if not cited_ok or not (rec.get("financeSignals") or []) or (focus not in trading_focuses and not is_ladder_record):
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



def _has_narrow_text(text):
    lowered = str(text or "").lower()
    for word in NARROW_WORDS:
        if word.isascii():
            if re.search(r"(?<![a-z0-9])" + re.escape(word) + r"(?![a-z0-9])", lowered):
                return True
        elif word in lowered:
            return True
    return False


def run_ladder_row(row, args, waited):
    """One ladder evaluation; returns a record shaped like the full-path records."""
    started = time.time()
    total_prompt = 0
    total_completion = 0
    tier_reached = "L0"
    status = None
    signals = []
    # L0: bio only, only when usable (substantial or decisive signal present).
    bio = str(row.get("about") or "")
    bio_text = f"{row.get('channel_name') or ''} {bio}"
    narrow = any(word in bio_text.lower() for word in NARROW_WORDS)
    unrelated = any(word in bio_text.lower() for word in UNRELATED_WORDS)
    usable = len(bio.strip()) >= 40 or narrow or unrelated
    if usable and not (narrow and unrelated):
        parsed, latency, usage = call_sidecar(args.url, ladder_user_text(row, "L0"), system_prompt=LADDER_SYSTEM_PROMPT, max_tokens=48)
        total_prompt += usage.get("prompt_tokens") or 0
        total_completion += usage.get("completion_tokens") or 0
        ladder_parsed = parse_ladder_row(parsed)
        if ladder_parsed and ladder_parsed["status"] == "TRADING_CONFIRMED" and ladder_parsed["signals"] and _has_narrow_text(ladder_user_text(row, "L0")):
            signals = ladder_parsed["signals"]
            return _ladder_record(row, args, "TRADING_CONFIRMED", tier_reached, signals, total_prompt, total_completion, round(time.time() - started, 1), waited)
        if ladder_parsed and ladder_parsed["status"] == "NON_TRADING":
            status = "NON_TRADING"
            signals = ladder_parsed["signals"]
            # Bio-only NT is never direct: escalate evidence, then cloud.
    # L1: + titles
    tier_reached = "L1"
    parsed, latency, usage = call_sidecar(args.url, ladder_user_text(row, "L1"), system_prompt=LADDER_SYSTEM_PROMPT, max_tokens=64)
    total_prompt += usage.get("prompt_tokens") or 0
    total_completion += usage.get("completion_tokens") or 0
    ladder_parsed = parse_ladder_row(parsed)
    if ladder_parsed and ladder_parsed["status"] == "TRADING_CONFIRMED" and ladder_parsed["signals"] and _has_narrow_text(ladder_user_text(row, "L1")):
        return _ladder_record(row, args, "TRADING_CONFIRMED", tier_reached, ladder_parsed["signals"], total_prompt, total_completion, round(time.time() - started, 1), waited)
    if ladder_parsed and ladder_parsed["status"] == "NON_TRADING":
        status = "NON_TRADING"
        signals = ladder_parsed["signals"]
    elif not ladder_parsed or ladder_parsed["status"] == "UNCERTAIN":
        status = None
        signals = []
    # L2a: + one best video description; L2b: + one best playlist if needed.
    for tier in ("L2a", "L2b"):
        tier_reached = tier
        parsed, latency, usage = call_sidecar(args.url, ladder_user_text(row, tier), system_prompt=LADDER_SYSTEM_PROMPT, max_tokens=64)
        total_prompt += usage.get("prompt_tokens") or 0
        total_completion += usage.get("completion_tokens") or 0
        ladder_parsed = parse_ladder_row(parsed)
        if ladder_parsed and ladder_parsed["status"] == "TRADING_CONFIRMED" and ladder_parsed["signals"] and _has_narrow_text(ladder_user_text(row, tier)):
            return _ladder_record(row, args, "TRADING_CONFIRMED", tier, ladder_parsed["signals"], total_prompt, total_completion, round(time.time() - started, 1), waited)
        if ladder_parsed and ladder_parsed["status"] == "NON_TRADING":
            status = "NON_TRADING"
            signals = ladder_parsed["signals"]
        elif not ladder_parsed or ladder_parsed["status"] == "UNCERTAIN":
            status = None
            signals = []
        if tier == "L2a" and select_minimal(row)[1] < 0:
            break
    return _ladder_record(row, args, status, tier_reached, signals, total_prompt, total_completion, round(time.time() - started, 1), waited)


def parse_ladder_row(parsed):
    if not isinstance(parsed, dict):
        return None
    raw_verdict = str(parsed.get("v") or parsed.get("verdict") or parsed.get("status") or "").upper()
    aliases = {"T": "TRADING_CONFIRMED", "TC": "TRADING_CONFIRMED", "TRADING": "TRADING_CONFIRMED",
               "N": "NON_TRADING", "NT": "NON_TRADING", "NON_TRADING": "NON_TRADING", "UNRELATED": "NON_TRADING",
               "U": "UNCERTAIN", "UNCERTAIN": "UNCERTAIN"}
    status = aliases.get(raw_verdict)
    if not status:
        return None
    signals_raw = parsed.get("s") or parsed.get("signals") or ""
    if isinstance(signals_raw, list):
        signals = [str(x).strip().lower() for x in signals_raw if str(x).strip()][:3]
    else:
        signals = [x.strip().lower() for x in str(signals_raw).split(",") if x.strip()][:3]
    return {"status": status, "signals": signals}



def tier_sufficiency(row, tier):
    titles = [t for t in (row.get("titles") or []) if str(t or "").strip()]
    descriptions = [d for d in (row.get("descriptions") or []) if str(d or "").strip()]
    desc_len = len(str(row.get("about") or "").strip())
    has_desc = bool(descriptions)
    if tier == "L0":
        titles, descriptions = [], []
        has_desc = False
    elif tier == "L1":
        titles, descriptions = titles[:6], []
        has_desc = False
    else:
        titles, descriptions = titles[:6], descriptions[:3]
    if len(titles) >= 6 and (desc_len >= 300 or has_desc):
        return "rich"
    if len(titles) >= 3 or desc_len >= 150:
        return "medium"
    return "sparse"


def _ladder_record(row, args, status, tier_reached, signals, prompt_tokens, completion_tokens, latency, waited):
    return {
        "channel_id": row["channel_id"],
        "prod_label": row.get("prod_label"),
        "status": status,
        "tier_reached": tier_reached,
        "primaryFocus": None,
        "financeSignals": signals if status == "TRADING_CONFIRMED" else [],
        "counterSignals": signals if status == "NON_TRADING" else [],
        "citedRefs": [],
        "title_count": len([t for t in (row.get("titles") or []) if str(t or "").strip()]),
        "description_count": len([d for d in (row.get("descriptions") or []) if str(d or "").strip()]),
        "playlist_count": len([p for p in (row.get("playlists") or []) if str(p or "").strip()]),
        "stratum_key": f"ladder:{tier_reached}|{language_group(row)}|{tier_sufficiency(row, tier_reached)}",
        "latency_s": latency,
        "gate_wait_s": waited,
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "prompt_version": LADDER_PROMPT_VERSION,
        "sample_sha": hashlib.sha256(open(args.sample, "rb").read()).hexdigest(),
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--sample", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--matrix", required=True)
    parser.add_argument("--limit", type=int, default=300)
    parser.add_argument("--url", default="http://127.0.0.1:8099/v1/chat/completions")
    parser.add_argument("--ladder", action="store_true", help="run L0->L1->L2 minimal-evidence ladder instead of full projection")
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
                if rec.get("status") and rec.get("prompt_version") == (LADDER_PROMPT_VERSION if args.ladder else "qwen-classify-v4") and rec.get("sample_sha") == sample_sha:
                    done_ids.add(rec["channel_id"])
                results.append(rec)
            except Exception:
                pass

    with open(args.out, "a") as out_fh:
        for index, row in enumerate(picked):
            if row["channel_id"] in done_ids:
                continue
            if args.ladder:
                waited = load_gate()
                try:
                    rec = run_ladder_row(row, args, waited)
                except Exception as exc:
                    rec = {"channel_id": row["channel_id"], "prod_label": row.get("prod_label"), "status": None,
                           "tier_reached": "ERROR", "error": str(exc)[:300], "stratum_key": "ladder:ERROR|unknown|sparse",
                           "financeSignals": [], "counterSignals": [], "citedRefs": [], "title_count": 0,
                           "description_count": 0, "playlist_count": 0, "prompt_tokens": 0, "completion_tokens": 0,
                           "latency_s": None, "gate_wait_s": waited,
                           "prompt_version": LADDER_PROMPT_VERSION,
                           "sample_sha": hashlib.sha256(open(args.sample, "rb").read()).hexdigest(),
                           "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
                    print(f"[error] {row['channel_id']}: {exc}", flush=True)
                out_fh.write(json.dumps(rec) + "\n")
                out_fh.flush()
                results.append(rec)
                print(f"[{index + 1}/{len(picked)}] {row['channel_id']} prod={row.get('prod_label')} ladder={rec.get('status')}@{rec.get('tier_reached')} lat={rec.get('latency_s')}s gate={waited}s", flush=True)
                if len(results) % 25 == 0:
                    write_matrix(results, args.matrix)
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
