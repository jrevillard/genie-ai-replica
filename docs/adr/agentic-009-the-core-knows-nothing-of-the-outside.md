# ADR agentic-009: The core knows nothing of the outside — identifiers are opaque tokens

- **Status**: Accepted (2026-12-01 — worked through the design sessions and slice reviews; proven on the venue: the pause round-trip E2E green on the k3s stack)
- **Date**: 2026-11-26
- **Decision owners**: GENIE.AI engineering (operator accepts at merge)
- **Binds**: FR-28 (retained data), ADR agentic-004 (runtime port governance by construction), ADR agentic-005 (tool sources and MCP consumption), the architecture spine's hexagonal rule, the S1 slice's dependency rules (C, R1–R3, T, L1, L2)
- **Story**: MR !1088 (agentic iteration 2, S1 — architecture rules and the port assembly)

## Context

The agent service is hexagonal: a core that decides (`agent/`, `pipelines/`, `preparation/`, the
contract modules of `capabilities/`), a measurement layer that verifies a deployment
(`measurement/`), leaf adapters that reach the corpus (`capabilities/adapters/`), and a host
that composes (`app.py`, `assembly.py`). The dependency rules (`tests/test_architecture.py`) enforce the
**direction** of the imports — R1 (no I/O library in the core), R2 (no cross-layer import), R3 (only the
listed modules import the leaf adapters), L1/L2 (the adapters access the ports alone; the capability
accesses the ports and the adapters).

**Those rules police the imports, not the vocabulary.** A core module that never imports an adapter can
still carry a platform's shape in its own text, and the rules stay green. The live E2E suite
(`tests/e2e/chatbot/real-rag-citation.spec.js`) proved it on 2026-11-26: the agentic path answered
`QZK‑7319` (U+2011) where the deployed path answered `QZK-7319` (ASCII), and the trace led to a
core-side guard that refused **every** document id the corpus holds.

### The five leaks

The audit (2026-11-26) of the core's text — not its imports — found five places where the core names
a platform's vocabulary:

| # | The leak | Where | What it cost |
|---|---|---|---|
| **F1** | The **form** of a document id (`[0-9]+`) | `validate_file_id`, `capabilities/identifiers.py` | The guard refuses the ids the doc-repo actually mints (`<timestamp>_<uuid-prefix>`), so `read_source` fails with `authorization_failure` on **every** document |
| **F2** | The **Arango adapter** imported by a core module | `capabilities/search_knowledge.py` (the adapter import, since removed) | The port builds its own connector; `capabilities.search_knowledge` had to be added to `KNOWN_ADAPTER_IMPORTERS` for R3 to hold |
| **F3** | The **charset of an Arango graph name** | `validate_graph_name`/`ensure_graph_name_config`, `capabilities/identifiers.py`; applied to the deployment's graph in `AuthorizedExecutor`, `capabilities/executor.py` | The core validates a deployment-configuration value against the database's accepted identifier charset |
| **F4** | The **vocabulary of the OKF counterparty** (`repo_id`, `concept_id`, `bundle_version`) | `capabilities/contract.py`; `AuthorizedExecutor._read_okf_concept`, `capabilities/executor.py`; `content_finding`, `agent/taint.py`; `check_reference_validity`, `agent/verification.py` | The core's *identity model* is the counterparty's data model |
| **F5** | A **display name derived from an id** (`str(file_id).replace("_", " ")`) | `capabilities/citations.py` (the derivation, since removed) | The citation card shows `"1794932396634 ea188888"` — a deformed id, not a name; the E2E's source-card assertion can never hold |

