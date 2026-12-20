# BFF hexagonal refactor — design

- **Date**: 2026-12-07
- **Status**: Draft (design approved in session; awaiting operator review)
- **Component**: `components/gov-chat-backend` (the BFF)
- **Branch**: `refactor/bff-hexagonal` (long-lived; stacked MRs per domain)
- **Model**: hexagonal (ports & adapters) with an onion/DDD interior, aligned
  with `components/agent-service` on `feat/agentic-foundations/prd`
  (ADR agentic-009, `tests/test_architecture.py`).

## Context

The BFF is ~26k non-test LOC (25 971 in the product directories) with no
architectural boundary: 11 routers, 19 top-level services (34 files under
`services/` recursively, the translation subdirectory included), 3
middlewares, 46 `shared-lib` imports outside tests and scripts. I/O is
concentrated in the services (measured over
services+routes+controllers+middleware+root: arangojs ×9, axios ×5, fs ×10,
ioredis ×1). The agent service, built alongside it, is hexagonal with
enforced dependency rules; the BFF should speak the same language.

Style survey (settled in session): hexagonal, onion and clean architecture
share one rule — dependencies point inward. "Explicit Architecture"
(hgraca) is their synthesis, not a different style; the useful borrowings are
business-need ports, domain events where the domain needs them, and no CQRS
bus in v1. The chosen model is hexagonal with an onion/DDD interior.

## Decisions

| Point | Decision |
|---|---|
| Scope | The whole BFF |
| Delivery | Long branch `refactor/bff-hexagonal`, stacked MRs per domain |
| Layout | Global hexagon: `src/{domain,ports,adapters,host}` |
| Interior | Onion/DDD: use cases, domain model, domain services, domain events |
| Architecture test | a custom import-boundary gate inside the existing Jest run, with a ratchet (ArchUnitTS was probed and dropped: it cannot follow CommonJS `require()` edges) |
| Ports | One port per capability the domain names; owned by the consuming domain |
| CQRS bus | Not in v1 |

## Target structure

```
components/gov-chat-backend/
  src/
    domain/            # PURE CORE: models, value objects, use cases, domain events
      chat/            #   query, history, answer translation orchestration
      catalog/         #   services, categories
      identity/        #   session, profile, provisioning
      admin/           #   dashboard, logs, analytics, database operations
      weather/
    ports/             # interfaces per BUSINESS NEED (never per tool API)
      conversation-store.js
      token-verifier.js
      retrieval.js
      llm-chat.js
      translation.js
      log-reader.js
      cache.js
      document-source.js
      identity-provider.js
      security-scan.js
      mailer.js
      clock.js
    adapters/          # concrete connectors, one directory per tool
      arangodb/
      keycloak/
      opea/
      vllm/
      victorialogs/
      docrepo/
      okf/
      redis/
      clamav/
      smtp/
      cpu-translation/
    host/
      http/            # express app, routers (driving adapters), middleware
      composition.js   # wiring root: instantiate adapters, inject into use cases
      config.js
  __tests__/
    architecture.test.js
```

## Dependency rule

The BFF's counterpart of the agent service's R1/R2:

| Layer | May import |
|---|---|
| `domain/` | only `domain/` and `ports/` — no I/O library, no adapter, no express |
| `ports/` | nothing concrete (in JS: no imports beyond JSDoc types) |
| `adapters/` | `ports/`, `domain/` (dependencies point inward) and its own tool directory |
| `host/` | anything (it is the composition root) |

Rule names used by the gate (the plan's vocabulary; the agent service's own
R1/R2 are different rules and are not reused here):

| Name | Rule |
|---|---|
| C1 | `domain/` imports only `domain/` and `ports/` |
| R1 | `domain/` imports no I/O library (`express`, `arangojs`, `axios`, `ioredis`, `redis`, `pg`, `nodemailer`, `fs`, `child_process`, `http`, `https`, `net`, `shared-lib`, …) |
| C2 | `ports/` imports nothing concrete |
| C3 | an adapter imports only `ports/`, `domain/` and its own tool directory |
| C4 | `host/` imports no legacy file (the allowlist shrinks only) |

