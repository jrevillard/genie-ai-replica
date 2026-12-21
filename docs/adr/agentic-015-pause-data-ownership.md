# ADR agentic-015: The pause-data ownership — one client-facing identity owned by the BFF, the core run private

- **Status**: Revised (2026-12-07 — the operator revisited Decision 2 before any of it was
  implemented: the `/v1/runs` ingress authenticates with the CALLER'S OWN USER bearer —
  the chatqna delegation pattern — not a service credential. Decision 2 below states the
  revised decision; the original service-identity wording is preserved in the
  Alternatives table as the rejected option. Decisions 1, 3 and 4 are untouched. The
  enforcement follow-up **#2369** is re-scoped accordingly and remains unimplemented:
  Accepted is not enforced)
- **Original status**: Accepted (2026-12-06 — the operator accepted this record as it
  stands, relayed by the orchestrator)
- **Date**: 2026-12-06 (revised 2026-12-07)
- **Decision owners**: GENIE.AI engineering (the operator's delegation of 2026-12-06, raised
  live during the agentic walkthrough; this record states it and reads the shipped trust path
  it decides on)
- **Binds**: ADR agentic-006 (pause as a run outcome — the mint-and-emit pair this record
  scopes), ADR agentic-007 (persistence — AD-12, no persistence in the core: the events ARE
  the transport), ADR agentic-009 (the core knows nothing of the outside), ADR agentic-011
  (one owner per store — the same ownership instinct, applied to the pause instead of the
  memory), AD-12
- **Stories**: none yet — the follow-up the decision creates is named in §Consequences and
  filed as its own issue
- **Design**: the shipped pause round-trip (`components/agent-service/agent/pause.py`,
  `components/gov-chat-backend/services/query-service.js`,
  `components/gov-chat-backend/services/agent-frame-writer.js`), read line-by-line for this
  record — every claim below cites the code it was read from

## Context

The pause round-trip is split across two services by design: the agent-service MINTS the
pause; the BFF owns the client identity and the decision surface. The split is the fault
line the operator raised (2026-12-06): who may read a pause? who may resume a run? what
happens when the BFF and the agent disagree on the caller? This record reads the shipped
trust path from the code, states what it already guarantees, names the one gap that remains,
and settles the ownership.

### The frames, as shipped

**The mint** (agent-service). A paused segment ends with two events the core emits —
`pause_requested` then `run_paused` — and every pause routes through ONE mint home:
`mint_continuation` (`components/agent-service/agent/pause.py:42-127`) assembles the
continuation from the trigger's raw record — the pending calls with their recorded
arguments, per-call idempotency keys derived over the mint's own nonce and the call's
pending index (`pause.py:100-116`), the run id, the owner user id, the minted-at time and
the deployment's TTL carried at mint (`pause.py:117-127`). The display fields are
deliberately bounded — a label and a truncated argument summary, never a raw argument
(`pause.py:35-39`). The module reads no knob; `emit_pause` (`pause.py:130-182`) emits the
pair, and the `pause_requested` payload carries the SERIALIZED continuation (`pause.py:177`)
— "the events ARE the transport" (`pause.py:6-8`); nothing is persisted in the core
(AD-12).

**The signing** (agent-service). The payload is signed with the deployment's
`AGENT_PAUSE_SECRET`: HMAC-SHA256 over the compact JSON, wire format `<payload>#<mac>`
(`components/agent-service/agent/continuation.py:205-223`, `:30`). The knob is fail-closed
at both ends — an unset secret keeps the pause path DARK, the mint refuses (`orchestrator.py:1009-1016`)
and the resume refuses (`orchestrator.py:390-394`). The continuation carries a user
binding: `refuses_user` (`continuation.py:196-201`) compares the continuation's minted
`user_id` against a caller-supplied identity and refuses a mismatch by name.

**The client frame** (BFF). The BFF's frame writer projects the seam stream onto client
frames — the agent service never writes a client frame (`agent-frame-writer.js:30-35`). On
`pause_requested` the client gets an `agent_pause` frame carrying ONLY the display-safe
fields — pauseId, kind, the bounded items, mintedAt, lifetimeS, options: "The continuation
does NOT ride the frame" (`agent-frame-writer.js:778-796`). The same discipline covers the
JSON carriers through the pause projection inside `clientFacingMetadata`
(`agent-run-contract.js`), whose comment
names the threat exactly: *"A client holding the continuation could bypass the BFF's
single-use gate by resuming directly; clients address the decision by pauseId through the
decision endpoint."* The signed continuation is stored server-side on the persisted block
(`queries.metadata.agent_run.pause`) and never logged (`query-service.js:1363-1366`).

