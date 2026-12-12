#!/usr/bin/env python3
"""Build the ladder validation matrix from a ladder300 results file.

Emits only strata meeting the direct-authority statistical gates
(precision >= 0.95 on >=30 reference predictions) against production labels
(proxy references; UNCERTAIN/NEEDS_REVIEW production labels are excluded
from denominators). Output is consumed via QWEN_LADDER_VALIDATION_MATRIX_JSON.
"""
import collections
import json
import sys


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else "/tmp/opencode/ladder300.jsonl"
    dst = sys.argv[2] if len(sys.argv) > 2 else "scripts/qwenLadderMatrix.json"
    rows = [json.loads(line) for line in open(src) if line.strip()]
    stats = collections.defaultdict(lambda: {"tc_pred": 0, "tc_ok": 0, "nt_pred": 0, "nt_ok": 0})
    for rec in rows:
        if rec.get("prod_label") not in ("TRADING_CONFIRMED", "NON_TRADING"):
            continue
        key = rec.get("stratum_key") or ""
        if rec.get("status") == "TRADING_CONFIRMED":
            stats[key]["tc_pred"] += 1
            if rec["prod_label"] == "TRADING_CONFIRMED":
                stats[key]["tc_ok"] += 1
        elif rec.get("status") == "NON_TRADING":
            stats[key]["nt_pred"] += 1
            if rec["prod_label"] == "NON_TRADING":
                stats[key]["nt_ok"] += 1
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
    with open(dst, "w") as fh:
        json.dump(matrix, fh, indent=2, sort_keys=True)
    print(f"wrote {len(matrix)} qualifying strata to {dst}")


if __name__ == "__main__":
    main()