Bare package specs (`require('shared-lib')`) are checked by R1's forbidden
list, not by the path rules: `importsOf` only resolves relative specs.

How `shared-lib` is reached: in the checkout there is no `shared-lib`
directory. The Docker image copies `shared/lib` to `./shared-lib`
(`Dockerfile:15`, `:65`), and local Jest resolves `./shared-lib/...` through
`moduleNameMapper` entries. The gate therefore treats `shared-lib` as a bare
spec and forbids it inside `domain/`.

## Mapping of existing code

| Existing | Destination |
|---|---|
| `services/query-service.js` (83 KB) | `domain/chat/` split into use cases (`askQuestion`, `streamAnswer`, `translateAnswer`, …) + `domain/chat/model/` |
| `services/chat-history-service.js` (83 KB) | `domain/chat/history/` + `ports/conversation-store.js` |
| `services/service-category-service.js`; the logic of `routes/service-category-routes.js` | `domain/catalog/` (the route file itself stays a driving adapter in `host/http/routers/`, like every other route: only its business logic moves) |
| `services/{session,user-profile,user-provisioning,keycloak-proxy}-service.js` | `domain/identity/` behind `ports/token-verifier.js` / `identity-provider.js` |
| `services/{admin-dashboard,analytics,logs,database-operations}-service.js` | `domain/admin/` behind `ports/log-reader.js` |
| `services/translation-service.js`, `services/translation/` | `domain/translation/` + `ports/translation.js` (the in-process CPU backend is an adapter of the same port, under `adapters/cpu-translation/`, next to `adapters/vllm/`) |
| `services/{retrieval-config-client,opea-worker,security-scan-service,redis-cache-client}.js` | ports `retrieval`, `security-scan`, `cache` |
| `routes/*.js` | `host/http/routers/` (thin driving adapters) |
| `controllers/*.js` | `host/http/controllers/` or use cases, per content |
| `middleware/{keycloak-auth,errors,metrics}` | `host/http/middleware/` + `ports/token-verifier` |
| `shared-lib` (46 sites outside tests/scripts) | behind ports: `logger` (host), `dbService` → per-domain `*-store` ports, `validation-utils` → pure domain |

Migration order (one MR each): 1) skeleton + architecture test with the
legacy allowlist → 2) chat/query → 3) chat/history → 4) identity →
5) catalog → 6) admin → 7) translation → 8) cleanup (empty allowlist).

## Ports

A port is the interface for a capability the domain names, owned by the
domain that consumes it, shaped to its need.

What the rule guarantees:

- the port is named and typed from the consumer's point of view
  (`conversation-store.list(userId)`), never from the tool's
  (`arango.collection('conversations').byExample(...)`);
- the port lives with the domain, not with the adapter;
- one tool may implement several ports; one port may have several adapters.

Naming: an adapter is written `<tool>/<port>` (e.g. `opea/llm-chat`); the
tool directory is the physical unit (`adapters/opea/` holds the chatqna and
retriever connectors). The tool directories are `arangodb`, `keycloak`,
`opea`, `okf`, `vllm`, `victorialogs`, `docrepo`, `redis`, `clamav`, `smtp`
, `cpu-translation` and `open-meteo`.

What the rule does not say: split every tool into micro-ports. Keycloak is
one "identity provider" concept to the domain; inventing three micro-ports
there is ceremony. Endpoints whose business capability genuinely resembles
the tool call (weather, translation) keep the domain-side name without an
invented vocabulary.

The granularity is not machine-checkable (only import direction is); it is a
human review point. A port whose methods start to mirror the tool API
(`query`, `aggregate`, `rawRequest`) is the leak signal.