F5 was a **recorded delta**, not an oversight: `capabilities/citations.py`'s own docstring named it
("the deployed legacy branch resolves `document_name`/`url`/`categoryLabels` from doc-repo metadata per
answer … Widening the delta — resolving doc-repo metadata here — is a deliberate future extension, not
silently taken"). The deployed path resolves the metadata per answer
(the per-answer metadata resolution of `ChatQnAService`,
`genie-ai-overlay/chatqna/genieai_chatqna.py`); the agentic path now does too — on BOTH branches, each asking the
platform that holds the source.

### What is NOT a leak

Naming a counterparty in a **port** is the port's job: a port says what it expects from a connector,
and `repo_id`/`concept_id` are the OKF port's own vocabulary. The prohibition is on the **form of an
identifier minted elsewhere**, on the **import of a concrete connector by the core**, and on **deriving
a value from an identifier**.

## Decision

**The core knows nothing of the outside. An identifier is an opaque token; a value that needs a
platform to exist is fetched from that platform, never derived from an identifier.**

1. **An identifier is an opaque token.** The core validates it — a charset and a length — and treats
   it as a token with no structure. It never knows the *form* an identifier has where it was minted:
   the doc-repo's `<timestamp>_<uuid-prefix>`, the OKF server's repository token, an ArangoDB graph
   name. The form belongs to the adapter that resolves the identifier, and the core's guard accepts
   the general token shape.
2. **An identifier never derives a value.** The core does not turn an identifier into a display name,
   a URL, a label or a title. A source carries what the platform knows about it — the doc-repo's
   `file_name`, its labels; the OKF server's card title — resolved **through the adapter**, or nothing
   at all. The id-derived name disappears; where the deployed path resolves metadata per answer, the
   agentic path resolves it through the same port the deployed path uses, and the D1 rule (a source
   whose record does not resolve is not surfaced, and contributes no score to the aggregate) holds.
   **The rule is symmetric**: each branch asks ITS OWN platform for its source's name — the document
   repository for a legacy document, the OKF server for a concept — and a name that does not resolve
   is as fatal as an identity that does not resolve. There is no branch that keeps an id-derived
   label: the deployed path's OKF fallback (the concept's id as the label, `ChatQnAService`,
   `genie-ai-overlay/chatqna/genieai_chatqna.py`) is a **divergence we accept**, not a shape we inherit.
3. **The corpus leg is a label, not a database concept.** The core manipulates an opaque leg label;
   the adapter that serves a leg resolves it to the collection, the view and the identifier the
   platform uses. The core never validates a leg against a database's charset.
4. **The counterparty's vocabulary stays in the port.** A port may name the shape it expects from its
   connector. What the core may not do is carry a *concrete connector* or a *minted identifier's form*.
