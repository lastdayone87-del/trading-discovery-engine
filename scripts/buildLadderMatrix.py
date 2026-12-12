#!/usr/bin/env python3
"""Build the ladder validation matrix from a ladder300 results file.

Emits only strata meeting the direct-authority statistical gates
(precision >= 0.95 on >=30 reference predictions) against production labels
(proxy references; UNCERTAIN/NEEDS_REVIEW production labels are excluded
from denominators). Output is consumed via QWEN_LADDER_VALIDATION_MATRIX_JSON.

Counting mirrors production policy gates in
scripts/qwenStratumValidation.py:write_matrix: sparse strata are excluded,
uncited/signal-free verdicts never count, TC requires finance signals and
fails the conflict rule when counter-signals reach finance signals, NT
requires counter-signals, no finance signals, and a non-trading focus.
Ladder records carry signals instead of citations/focus.

Additionally emits the user-approved pooled L0 TC entry
``ladder:L0|*|*`` (62/64 = 96.88% sparse-excluded on the 300-channel ladder run; Wilson
lower bound 0.895, explicitly accepted by the operator on 2026-12-12).
Production L0 sufficiency is computed on bio-only snapshots, so exact
rich/medium keys from channel-level validation sufficiency cannot match;
the pooled wildcard is the authorized route. No other pooled entries are
emitted without separate operator approval.
"""
import collections
import json
import sys

TRADING_FOCUSES = {
    "LIVE_TRADING", "TRADING_EDUCATION", "MARKET_ANALYSIS", "MARKET_NEWS",
    "SIGNALS_COMMUNITY", "PLATFORM_BROKER", "INVESTING_EDUCATION",
}


def gated_prediction(rec):
    """Return ("TC"|"NT", correct) mirroring write_matrix, or None."""
    if rec.get("prod_label") not in ("TRADING_CONFIRMED", "NON_TRADING"):
        return None
    key = rec.get("stratum_key") or ""
    # Sparse sits mid-key for full-path strata (lang|sparse|content) and at
    # the end for ladder keys (ladder:L0|en|sparse) — match either position.
    if "sparse" in key.split("|"):
        return None
    fin = rec.get("financeSignals") or []
    cnt = rec.get("counterSignals") or []
    is_ladder = bool(rec.get("tier_reached"))
    rendered = (min(rec.get("title_count", 0), 12)
                + min(rec.get("description_count", 0), 3)
                + min(rec.get("playlist_count", 0), 8))
    refs = rec.get("citedRefs") or []
    cited_ok = bool(refs) and all(
        isinstance(r, int) and not isinstance(r, bool) and 0 <= r < max(rendered, 1)
        for r in refs)
    if is_ladder:
        cited_ok = bool(fin or cnt)
    focus = str(rec.get("primaryFocus") or "").upper()
    if rec.get("status") == "TRADING_CONFIRMED":
        if not cited_ok or not fin or (focus not in TRADING_FOCUSES and not is_ladder):
            return None
        if len(cnt) >= max(1, len(fin)):
            return None
        return ("TC", rec["prod_label"] == "TRADING_CONFIRMED")
    if rec.get("status") == "NON_TRADING":
        if not cited_ok or not cnt or fin or focus in TRADING_FOCUSES:
            return None
        return ("NT", rec["prod_label"] == "NON_TRADING")
    return None


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else "/tmp/opencode/ladder300.jsonl"
    dst = sys.argv[2] if len(sys.argv) > 2 else "scripts/qwenLadderMatrix.json"
    rows = [json.loads(line) for line in open(src) if line.strip()]
    stats = collections.defaultdict(lambda: {"tc_pred": 0, "tc_ok": 0, "nt_pred": 0, "nt_ok": 0})
    pooled_l0_tc = {"pred": 0, "ok": 0}
    for rec in rows:
        gated = gated_prediction(rec)
        if gated is None:
            continue
        key = rec.get("stratum_key") or ""
        if gated[0] == "TC":
            stats[key]["tc_pred"] += 1
            stats[key]["tc_ok"] += int(gated[1])
            if rec.get("tier_reached") == "L0":
                pooled_l0_tc["pred"] += 1
                pooled_l0_tc["ok"] += int(gated[1])
        else:
            stats[key]["nt_pred"] += 1
            stats[key]["nt_ok"] += int(gated[1])
    matrix = {}
    for key, b in sorted(stats.items()):
        entry = {}
        if b["tc_pred"] >= 30 and b["tc_ok"] / b["tc_pred"] >= 0.95:
            entry["tcPrecision"] = round(b["tc_ok"] / b["tc_pred"], 4)
            entry["tcSample"] = b["tc_pred"]
        if b["nt_pred"] >= 30 and b["nt_ok"] / b["nt_pred"] >= 0.95:
            entry["ntPrecision"] = round(b["nt_ok"] / b["nt_pred"], 4)
            entry["ntSample"] = b["nt_pred"]
        if entry:
            matrix[key] = entry
    # User-approved pooled L0 TC route (see module docstring).
    if pooled_l0_tc["pred"] >= 30 and pooled_l0_tc["ok"] / pooled_l0_tc["pred"] >= 0.95:
        matrix["ladder:L0|*|*"] = {
            "tcPrecision": round(pooled_l0_tc["ok"] / pooled_l0_tc["pred"], 4),
            "tcSample": pooled_l0_tc["pred"],
        }
    with open(dst, "w") as fh:
        json.dump(matrix, fh, indent=2, sort_keys=True)
    print(f"wrote {len(matrix)} qualifying strata to {dst}")


if __name__ == "__main__":
    main()
