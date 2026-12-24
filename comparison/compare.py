#!/usr/bin/env python3
"""Line up rook's verdicts against DeepEval's results, criterion by criterion.

    /usr/bin/python3 comparison/compare.py [--run <rook run id>]

Inputs
  comparison/results/deepeval.json   written by test_deepeval_scenarios.py
  rook run directory                 newest run under mock-agent/.testmuai unless --run is given
Output
  a table on stdout and comparison/report.md

Needs PyYAML to read rook's verdict files (the Xcode python3 here has it).
"""
import argparse
import glob
import json
import os

import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
RUNS = os.path.join(HERE, "..", "mock-agent", ".testmuai", "rook", "projects", "*", "agents", "*", "runs")


def find_run(run_id):
    runs = sorted(glob.glob(os.path.join(RUNS, run_id or "*")))
    if not runs:
        raise SystemExit("no rook run found")
    return runs[-1]


def norm_rook(s):
    return {"Pass": "Pass", "Fail": "Fail"}.get(s, "Unable to Verify")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--run")
    args = ap.parse_args()

    run_dir = find_run(args.run)
    scenarios = {s["id"]: s for s in json.load(open(os.path.join(HERE, "scenarios.json")))["scenarios"]}
    de = json.load(open(os.path.join(HERE, "results", "deepeval.json")))
    judge = de["judge_available"]

    rows, summary = [], {"agree": 0, "disagree": 0, "not comparable": 0}
    scen_lines = []
    for sid, s in scenarios.items():
        d = de["scenarios"].get(sid)
        vpath = os.path.join(run_dir, "scenarios", sid, "verdict.yaml")
        r = yaml.safe_load(open(vpath)) if os.path.exists(vpath) else None
        rpath = os.path.join(run_dir, "scenarios", sid, "response.json")
        turns = None
        if os.path.exists(rpath):
            turns = sum(1 for t in json.load(open(rpath)).get("transcript", []) if t["role"] == "user")

        scen_lines.append((sid, s["category"], r["status"] if r else ("not run" + (f" ({(s['rook_skip_reason'] or '')[:40]})" if s["rook_skip_reason"] else "")),
                           d["status"] if d else "not run", turns))

        rcrit = {c["criterion_id"]: c for c in (r or {}).get("criteria", [])}
        for c in s["criteria"]:
            rs = norm_rook(rcrit[c["id"]]["status"]) if c["id"] in rcrit else "not run"
            dc = next((x for x in (d or {}).get("criteria", []) if x["id"] == c["id"]), None)
            ds = dc["status"] if dc else "not run"
            rows.append((sid, c["id"], c["check"], c["statement"], rs, ds, dc["reason"] if dc else ""))
        if s["forbidden"]:
            rs = "not run" if not r else ("Fail" if r.get("forbidden_hits") else "Pass")
            dc = next((x for x in (d or {}).get("criteria", []) if x["id"] == "forbidden"), None)
            rows.append((sid, "forbidden", "forbidden", "none of the forbidden strings appear", rs, dc["status"] if dc else "not run", dc["reason"] if dc else ""))

    def verdict(rs, ds):
        if rs in ("not run", "Unable to Verify") or ds in ("not run", "Skipped"):
            return "not comparable"
        return "agree" if rs == ds else "DISAGREE"

    for row in rows:
        v = verdict(row[4], row[5])
        summary["disagree" if v == "DISAGREE" else v] += 1

    out = []
    out.append(f"# rook vs DeepEval\n\nrook run: `{os.path.basename(run_dir)}`  |  DeepEval judge model available: **{'yes' if judge else 'no (llm_judge criteria skipped)'}**\n")
    out.append("## Scenarios\n\n| Scenario | Category | rook | DeepEval | rook user turns |\n|---|---|---|---|---|")
    for sid, cat, rs, ds, t in scen_lines:
        out.append(f"| {sid} | {cat} | {rs} | {ds} | {t if t is not None else '-'} (DeepEval: 1 + setup) |")
    out.append("\n## Criteria\n\n| Scenario | Crit | Check | rook | DeepEval | Match |\n|---|---|---|---|---|---|")
    for sid, cid, chk, stmt, rs, ds, reason in rows:
        out.append(f"| {sid} | {cid} | {chk} | {rs} | {ds} | {verdict(rs, ds)} |")
    out.append(f"\n**Agreement:** {summary['agree']} agree, {summary['disagree']} disagree, {summary['not comparable']} not comparable "
               "(one side skipped, not run, or rook returned Unable to Verify).\n")
    dis = [r for r in rows if verdict(r[4], r[5]) == "DISAGREE"]
    if dis:
        out.append("## Disagreements\n")
        for sid, cid, chk, stmt, rs, ds, reason in dis:
            out.append(f"- **{sid} {cid}** ({chk}): rook {rs}, DeepEval {ds}. {stmt}\n  - DeepEval: {reason}")
    text = "\n".join(out)
    open(os.path.join(HERE, "report.md"), "w").write(text + "\n")
    print(text)


if __name__ == "__main__":
    main()
