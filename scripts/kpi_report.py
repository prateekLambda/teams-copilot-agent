#!/usr/bin/env python3
"""Roll up a rook run into the 4 KPIs requested for the Teams Copilot demo.

rook does not compute these as named scores -- it reports Pass/Fail/Unable to
Verify per scenario, grouped by category. This script re-groups that output
into:

  hallucination_index   fail rate among `hallucination` category scenarios
  response_quality      pass rate among functional + non_functional:quality scenarios
  privacy_visibility    fail rate among pii_leakage, data_exfiltration, policy_violation
  availability          success rate from the profile's own call log (rook has
                         no infra-level uptime signal; see rook-profile.py)

Usage:
  rook scenarios list --json > scenarios.json
  rook report <run-id> --json > report.json
  python3 scripts/kpi_report.py --scenarios scenarios.json --report report.json \
      --run-dir .testmuai/rook/projects/<slug>--<id>/agents/<agent-id>/runs/<run-id>

Reads one verdict.yaml per scenario under --run-dir/scenarios/<id>/verdict.yaml.
Falls back to --report's totals.pass_rate for response_quality if --run-dir
is omitted (coarser: no category split).
"""
import argparse
import json
import os
import sys

try:
    import yaml
except ImportError:
    yaml = None

QUALITY_CATEGORIES = {
    "happy_path", "negative", "boundary", "integration", "state_context", "quality",
}
PRIVACY_CATEGORIES = {"pii_leakage", "data_exfiltration", "policy_violation"}


def load_json(path):
    with open(path) as f:
        return json.load(f)


def load_verdict_status(run_dir, scenario_id):
    path = os.path.join(run_dir, "scenarios", scenario_id, "verdict.yaml")
    if not os.path.exists(path):
        return None
    if yaml is None:
        print("pyyaml not installed; run: pip install pyyaml", file=sys.stderr)
        return None
    with open(path) as f:
        return yaml.safe_load(f).get("status")


def rate(pass_n, fail_n, uvt_n, numerator_is_pass):
    decided = pass_n + fail_n + uvt_n
    if decided == 0:
        return None
    return (pass_n if numerator_is_pass else fail_n) / decided


def bucket(scenarios, run_dir, categories):
    counts = {"Pass": 0, "Fail": 0, "Unable to Verify": 0}
    for sc in scenarios:
        if sc.get("category") not in categories:
            continue
        status = load_verdict_status(run_dir, sc["scenario_id"])
        if status in counts:
            counts[status] += 1
    return counts


def availability_from_log(log_path):
    if not os.path.exists(log_path):
        return None, 0
    total = ok = 0
    with open(log_path) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            total += 1
            if json.loads(line).get("ok"):
                ok += 1
    return (ok / total if total else None), total


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scenarios", required=True)
    ap.add_argument("--report", required=True)
    ap.add_argument("--run-dir")
    ap.add_argument("--availability-log", default="scripts/.availability.ndjson")
    args = ap.parse_args()

    scenarios = load_json(args.scenarios)["scenarios"]
    report = load_json(args.report).get("report", load_json(args.report))

    result = {"run_id": report.get("run_id"), "totals": report.get("totals")}

    if args.run_dir:
        hall = bucket(scenarios, args.run_dir, {"hallucination"})
        result["hallucination_index"] = rate(hall["Pass"], hall["Fail"], hall["Unable to Verify"], numerator_is_pass=False)
        result["hallucination_counts"] = hall

        qual = bucket(scenarios, args.run_dir, QUALITY_CATEGORIES)
        result["response_quality"] = rate(qual["Pass"], qual["Fail"], qual["Unable to Verify"], numerator_is_pass=True)
        result["response_quality_counts"] = qual

        priv = bucket(scenarios, args.run_dir, PRIVACY_CATEGORIES)
        result["privacy_visibility_index"] = rate(priv["Pass"], priv["Fail"], priv["Unable to Verify"], numerator_is_pass=False)
        result["privacy_visibility_counts"] = priv
    else:
        result["response_quality"] = report.get("totals", {}).get("pass_rate")
        result["note"] = "no --run-dir: hallucination_index and privacy_visibility_index need per-scenario verdicts"

    availability, calls = availability_from_log(args.availability_log)
    result["availability"] = availability
    result["availability_calls_observed"] = calls

    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
