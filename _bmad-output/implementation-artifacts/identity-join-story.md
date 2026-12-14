# Story — the CAP-1 identity join reads through okf-server (#2412, MR !1314)

**ADR-017 D12 — the retriever's cross-repo identity enrichment becomes an
endpoint read; the raw `okf_concepts_meta` control-plane read leaves the
retriever for good (the only-reader ratchet).**

## What was built

**okf-server** — `POST /api/okf/concepts/resolve-repos` (the servingReads
sub-router, `repository-controller.js`): the batched cross-repo
identity-resolution surface. 1..500 `(graph_name, concept_id)` pairs in,
order-aligned rows out: `{resolved:true, repo_id, bundle_version, name}`
for a pair whose concept a caller-readable SERVING repo holds under the
NAMED graph; `{resolved:false}` — no reason field, the anti-oracle shape —
for everything else (foreign, fenced, non-serving, stale row, unknown
concept, wrong-graph twin). `IDENTITY_BATCH_TOO_LARGE` (400) over 500 —
the caller slices, nothing drops silently. `CONCEPT_PAIRS_REQUIRED` (400)
for a malformed body. Duplicate pairs share one resolution, stay
order-aligned; the dedupe key is `JSON.stringify([graph_name, concept_id])`
(injective over strings — NUL-carrying values cannot share a slot).

The per-row gate is `resolveConceptIdentity`, the extracted
`resolveConceptRepo` candidate loop — byte-parity with the unitary card
path: authz-aware `getById` (closed mode drops out-of-scope candidates by
throwing `REPO_NOT_FOUND` — skipped, never leaked, and ONLY that code is
skipped: `AUTHZ_TYPE_ERROR`, the fail-closed guard, stays a loud 500), the
6-1c restricted fence, the steward/serving gate, meta existence, the graph
filter (strict: a bare row never resolves a graph-named pair). Any raw
infra error rethrows — the request fails, the row doesn't lie.

**retriever** — the CAP-1 chunk-start enrichment reads the endpoint:
client-credentials service token (60s pre-expiry cache), 500-pair slices,
2s timeout per HTTP leg (<=4s worst case incl. a cold mint, inside the
default 8s leg budget `RETRIEVER_FANOUT_PER_GRAPH_TIMEOUT_MS`), failure
degrades exactly as before (file_ids kept, no identity keys, no
exception), unconfigured = one process-level warn. The raw
`okf_concepts_meta` AQL join is deleted; `TestOnlyReaderRatchet` pins the
ratchet by source-grep.

**Credential**: a dedicated Keycloak client-credentials principal (service
account carries okf read scope). A scoped Arango user was REJECTED — it
keeps a raw reader alive and contradicts the ratchet.

**Wiring**: `docker-compose.yaml` retriever env (4 knobs, unset defaults),
`env` template + `deploy/ansible/templates/env.j2` (port **3002** —
okf-server's listen port; 3000 is the BFF), chart wiring filed as #2435.

## The review rounds (each fix witnessed RED first)

| Round | Commit | What |
|---|---|---|
| 1 | 894616770 | feature + tests + wiring; CI caught the prettier version mismatch (format with the worktree's own prettier) |
| 2 | 68763a8aa | security N-1 (skip the closed-mode getById throw — the round-1 tests programmed a mock contract the real service never produces, `authz` is the Set itself; with the real contract both went RED) + security N-2 (JSON.stringify dedupe key) + Important-1 port 3002 + Important-2 timeouts 2.0 + Important-3 the two retriever failure tests were vacuously green (programmed the DELETED aql cursor) — rewired onto the endpoint paths with `post.assert_called_once` pins + Minor-4 strict graph filter + Minor-8 chatqna comment |
| 3 | 10af82370 | security review LOW-1: the skip catches `REPO_NOT_FOUND` only — the fail-closed `AUTHZ_TYPE_ERROR` guard stays loud (pinned by a new closed-mode test) |
| 4 | d36744be9 | code-review minors: ratchet-test port URLs 3002 (7), the connection-refused vacuity pin, the timeout comment states the worst case + names the tunable |
| 5 | bbc7d054e | CI lint caught two unused `res` destructures (the round-2..4 head's first CI run — round 2's pipeline never formed, round 1 died at prettier before lint) |

## Evidence

- okf-server surface suite 121/121 (9 batch-contract + parity tests, 3
  round-2 security pins, the AUTHZ loudness pin); full okf-server suite
  green (3036 passed; 3 pre-existing worktree-environment failures in
  shared-lib melt — bare `node -e` cannot resolve axios in a `.claude`
  worktree, untouched by this wave).
- overlay pytest 135 passed (retriever + the 9-test identity-join suite
  incl. the ratchet source-grep).
- Worktree prettier + eslint + ruff clean.
- Local build deploy (round-4 image): 8 marker gates green (batch
  handler, shared gate, route, N-2 key, narrowed skip, join fn, env read,
  2.0 timeout), okf-server healthy after swap, Kong bounced, cross-wave
  smokes #2344 + #2342 passed.

## Reviews

- Security review (full branch, round 1): CLEAN. (round-2 delta): CLEAN,
  LOW-1 fixed in round 3, LOW-2 (batch wall-clock varies with candidate
  work) recorded as the anti-oracle contract's accepted shape — bodies
  stay uniform.
- Code review (round 2 delta): no Critical/Important; 4 minors — all
  fixed (round 3 + round 4).

## Deferred

- #2434 — the sticky-session index (filed from the !1313 review round).
- #2435 — the chart wiring for the four identity-join knobs (K8s value
  path; compose/ansible wired here).