5. **The rule is enforced by a ratchet, and it is measured before it is shrunk.** The architecture
   test reads the core's **text** — not its imports — and grows one rule per SHAPE of leak, each
   naming a ratchet of known findings: **R4** (a deciding module carries a platform's vocabulary),
   **R5** (an identifier guard encodes a platform's form), **R6** (the core states a foreign
   system's acceptance rules). Every fix removes one finding and shrinks the list in the same
   commit. A **new** leak turns the test red immediately — the ratchet is a floor as well as a
   ceiling. **R6** reads a SHAPE (a subject and an acceptance verb) and names no platform: a rule
   that named the platforms would only catch the platforms it already knows. **R4** is by
   construction a ratchet of KNOWN vocabularies plus one shape — see "What the ratchets prove"
   below for exactly how far each of them reaches.

### Why the ratchet comes first

Five leaks were found by reading the core's text; the text is where the next one hides. The rules that
exist police imports, and the import direction was never the defect — a core module may hold a
platform's *name* without importing a platform's *module*. The measurement has to exist before the
correction, or the correction is a guess about what "done" means.

## Acceptance scenario

| Phase | Action | Expected |
|---|---|---|
| Measure | The architecture test runs on the tree as it stands | The ratchets name every leak the core's text carries (F1–F5), each with its file and the finding |
| Fix F1 | A document id in the doc-repo's own form reaches `read_source` | The guard accepts the token; the adapter validates the platform's form; `read_source` resolves the document |
| Fix F2 | The capability no longer builds its own connector | `capabilities.search_knowledge` leaves `KNOWN_ADAPTER_IMPORTERS`; the host injects the connector the capability drives |
| Fix F3 | A deployment misconfigures its corpus leg | The refusal names the deployment's configuration, not a database's charset; the core never sees the charset |
| Fix F5 | An answer cites a source | The citation card carries the source's **name** — the document's, resolved through the doc-repo port; the concept's, resolved through the OKF port — never a deformed id; a source whose record does not resolve is not surfaced and contributes no score (D1), on either branch |

## Alternatives considered

| Alternative | Verdict | Why |
|---|---|---|
| Widen the id guard's regex and stop there | **Rejected** | It fixes F1's symptom and leaves the cause: the core still knows a platform's form, and the next format change silently refuses the corpus again. |
| Move the guard into the adapters, keep the platform's exact forms in the core | **Rejected** | The form would still be a core constant — only the *call site* would move. The core's text would still name the platform. |
| Keep the delta and let the citation card show the deformed id | **Rejected** | The E2E's source-card assertion can never hold, and the user sees an id where a name belongs. The deployed path already resolves the metadata; the agentic path is the one that diverges. |
| Rename the counterparty's vocabulary in the ports (drop `repo_id`/`concept_id`) | **Rejected** | A port names what it expects; the vocabulary is not the leak. Renaming it would churn the contract without moving a boundary. |
| Enforce the rule by review only (no ratchet) | **Rejected** | The five leaks were found by reading text, not by any rule; the next one will be too. A ratchet makes the class visible and the shrinkage measurable. |

## The leak ledger

Each leak, the rule that MEASURES it, and the commit that closes it. A leak
without a rule is a leak that returns.

| # | The leak | The rule that measures it | State |
|---|---|---|---|
| F1 | The **form** of a document id | **R5** — the identifier guards accept any safe token | closed (`9d50e6a80`) |
| F2 | The **Arango adapter** imported by a core module | **R3** + **L2** — the capability leaves `KNOWN_ADAPTER_IMPORTERS` and reaches the corpus through the ports alone | closed (`a1c7e5c67`) |
| F3 | The **charset of an Arango graph name** | **R6** — the core states no foreign system's acceptance rules | closed (`c68f856b4`) |
| F4 | The **vocabulary of the OKF counterparty** | the port boundary itself — the core consumes the port's types and declares none of its own | verified, no change |
| F5 | A **display name derived from an id** | **R4** — the deciding modules carry no platform vocabulary | closed on **both** branches: the legacy branch resolves the document's name through the doc-repo port (`f8100fab9`), the OKF branch resolves the concept's title through the OKF port — and the R4 ratchet's known-leak set is **empty** (which says the core carries none of the shapes and vocabularies R4 reads — see "What the ratchets prove"). The scope is the **agent service's core** (the modules R4 scans): the BFF's compatibility fallback for an OLDER agent payload (`components/gov-chat-backend/services/agent-run-contract.js`), which derived a label from an id when this was written, is gone since the web-citation slice — and in any case the backend is the adapter to the client, not the core |

**R6 is generic.** It reads the core's text for the SHAPE of an acceptance
claim — a subject and an acceptance verb, or a `<name>-safe` compound — and
reports the subject when it is a NAME that is not one of the core's own
concepts. No platform is named in the rule: `Redis`, `S3`, `okf-server`,
`vLLM` and `TEI` are caught by the shape — "Redis key accepts …", "TEI
endpoint requires …" — and an ordinary word ("the datastore accepts") is
not. The allow-list holds the core's vocabulary and never a platform's name.
The rule reads an ACCEPTANCE verb; a foreign rule stated with another verb
is out of its reach (see "What the ratchets prove").

**R4 is a floor, not the proof.** Its rule reads the SHAPE of an
id-derived value (a `replace` whose separator is the token's own `_`), not
the spelling this codebase used — the same call written `replace("_"," ")`
or with single quotes is caught too. It still catches a shape, not every
invention a future change could make. The property itself is carried by the
BEHAVIOURAL assertions (the citation card carries the source's own name, on
either branch), and those are where F5's closure is proven; the ratchet's
empty known-leak set says the core carries no id-derived value **in the shape
the rule reads**.

**What the ratchets prove — and what they do not.** The import-direction half of this
decision is COMPLETE and verified: R1–R3, L1 and L2 hold on the tree, and the only
host-to-adapter importers are the two the composition root owns. The TEXT half is a set of
ratchets over the leaks that were found, and each of them has a reach that is narrower than
"the core is clean":

| Rule | What it reads | What its empty result proves |
|---|---|---|
| R4 | the deciding modules' code, for **one shape** (an id turned into a display value) plus **three literal vocabularies** the author already knew (Arango's collection names, the `ARANGO_` prefix, the document repository's HTTP surface) | the core carries none of THAT shape and none of THOSE three vocabularies |
| R5 | the identifier port's public guards, found by **signature**, and both halves of each (it accepts a safe token, it refuses an unsafe one) | no guard encodes a platform's form |
| R6 | the deciding modules' **prose**, for a subject and an **acceptance verb** | the core states no acceptance rule about a system it does not implement, **in the phrasings the rule reads** |

So an EMPTY known-leak set means "no text matches what these rules read" — it is NOT a proof
that the core carries no platform vocabulary. It is a floor, and a floor is what a ratchet
is for. Two limits are named here so no reader mistakes it for more:

- **R4's three vocabularies are a list.** A platform whose vocabulary is not in that list
  enters the core today without turning any rule red.
- **R6's verbs are a list.** A foreign rule stated with another verb — "the endpoint
  *served* …", "vLLM *validates* …" — is invisible to it, and the rule reads prose, the most
  volatile surface in the tree.

**The measurement surface owns its own tool contract.** The v06 matrix measures how an
endpoint behaves under DIFFERENT tool declarations — a strict schema, a permissive one — so
its schemas are the matrix's subject, not a copy of the product's. The product's
declarations live with the product (`agent/sources.py`), and the matrix's live with the
matrix (`measurement/v06_harness.py`); the two are meant to differ, and the matrix's
verdicts describe the contract it declared. The registry's model-facing JSON schema is the
DECLARATION the model is told; the contract's typed input is the ENFORCEMENT (ADR
agentic-009, F4) — the two are kept in step by the equivalence suite, not by one code path.

**The vocabulary no rule reads, recorded.** The core still carries platform names that the
rules above do not look for, and the ledger's empty sets do not speak about them: the OKF
counterparty's name in the port guards' prose
(`validate_repo_id`/`validate_concept_id`, `capabilities/identifiers.py` — the concept read's
error messages (`capabilities/executor.py`) carried it when this was written; they no longer
do), the
model endpoint's name in the no-agent path's prose
(`GenerationClient.model_id`/`GenerationClient.generate`,
`measurement/noagent/generation.py`), and the deployment's `CHATQNA_*` / `VLLM_*`
environment names (`NoAgentConfig.load`, `agent/config.py`;
`_VLLM_CONTEXT_OVERFLOW_MARKERS`/`parse_tokenize_count`, `preparation/translation.py`). These pre-date this
slice — the slice added the DECISION, not these strings — and they are left in place as a
recorded residual rather than silently fixed: the no-agent path reads the deployment's
environment names and the OpenAI-compatible wire shapes by design, and moving them behind a
port is its own slice of work. What the decision buys today is the DIRECTION (the core
reaches the outside only through ports) and a ratchet that grows one rule per shape of leak.

**R5 sweeps by signature, not by name.** The rule looks for the port's
public guards — a public function that takes an identifier and returns it —
so a guard is covered whatever it is called. The prefix it once matched
(`validate_`) left the port's SECOND guard (`ensure_graph_name_config`)
unlooked-at: a sweep that reported "no guard encodes a form" over a guard
that was never called proved nothing about it. A guard is a guard by what it
DOES; a name is a convention.

**F4 needed no code.** The counterparty's vocabulary stays in the port:
`capabilities/contract.py` declares the OKF identity types
(`OkfConceptProvenance`, `AuthorizedRepo.repo_id`) and `capabilities/sources.py`
declares the OKF read, and the core consumes them from there — the executor
imports the port's provenance type, the verification ledger reads the port's
provenance fields. The core defines no identity model of its own, so there is
nothing to move.

## A recorded divergence from the deployed path — the OKF concept

Three deltas, one decision: the agentic path resolves an OKF concept's name
through the OKF server, and it resolves a concept's IDENTITY through the
CAP-1 join. The deployed path does neither.

**What differs — the name.** The deployed path surfaces an OKF concept with
its id as the label (the OKF fallback, `ChatQnAService`,
`genie-ai-overlay/chatqna/genieai_chatqna.py`:
`str(file_id).replace("_", " ").strip()`). The agentic path reads the
concept's card through the OKF port and surfaces the card's **title**. The
deployed path's id-derived label is a value derived from a token — F5 — and
this path does not derive it.

**What differs — the identity.** The deployed path recognises an OKF concept
by the GRAPH NAME of the provenance (`graph_name.startswith("OKF_")`,
`ChatQnAService`, `genie-ai-overlay/chatqna/genieai_chatqna.py`): a chunk the document repository cannot resolve
(an OKF concept has no document) is still surfaced, as an OKF source, and its
score counts. The agentic path recognises it by the **CAP-1 identity join**:
`capabilities/search_knowledge.py` builds the OKF provenance only when the
join resolved a `repo_id`. A chunk whose join degraded (`cap1_degraded`) is
therefore carried as a LEGACY provenance, the document repository 404s its id
by design, the D1 rule drops it — it is neither cited nor scored, and a corpus
of only such chunks reports `is_grounded: false`.

**What differs — the availability of the name.** The deployed path never
READS a concept's name, so an okf-server outage costs it nothing: it surfaces
the concept (with its id as the label) and counts its score. The agentic path
reads the card, so the D1 rule now applies to a NETWORK READ: a server that is
down, a repository the fence refuses, a card that carries no title — the
concept is unresolved, and an unresolved concept is neither cited nor scored.
The same corpus can therefore report `is_grounded: true` on the deployed path
and `is_grounded: false` on the agentic path, when the okf-server is
unreachable. That is the price of never deriving a name from a token: a name
that cannot be fetched is not a name.

**Why the divergence stands here.** The deployed path's gate IS the
counterparty's vocabulary — the `OKF_` prefix is the OKF pillar's naming, and
reading it in the core is exactly what F4 forbids. The agentic path takes the
identity from the join instead, so the core never learns a platform's marker.
Closing the gap therefore means choosing between two costs: the core reads the
`OKF_` marker (F4 returns), or the port's identity type makes `repo_id`
optional and the per-citation authorization check
(`check_reference_validity`, `agent/verification.py`) accepts an OKF citation
whose repository is unknown — a change to the AUTHORIZATION semantics, on a
path this slice cannot exercise (the laptop venue runs no OKF pillar).

**No authorization rule changed.** The card is read through the OKF server's
own serving route (`GET /api/okf/repos/:repo_id/concepts/:concept_id`), which
applies the repository's fence and the publication gate **on the caller's
token** (`components/okf-server/controllers/repository-controller.js`). A
concept the server does not serve is not surfaced, and a 403 and a 404 both
mean "does not resolve". The decision about a concept's NAME was never a
decision about who may read it.

**The resolution's bound.** The names are resolved at answer time, one read
per DISTINCT delivered source (the ledger dedups by identity, so the fan-out
is the answer's source count, not the tool-call budget). Each read carries the
adapter's own timeout (10 s), and every failure is a resolution that did not
happen — the D1 rule, never a failed answer. A platform that accepts the
connection and stops answering therefore delays the verdict frame by that
timeout and then drops its sources: the same shape the legacy branch already
had, now with the OKF branch on top of it.

**Recorded, not decided here.** This slice carries the divergence as a known
delta; the OKF pillar's own story owns the decision, with the pillar deployed
and the degraded case reproducible.

## Consequences

- **Positive**: the core stops breaking when a platform changes its id format; the citation card shows
  a document's name; the dependency rules gain a second axis (the vocabulary) next to the first (the
  imports); every future connector is added behind a port without the core learning its vocabulary.
- **Negative**: the ratchet test reads source text, so a reworded comment can trip it — the patterns
  are scoped to code, not prose, and the finding names the literal so the edit is obvious. The
  id-resolution per answer costs a doc-repo round-trip the deployed path already pays.
- **Reconsideration triggers**: a platform that mints identifiers the token charset cannot express (the
  guard would have to widen, in the adapter); a counterparty whose vocabulary must be richer than a
  port's; an identifier the core must *interpret* rather than carry (a version, a partition key) —
  that value belongs in the record, beside the token, not in the token.

## References

- The architecture rules and their ratchets: `components/agent-service/tests/test_architecture.py`.
- The id guard and its consumers: `components/agent-service/capabilities/identifiers.py`,
  `components/agent-service/capabilities/executor.py`.
- The citation envelope and its recorded delta: `components/agent-service/capabilities/citations.py`;
  the deployed resolution: the OKF-fallback tail, `ChatQnAService`,
  `genie-ai-overlay/chatqna/genieai_chatqna.py`.
- The document repository's minted id: `generateUniqueFileId`,
  `components/document-repository/src/utils/fileUtils.js`.
- ADR agentic-004 (runtime port governance by construction), ADR agentic-005 (tool sources and MCP
  consumption), ADR agentic-001 (retained answer visibility — the D1 rule's provenance).
