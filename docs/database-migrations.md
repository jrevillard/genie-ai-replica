# ArangoDB Schema Migrations

## Overview

All ArangoDB schema changes (collections, indexes, data migrations) are managed through numbered migration scripts in `components/gov-chat-backend/scripts/migrations/`. These run automatically at deploy time via an init container, before the backend starts.

## How It Works

1. A `db-migrations` init container starts before the backend
2. It connects to ArangoDB and checks the `schema_migrations` collection
3. For each `NNN-description.js` file (sorted by name):
   - If `_key === "NNN-description"` exists in `schema_migrations` → skip (already applied)
   - Otherwise → `require()` the script, call `module.exports.up(db)`, record success
4. The init container exits `0`; the backend starts only after migrations succeed

## Writing a New Migration

Create a file in `components/gov-chat-backend/scripts/migrations/` named `NNN-description.js` (NNN = the next migration number):

```js
'use strict';

module.exports.up = async function(db) {
  // Example: create a collection
  const collection = db.collection('myCollection');
  const exists = await collection.exists();
  if (!exists) {
    await db.createCollection('myCollection');
  }

  // Example: create an idempotent index (use `name` for dedup)
  await collection.ensureIndex({
    type: 'persistent',
    fields: ['myField'],
    name: 'idx-myField'   // named index = idempotent
  });
};
```

**Rules:**

- Each migration **must** be idempotent (safe to run multiple times)
- Use `collection.ensureIndex({ name: '...' })` for indexes — the name makes it idempotent
- Use `collection.exists()` before creating collections
- Data mutations should use upsert patterns or `HAS` checks
- Do NOT import from `shared-lib` — migration scripts run in a minimal container with only `arangojs` and `dotenv`

## File Naming Convention

- Three-digit prefix followed by a hyphen: `005-ingestion-log.js`
- The prefix determines execution order
- The full filename (without `.js`) becomes the `_key` in `schema_migrations`

## Existing Migrations

| # | File | Purpose |
|---|------|---------|
| 001 | `001-create-collections.js` | Create all document and edge collections |
| 002 | `002-create-indexes.js` | Create persistent and unique indexes |
| 003 | `003-drop-legacy-unique-indexes.js` | Remove conflicting unique indexes from multi-realm migration |
| 004 | `004-remove-legacy-auth-fields.js` | Remove obsolete auth fields (`loginName`, `role`, `accessToken`, `refreshToken`, `encPassword`) |

## The per-service users and their schema (#2457, ADR agentic-018 T15)

Every served service authenticates with its OWN ArangoDB user - root is the
migrate tier's credential only. The users, their passwords' env names and
their grants are declared once in
`components/gov-chat-backend/scripts/provision/manifest.json`; the entry
`2026-12-12-service-users.js` provisions them (the chart's
`provision-service-users` hook Job, the compose one-shot of the same name).

Per owner, the entry applies the database-level row, runs the owner's DDL
(from `scripts/provision/ddl/<owner>.js` when the manifest says `ddl: true`),
then the serving grants, and finally sweeps every grant nobody wants.

| Owner | Database level | Serves | Schema it creates (migrate tier) |
|---|---|---|---|
| `backend` (BFF) | `ro` | rw on its own app collections; read on `files`/`labels`/`ingestion_log`/`crawl_*` | `idx_users_erased_key`, `idx_queries_sessionId_userId_timestamp` |
| `document-repository` | `ro` | rw on `files`, `crawl_*`, `ingestion_log`, `labels` | `idx_files_repo_id_bundle_version` |
| `dataprep` | `rw` | the corpus | per-graph collections + BM25 view + vector index, at ingest (the ADR's recorded exception - a graph is born under a name no migration can know) |
| `retrieval-service` (also the legacy retriever lane) | `ro` | everything, read-only | none |
| `okf-server` | `rw` | rw on `okf_*`; read on `files` | the control plane, frontmatter, model configs, drafts, head-test runs, PII scan runs (the OKF graphs are born at ingest like dataprep's) |
| `agent-service` | own store only | `genie-agent` | the run store (its own entry, above) |

Why two owners keep database-level `rw`: ArangoDB grants DDL only at database
level (measured on 3.12 - collection-level rw is refused create/rename/index),
and these two create collections under names that do not exist at migration
time. Every other owner is `ro` at database level with per-collection rw -
ArangoDB has no "grant everything except one collection".

## Running Migrations Locally

```bash
# Via Docker Compose
docker compose run --rm db-migrations

# Or directly with Node (requires ARANGO_PASSWORD in .env)
node components/gov-chat-backend/scripts/migrations/run-migrations.js
```

## Checking Applied Migrations

```bash
# Via ArangoShell or AQL
FOR m IN schema_migrations SORT m._key RETURN { key: m._key, appliedAt: m.appliedAt }
```

## Important: What This Replaces

The migration system is the **single source of truth** for all schema definitions:

- Collection creation — no longer done by services at runtime via `ensureCollection()`
- Index creation — no longer done by services at runtime via `ensureIndex()`
- Legacy DDL scripts in `scripts/new-schema-scripts/` — these are archived; new schema changes go into migration files only

Services now assume collections and indexes already exist (created by migrations at deploy time).

## The agent run store (ADR-017 D2)

The agent service owns its run store: a dedicated `genie-agent` database,
an `agent-service` ArangoDB user with a least-privilege credential, and
the agent's collections and indexes. It is provisioned by a SECOND
one-shot entry of the same migrations image -
`components/gov-chat-backend/scripts/run-store/000-provision-agent-store.js`
(read by `manifest.json` beside it):

- **Compose**: the `agent-run-store-migrations` service (profile
  `agent`); the agent service waits for it (`depends_on ...
  service_completed_successfully`).
- **Chart**: the `agent-run-store-migrations` hook Job
  (`charts/genieai-umbrella/templates/migrate/run-store-migrations-job.yaml`),
  rendered when the agent tier is on.
- **Password**: `AGENT_ARANGO_PASSWORD` (Compose `.env`), or the
  `agent-arango-secret` Secret's `AGENT_ARANGO_PASSWORD` key (chart).

The agent service **never creates schema itself**: it demands the store
at assembly and refuses with an error naming the missing piece. The
credential is granted read on the store database (no schema rights),
read/write on the agent's collections, and - until slice 11 of the same
ADR - read on the shared corpus database (the interim grant for the
direct `<GRAPH>_SOURCE` / `okf_concepts_meta` reads).

## Docker Infrastructure

The `db-migrations` service is defined in `docker-compose.yaml`:

- **Image**: Minimal Alpine container with only `arangojs` and `dotenv` (`Dockerfile.migrations`)
- **Lifecycle**: `restart: "no"` (one-shot), with `deploy.restart_policy: on-failure` (max 3 attempts)
- **Dependency**: Waits for ArangoDB healthy before starting
- **Backend dependency**: Backend waits for `db-migrations` to complete successfully before starting
