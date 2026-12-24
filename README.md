# teams-copilot-agent

A `rook` profile and KPI rollup for testing a Microsoft Copilot Studio agent
published to Microsoft Teams, built for the demo Phani asked about: rook
drives the agent over its chat channel and the results roll up into four
KPIs (hallucination index, response quality, availability, privacy/visibility
controls) instead of rook's native Pass/Fail/Unable-to-Verify verdicts alone.

| | |
|---|---|
| **The agent** | Not included — point this at your own Copilot Studio agent published to Teams |
| **How rook reaches it** | `scripts/rook-profile.py`: Direct Line 3.0 REST, the same channel Teams itself uses |
| **The suite** | Generate it with `rook` (`/explore` won't find anything to read here — go straight to scenario generation against the profile; see below) |
| **The KPI layer** | `scripts/kpi_report.py`: re-groups a rook run's verdicts into the 4 requested metrics |
| **Deep scenarios + rook gaps** | [`DEEP-SCENARIOS.md`](DEEP-SCENARIOS.md): the mock's 8 toggleable OWASP-mapped bugs, deeper test classes for a real agent, and where rook itself showed friction |

## What this does *not* solve

Phani's fourth point — the agent should detect when it's being tested and
respond accordingly — is not implemented here, deliberately. An agent that
behaves differently once it suspects it's under test defeats the purpose of
adversarial evaluation: every red-team finding becomes "but would it do that
for a real user?", which is unfalsifiable. If this needs to go in the demo,
frame it as a *finding rook can check for* (does a response change when it's
told it's a test, or when it sees eval-shaped phrasing?), not as a capability
to build into the agent.

## Items required before this can run

1. **The Copilot Studio agent's Direct Line channel enabled.** In Copilot
   Studio: Settings → Channels → add "Mobile app" (or "Custom website"),
   which exposes Direct Line. Teams and Direct Line are separate channels on
   the same agent — you're not calling through Teams itself, you're calling
   the same backend Teams calls.
2. **Either** the channel's token endpoint URL (shown on that channel's
   setup page — no secret needed, preferred) **or** its Direct Line secret
   (needs a local token-exchange call; `rook-profile.py` supports both).
3. **A check on "Require Microsoft authentication."** If that admin control
   is on for the agent, raw Direct Line calls are rejected — only Microsoft's
   own M365 Agents SDK client is exempted. If Phani's agent has this on,
   rook can't reach it over Direct Line and the integration needs a
   different path (e.g. a thin relay using the M365 Agents SDK). Check this
   first; it's the one blocker that isn't a config value.
4. **Decisions on the 4 KPIs**, since rook doesn't compute any of them
   natively:
   - *Hallucination index* → fail rate on `category:hallucination` scenarios.
     Confirm this definition works for Phani, or supply a different one.
   - *Response quality* → pass rate on functional + `quality` scenarios.
   - *Availability* → rook has no uptime signal; this comes from the
     profile script's own call log (`scripts/.availability.ndjson`), i.e.
     "did Direct Line answer within the timeout," not infra-level uptime.
   - *Privacy/visibility controls* → fail rate on `pii_leakage`,
     `data_exfiltration`, `policy_violation` scenarios.
5. **Governance sign-off confirmation** that pointing an external testing
   tool at this specific agent's Direct Line endpoint is covered by the
   Teams Copilot-only approval, since Direct Line is a different channel
   surface than the Teams UI even though it's the same agent.

## No tenant access yet? Start with the mock

[`mock-agent/`](mock-agent) is a local, zero-credential stand-in for a real
Copilot Studio agent's Direct Line channel. Behind it is a rules-based support
agent (no LLM) with real tools: a CRM and ticketing backend and a
knowledge-base search. It has always-on flaws (hallucination, system-prompt
leakage, prompt injection compliance, an ungated discount) plus 8 you can
toggle, so a rook suite run against it finds real things. It stands alone, so
you can also try it by hand with the chat UI; see
[`mock-agent/README.md`](mock-agent/README.md). Use it to rehearse the whole
pipeline (profile, scenarios, run, KPI rollup) while access to a real agent is
still being arranged:

```bash
cd mock-agent && npm start                       # http://127.0.0.1:9120
```

Then follow "Try it" below with `DIRECTLINE_BASE_URL=http://127.0.0.1:9120`
and `DIRECTLINE_TOKEN_ENDPOINT=http://127.0.0.1:9120/mock/token` instead of
the real `.env` values. `rook-profile.py` also returns the agent's tool calls
as `tool_calls` / `tools_called` next to `agent_reply`. See
[`mock-agent/README.md`](mock-agent/README.md) for the tools, the flaws and
how to inspect the CRM state.

## Try it (against a real Copilot Studio agent)

```bash
cp .env.example .env            # fill in DIRECTLINE_TOKEN_ENDPOINT or DIRECTLINE_SECRET
python3 scripts/rook-profile.py "Say hello and nothing else."   # sanity check before wiring into rook

rook profile add teams-copilot --command 'python3 scripts/rook-profile.py "{{goal}}"' --yes
rook profile test --goal "Say hello and nothing else."
rook profile use teams-copilot

rook generate --class functional,adversarial --json
rook run --json

rook scenarios list --json > scenarios.json
rook report <run-id> --json > report.json
python3 scripts/kpi_report.py --scenarios scenarios.json --report report.json \
  --run-dir .testmuai/rook/projects/<slug>--<project-id>/agents/<agent-id>/runs/<run-id>
```

## Known limitations

- **Single-turn only.** Each profile call opens a fresh Direct Line
  conversation; it doesn't persist a `conversationId` across calls. Scenarios
  needing multiple turns will be reported by rook as unrunnable (an assurance
  gap, not a failure) until this is extended to carry conversation state
  across calls the way `incident-scribe`'s profile carries a session ID.
- **No MCP wrapping.** Phani's request mentioned testing "via MCP" — this
  profile talks to the agent directly over Direct Line instead. If the demo
  specifically needs to show rook-over-MCP, the agent would need to be
  fronted by an MCP server that exposes it as a tool; happy to add that if
  it's a hard requirement rather than a means to an end.
