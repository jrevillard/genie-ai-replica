## The defect

`agent.enabled: true` renders the agent tier, and the deployment then
answers **503 on every chat turn** until the operator knows two knobs
that nothing in the chart tells them:

1. **The run budget is unset by default.** The ten `AGENT_RUN_MAX_*` /
   `AGENT_TOOL_*` / `AGENT_VERDICT_JUDGE_TIMEOUT_MS` knobs render EMPTY
   (the deliberate fail-closed contract: "refusing to start an unbounded
   run; set every required knob"). The 503 names them — but the operator
   discovers the contract by failing on it:

       {"error":"budget_configuration_missing",
        "message":"the run budget configuration is incomplete — refusing to start an unbounded run; set every required knob: AGENT_RUN_MAX_STEPS, AGENT_RUN_MAX_MODEL_CALLS, …",
        "missing_knobs":[…]}

2. **The legacy corpus is fenced.** `AGENT_AUTHORIZED_GRAPHS` renders
   empty, and an empty set means the deployment's own corpus is out of
   scope: every legacy read is refused with "the legacy corpus is not in
   the authorized set", and the agent answers without ever reaching the
   venue's documents. The knob's value is the deployment's REAL graph
   name (`ARANGO_GRAPH_NAME`, `GRAPH` on the standard deployment).

Both are correct fail-closed contracts. What is missing is the chart
saying so: a values.schema (or a chart-side precondition / an
`agent.enabled` companion note) would carry "these two knobs are
mandatory once the tier is on", instead of the operator learning it from
a 503 and a silent refusal.

## Live evidence (acceptance venue, 2026-12-04, chart 0.2.199)

- the tier switched on with the image tag and nothing else → **every**
  chat turn answered `503 budget_configuration_missing`;
- the corpus was fenced: the agent's retrieval returned no hit from the
  venue's own ingested documents until `AGENT_AUTHORIZED_GRAPHS=GRAPH`;
- with both set (the budget values are the SIGNED set of the W3
  campaign: steps 8, model calls 12, tool calls 12, tokens 30 000,
  evidence 200 000 B, wall clock 240 s, tool timeout 30 s, max results
  10, max result bytes 50 000, judge timeout 30 s), the tier answered,
  cited the corpus by `file_id`, streamed in French, paused a write for
  approval and resumed it.

## The fix (one of)

- the schema (or the chart's values documentation) declares the two knobs
  as required when `agent.enabled` is true — a values.schema
  `if/then` on `agent.enabled` would fail the render with the same
  message the agent would have answered, at install time instead of at
  the first chat turn;
- or the chart renders a DEFAULT for the budget knobs (the contract is
  "no unbounded run", and a documented default is still bounded — but
  that is a policy decision: a default pins every deployment to a budget
  the operator never chose);
- and the `AGENT_AUTHORIZED_GRAPHS` default follows the deployment's own
  graph name (`ARANGO_GRAPH_NAME`), the way the compose file does.

## Note

The same family of gap is visible in the MCP path: the catalog's only
`requires_approval` entry (`book_slot`) needs an MCP upstream, and the
agent-service's NetworkPolicy opens egress to NOTHING else in the
namespace — so the approval/pause path is unreachable unless the upstream
listens on an already-opened port. The chart ships no MCP upstream and no
egress row for one.
