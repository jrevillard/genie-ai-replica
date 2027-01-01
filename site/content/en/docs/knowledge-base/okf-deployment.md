---
title: "OKF Deployment & Lifecycle"
description: "Deploying and operating the OKF knowledge-base stack: feature flag, authentication wiring, service-account seeding, the repository lifecycle, import contracts, and troubleshooting."
weight: 19
---

The OKF stack (repositories, concepts, Studio, the OKF retrieval path) ships
**disabled by default**. This page covers enabling it, wiring authentication,
seeding content by API, and the repository lifecycle — with the failure
signatures operators actually hit.

> ROCm/AMD deployments: the same steps apply, with two venue additions
> (split-URL auth for okf-server and document-repository) documented in
> [GPU deployment](/docs/deploy/gpu/) and the agent runbook
> (`docs/rocm-venue-okf-runbook.md` in the repository).

## Enabling the OKF stack

`OKF_ENABLED=1` (compose default `0`) turns on four things at once:

| Effect | Mechanism |
|---|---|
| okf-server + pii-service containers start | compose profile `okf` (bring up with `--profile okf`, or `deploy.replicas` in Swarm) |
| Kong serves `/api/okf/*` | the kong-config init applies the declarative config honoring the flag (it **strips** the route when `0`) |
| Frontend shows OKF surfaces | `VUE_APP_OKF_ENABLED` mirrors the flag into `window.APP_CONFIG.okfEnabled` |
| Admin Dashboard OKF tab | same runtime config |

After changing the flag: bring up `kong-config okf-server pii-service` and
**recreate every flag consumer** — compose reads `OKF_ENABLED` in the
backend, the frontend (`VUE_APP_OKF_ENABLED` runtime config) and the
one-shot `kong-config` in addition to the profile-gated services, and a
running container only picks up the new value when recreated. A backend
left at the old value short-circuits chat retrieval to the legacy default
(zero serving graphs → every query answers nothing).

Check: `GET /api/okf/repos` should answer `401` (unauthenticated) — a
`404 {"message":"Resource not found"}` means the Kong route is still
stripped (flag off or kong-config not re-run).

## Authentication wiring

Three services verify tokens and need consistent Keycloak wiring:

- **backend**, **okf-server**, **document-repository** — each derives its
  Keycloak URL from the public edge by default. On deployments where the
  edge serves self-signed TLS or the internal issuer differs from the
  browser-facing one, set the split-URL trio (per service):
  `KEYCLOAK_DISCOVERY_URL` (fetch-host **base**), `KEYCLOAK_JWKS_URL`
  (full certificates URL), `KEYCLOAK_PUBLIC_URL` (the browser-facing
  issuer, added as a trusted alias).
- Document-repository's copy is load-bearing for OKF publishing: the
  `publish` transition hands the bundle zip to doc-repo, and an auth-layer
  outage there surfaces as `EXPORT_FAILED: bundle store failed (doc-repo
  status 503)`.
- Publishing additionally requires `KC_OKF_SERVER_CLIENT_SECRET` (the
  okf-server → doc-repo service account). Empty secret = doc-repo rejects
  the bundle.

## TLS certificate (self-signed dev path)

When no volume certs exist, nginx generates a self-signed certificate at
container start. The generator includes a **subjectAltName** covering the
deployment domain (IP literal → `IP:` entry, otherwise `DNS:`) plus
`localhost`, so browsers can accept it cleanly. When replacing or accepting
certificates: browsers reject XHR/subresource fetches that were never
covered by the exception — a page that renders but fails every API call with
`ERR_CERT_AUTHORITY_INVALID` means the exception does not cover fetches;
trust the certificate in the OS store (then restart the browser) instead of
relying on click-through.

## Seeding by API (service account)

`POST /api/okf/repos` requires the **realm role `tools-admin`**. For
scripted seeding, grant it to a service account and mint
`client_credentials` tokens:

1. Assign the existing `tools-admin` realm role to the service account's
   user (Keycloak Admin REST → role-mappings).
2. Mint tokens per operation: `grant_type=client_credentials` with the
   service account's client. Tokens are short-lived — mint fresh.

### Import contract

```json
POST /api/okf/repos
{"name": "…", "domain": "…", "acl": {"required_scopes": []}}

POST /api/okf/repos/<repo_id>/import
{"concepts": [{"path": "Page.md", "frontmatter": {"title": "Page", "type": "topic"}, "body": "… [[Other.md|Other]] …"}]}
```

