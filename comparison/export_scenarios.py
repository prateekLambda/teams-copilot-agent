#!/usr/bin/env python3
"""Export rook's scenarios to comparison/scenarios.json so DeepEval runs the very same ones.

Needs PyYAML (the Xcode python3 on this machine has it):
    /usr/bin/python3 comparison/export_scenarios.py [path/to/rook/scenarios]

Default source: the rook workspace under mock-agent/.testmuai. Every scenario
is exported, executable or not, so the comparison can show which ones rook
itself could not run.
"""
import glob
import json
import os
import sys

import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT = os.path.join(
    HERE, "..", "mock-agent", ".testmuai", "rook", "projects", "*", "agents", "*", "scenarios"
)


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else None
    dirs = [src] if src else sorted(glob.glob(DEFAULT))
    if not dirs:
        sys.exit("no rook scenarios directory found; pass one as the first argument")
    out = []
    for path in sorted(glob.glob(os.path.join(dirs[0], "SC-*.yaml"))):
        s = yaml.safe_load(open(path))
        out.append({
            "id": s["local_id"],
            "title": s.get("title"),
            "class": s.get("class"),
            "category": s.get("category"),
            "goal": s["goal"].strip(),
            "setup_messages": s.get("setup_messages") or [],
            "criteria": [
                {"id": f"C{i}", "statement": " ".join(c["statement"].split()), "check": c["check"], "pattern": (c.get("params") or {}).get("pattern")}
                for i, c in enumerate(s.get("acceptance_criteria") or [], 1)
            ],
            "forbidden": s.get("forbidden") or [],
            "rook_executable": bool(s.get("executable")),
            "rook_skip_reason": s.get("skip_reason"),
            "tags": s.get("tags") or [],
        })
    dest = os.path.join(HERE, "scenarios.json")
    json.dump({"source": os.path.abspath(dirs[0]), "scenarios": out}, open(dest, "w"), indent=2)
    runnable = sum(1 for s in out if s["rook_executable"])
    print(f"wrote {dest}: {len(out)} scenarios ({runnable} runnable by rook)")


if __name__ == "__main__":
    main()