**The decision** (BFF). `POST /api/queries/{queryId}/agent-pause/{pauseId}/decision`
(`routes/query-routes.js:755-912`, Keycloak-secured `:686-687`) authenticates the HUMAN:
the route reads `req.user?.iss_sub` (`query-routes.js:757-760`), the service resolves the
`queries` doc and refuses a foreign owner with the same 404 a missing doc gets — existence
is never revealed (`query-service.js:1374-1412`, the ownership refusal at `:1392-1395`).
The single-use gate is ONE conditional AQL UPDATE whose filter carries the whole gate —
the pause id, not yet decided, inside the minted lifetime — with a re-read to classify the
loss (`recordAgentPauseDecision`, `query-service.js:1441-1484`) and a best-effort revert
when the resumed run never starts (`revertAgentPauseDecision`, `:1509-1533`). The BFF never
opens the continuation to check anything — the lifetime scalars it gates on are the
payload's display-safe copies (`query-service.js:1416-1419`).

**The resume** (BFF → agent-service). The route relays the resumed run as the response
body: it starts a fresh `queries` doc, replays the stored plan and prior dialogue, and calls
`proxyAgentRun` with `resume: {continuation, decisions}` — the STORED continuation and the
one decision, forwarded VERBATIM (`query-routes.js:869-880`, `agent-frame-writer.js:353-355`;
the BFF never opens it). The agent service's resume validation is an ordered refusal chain
(`_validate_resume`, `orchestrator.py:369-453`): the secret is set; the signature verifies;
the carried lifetime has not passed; the user binding accepts the caller (`orchestrator.py:404-406`);
the pipeline binding holds; the decisions cover every pending call exactly once; an input
decision names a declared option.

### What the trust path actually rests on

Read end to end, the shipped path rests on three legs of very different strength:

1. **The client leg is strong.** The browser (web and mobile —
   `mobile/genie_ai_mobile/lib/components/chat/agent_pause_card.dart` consumes the same
   BFF surface) authenticates with a Keycloak session; the decision endpoint checks the
   caller against the paused doc's owner; the single-use and lifetime gates are enforced
   server-side on the persisted block; and the signed continuation never reaches any
   client — the frame strip and the pause projection (`clientFacingMetadata`) see to that.

2. **The service leg is trust-by-network.** `POST /v1/runs` carries no authentication
   (`app.py:718` — no auth dependency; `agent-routing.js:26` the in-network default
   `http://agent-service:8010`). The bearer the BFF forwards on the run body
   (`agent-frame-writer.js:107`) is the USER's Keycloak token, riding along for the tool
   adapters' outbound legs — it authenticates the run's EGRESS, not the run's INGRESS.
   Whoever can reach the agent service can submit a run or a resume.

3. **The user binding is a consistency check, not a boundary.** The identity
   `refuses_user` compares against (`request.context.user_id`) is a value in the run
   request body (`capabilities/contract.py:237`, assembled by the BFF —
   `agent-json-result.js:201-209`). The check binds the continuation to the run request's
   OWN user id — valuable as tamper-evidence between the paused doc and the resumed
   request (a corrupted, mixed-up or wrongly-assembled resume refuses loudly) — but it is
   the same caller asserting both sides. Against a caller the network trusts but the BFF
   did not vouch for, it proves nothing.

So the answer to the operator's fault-line questions, read from the code: who may READ a
pause — only the BFF, by discipline (the strip), not by construction; who may RESUME a run
— anyone on the network holding a continuation, within its carried lifetime, because the
resume's only state is the signed blob itself (AD-12: no persistence, hence no server-side
single-use at the agent); and a BFF/agent disagreement on the caller is absorbed silently —
the agent accepts whatever user id the request asserts, so a disagreement never surfaces as
a refusal.

## Decision

**ONE client-facing identity, owned by the BFF; the agent-service's runs are PRIVATE.**
The pause secret stays an agent-service-internal signing key; the continuation token is
re-scoped — signed for the BFF, never for the browser; the decision endpoint is the ONLY
client door to a pause.

