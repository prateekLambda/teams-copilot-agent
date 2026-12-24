# Data flow diagram: teams-copilot-agent

Notation: rectangles are external entities, rounded boxes are processes, and
cylinders are data stores. Edge labels are the data that moves. Mermaid
renders on GitHub and in most Markdown previews.

## Level 0: context

```mermaid
flowchart LR
    TE["Tester / demo presenter"]
    TGT["Target agent<br/>(real Copilot Studio agent<br/>OR local mock-agent)"]
    SYS(["Rook test harness<br/>(teams-copilot-agent)"])

    TE -- "goals, profile config, bug toggles" --> SYS
    SYS -- "Direct Line 3.0 messages" --> TGT
    TGT -- "agent replies" --> SYS
    SYS -- "verdicts, 4-KPI report" --> TE
```

## Level 1: processes and stores

```mermaid
flowchart TB
    TE["Tester / presenter"]

    subgraph TARGET["Target agent (one of two)"]
        direction TB
        CPS["Copilot Studio agent<br/>(Direct Line channel)"]
        MOCK(["mock-agent/server.mjs<br/>:9120 + web UI"])
        BUGS[("Bug state<br/>5 always-on + 8 toggles<br/>bugs.mjs")]
        MOCK <--> BUGS
    end

    P1(["1. Generate scenarios<br/>rook generate"])
    P2(["2. Run suite<br/>rook run"])
    P3(["3. Profile adapter<br/>scripts/rook-profile.py"])
    P4(["4. Judge verdicts<br/>rook"])
    P5(["5. KPI rollup<br/>scripts/kpi_report.py"])

    D1[("Rook workspace<br/>.testmuai/rook<br/>agent.yaml, features, scenarios")]
    D2[("Run results<br/>runs/&lt;id&gt;: request, response,<br/>evidence, verdict, report")]
    D3[("Availability log<br/>.availability.ndjson")]
    D4[("Config<br/>.env: token endpoint / secret,<br/>base URL, reply timeout")]

    TE -- "classes / categories" --> P1
    P1 -- "scenarios" --> D1
    TE -- "start run" --> P2
    D1 -- "scenarios + active profile" --> P2
    P2 -- "goal text" --> P3
    D4 -- "endpoint, secret, timeout" --> P3

    P3 -- "1. token (GET token endpoint<br/>or POST tokens/generate)<br/>2. POST conversations<br/>3. POST activities (goal)<br/>4. GET activities (poll)" --> CPS
    P3 -- "same calls, base URL overridden" --> MOCK
    CPS -- "reply activity" --> P3
    MOCK -- "reply activity<br/>(or silent drop at MOCK_FAILURE_RATE)" --> P3

    P3 -- "reply text, or timeout" --> P2
    P3 -- "per-call ok / fail, latency" --> D3
    P2 -- "request + response evidence" --> D2
    D2 -- "evidence" --> P4
    D1 -- "expected behavior" --> P4
    P4 -- "Pass / Fail / Unable-to-verify" --> D2

    TE -- "POST /mock/bugs: flip toggle" --> MOCK
    TE -- "scenarios.json, report.json" --> P5
    D2 -- "run dir verdicts" --> P5
    D3 -- "uptime signal" --> P5
    P5 -- "Hallucination index<br/>Response quality<br/>Availability<br/>Privacy / visibility" --> TE
```

## Reading it

- **Process 3 is the only seam to the target.** Pointing `DIRECTLINE_BASE_URL`
  and `DIRECTLINE_TOKEN_ENDPOINT` at the mock instead of the tenant changes
  nothing else in the pipeline.
- **Single-turn:** each call from process 3 opens a fresh conversation, so no
  conversation id flows back into process 2.
- **Availability KPI** comes only from store D3, written by process 3. Rook's
  own verdicts carry no uptime signal.
- **Demo loop:** the tester flips a toggle in the mock (bottom-left edge),
  reruns process 2, and process 5 shows the changed KPI.
