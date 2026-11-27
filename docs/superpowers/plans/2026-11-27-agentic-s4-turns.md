# S4 — `turns` in the request; BFF assembly — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the run request carries a bounded list of prior conversation turns; the BFF assembles it from the records it already reads; history tokens count against the run's token budget automatically.

**Architecture:** `turns` rides `POST /v1/runs` (a deliberate, recorded wire change — the contract's §8 line that refused it is RESOLVED by this plan). The service validates and RE-BOUNDS server-authoritatively (truncation, never a 422 for a long history — the bound is a budget, not a contract violation); the loop inserts the turns between the system instruction and the current question; the BFF assembles from `queryData.messages` (the history it already persists) at BOTH run-body sites. No condense step: the model sees the turns and writes standalone search queries itself (design §7.3).

**Tech Stack:** Python 3.11 / pydantic (agent-service), Node CommonJS / Jest (BFF), the existing seam tests.

**Spec:** `docs/superpowers/specs/2026-11-25-agentic-iteration-2-architecture-design.md` §7.3 (conversation context) and §11 (the S4 row); `docs/agentic-wire-contract.md` §1 and §8.

## Global Constraints

- The wire contract's request body gains `turns` — a DELIBERATE wire change, recorded in `docs/agentic-wire-contract.md` in the same MR (§1's body/table + §8's "not in this contract" line is resolved, not silently deleted).
- `extra="forbid"` stays on `RunRequestBody`: every new field is declared, unknown fields still 422.
- The bounds are SERVER configuration with SHIPPED DEFAULTS (unlike the `AGENT_RUN_*` budget knobs, which fail closed): `AGENT_TURNS_MAX_MESSAGES` default `8` (four exchanges — the condense mode's nearest comparable number), `AGENT_TURNS_MAX_CHARS` default `12000`. The service enforces BOTH (truncate keeping the most recent); the BFF pre-trims with the same defaults to keep payloads small, and the service's re-bound is authoritative.
- Turn identity: ONLY `role` (`"user"` | `"assistant"`) + `content` (non-empty string). No names, no tool messages, no metadata — the model sees a plain dialogue (design §7.3).
- The frozen event stream is UNTOUCHED (the frames are the OUTBOUND seam; this plan changes the INBOUND request body only). `tests/fixtures/event_stream/` must stay byte-identical.
- The budget is automatic, not new code: the bounded client's output-room estimate reads `json.dumps(messages)` PLUS the tools' serialization (`capabilities/adapters/vllm.py:163-166`) and `monitor.record_usage` records the endpoint-served `prompt_tokens` (`loop.py:97`) — history rides both the moment it rides `messages`. The plan PINS this (the loop test's first-request order pin puts the turns inside the messages both consumers read), it does not re-implement it.
- A free-text reply that answers a PAUSED question is an ordinary turn (§7.3's last bullet) — that is S6's surface (the pause does not exist yet); this plan only keeps `turns` shaped so nothing there needs a wire change. OUT OF SCOPE here.
- Ruff pinned `0.16.3` (`uvx ruff@0.16.3`), never another version. The lint-fix PostToolUse hook strips imports added before first use — add the import and its first use in the same edit.
- Python floor 3.11; `tuple[...] | None` annotations fine (the codebase already uses them).

---

### Task 1: The service — the request field, the re-bound, the loop insertion

**Files:**
- Modify: `components/agent-service/app.py` (`RunRequestBody.turns` + the `TurnItem` model + the pass-through at the `AgentRunRequest(...)` construction, app.py:365-371)
- Modify: `components/agent-service/agent/runtime.py` (`RunInputs.turns` LAST + `build_run_inputs` kwarg + `apply_turn_bounds`)
- Modify: `components/agent-service/agent/loop.py` (the messages construction, :75-78)
- Modify: `components/agent-service/agent/orchestrator.py` (`OrchestratorConfig` gains the two knob reads, `RequestOrchestrator.run` re-bounds at the `build_run_inputs` call, orchestrator.py:507-516)
- Test: `components/agent-service/tests/test_app_runs.py` (the HTTP-level request validation — the 422 parametrize style at :180-184, the `CONTEXT` fixture at :44 via `CallerContext.model_validate(CONTEXT)`; NO `RunRequestBody` direct-construction test exists anywhere, this file is the request surface's owner)
- Test: `components/agent-service/tests/test_agent_loop.py` (the messages-order pin — the `ScriptedLoopModel` + `model.requests` recipe at :234-257)
- Modify: `components/agent-service/tests/conftest.py` (the loop test's turns reach the loop through `LoopRunner` — conftest.py:234, whose `build_run_inputs` call carries no `turns` param today; the conftest's own docstring BANS hand-assembling `RunInputs`, so the runner gains the turns kwarg passthrough instead)

**Interfaces:**
- Consumes: `RunRequestBody` (app.py, `extra="forbid"`), `RunInputs` (agent/runtime.py, frozen dataclass), the loop's messages construction (loop.py:75-78), the bounds read from the deployment env (the core's config loader).
- Produces:
  - `RunRequestBody.turns: tuple[TurnItem, ...] = ()` — each `TurnItem` is `{role: Literal["user","assistant"], content: str}` with a stripped-non-empty content validator; the REQUEST-LEVEL bound rejects more than a hard ceiling of 64 turns with a 422 (a malformed burst is a contract violation; a long-but-valid history is truncated server-side, see below).
  - `RunInputs.turns: tuple[dict, ...] = ()` — plain dicts `{"role": ..., "content": ...}` (the loop's message shape, no pydantic inside the core). **The field goes LAST, after `emitter`**: `RunInputs` is a `@dataclass(frozen=True)` whose eight existing fields are ALL default-less (`runtime.py:134-152`) — a defaulted field in the middle is a `TypeError: non-default argument follows default argument` at import.
  - The loop: `messages = [{"role": "system", "content": inputs.instruction}, *inputs.turns, {"role": "user", "content": inputs.question}]`.
  - The bounds knobs live on `OrchestratorConfig` (`agent/orchestrator.py:119-197` — where the sibling `AGENT_RUN_*` knobs are read; the module already imports the tolerant readers from `noagent.config`), and the re-bound happens INSIDE `RequestOrchestrator.run` at the `build_run_inputs` call (`orchestrator.py:507-516` — the ONLY call site; `NoAgentConfig` is loaded in `app.py:126` and never handed to the orchestrator, so knobs read there are unreachable at the re-bound). ONE function, `apply_turn_bounds(turns, *, max_messages, max_chars) -> tuple[dict, ...]` — keep the most recent `max_messages` turns, then drop from the OLDEST end while the total content characters exceed `max_chars`. Deterministic, whole-message granularity.
  - The exclusion rule (BFF): `buildConversationTurns` excludes the **LAST USER-ROLE entry in `messages`, nothing else** (this is `pickUserText`'s mechanism 2). Mechanism 1 (the dual-prompt swap): the swapped hidden prompt REPLACED that last user entry in `messages`, so excluding it is exactly right (a hidden persona prompt must never ride as a visible turn). Mechanism 3 (no user-role entry at all — a defensive fallback that the deployed path never hits, `queryData` always carries the user question): nothing is excluded and the tail rides BOTH as the last turn and as `question` — accepted, with a comment in `buildConversationTurns` naming the caveat.

- [ ] **Step 1: Write the failing tests**

```python
# --- the request surface: HTTP-level, in test_app_runs.py's style ---
# (the file's existing 422 parametrize at :170-186 is the recipe; CONTEXT
# is the module fixture at :44; the TestClient is the file's INLINE
# `with TestClient(app_module.app) as client:` pattern — :107/:124/:141 —
# no client fixture exists; mirror the file's own happy-path assertion
# shape for the 200 cases)
def test_turns_accept_a_well_formed_dialogue():
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json={
            "question": "q", "deadline_ms": 1000,
            "context": CONTEXT,
            "turns": [
                {"role": "user", "content": "what is the policy?"},
                {"role": "assistant", "content": "it is in the handbook."},
            ],
        })
        assert response.status_code == 200


@pytest.mark.parametrize("turns", [
    [{"role": "tool", "content": "x"}],                # a tool message is not a dialogue turn
    [{"role": "user", "content": "  "}],               # whitespace-only is empty
    [{"role": "user", "content": "x", "name": "extra"}],  # extra="forbid" per turn
    [{"role": "user", "content": f"t{i}"} for i in range(65)],  # over the request ceiling
])
def test_malformed_turns_are_a_422(turns):
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json={
            "question": "q", "deadline_ms": 1000, "context": CONTEXT, "turns": turns,
        })
        assert response.status_code == 422


def test_turns_default_to_empty():
    # a request without turns runs exactly as today: the absence pin
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json={
            "question": "q", "deadline_ms": 1000, "context": CONTEXT,
        })
        assert response.status_code == 200
```

```python
# --- the loop + the bounds (test_agent_loop.py, the :234-257 recipe) ---
def test_the_loop_puts_the_turns_between_the_system_and_the_question():
    # Mirror the file's ScriptedLoopModel + model.requests recipe; the pin
    # is the FIRST model request's message order:
    #   messages[0]              == {"role": "system", "content": <instruction>}
    #   messages[1:-1]           == the turns, in order
    #   messages[-1] (pre-tools) == {"role": "user", "content": <question>}
    # The FIRST request is also the budget pin: the turns ride the messages
    # the room estimate reads (vllm.py:163-166, json.dumps(messages) plus
    # the tools' serialization) and the served prompt_tokens the monitor
    # records (loop.py:97) — history counts against the run's budget with
    # no new accounting code. Assert the first request carries them.


def test_apply_turn_bounds_keeps_the_most_recent_within_both_bounds():
    from agent.runtime import apply_turn_bounds
    turns = tuple({"role": "user" if i % 2 == 0 else "assistant", "content": f"c{i}"}
                  for i in range(12))
    bounded = apply_turn_bounds(turns, max_messages=8, max_chars=12000)
    assert len(bounded) == 8
    assert bounded[-1]["content"] == "c11"          # the most recent survives
    assert bounded[0]["content"] == "c4"            # the oldest dropped are the FIRST


def test_apply_turn_bounds_drops_from_the_oldest_end_on_chars():
    turns = (
        {"role": "user", "content": "L" * 12000},   # huge old turn — 12000 + 2 + 25 > 12000
        {"role": "assistant", "content": "ok"},
        {"role": "user", "content": "the real question context"},
    )
    bounded = apply_turn_bounds(turns, max_messages=8, max_chars=12000)
    assert bounded == (
        {"role": "assistant", "content": "ok"},
        {"role": "user", "content": "the real question context"},
    )
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cd components/agent-service && /tmp/genie-agent-service-venv/bin/python -m pytest tests/ -k "turns or turn_bounds" -q`
Expected: FAIL — `turns` is not a field (`extra="forbid"` 422s it today: the wire contract's §8 says so), `apply_turn_bounds` does not exist, the loop carries no turns.

- [ ] **Step 3: The implementation**

1. `app.py`: the `TurnItem` model (a `BaseModel` with `model_config = ConfigDict(extra="forbid")`, `role: Literal["user", "assistant"]`, `content: str` + the stripped-non-empty validator) and `turns: tuple[TurnItem, ...] = Field(default=(), max_length=64)` on `RunRequestBody`. `AgentRunRequest` (the frozen dataclass at `agent/orchestrator.py:213-233`, constructed at app.py:365-371) gains the SAME `turns: tuple[dict, ...] = ()` field — **last, after its own last field, for the same dataclass reason as RunInputs** — and the construction passes PLAIN DICTS: `turns=tuple(t.model_dump() for t in body.turns)`.
2. `agent/runtime.py`: `turns: tuple[dict, ...] = ()` on `RunInputs` — **AFTER `emitter`, the last field (the dataclass has no other defaulted field; a defaulted field mid-class is a TypeError at import)** — `turns` kwarg on `build_run_inputs` (default `()`), and `apply_turn_bounds(turns, *, max_messages, max_chars)` as the ONE bounds function (the docstring states the truncation rule verbatim from this plan's Global Constraints).
3. `agent/orchestrator.py`: `OrchestratorConfig` gains `turns_max_messages` / `turns_max_chars` read with the module's existing tolerant-reader pattern (the `_env_int` import from `noagent.config` is already at orchestrator.py:53): default 8 / 12000, and a read below 1 falls back to the default (`_env_int` alone does not reject `<= 0`). Then in `RequestOrchestrator.run`, the `build_run_inputs(...)` call (the only PRODUCTION call site — the measurement harnesses at `measurement/probe.py:199` and `measurement/v06_harness.py:1221` call it too and keep the `()` default, untouched) passes `turns=apply_turn_bounds(request.turns, max_messages=self._config.turns_max_messages, max_chars=self._config.turns_max_chars)` — the service re-bounds EVERY request; the BFF's trim is an optimization only.
4. `agent/loop.py`: the messages construction at :75-78 becomes `messages = [{"role": "system", "content": inputs.instruction}, *inputs.turns, {"role": "user", "content": inputs.question}]`.

- [ ] **Step 4: The suite**

Run: `cd components/agent-service && /tmp/genie-agent-service-venv/bin/python -m pytest tests/ -q`
Expected: green, count +N (report exact). The frozen-stream gate (`test_event_stream_gate.py`) stays green inside the run, and `git diff --exit-code 0877e1d97...HEAD -- components/agent-service/tests/fixtures/event_stream/` stays SILENT.

- [ ] **Step 5: Lint and commit**

`uvx ruff@0.16.3 check --no-cache app/ agent/ noagent/ capabilities/ tests/` + `format --no-cache --check` (same paths), then:

```bash
git add components/agent-service/
git commit -m "feat(agent-service): the run request carries bounded conversation turns"
```

---

### Task 2: The BFF — the turns assembled from the records, both run-body sites

**Files:**
- Modify: `components/gov-chat-backend/services/query-service.js` (`buildConversationTurns` beside `pickUserText`)
- Modify: `components/gov-chat-backend/services/agent-frame-writer.js` (the `runBody`, :286-288)
- Modify: `components/gov-chat-backend/services/agent-json-result.js` (the run body, :198-200)
- Test: `components/gov-chat-backend/__tests__/services/query-service.test.js` (or the file that owns `pickUserText`'s tests)
- Test: `components/gov-chat-backend/__tests__/routes/agent-frame-writer.test.js` (one pin: the outgoing body carries `turns`)

**Interfaces:**
- Consumes: `queryData.messages` — the persisted conversation messages, the CURRENT question being the last user entry (`pickUserText` already scans from the end for it).
- Produces: `buildConversationTurns(messages, { maxMessages, maxChars })` → an array of `{role, content}` — **every dialogue message EXCEPT the LAST USER-ROLE entry** (the one `pickUserText`'s mechanism 2 picks; the dual-prompt swap's hidden prompt REPLACED that entry, so excluding it is also right; the no-user-entry fallback leaves the tail in `turns` — accepted, commented), filtered to `role` `user`/`assistant` with non-empty string `content`, then pre-trimmed by the same bounds rule (keep the most recent, drop from the oldest). Both run bodies carry `turns: buildConversationTurns(...)`.

- [ ] **Step 1: Write the failing tests**

```js
// query-service test file, beside pickUserText's tests
describe('buildConversationTurns', () => {
  it('carries the prior dialogue and excludes the current question', () => {
    const messages = [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'the current question' }
    ];
    expect(buildConversationTurns(messages, { maxMessages: 8, maxChars: 12000 })).toEqual([
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' }
    ]);
  });

  it('drops non-dialogue entries and non-string content', () => {
    const messages = [
      { role: 'system', content: 'hidden prompt' },          // never a turn
      { role: 'user', content: 'real prior turn' },
      { role: 'assistant', content: '' },                     // empty content
      { role: 'assistant', content: 42 },                     // non-string
      { role: 'user', content: 'the current question' }
    ];
    expect(buildConversationTurns(messages, { maxMessages: 8, maxChars: 12000 })).toEqual([
      { role: 'user', content: 'real prior turn' }
    ]);
  });

  it('keeps the most recent within the message bound', () => {
    const messages = Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `c${i}`
    }));
    messages.push({ role: 'user', content: 'the current question' });
    expect(buildConversationTurns(messages, { maxMessages: 8, maxChars: 12000 })).toHaveLength(8);
    // the LAST kept prior turn is c11 — the message immediately before the question
    const turns = buildConversationTurns(messages, { maxMessages: 8, maxChars: 12000 });
    expect(turns[turns.length - 1].content).toBe('c11');
  });
});
```

The frame-writer pin (mirror the file's existing run-body assertions — read how an existing test captures the POSTed body, `axios.post.mock`+ first arg):

```js
it('the run body carries the assembled conversation turns', async () => {
  // arrange queryData.messages with two prior turns + the question
  // ... run the stream route as the happy-path pin does ...
  expect(axios.post).toHaveBeenCalledWith(
    expect.stringContaining('/v1/runs'),
    expect.objectContaining({
      turns: [
        { role: 'user', content: 'first question' },
        { role: 'assistant', content: 'first answer' }
      ]
    }),
    expect.anything()
  );
});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cd components/gov-chat-backend && npx jest __tests__ -t "buildConversationTurns"` and `-t "carries the assembled conversation turns"`
Expected: FAIL — `buildConversationTurns` is not exported; the posted body carries no `turns`.

- [ ] **Step 3: The implementation**

1. `query-service.js`: export `buildConversationTurns(messages, { maxMessages, maxChars })` — the exclusion rule is "find the LAST user-role entry scanning from the end (pickUserText's mechanism 2) and drop exactly it"; everything before it that is a dialogue turn qualifies. A comment names the mechanism-3 caveat (no user-role entry → the tail rides twice; the deployed path always carries the question). Export `turnsBounds()` from the SAME module (query-service.js — NOT agent-run-contract.js where `deriveDeadlineMs` lives): two `process.env` reads, defaults 8 / 12000.
2. `agent-frame-writer.js` + `agent-json-result.js`: add `turns: queryService.buildConversationTurns(queryData.messages, queryService.turnsBounds())` to both run bodies (frame-writer:286-288, json-result:198-200 — same `queryData` shape, both already call `pickUserText(queryData.messages, queryData.userQuestion)`).

- [ ] **Step 4: The BFF suite**

Run: `cd components/gov-chat-backend && npm test`
Expected: green (report exact counts).

- [ ] **Step 5: Lint/format and commit**

`rtk proxy npx eslint` + `rtk proxy npx prettier --check` on the changed paths (rtk-wrapped npm scripts report phantom errors), then:

```bash
git add components/gov-chat-backend/
git commit -m "feat(bff): the run bodies carry the conversation turns assembled from the records"
```

---

### Task 3: The knobs surface — env template + the compose mapping

**Files:**
- Modify: `env` (the project-root template — the two knobs with their defaults, in the agent section)
- Modify: `docker-compose.yaml` (the agent-service's `environment:` block gains the two mappings — **this is load-bearing**: the compose file has NO `env_file`; every `AGENT_*` knob is mapped explicitly (`AGENT_RUN_MAX_STEPS=${AGENT_RUN_MAX_STEPS:-}` etc.), and a variable absent from the block is unreachable by definition — the !1073 lesson)
- Test: the config-validator suite (`cd tests/config-validator && npm test`)

**Interfaces:**
- Consumes: the knobs' names `AGENT_TURNS_MAX_MESSAGES` / `AGENT_TURNS_MAX_CHARS`, optional-with-default semantics.
- Produces: both knobs mapped into the agent container AND documented in the template. The validator's coverage gate that applies is AC2 ("Docker-compose vars documented in env template", keyed on COMPOSE references) — the compose mappings ARE what put the knobs under coverage; there is no per-var expectation table for agent knobs.

- [ ] **Step 1: The compose mapping + the template entries** — add to the agent-service's `environment:` block: `AGENT_TURNS_MAX_MESSAGES=${AGENT_TURNS_MAX_MESSAGES:-}` and `AGENT_TURNS_MAX_CHARS=${AGENT_TURNS_MAX_CHARS:-}` (the same `:-` shape as the sibling `AGENT_RUN_*` mappings — read one first and mirror exactly). Add both to `env` with the defaults (8 / 12000) and the meaning ("prior conversation turns carried to the run; the service truncates keeping the most recent; absent = the defaults").
- [ ] **Step 2:** `cd tests/config-validator && npm test` → stays green. **No gate fires on these knobs in either direction**: AC2 covers compose vars with NO default only, and the `${VAR:-}` shape parses as has-default (the `VUE_APP_AVAILABLE_LOCALES` precedent) — the mapping is the deliverable (reachability, the no-env_file lesson), the template entry is the documentation. If the suite's compose snapshot DOES flag the two new references anywhere, that is the real gate — fix by documenting, never by suppressing.
- [ ] **Step 3: commit**

```bash
git add env docker-compose.yaml
git commit -m "chore(config): the turns bounds knobs mapped and documented"
```

---

### Task 4: The wire contract record + the ADR + the gates

**Files:**
- Create: `docs/adr/agentic-010-turns-in-the-run-request.md` (status `Proposed` — the contract's own freezing rule demands it: "a change to any of it is an operator decision, recorded in an ADR under docs/adr/")
- Modify: `docs/agentic-wire-contract.md` (§1: the body example gains `turns`, the field table gains the row; §8: the turns bullet is REPLACED by the resolution — `turns` arrived with S4, `plan`/`resume` still refused)

**Steps:**

- [ ] **Step 0: The ADR** — `agentic-010`, short, in the existing ADRs' form: context (the design §7.3 carries the conversation context in the request; the contract's §8 refused `turns` until the pipelines), decision (the bounded turns field, the server-authoritative truncation, the defaults), consequences (the wire change is additive; `extra="forbid"` still refuses unknown fields; the S6 paused-reply rides `turns` unchanged).
- [ ] **Step 1: The contract edit** — §1 gains:

```json
  "turns": [
    { "role": "user", "content": "what is the policy?" },
    { "role": "assistant", "content": "it is in the handbook." }
  ]
```

with the table row: `turns` | no | the bounded prior dialogue (user/assistant, plain text); the service truncates keeping the MOST RECENT within `AGENT_TURNS_MAX_MESSAGES` / `AGENT_TURNS_MAX_CHARS` (defaults 8 / 12000); history tokens count against the run's token budget through the served `prompt_tokens` and the bounded client's room estimate. §8's turns bullet becomes: resolved — `turns` is in the request since S4; `plan`/`resume` stay refused until the pipelines slice.

- [ ] **Step 2: The gate table** (run ALL, report it):

| gate | command | expected |
|---|---|---|
| G1 agent-service suite | `cd components/agent-service && /tmp/genie-agent-service-venv/bin/python -m pytest tests/ -q` | green, count reported |
| G2 frozen event stream | in the G1 run + `git diff --exit-code 0877e1d97...HEAD -- components/agent-service/tests/fixtures/event_stream/` | green + SILENT |
| G3 frozen capability contract | `test_equivalence_v02.py` in the G1 run + the file's diff | green + UNTOUCHED |
| G4 ruff | `uvx ruff@0.16.3 check --no-cache` + `format --no-cache --check` over app/ agent/ noagent/ capabilities/ tests/ | silent |
| G5 BFF suite + lint | `cd components/gov-chat-backend && npm test` + eslint/prettier via rtk proxy | green |
| G6 config-validator | `cd tests/config-validator && npm test` | green |

- [ ] **Step 3: Commit**

```bash
git add docs/agentic-wire-contract.md docs/adr/agentic-010-turns-in-the-run-request.md
git commit -m "docs(wire-contract): turns is in the run request — the deliberate S4 wire change, recorded in agentic-010"
```

A named drive-by in the same file (the edit sits beside it): the cross-refs at :13 and :170 cite "ADR-008 (additive and versioned)" while `docs/adr/agentic-008-*` is the server-side tools disposition — read both lines, point them at the ADR they actually mean (or at agentic-010 if that is the one they meant), and say which in the commit body. One line each, no more.

---

## Out of scope

- The PAUSE surface (S6): a paused question's free-text reply rides `turns` as an ordinary turn — nothing to build here, the shape already carries it.
- The condense mode: not ported — the model sees the turns and writes standalone search queries (design §7.3; the legacy `MULTI_TURN_*` knobs stay on the legacy path untouched).
- The pipelines' `plan`/`resume` request fields (S5/S6) — still refused by `extra="forbid"`.
- Mobile parity: the mobile client does not POST /v1/runs directly (the BFF owns the seam).

## What this plan establishes

| Design item | Where | Evidence |
|---|---|---|
| §7.3 the request carries the context | `RunRequestBody.turns` + the BFF's assembly | the request-surface pins; the frame-writer body pin |
| §7.3 the bounds are deployment knobs with defaults | `AGENT_TURNS_MAX_*`, service re-bound authoritative | the bounds pins; the validator coverage |
| §7.3 history counts against the token budget | automatic (the room estimate reads the whole messages list + tools; usage recorded as served) | the first-request order pin in Task 1's loop test (the turns are inside the messages both consumers read) |
| The wire change is RECORDED | `docs/agentic-wire-contract.md` §1 + §8 | the contract edit in Task 4 |