- A `path` ending in `.md` keeps the basename **verbatim** as the concept
  id (case and spaces preserved). Without `.md`, the name is slugified.
- A `.md` file without a `type` **skips** — it lands as
  `index_status: 'skipped'` with a persisted warning instead of being
  rejected: README/CONTRIBUTING-style files stay curator-visible in the
  wizard and the conformance-debt panel, and never block the publish mint.
  An import that fixes the `type` re-validates the row back to parsed.
- `log.md` is **reserved** at every bundle level: the importer drops it
  silently — never a concept, never an error.
- `[[Target.md|label]]` links in bodies become the concept tree edges the
  Studio browser renders. Targets resolve per the v0.3 §6 rules — the
  containing file's directory first, the bundle root for legacy bundles
  (declared ≤ 0.2 or no version), URI-scheme targets are external —
  case-sensitively, with `#fragments` stripped and percent-escapes
  decoded (see [Paths](#paths-resolve-from-the-containing-directory-6)
  below).
- Re-importing the same paths **updates** in place.

## The v0.3 bundle format

Repositories declare the OKF spec version they target (`okf_version`).
New repositories are **born `"0.3"`**; existing repositories keep their
stored value and stay fully readable — the spec's §12.1 fallbacks keep
every v0.2 bundle working unchanged, so there is no migration and no
flag.

### Frontmatter is YAML 1.2 core

The front-matter engine is js-yaml 4 with the YAML 1.2 **core schema**
(OKF v0.3 §4). For authors this means:

- A bare date (`2026-01-02`) or a date-time stays the **string** the
  author wrote — it is no longer coerced into a Date object and
  re-spelled (`.000Z`) on round-trip. Both §5 timestamp forms are
  accepted (date-only = start of that day UTC, and date-time with
  offset); a date-time WITHOUT an offset is invalid — treated as never
  fresh and flagged by the validator (`*_NO_OFFSET` warnings).
- `yes`/`no`/`on`/`off` stay strings (the YAML 1.1 boolean artifact is
  gone); `1:30` stays a string.
- **Duplicate keys are rejected** at parse (§4: producers MUST NOT
  write them; consumers MAY reject — a v0.2 bundle that relied on
  last-key-wins must be fixed before its next re-import).
- Re-exports quote defensively: any value a YAML-1.1 consumer could
  misread (a date, `yes`, `12`) serializes quoted, so exported bundles
  stay unambiguous for older consumers.

Before re-importing a venue's exported bundles under the new engine,
run the read-only audit — it reports every value whose meaning differs
between the old and new engines (nothing in the shipped fixture corpus
differs):

```bash
node components/okf-server/scripts/audit-yaml11-12.js site/content/en/docs
```

### Paths resolve from the containing directory (§6)

A relative link/path target resolves from the containing file's
directory first; a bundle that declares ≤ 0.2 (or no version) MAY fall
back to the bundle root (§12.1). A URI-scheme target (`https://…`) is
**external** — it never becomes a concept edge and is never read from
the file system. Basename identity is untouched: existing repositories
resolve exactly as before, and only new spec-conformant input gains
acceptance.

### Bundle-root index metadata (§8.1)

A bundle's root `index.md` MAY carry `okf_version`, `title`,
`description`, `license` (plus `x-` extension keys) that apply to the
whole bundle. Import lands the authorial values on the repository
record verbatim; a later import **merges** (absent keys never clobber).
An authorial `okf_version` string declares the repository's version
as-is — it is never parsed or normalized.

- **Export** stamps the repository's declared version onto the
  bundle-root index ONLY when the authorial frontmatter lacks one — a
  producer regenerating `index.md` keeps every stored key it would
  clobber (the §8.1 MUST).
- The platform's own re-imports honor the same rule: a fresh
  index regeneration keeps every stored key except the two it owns
  (`type`, and `sources` as that run's provenance).

### Declaring v0.3 at publish

The publish payload accepts `declare_okf_version` (a non-empty string):
the repository's declaration flips BEFORE the no-change gate, so a
declaration survives a `PUBLISH_NO_CHANGES` refusal — the next export
stamps the declared version onto the bundle. Declaration is
**per repository and operator-driven**; nothing is migrated in bulk,
and no knob controls it.

### Optional fields and advisories

- **`superseded_by`** (§5.4): ONE path to the replacing concept,
  meaningful only with `status: deprecated`. Import resolves it against
  the bundle; the validator warns when it points outside the bundle or
  names no stored concept (`SUPERSEDED_UNRESOLVED`) or when it is set
  without the deprecated status (`SUPERSEDED_WITHOUT_DEPRECATED`).
  Nothing consumes it for serving yet.
- **`type: Attested Computation`** (§10): `runtime` is REQUIRED for the
  type and an `executor` without an `attester` cannot be shown
  attested — the validator warns (`ATTESTED_MISSING_RUNTIME`,
  `ATTESTED_MISSING_ATTESTER`). The fields stay opaque pass-through;
  nothing interprets them.
- Both families are **advisories**: they never block ingest or the
  publish mint, and they render in the wizard's conformance list like
  every other warning.

### Provenance (§5/§7)

- **Actors** accept any `scheme:id` (`human:alice`, `team:data`) or
  `id/version` (`reference_agent/gemini-2.5-pro`) form. Only a
  non-string or empty actor is a hard error; an unadorned actor is an
  advisory warning.
- **Trust tiers count only current events**: a `verified` entry
  promotes the tier only when its `at` parses (offset-less and
  unparseable forms are never current) and is not older than
  `generated.at`. Stored tiers re-derive on the concept's next write —
  there is no bulk recalculation.

## Repository lifecycle

`register → review → approve → publish → serving` (transitions:
`submit`, `approve`, `publish`, `ingest`; `retract`/`unpublish` to leave
serving; delete is soft with a 168-hour grace).

- **PII gate**: the scanner flags person-name-like strings as `hit`.
  `hit` blocks publish; a steward acknowledgement
  (`POST /:repo_id/pii-acknowledge`) waives it, audited. A scanner
  *error* blocks regardless.
- **publish** mints a version and stores the bundle zip in
  document-repository; the payload may carry `declare_okf_version` to
  flip the repository's spec-version declaration (see
  [Declaring v0.3 at publish](#declaring-v03-at-publish)). **ingest**
  flips the repo to serving and starts the RAG drain (chunking →
  embedding → labeling → graph drain). The repository metrics show the
  drain as `rag_ingestion.status`.
- A serving repository is read-only — retract before further edits.

## LLM-assisted import

The Studio wizard's LLM-Assisted mode needs the OKF LLM legs enabled:
set `VLLM_ENDPOINT` (and `VLLM_API_KEY`) for okf-server. Without it the
wizard stores the raw import and stalls (the curation call refuses with
"LLM not configured"). The topic-link enrichment leg is tunable:

| Variable | Default | Purpose |
|---|---|---|
| `OKF_TOPIC_LINK_TIMEOUT_MS` | 60000 | per-batch LLM budget — raise for slower serving models |
| `OKF_TOPIC_LINK_BATCH` | 8 | concepts per LLM call |
| `OKF_TOPIC_LINK_LANES` | 4 | parallel batches |
| `OKF_TOPIC_LINK_MAX_PER_CONCEPT` | 6 | cap on links accepted per concept |
| `OKF_TOPIC_LINK_HEARTBEAT_MS` | 10000 | lease renewal interval of a running topic-link pass |
| `OKF_TOPIC_LINK_HEARTBEAT_FRESH_MS` | 60000 | lease freshness window — how long a dead pass blocks the next start |

Batch failures are fail-soft (skipped, import continues); re-running the
pass on the same repository densifies links.

## Troubleshooting quick table

| Symptom | Cause | Fix |
|---|---|---|
| `404 {"message":"Resource not found"}` on `/api/okf/*` | flag off / kong-config not re-run | enable + re-run kong-config |
| `EXPORT_FAILED … status 503` on publish | doc-repo auth layer down | split-URL trio on document-repository |
| typeless `.md` shows `skipped` after import | README-style file, no `type` in frontmatter | nothing to fix — it is curator-visible and skipped; add a `type` to make it a concept |
| LLM-Assisted stalls after import | `VLLM_ENDPOINT` unset for okf-server | opt in + recreate okf-server |
| topic-link batches time out | per-call budget vs model speed | raise timeout / lower batch |
| chat answers find no documents, retriever logs `Graph 'GRAPH' does not exist` | backend predates the `OKF_ENABLED=1` flip — 0 serving graphs | recreate backend; `fanout_config_resolved` must show `serving_graph_count >= 1` |
| 502 through the gateway right after recreating a service | stale upstream DNS | self-heals in ~2 minutes |