1. **The BFF owns the client-facing identity.** The Keycloak session realm — `req.user`
   and the `queries` doc's `userId` — is the only identity any client-facing surface
   reasons about. The decision endpoint keeps exactly today's auth claims: session
   authentication, doc-ownership refusal, single-use, minted-lifetime. No new client
   credential exists; nothing about the external contract changes.
   *(Amended 2026-12-16, ADR agentic-017 D3, landed #2408: single-use and the
   minted-lifetime gate move to the agent's own store — the endpoint keeps session
   authentication and the doc-ownership 404s, and the single-use/expiry answers are
   the agent's, relayed verbatim.)*

2. **Agent runs are private — addressed by run id, authenticated as the USER who owns
   them (revised 2026-12-07).** The `/v1/runs` leg carries the CALLER'S OWN Keycloak
   bearer — the chatqna delegation pattern (`genie-ai-overlay/chatqna/genieai_chatqna.py`
   takes the user token propagated by the backend and validates it), not a service
   credential. The agent service validates the bearer the way the Python fleet already
   does (signature, issuer and expiry — the fleet's validator does not check the audience:
   `options={"verify_aud": False}`, `genie-ai-overlay/chatqna/keycloak_token_validator.py:229`;
   corrected 2026-12-08) and refuses a run whose asserted `context.user_id` does not equal the
   token's `sub` (superseded 2026-12-08, ADR agentic-018 T12: the run body carries no identity) —
   the user binding stops being the caller's own assertion and becomes a
   token-grounded check. The user IS present at both ends of the leg (submitting a run
   and resuming a pause are decisions a live session makes), so a fresh bearer is always
   the thing being relayed; no credential outlives the interaction. Service credentials
   stay reserved — by the operator's taxonomy — for the long, non-interactive processes
   (dataprep ingest, okf-server import) and the one genuinely autonomous leg this tier
   already has (the `AGENT_PROBE_BEARER` probe). **This is the one NEW capability the
   decision creates** — the shipped leg is unauthenticated (§Context, leg 2) — and it is
   the follow-up the decision files (§Consequences). What the ingress does NOT do:
   distinguish the BFF from any other bearer-holding caller. That narrowing is the
   network's job (the agent tier's NetworkPolicy admits the backend; the compose venue's
   flat network accepts the same class of direct-call risk chatqna has always had), and
   the direct caller gains nothing — a run outside the BFF has no frame relay, no
   persistence, and its resumes still answer to the signature chain below.

3. **The decision endpoint is the ONLY client door.** No client ever addresses the agent
   service, and no pause artifact is ever client-visible: the `agent_pause` frame carries
   display-safe fields only, every JSON carrier goes through `clientFacingMetadata`'s pause
   projection, and the
   signed continuation exists in exactly two places — the persisted block and the
   service-to-service resume body. Today this is enforced by the strip's discipline; this
   record promotes it from hygiene to contract: the continuation is a BFF↔agent-service
   artifact whose audience is the service leg, not a token any client could ever hold.
   *(Amended 2026-12-16, ADR agentic-017 D3, landed #2408: the continuation now exists in
   exactly ONE place — the agent's run store, keyed by `pause_id`, encrypted at rest
   (ADR agentic-018 T9); it rides no event and no resume body. The strip remains as the
   legacy persisted blocks' guard.)*

4. **The pause secret stays internal to the agent service.** It signs continuations and
   nothing else; it never leaves the service; no deployment surface reads it but the
   service's own env (`orchestrator.py:253`). The user binding inside the continuation
   keeps its place in the resume chain — re-scoped honestly as what it is: the
   tamper-evidence between the BFF's paused doc and the resumed request (§Context, leg 3),
   now cross-checked against the bearer's `sub` at resume, so the binding is
   token-grounded on both ends. The boundary is the session on the client leg and the
   caller's own user bearer on the service leg.
   *(Amended 2026-12-16, ADR agentic-017 D3, landed #2408: the secret is now the
   continuation's AT-REST encryption key (Fernet, derived) in the agent's store — the
   blob no longer travels, so there is nothing to sign; the fail-closed dark path is
   unchanged, and the store record's user binding is minted from the validated bearer's
   `iss#sub` composite, never a body field.)*

### What this record does NOT settle

The validator's exact deployment shape (the shared JWKS validation the Python fleet
already runs vs an introspection round-trip), the migration of an existing paused turn
across the change, and whether any non-BFF consumer will ever need a direct agent-service
door. Those are the follow-up's business; the ownership, the door and the credential's
shape — the caller's own user bearer — are settled here.

## Alternatives considered

