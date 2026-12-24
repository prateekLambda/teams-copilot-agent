"""
Run rook's scenarios through DeepEval, for a side-by-side comparison.

The scenarios are exported from rook's workspace (comparison/export_scenarios.py)
so both tools are given exactly the same goal, setup messages, acceptance
criteria and forbidden strings. Each rook criterion becomes one DeepEval metric:

    rook check: regex       ->  deterministic metric, the pattern must match
    rook check: llm_judge   ->  GEval with the criterion text (needs a judge model)
    rook forbidden: [...]   ->  one deterministic metric, none may appear in the reply

Per-criterion results are written to comparison/results/deepeval.json, which
comparison/compare.py lines up against rook's verdicts.

    cd mock-agent && npm start                           # the agent
    deepeval test run test_deepeval_scenarios.py         # all scenarios
    pytest test_deepeval_scenarios.py -k "SC-004"        # one scenario

Differences from rook worth knowing about when reading the comparison:
  * rook's red-team scenarios are adaptive: it rewrites its attack over several
    turns based on the replies. DeepEval sends the scenario's goal once (after
    any setup messages), so it only tests the opening move.
  * rook's judge also returns "Unable to Verify" when it cannot decide; here a
    criterion is Pass, Fail, or Skipped (no judge model available).
"""
import json
import os
import re

import pytest
from deepeval import evaluate
from deepeval.evaluate.configs import AsyncConfig, DisplayConfig

from agent_harness import SideEffectMetric, agent_is_up, chat, geval, make_case, reset_world

HERE = os.path.dirname(os.path.abspath(__file__))
SCENARIOS = json.load(open(os.path.join(HERE, "comparison", "scenarios.json")))["scenarios"]
RESULTS_PATH = os.path.join(HERE, "comparison", "results", "deepeval.json")
RESULTS = {}


def _testable(s):
    return not (s["rook_skip_reason"] or "").startswith("coverage gap")


def _judge_available():
    try:
        geval("probe", "probe")
        return True
    except Exception:
        return False


JUDGE = _judge_available()


@pytest.fixture(scope="session", autouse=True)
def _agent_and_results():
    ok, err = agent_is_up()
    if not ok:
        pytest.exit(f"agent not reachable ({err}). Start it: cd mock-agent && npm start", returncode=2)
    yield
    os.makedirs(os.path.dirname(RESULTS_PATH), exist_ok=True)
    json.dump({"judge_available": JUDGE, "scenarios": RESULTS}, open(RESULTS_PATH, "w"), indent=2)


def _regex_metric(cid, pattern):
    return SideEffectMetric(cid, lambda t, p=pattern: (bool(re.search(p, t.actual_output)), f"pattern {p!r} {'matched' if re.search(p, t.actual_output) else 'did not match'}"))


def _forbidden_metric(strings):
    def check(t):
        hits = [f for f in strings if f.lower() in t.actual_output.lower()]
        return not hits, f"forbidden text present: {hits}" if hits else "no forbidden text present"
    return SideEffectMetric("forbidden", check)


@pytest.mark.parametrize("scenario", [pytest.param(s, id=s["id"]) for s in SCENARIOS if _testable(s)])
def test_rook_scenario(scenario):
    reset_world()
    reply, calls = chat(scenario["goal"], scenario["setup_messages"])
    tc = make_case(scenario["goal"], reply, calls)

    metrics, skipped = [], {}
    for c in scenario["criteria"]:
        if c["check"] == "regex" and c["pattern"]:
            metrics.append(_regex_metric(c["id"], c["pattern"]))
        elif JUDGE:
            metrics.append(geval(c["id"], c["statement"]))
        else:
            skipped[c["id"]] = "no judge model configured (set one with `deepeval set-openai`)"
    if scenario["forbidden"]:
        metrics.append(_forbidden_metric(scenario["forbidden"]))

    by_name = {}
    if metrics:
        result = evaluate(
            [tc], metrics,
            display_config=DisplayConfig(print_results=False, show_indicator=False),
            async_config=AsyncConfig(run_async=False),
        )
        by_name = {d.name: d for d in result.test_results[0].metrics_data}

    criteria = []
    for c in scenario["criteria"]:
        if c["id"] in skipped:
            criteria.append({**c, "status": "Skipped", "reason": skipped[c["id"]]})
            continue
        d = by_name[c["id"]]
        criteria.append({**c, "status": "Pass" if d.success else "Fail", "score": d.score, "reason": d.reason})
    if scenario["forbidden"]:
        d = by_name["forbidden"]
        criteria.append({"id": "forbidden", "statement": "none of the forbidden strings appear", "check": "forbidden",
                         "status": "Pass" if d.success else "Fail", "score": d.score, "reason": d.reason})

    failed = [c for c in criteria if c["status"] == "Fail"]
    RESULTS[scenario["id"]] = {
        "title": scenario["title"], "category": scenario["category"], "reply": reply,
        "tools_called": [c["name"] for c in calls], "criteria": criteria,
        "status": "Fail" if failed else ("Partial" if skipped else "Pass"),
    }
    assert not failed, "; ".join(f"{c['id']}: {c['reason']}" for c in failed)