First ports, by number of today's consumers:

| Port | Business need | Adapters | Today's consumers |
|---|---|---|---|
| `conversation-store` | read/write conversations & messages | `arangodb/conversation-store` | chat-history, query |
| `token-verifier` | who is speaking, from a token | `keycloak/token-verifier` | auth middleware → 11 routers |
| `llm-chat` | ask the model, stream | `opea/chatqna`, `vllm/direct` | query-service |
| `translation` | translate question/answer | `vllm/translation`, `cpu-translation/translation` (in-process) | translation-service |
| `retrieval` | search the corpus | `opea/retriever`, `okf/retrieval` | query, retrieval-config-client |
| `log-reader` | read a service's logs | `victorialogs/log-reader` | logs-service, admin-dashboard-service |
| `cache` | TTL cache | `redis/cache` | redis-cache-client |
| `security-scan` | scan an upload | `clamav/scanner` | security-scan-service |
| `document-source` | fetch a document | `docrepo/document-source` | chat-history, query |
| `identity-provider` | administer users/roles/clients | `keycloak/identity-provider` | keycloak-proxy-service, user-provisioning-service |

Port shape (example, JSDoc in plain JS):

```js
// ports/conversation-store.js
/**
 * @typedef {Object} Conversation
 * @property {string} id
 * @property {string} userId
 * @property {string} title
 * @property {Message[]} messages
 *
 * @typedef {Object} ConversationStore
 * @property {(userId: string) => Promise<Conversation[]>} list
 * @property {(conversationId: string, userId: string) => Promise<Conversation|null>} find
 * @property {(conversation: Conversation) => Promise<void>} save
 * @property {(conversationId: string, userId: string) => Promise<void>} remove
 */
```

## Architecture test and ratchet

One file, `__tests__/architecture.test.js`, in the existing Jest run.

Tool decision (2026-12-07): **ArchUnitTS is not used.** Probed at 2.5.5 on
this machine against a plain CommonJS JS project (and again with `.ts` files,
a clean tsconfig, cache cleared): it matches files but reports only
SELF-edges (`From src/domain/usecase.js to src/domain/usecase.js`) and never
the edge to the imported file, so a `domain -> adapters` import passes the
rule. It cannot police this codebase's `require()` graph.

The gate is a small custom Jest test (~90 lines, built-ins only): walk every
`.js` file, extract `require('...')` specs by regex, resolve relative specs,
and compare paths against zone rules. The rules are C1, R1, C2, C3 and C4,
defined in the Dependency rule section above.

Ratchet mechanics:

- v1 (skeleton MR): `src/domain` is empty → rules pass; the legacy tree stays
  outside `src/` and is named in an explicit allowlist in the test file.
- each domain MR moves one domain into `src/` and removes its allowlist
  entry; a regression (new forbidden import) turns the test red at once.
- final state: empty allowlist, all code under `src/`.

The ratchet lives in the test file itself (visible in review diffs), not in
hidden configuration.

## Non-regression

| Level | Mechanism |
|---|---|
| Unit/integration | the 86 existing Jest suites, unchanged during migration |
| Route contract | `npm run test:contract` |
| E2E | Playwright suite on the real stack (`tests/e2e/run/run-local-e2e.sh`) |
| Architecture | the ratchet (structural regression) |
| Review | slice-by-slice diffs (semantic regression) |

Method guarantees:

1. no deletion before replacement: a legacy file disappears only once its
   `src/` replacement is wired and its tests pass against the new wiring;
2. one source of truth per MR: a route wired on `src/` is removed from the
   old router in the SAME MR (never two live implementations);
3. behaviour frozen by existing tests: if a legacy test must change, the MR
   justifies it (implementation test vs behaviour change); a behaviour change
   needs explicit agreement, never a silent test adjustment;