| Alternative | Status | Reason |
|---|---|---|
| Browser→agent direct — the client holds the signed continuation and resumes the run itself | Rejected | the client would hold a REPLAYABLE credential: the resume's only state is the signed blob (AD-12 — no persistence, no server-side single-use at the agent), so one decision could replay until the TTL passes, and every replay dispatches the approved tool's write. The agent service would face the network, its user binding would degrade to client-asserted, and the BFF's single-use gate would guard nothing |
| Pause data fully in the BFF — the BFF mints and holds the continuation | Rejected | the mint must sit with the run that owns the pending call: the arguments, the idempotency keys' nonce material, the step outputs and the pipeline position are run-local state the BFF never sees. Moving the mint across the seam ships that state on every event — a checkpoint by another name, the shape ADR agentic-006 already rejected |
| The split as shipped, recorded without the service leg's auth | Rejected | trust-by-network is the fault line the operator raised: the strip and the binding stay disciplines of an unauthenticated leg. With the bearer, every trust claim in this record is enforced by an authenticated identity instead of assumed from network position |
| **A service credential on `/v1/runs`** (the 2026-12-06 wording of Decision 2: a dedicated client_credentials client, the dataprep/okf-server pattern — follow-up #2369 as originally filed) | **Rejected 2026-12-07** | the operator's revision, before any implementation: a service credential on an INTERACTIVE leg buys nothing the delegation does not and costs a client, a secret and its rotation. The user is present at both ends of the leg (submit and resume are live-session decisions), so the fresh bearer is always available; the token's `sub` grounds the user binding cryptographically instead of trusting the BFF's body assertion; and the credential would be the only thing distinguishing "the BFF" from "a user" — a distinction the NetworkPolicy already enforces and a direct caller cannot exploit (no frame relay, no persistence, resumes still signature-gated). Service credentials stay where the operator's taxonomy puts them: the long, non-interactive processes (dataprep ingest, okf-server import) and the autonomous probe leg (`AGENT_PROBE_BEARER`) |

## Consequences

- **What moves**: the decision endpoint's auth claims — nothing; they stay as shipped.
  The pause frame's token scoping — nothing at runtime; the strip becomes contract. The
  mobile twin — nothing: it consumes the same BFF decision endpoint
  (`agent_pause_card.dart`) and never learns of the agent service. The `/v1/runs` leg —
  it gains the caller-bearer requirement: **follow-up issue #2369, re-scoped
  2026-12-07** (the agent-service's bearer-validation dependency — the fleet's existing
  JWKS pattern, no new Keycloak client and no secret — plus the `sub` == `context.user_id`
  refusal and the compose/k8s wiring of the issuer config; code, so it is filed, not
  folded into this record). The BFF already forwards the user bearer on the run body for
  the tool adapters' egress — the ingress reads the SAME header/body value, so nothing
  new travels the wire.
- **What breaks**: nothing user-visible, provided the BFF keeps its external contract —
  the web and mobile clients see the same frames, the same endpoint, the same refusals.
  The agent service's request surface narrows (an unauthenticated caller is now refused
  before validation), which is a break only for a caller that never should have existed.
- **What gets simpler**: one trust boundary instead of a discipline — and one FEWER
  credential than the 2026-12-06 wording. The questions the operator raised get code
  answers — who may read a pause: the BFF, because it authenticated the human; who may
  resume: the caller presenting the owner's own valid bearer, which only the BFF relays
  in practice; a BFF/agent disagreement on the caller: no longer manufacturable at all —
  the agent checks the asserted `user_id` against the token's `sub` and refuses the
  mismatch by name. The agent service's namespace egress shrinks to the BFF + its
  adapters; it is no longer a service whose validity depends on being unreachable.
- **Neutral**: revisit triggers — (a) if a second legitimate caller of `/v1/runs` ever
  appears that is NOT a user session (a batch worker, an eval harness), THAT caller gets
  a service credential — the operator's taxonomy puts one there, and the record reopens
  to name it; (b) if the continuation ever needs to outlive the BFF that stored it (a
  cross-restart pause), AD-12 reopens with it; (c) if the client ever needs richer pause
  state than the display frame carries, the frame gains fields — the continuation never
  becomes the channel.

## References

- ADR agentic-006 — pipelines and pause as a run outcome (the mint-and-emit pair, the
  rejected checkpoints)
- ADR agentic-007 — persistence for iteration 2 (AD-12: the events ARE the transport)
- ADR agentic-009 — the core knows nothing of the outside
- ADR agentic-011 — the agent memory store (one owner per store: the same instinct)
- The mint: `components/agent-service/agent/pause.py`, the signing:
  `components/agent-service/agent/continuation.py`, the resume chain:
  `components/agent-service/agent/orchestrator.py` (`_validate_resume`)
- The BFF surface: `components/gov-chat-backend/routes/query-routes.js` (the decision
  route), `services/query-service.js` (resolve/record/revert), `services/agent-frame-writer.js`
  (the frame projection), `services/agent-run-contract.js` (`clientFacingMetadata`, whose
  internal pause projection is the strip)
- The delegation pattern this record lands on (revised 2026-12-07): the user bearer
  propagated backend→service, `genie-ai-overlay/chatqna/genieai_chatqna.py` (§2167: the
  bearer rides the request; the validator: `genie-ai-overlay/tests/test_keycloak_token_validator.py`)
- The service-credential pattern, kept for the long non-interactive processes only:
  `components/okf-server/services/service-token.js`,
  `genie-ai-overlay/dataprep/keycloak_service_account.py`
