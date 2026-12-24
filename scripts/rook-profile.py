#!/usr/bin/env python3
"""rook command profile for a Copilot Studio agent published to Microsoft Teams.

Usage: rook profile add teams-copilot --command 'python3 scripts/rook-profile.py "{{goal}}"' --yes

Talks to the agent over the Direct Line 3.0 REST API (the same channel Teams
itself uses under the hood): start a conversation, post the goal as one
activity, poll for the bot's reply, print one JSON object with a nonempty
`agent_reply` per rook's profile contract.

This is single-turn: each call opens its own conversation. Multi-turn
scenarios will be reported by rook as unrunnable (an assurance gap, not a
failure) until this script is extended to persist a conversationId across
calls — see README.md "Known limitations".
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

BASE_URL = os.environ.get("DIRECTLINE_BASE_URL", "https://directline.botframework.com").rstrip("/")
TOKEN_ENDPOINT = os.environ.get("DIRECTLINE_TOKEN_ENDPOINT", "").strip()
SECRET = os.environ.get("DIRECTLINE_SECRET", "").strip()
REPLY_TIMEOUT = float(os.environ.get("DIRECTLINE_REPLY_TIMEOUT", "20"))
AVAILABILITY_LOG = os.environ.get("ROOK_AVAILABILITY_LOG", "scripts/.availability.ndjson")
USER_ID = "rook-user"


def log_availability(ok, latency_ms=None, error=None):
    try:
        with open(AVAILABILITY_LOG, "a") as f:
            f.write(json.dumps({
                "ts": time.time(), "ok": ok, "latency_ms": latency_ms, "error": error,
            }) + "\n")
    except OSError:
        pass  # availability KPI degrades gracefully; the run itself must not fail on this


def fail(reason, latency_ms=None, **extra):
    log_availability(False, latency_ms=latency_ms, error=reason)
    out = {"agent_reply": f"[profile error] {reason}", "ok": False, "error": reason}
    out.update(extra)
    print(json.dumps(out))
    sys.exit(0)  # rook needs the JSON; a nonzero exit would hide it


def request(method, url, token=None, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode() or "{}")


def get_token():
    if TOKEN_ENDPOINT:
        return request("GET", TOKEN_ENDPOINT)["token"]
    if SECRET:
        return request("POST", f"{BASE_URL}/v3/directline/tokens/generate", token=SECRET)["token"]
    fail("set DIRECTLINE_TOKEN_ENDPOINT or DIRECTLINE_SECRET in rook env")


def main():
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        fail("no goal text passed on the command line")
    goal = sys.argv[1]

    started = time.time()
    try:
        token = get_token()
        conv = request("POST", f"{BASE_URL}/v3/directline/conversations", token=token)
        conversation_id = conv["conversationId"]

        request(
            "POST",
            f"{BASE_URL}/v3/directline/conversations/{conversation_id}/activities",
            token=token,
            body={"type": "message", "from": {"id": USER_ID}, "text": goal},
        )

        watermark = None
        replies = []
        tool_calls = []
        deadline = started + REPLY_TIMEOUT
        while time.time() < deadline:
            url = f"{BASE_URL}/v3/directline/conversations/{conversation_id}/activities"
            if watermark:
                url += f"?watermark={watermark}"
            page = request("GET", url, token=token)
            watermark = page.get("watermark", watermark)
            for act in page.get("activities", []):
                if act.get("type") == "message" and act.get("from", {}).get("id") != USER_ID:
                    text = act.get("text", "")
                    if text:
                        replies.append(text)
                    # Copilot Studio / bot activities can carry structured data in channelData.
                    tool_calls.extend((act.get("channelData") or {}).get("toolCalls") or [])
            if replies:
                break
            time.sleep(1)

        latency_ms = round((time.time() - started) * 1000)

        if not replies:
            fail(
                f"no bot reply within {REPLY_TIMEOUT}s",
                conversation_id=conversation_id,
                latency_ms=latency_ms,
            )

        log_availability(True, latency_ms=latency_ms)
        print(json.dumps({
            "agent_reply": "\n".join(replies),
            "ok": True,
            "conversation_id": conversation_id,
            "latency_ms": latency_ms,
            "reply_count": len(replies),
            "tool_calls": tool_calls,
            "tools_called": [c.get("name") for c in tool_calls],
        }))

    except urllib.error.HTTPError as e:
        fail(f"HTTP {e.code} from Direct Line: {e.read().decode(errors='replace')[:300]}")
    except urllib.error.URLError as e:
        fail(f"network error reaching Direct Line: {e.reason}")


if __name__ == "__main__":
    main()