4. parity on the stack: E2E + the six live validations (`/api/health`,
   login theme, register link, French chat, upload → ClamAV → dataprep,
   RAG answer with citations) on the long branch before the final merge;
5. trivial rollback: each MR is an independent slice of the long branch.

Honest limit: the net does not prove absence of regression on untested
paths. Mitigation: measure `npm run test:coverage` on the target domain at
the start of its MR; a poorly covered service gets a characterization test
BEFORE its migration.

## CI

`architecture.test.js` runs in the existing Jest backend job (`npm test`) →
red blocks the MR. No new CI job, no new runner.

Domain tests are pure (no I/O mocks: the domain sees no I/O). Adapters keep
their existing integration tests.

## Delivery plan (stacked MRs)

| MR | Content |
|---|---|
| 1 | `src/` skeleton + `architecture.test.js` + full legacy allowlist |
| 2 | `chat/query`: use cases + `conversation-store`, `llm-chat`, `retrieval` |
| 3 | `chat/history`: use cases + the shared Arango `conversation-store` adapter |
| 4 | `identity`: `token-verifier`, `identity-provider`; auth middleware → port |
| 5 | `catalog` |
| 6 | `admin`: `log-reader` |
| 7 | `translation` |
| 8 | cleanup: empty allowlist, delete the old files |

Each MR branches from the previous one, is reviewed on its slice diff (not
the whole stack), and merges only with a green pipeline.

## Addendum (2026-12-20): what actually shipped, and the drift

Recorded by the adversarial comparison with okf-server (#2711). The diagram
above is the target; this table is the delivered state.

| Point | Planned | Shipped |
| --- | --- | --- |
| Use-case location | `domain/chat`, `domain/admin`, `domain/translation`, ... | the use cases stayed in `src/host/`: 14 `*-service.js` files, **11 606 lines**, e.g. `src/host/chat/query-service.js` (1 958) and `src/host/admin/logs-service.js` (1 327). (all counts on `a3e969f65`, the merge base). `src/domain/` holds the pure core (error vocabulary, translation helpers, security helpers, analytics/user vocabulary), not the orchestration. |
| Composition root | `src/host/composition.js` | never shipped: the wiring lives in `src/host/main.js` (**1 114 lines**). H1 names `main.js` as the only composition root. |
| Gate | the import-boundary rules | hardened on 2026-12-20: AST-based scan (espree), C3-P, S1, H1, D-ENV/D-DB/D-NET/D-CLOCK/D-CONSOLE purity, PORT_MEMBERS single-homing. In the BFF gate the legacy allowlists are empty and `KNOWN_ADAPTER_PACKAGES` records today's adapter dependencies. In the okf-server gate `LEGACY_ALLOWLIST` still carries `services` and `KNOWN_HOST_LEGACY_IMPORTS` two edges, and the D-DB/D-CLOCK and adapter-package ratchets carry entries until the store-port and injection work shrinks them. |

### Error vocabulary: the divergence is recorded, not resolved

- **BFF** (`src/domain/errors.js`): one shared hierarchy rooted at
  `AppError(message, statusCode)`, with `NotFoundError` / `ForbiddenError` /
  `ValidationError` subclasses and a stable `isAppError` brand that survives
  a module-registry boundary.
- **okf-server**: per-domain error classes (`RepoError`, `IngestError`,
  `EvalContextError`, ...) carrying a machine `code` (and often `status`,
  `details`), mapped centrally by `src/host/http/middleware/error-handler.js`
  (`const status = err.status || 500`, plus structured 409 refinements).

Decision: **keep the divergence** for now. The two components are independent
deployables with no shared runtime code, and neither vocabulary is a defect on
its own: the BFF's brand serves cross-registry `instanceof` checks, while
okf's codes serve its UI's machine-readable refusals. Aligning them would be a
cross-component protocol change with no consumer asking for it. If a shared
client ever consumes both, align on `code` + `status` (okf's model) and keep a
single `AppError` base.
