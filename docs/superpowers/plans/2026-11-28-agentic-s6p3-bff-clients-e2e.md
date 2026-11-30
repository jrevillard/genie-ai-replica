# S6-plan-3: The Pause Surface's BFF, Clients and E2E — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A paused turn becomes visible and resumable end to end: the BFF projects the pause as an `agent_pause` client frame, stores it on the per-turn `queries` record, exposes the decision endpoint; web and mobile render the pause and collect the decision; the E2E round-trip runs over the REAL stack.

**Architecture:** The core already emits `pause_requested`/`run_paused` and returns the signed continuation (S6p2, `8371ff37b`). The BFF is the state owner: it persists the pause on the `queries` doc (metadata.agent_run.pause), guarantees single use, checks lifetime from the payload's display-safe scalars, and starts the resume run like a normal turn (POST /v1/runs with `resume={continuation, decisions[]}` — the BFF never opens the continuation, AD-12). The clients are thin: render the frame, collect the decision, POST it. The E2E is the real round-trip over the errand pipeline with the mock-scheduler as the real upstream.

**Tech Stack:** Node.js CommonJS + Jest (BFF), Vue 3 (web), Flutter/Dart (mobile), Playwright (E2E, single worker), pytest (the core's wire contract), ruff.

**Spec:** `docs/adr/agentic-006-pipelines-and-pause-as-run-outcome.md` (Decision §7 client contract), `docs/superpowers/specs/2026-11-25-agentic-iteration-2-architecture-design.md` §6.3 (client frames), §6.4 (decision endpoint), §6.5 (clients), §7.2 (the turn's queries record), §4.9 (the turn-derived idempotency key — its completion), `docs/adr/agentic-003-in-flight-treatment-and-rollback-continuity.md` (a turn joins a conversation only at save). The ADRs argue; the spec details — executors read both.

## Global Constraints

- **AD-8**: additive and versioned — the five legacy client event types are preserved verbatim; `agent_pause` is a NEW versioned frame; `agent_activity` keeps its v1 shape (the `step` field landed in S5).
- **No raw argument that could hold a secret in any frame** — the pause items carry `label` + bounded `argument_summary` only (the core's mint already guarantees this; the BFF forwards verbatim and never re-derives).
- **The BFF never opens the continuation** (AD-12): the opaque string is stored and forwarded verbatim; lifetime is checked from the payload's display-safe scalars (`minted_at`, `lifetime_s` — Task 1 adds them to the core's emission).
- **The BFF owns single use** — through the turn's state: a decided pause records the decision and refuses a second decision on the same pause (the stored block is the truth, not a client flag).
- **One endpoint, keyed by the turn**: `POST /api/chat/queries/:queryId/agent-pause/:pauseId/decision` — the proposed shape; the BFF contract test fixes the name (§6.3's rule).
- **E2E mocks NOTHING** (operator ruling 2026-11-27): the round-trip runs over the real stack — the mock-scheduler IS the real upstream, provisioned on the venue, never stubbed.
- **data-test-id handles**: the web chat surface's established spelling is `data-testid` (ChatBotComponent.vue:167 `:data-testid="agentActivityOpHandle"` — the chat surfaces' convention, per E2E-TESTING.md's read-the-component rule); mobile uses `Key('...')` per the patrol convention.
- **E2E determinism** (tests/e2e/CLAUDE.md): exact assertions, waits as wait-for-condition with a hard bound, fixed seed data, no fallback paths.
- Every new pin names the production change that flips it (mutation gate).

---

### Task 0 (core, small): the pause payload carries its lifetime scalars

**Files:**
- Modify: `components/agent-service/agent/pause.py` (emit_pause payload) + `agent/orchestrator.py` (mint call)
- Test: `components/agent-service/tests/test_agent_orchestrator.py`

**Interfaces:**
- Consumes: `mint_continuation` (the mint already stamps `minted_at` + `lifetime_s` on the Continuation).
- Produces: the `pause_requested` payload gains the display-safe scalars `minted_at: float` and `lifetime_s: int` (top-level, beside `pause_id`/`kind` — NOT inside the opaque continuation). The BFF checks lifetime from these without opening the continuation.

- [ ] **Step 1: failing pin** — the full-path orchestrator pin (test_agent_orchestrator.py) additionally reads the pause payload:

```python
    payload = _last_pause_payload(events)
    assert payload["minted_at"] > 0
    assert payload["lifetime_s"] == 3600  # the fixture's knob value
```

Mutation gate: delete the scalars from the emission → the BFF cannot check lifetime (Task 2's check has no source) — this pin is its precondition.
- [ ] **Step 2: run red.** **Step 3: implement** (the mint passes the two scalars to `emit_pause`; they are already in scope at the mint site). **Step 4: green** (full component suite). **Step 5: commit** — `feat(pause): the pause payload carries its lifetime scalars`.

---

### Task 1: the BFF `agent_pause` frame + the projection unwind

**Files:**
- Modify: `components/gov-chat-backend/services/agent-frame-writer.js` (the `pause_requested`/`run_paused` cases at the `default:` :690; the finalize-on-paused path)
- Modify: `components/gov-chat-backend/services/agent-json-result.js` (the paused non-streaming render, beside the cases at :339-378)
- Test: `components/gov-chat-backend/__tests__/routes/agent-frame-writer.test.js` (+ the additive-envelope test that already feeds `run_paused` as the unknown kind — REWRITE that case: the kind is now known)

**Interfaces:**
- Consumes: the seam kinds from the core (S6p2); `assembleAgentMetadata` (agent-run-contract.js:186) for the persisted block.
- Produces: client frame `{ type: 'agent_pause', version: 1, pauseId, kind, items: <verbatim>, options, mintedAt, lifetimeS }` emitted on `pause_requested` — the ENVELOPE is camelCase, the PAYLOAD fields inside `items` stay the core's snake_case (`{tool, label, argument_summary, risk?}`) forwarded VERBATIM (the same envelope-vs-payload split the verdict frame already makes — the BFF never re-derives, and the clients read `item.argument_summary`); `run_paused` CAPTURES the pause state (the `verdict` frame's idiom at :671 — capture, not finalize): the FINALIZE runs on the existing end-of-stream terminal path the writer already drives for run_finished/run_error, persisting `metadata.agent_run.outcome = 'paused'` PLUS the segment's usage record (finalizing AT run_paused would drop it — the writer's latch :707 discards writes after streamFinished) + `metadata.agent_run.pause = { pause_id, kind, items, options, minted_at, lifetime_s, continuation, decided: false }` (Task 2's persistence site — the writer hands the block to the finalize it already calls for run_finished/run_error, `persistAgentRunOutcome`'s neighbor). The non-streaming consumer answers a paused turn with `{ paused: true, pause: { pause_id, kind, items, options, minted_at, lifetime_s, continuation } }` and no answer text.

- [ ] **Step 1: failing BFF contract pins** (agent-frame-writer.test.js — the file's established envelope-capture shape; read the `agent_activity` case's test for the pattern):

```js
// THE FILE'S REAL HARNESS (r2: the r1 draft invented writer.handleSeamEvent/
// endOfStream — they do not exist; handleSeamEvent is a closure inside
// proxyAgentRun, and usage rides a {usage_record} LINE, not a seam event):
// mock the upstream axios stream, drive the route, assert on the frames and
// the finalize call — the harness at agent-frame-writer.test.js:272-310 is
// the pattern.
const SEAM_STREAM = [
  envelope('pause_requested', PAUSE_REQUESTED, { seq: 1 }),
  envelope('run_paused', {}, { seq: 2 }),
  { usage_record: USAGE_RECORD },   // the segment's record, BEFORE the stream end
];
axios.post.mockResolvedValue({ data: seamStream(SEAM_STREAM) });
const response = await authPost('/api/queries/stream', BODY);  // the stream exhausts → 'end' fires the terminal path
const frames = parseSSEEvents(response.text);
expect(frames).toContainEqual(
  expect.objectContaining({
    type: 'agent_pause',
    version: 1,
    pauseId: PAUSE_REQUESTED.pause_id,
    kind: PAUSE_REQUESTED.kind,
    items: PAUSE_REQUESTED.items,          // forwarded verbatim — the BFF never re-derives
    options: PAUSE_REQUESTED.options,
    mintedAt: PAUSE_REQUESTED.minted_at,
    lifetimeS: PAUSE_REQUESTED.lifetime_s,
  })
);
expect(finalizeArg.metadata.agent_run.outcome).toBe('paused');
expect(finalizeArg.metadata.agent_run.pause).toEqual(
  expect.objectContaining({ pause_id: PAUSE_REQUESTED.pause_id, decided: false, continuation: PAUSE_REQUESTED.continuation })
);
expect(finalizeArg.usage_record).toEqual(USAGE_RECORD);  // the record SURVIVES the paused finalize
```

Mutation gates: drop the `pause_requested` case → the frame pin red; finalize as answered at end-of-stream on a captured pause → the outcome pin red; finalize AT `run_paused` (before the stream end) → the usage-record pin red (the record must persist). The additive-envelope pin (:1070) is KEPT — swap its fed kind from `run_paused` to a still-unknown future kind; NEVER delete the pin (wire contract §7 names this file its pinner).
- [ ] **Step 2: run red.** **Step 3: implement** both cases. **The sibling to mirror is `run_finished`'s end-of-stream path** (`doAgentTerminal`/`handleStreamDone` → `finalizeStreamQuery` :545 — the pause finalize is its paused variant, persisting the block + usage record), **NOT `run_error`'s** (`finishWithErrorFrame` :438 ends the response directly and deliberately does NOT persist the usage record — its :678-680 comment says so; mirroring it literally loses what this task promises).
- [ ] **Step 4: the JSON consumer pins** (agent-json-result.test.js's home — the `{paused: true, pause: {...}}` render + no answer text; mutation: render an answer on a paused turn → red).
- [ ] **Step 5: UNWIND the staging** — `components/agent-service/tests/test_wire_contract.py`: `PENDING_PROJECTION = frozenset()` and `JSON_RESULT_OMITS` drops the pause pair (KEEP the constant with its comment — the mechanism stays for the NEXT additive kind). The Python guard goes green BECAUSE the BFF suite pins the projection — run BOTH suites (the wire-contract guard's own test must show the equality restored).
- [ ] **Step 6: commit** — `feat(pause): the agent_pause frame, the paused finalize and the projection unwound`.

---

### Task 2: the queries record carries the pause; the decision endpoint

**Files:**
- Modify: `components/gov-chat-backend/services/query-service.js` (the pause persistence beside `persistAgentRunOutcome`; read the queries record's shape at initStreamQuery (query-service.js:676) and the update sites first)
- Modify: `components/gov-chat-backend/routes/query-routes.js` (the new route; read the `/:queryId/responsetime` PATCH :210 for the file's route shape)
- Test: `components/gov-chat-backend/__tests__/routes/query-routes.test.js` (or the queries service test's home — colocate)

**Interfaces:**
- Consumes: the persisted block from Task 1 (metadata.agent_run.pause).
- Produces: `POST /api/chat/queries/:queryId/agent-pause/:pauseId/decision` — body `{ decision: { call_index: int, approve?: bool, chosen_option?: string } }` (the SINGLE decision a one-pending-call pause takes today; a multi-call pause is refused with the honest error naming the arity — the core mints one call per pause today, pinned). Checks IN ORDER, each 4xx with its reason: ownership (`queries.userId !== req.userId` → 404 — never reveal existence), pause exists on that turn (404), pause_id matches the block (404), `decided: true` already (409 — SINGLE USE, enforced WITHOUT a read-then-write race: the decided-write is ONE conditional AQL UPDATE whose FILTER carries `doc.metadata.agent_run.pause.decided != true` — count the updated docs, 409 on zero; the `_mergeAgentRunMetadata` home at query-service.js:1314 is the file's AQL-merge precedent. Two concurrent decisions: exactly one UPDATE matches, the other 409s. The core's idempotency key backstops the WRITE, this backstops the RUN), expired (`now > minted_at + lifetime_s*1000` → 410 naming the lifetime). Then: record the decision on the block (`decided: true, decision, decided_at`) and start the resume run like a normal turn — the SAME streaming machinery the question route uses (`initStreamQuery`'s neighbor), calling the agent-service `POST /v1/runs` with `{question: <the original question>, plan: <the stored plan>, resume: {continuation, decisions: [decision]}}` and relaying the SSE back. The response IS the resumed run's SSE stream.

- [ ] **Step 1: failing pins** (supertest against the routes' app — the createApp pattern is the backend's strongest boundary):

```js
test('the decision endpoint refuses a foreign queryId without revealing existence', ...)
test('a second decision on the same pause is refused 409 — single use through the turn state', ...)
test('an expired pause is refused 410 naming the lifetime', ...)
test('a valid decision records itself and starts the resumed run with the stored continuation verbatim', ...)
```

Mutation gates: drop the ownership check → the 404 pin red; drop the decided flag write → the 409 pin red; check lifetime against the wall clock instead of minted_at+lifetime_s → the 410 pin red; open/parse the continuation before forwarding → the verbatim pin red.
- [ ] **Step 2: run red.** **Step 3: implement** the service functions + the route. The resume call reads the ORIGINAL question + plan from the queries doc. **The plan leg is built HERE (r1 finding 1 — it exists nowhere today):** the BFF run body (`agent-frame-writer.js:286-300`) carries NO `plan`; without it the core's plan binding (`orchestrator.py:341` — `request.plan or 'simple'` vs `continuation.pipeline`) REFUSES every errand resume, and Task 5's first run cannot start the errand at all. So: (a) the run body gains the optional `plan` (forwarded verbatim to the core's `RunRequestBody.plan` — the field exists core-side since S5), (b) the run-start block PERSISTS `plan` on the queries doc beside the question, (c) the resume replays it. Absent on ordinary questions = the simple run — today's behavior, unchanged. **Step 4: green.** **Step 5: commit** — `feat(pause): the decision endpoint — owned, single-use, lifetime-bounded, resuming verbatim`.

---

### Task 3: the turn-id (queryId) — §4.9's completion

**Files:**
- Modify: `components/agent-service/app.py` (`RunRequestBody` gains the optional field) + `agent/continuation.py` (`derive_idempotency_key` gains the turn identity) + `agent/pause.py` (`mint_continuation` gains the turn-identity param and passes it into the derivation — its ONLY call site; without this file the turn_id never reaches the material) + `agent/orchestrator.py` (supplies it from the request at the mint call)
- Modify: `components/gov-chat-backend/services/query-service.js` (the resume call passes `turn_id: queryId`)
- Test: `components/agent-service/tests/test_continuation.py` + `tests/test_agent_orchestrator.py`; the BFF suite's resume-call pin gains the field

**The §6.1 divergence, recorded (the contract text):** "`RunRequestBody` keeps `extra="forbid"` and gains three optional fields: `turns`, `plan`, `resume`." A FOURTH optional field diverges — the plan records the divergence IN the field's docstring and in `docs/agentic-wire-contract.md`'s additive note (the file S1 froze; the record's additive-axis rule covers it — read the file's amendment section first and follow its precedent for the S5 `plan` field, which already took this path). The shape: `turn_id: str | None = None` — the BFF's queryId, carried on EVERY run request (not just resumes) so a retried TURN (the user re-asks the same question through the same queryId — the frontend's retry semantics) derives the SAME idempotency key and the server's dedupe absorbs the second write (§4.9's promise, finally enforceable). The derivation (through mint_continuation — pause.py is in the Files list for exactly this): `material = "\x00".join((turn_id or user_id, question, tool, canonical_json(arguments), nonce))` — the nonce STAYS (two pauses in one turn must not collide); the turn_id replaces the user as the turn's identity when present.

- [ ] **Step 1: failing pins** — two mints with the SAME turn_id derive the SAME key; the same mint without turn_id keeps the (user, question) identity (the existing pins' behavior unchanged); the BFF resume call carries `turn_id` (the query-service pin asserts the outbound body). Mutation gates: drop turn_id from the material → the same-turn pin red; a retried turn double-writes → (the E2E in Task 5 proves the happy path; this pin is the unit owner).
- [ ] **Step 2: run red.** **Step 3: implement.** **Step 4: green** (full agent-service + BFF suites). **Step 5: commit** — `feat(pause): the turn id completes the idempotency contract (§4.9) — the wire contract's fourth optional field, divergence recorded`.

---

### Task 4: web + mobile render the pause

**Files (web):**
- Modify: `components/gov-chat-frontend/src/store/modules/conversation.js` (the SSE frame intake beside the `agent_activity` handling) + `components/gov-chat-frontend/src/components/ChatBotComponent.vue` (the pause card beside the agent-activity block :160-186)
- Test: `components/gov-chat-frontend/src/__tests__/components/ChatBotComponent.test.js` (the established component-test pattern)

**Files (mobile):**
- Modify: `mobile/genie_ai_mobile/lib/services/sse_parser.dart` (the frame parse beside agent_activity) + `mobile/genie_ai_mobile/lib/components/chat/chatbot_component.dart` (the pause widget)
- Test: `mobile/genie_ai_mobile/test/` (the chatbot component test's home)

**Interfaces:**
- Consumes: the `agent_pause` frame (Task 1); the decision endpoint (Task 2).
- Produces (web): a pause card rendered when the message carries the pause state — items with their labels + bounded summaries, options as buttons (`:data-testid="'agent-pause-option-' + index"`), approve/decline buttons for approval kinds (`data-testid="agent-pause-approve"` / `"agent-pause-decline"` — the CHAT SURFACE spelling is `data-testid`, matching ChatBotComponent.vue:167). A click POSTs the decision (the chatbot service module gains the call — read how sendMessage POSTs; the resumed run's SSE replaces the turn's streaming state EXACTLY as a new answer would). The card carries `data-testid="agent-pause-card"`.
- Produces (mobile): the same surface with `Key('agent_pause_card')`, `Key('agent_pause_option_<n>')`, `Key('agent_pause_approve')`, `Key('agent_pause_decline')` (the frontend→twin-mobile rule: every web handle has its Key twin).

- **The reload posture, stated (r1 finding 8):** the pause lives on the queries record (agentic-003), the card renders from the LIVE SSE frame, and a paused turn never joins the conversation — a reload loses the decision surface while the endpoint stays valid. This is the DESIGN, not a gap: no worker "fixes" it by persisting the pause onto conversations/messages (that violates the rollback-continuity rule).
- [ ] **Step 1: failing web pins** (mount the component, feed the frame through the store, assert the card renders the items + the buttons; click approve → the service called with `{call_index: 0, approve: true}`; mutation: render the raw argument_summary as the label → the label pin red — labels only). **Step 2: run red.** **Step 3: implement.** **Step 4: green.**
- [ ] **Step 5: the mobile mirror** (the same pins in the flutter suite; mutation gates mirrored). **Step 6: green** (flutter test). **Step 7: commit** — `feat(pause): the pause card on web and mobile — labels, options, the decision posted`.

---

### Task 5: the E2E round-trip over the REAL stack

**Files:**
- Create: `tests/e2e/chatbot/agent-pause-roundtrip.spec.js`
- Modify: `tests/e2e/helpers/chatbot.js` (the pause helpers beside `waitForBotResponse`)

**Interfaces:**
- Consumes: the real venue posture — this spec runs ONLY on a venue provisioned for it (`skipUnlessVenue` per real-rag-citation.spec.js's pattern): the mock-scheduler running + `AGENT_MCP_SERVER_SCHEDULER_URL` set + `AGENT_PAUSE_SECRET` set + the catalog carrying the scheduler entries + book_slot (S6p2 shipped all of it — the venue provisioning task names the checks, NOT a mock). The errand pipeline is the path: `POST /v1/runs` (through the BFF's question flow) with the errand's trigger question.
- **The venue-model premise (r1 finding 6):** the round-trip needs the REAL model to call `list_slots` and emit only the JSON array (the required find step refuses an unparseable output as run_error) — nothing proves the venue model drives it; the pytest pins proved the MACHINERY with scripted models. The venue posture probe (agent + mock-scheduler + AGENT_PAUSE_SECRET + catalog) is a precondition, the question text is pinned verbatim with its date, and a marginal model fails the spec HONESTLY — that outcome is recorded, never retried.
- Produces: the round-trip pin — the pause card renders (wait-for-condition, hard bound), the option button for a found slot is clicked, the resume streams, the answer confirms the booking (exact assertion on the confirm step's output), `data-testid` handles only, single worker.

- [ ] **Step 1: the spec** (real-rag-citation.spec.js is the shape: loginViaUI → navigateToChatbot → sendMessage → wait — NO route interception, NO fulfillment):

```js
test('an errand run pauses for the choice and the decision completes the booking', async ({ page }) => {
  // ... login + navigate per the helpers ...
  await sendMessage(page, ERREND_QUESTION, { plan: 'errand' }); // the helper forwards the plan leg (Task 2's field); ERREND_QUESTION is PINNED VERBATIM in this spec (it must make find call list_slots for a NEAR-FUTURE date — the pinned text carries the date the venue model needs; a marginal model that fails the parse honestly fails the spec — NO retry, only the Step-3 green venue run is the evidence)
  const card = page.locator('[data-testid="agent-pause-card"]');
  await expect(card).toBeVisible({ timeout: PAUSE_BUDGET_MS }); // wait-for-condition, hard bound
  await page.locator('[data-testid="agent-pause-option-0"]').click();
  await waitForBotResponse(page);
  await expect(getLastBotMessage(page)).toContainText(/booked|confirm/i); // the confirm step's verdict — exact per its real output
});
```

Mutation gates (the spec is its own): the card never renders on a non-pause question → (the negative control: a plain question shows NO pause card — one extra assertion, not a second spec).
- [ ] **Step 2: run against the provisioned venue** (the venue recipe: the k8s live-validation recipe from the S3 memory — agent-server from this branch's build + searxng + pii + mock-scheduler + the catalog CM; `kubectl port-forward`/relay per K8s-WORKFLOW.md). **Step 3: green on the venue.** **Step 4: commit** — `test(e2e): the pause round-trip over the real stack`.

---

### Task ORDER and parallelism

**0 → 1 → 2 → 3 → 4 → 5.** Tasks 1 and 2 touch disjoint files within the BFF only through the persisted block — they run SEQUENTIALLY (1's finalize hands the block 2 persists). Task 4's web and mobile halves parallelize on disjoint components AFTER 2 (the endpoint name is pinned). Task 5 needs everything. The §6.3 deployment-together rule: Tasks 1–4 are ONE merge (the frame without the clients is a dead frame; the clients without the frame never render).

## Self-review

**Spec coverage:** §6.3 (the frame + non-streaming) → Task 1; §6.4 (the endpoint: ownership/single-use/lifetime/resume) → Task 2; §4.9's completion → Task 3; §6.5 (web + mobile) → Task 4; §7.2 (the queries record) → Tasks 1-2; AD-8 → Task 1's versioned frame + the preserved five. ADR agentic-003 (the turn joins a conversation only at save — the pause lives on the queries record, never on the conversation) → Task 2's persistence site.

**Type consistency (read from agent/continuation.py):** the resume body is `{continuation: str, decisions: [{call_index, approve, chosen_option}]}` — the endpoint's body carries ONE decision (the arity refusal names it); the continuation is opaque. The frame field names (`pauseId/items/options/mintedAt/lifetimeS`) are the JS-side camelCase of the core's snake_case payload — the BFF contract test pins the mapping verbatim.

**r1 amendments applied:** the plan leg built at Task 2 (the run body gains it, the queries doc persists it, the resume replays it — without it every errand resume is refused and the E2E cannot start); Task 3's Files carry agent/pause.py (the derivation's only call site); the frame's items forwarded VERBATIM snake_case inside the camelCase envelope; run_paused CAPTURES and the end-of-stream terminal finalizes (the usage record survives); single use is a conditional AQL UPDATE counting updated docs; the venue-model premise named as an honest-failure precondition; the additive-envelope pin kept with a still-unknown kind; the reload posture stated so no worker persists the pause onto conversations.

**Open design decisions made (with rationale):**
1. **turn_id rides the run request** (not the decisions): the retried-turn identity is a property of the TURN, not of one decision; every run (not only resumes) carries it so §4.9's promise covers first runs too. The §6.1 divergence is recorded in the field's docstring + the wire-contract file's amendment section (the `plan` field's precedent).
2. **The lifetime check uses the payload's scalars, not the continuation**: the BFF never opens the opaque string (AD-12); minted_at/lifetime_s ride the frame as display-safe scalars (Task 0).
3. **The endpoint relays SSE**: the resumed run streams back on the decision response — the client's existing SSE machinery renders it like any answer; no polling, no second channel.
