# Least privilege for every service, and the dense-recall measurement gate (issues #2457 + #2459)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every GENIE.AI service authenticates to ArangoDB with its own least-privilege user instead of `root`, no service creates schema at runtime, and the dense-leg recall delta between the exact and the approximate scan gets a reproducible measurement script before any flip (#2457, #2459).

**Architecture:** One generic migrate-tier entry (`provision-service-users.js` + `provision/manifest.json`) provisions each service's user. Per owner it applies a database-level `rw` phase, runs the owner's DDL (moved out of the services), then narrows to serving grants with a corrective sweep. The canonical migration ledger becomes a per-database map. The chart renders one Secret per service and gains a render gate that only the migrate Jobs may read `arango-root-secret`.

**Tech Stack:** Node 22 (arangojs 8.8.1, Jest), Helm 4 chart (genieai-umbrella, `templates/`), Docker Compose + Swarm, Python 3.11 (pytest) for retrieval-service.

**Spec:** issue #2457 and #2459 (GitLab, project 89865120), ADR `docs/adr/agentic-018-agentic-platform-target.md` (T15, T16) and ADR `docs/adr/agentic-017-data-ownership-and-autonomy.md` (D2, D11–D13, D19).

## Global Constraints

- All shared artifacts (code, comments, commits, MR text) in **English**.
- Never push to `main` or `release/*`; never merge, never enable auto-merge. The MR targets `feat/agentic-foundations/prd`.
- One MR closes TWO issues: the body carries `Closes #2457` and `Closes #2459`.
- The branch is `fix/issue-2457-least-privilege`, worktree `/home/jerome/git_projects/ITU/genie-ai/.claude/worktrees/issue-2457`.
- Chart version bumps **once**, in `charts/genieai-umbrella/Chart.yaml` (`version` AND `appVersion` mirror it), above 0.2.246.
- #2459: **nothing flips**. `USE_APPROX_SEARCH` / `NUM_CENTROIDS` stay waived in `tests/config-validator/parity-manifest.json`; the manifest is unchanged except where #2457's credential rows force it. The recall delta is measured and reported; the operator accepts it.
- KISS/LEAN: smallest change per site, existing conventions, no speculative abstraction. Out-of-scope discoveries become filed issues, never wider diffs.
- Measured facts this plan relies on (probed on the forge ArangoDB, 2026-12-12, scratch DB removed afterwards):
  - A user with database-level `ro` + per-collection `rw` is refused `create collection`, `create index`, `create view`, `create graph` and `rename collection` (error 11), **can read every collection of the database**, and writes only its granted collections.
  - DDL requires **database-level `rw`**. There is no "grant everything except one collection": a read-only service gets database-level `ro`.

## Review Focus

- **A service that loses its DDL and has no migration replacement.** Its first write path fails at runtime with error 11. Each DDL removal task pairs the removal with the migration entry and a demand-side test.
- **A Secret name typo or a missing key in the chart.** The pod sits in `CreateContainerConfigError`. The render gate in Task 9 compares the rendered refs against the values-derived names.
- **The agent store's database is `genie-agent`, the corpus and everything else is the corpus database.** The provisioning entry must sweep the agent's grants in BOTH databases (`heldGrants` only sees what the credential can list).
- **`_system` is a real database on the chart default.** `data.arangodb.database: _system` means the corpus grant on `_system` is server-wide, so the corpus users must be `ro` at database level with per-collection `rw`, never db-level `rw` on `_system`.
- **The `files` collection is shared.** document-repository owns it; dataprep, okf-server and the BFF read it. A grant matrix omission makes exactly one consumer fail, silently at read time.
- **The measurement script must reproduce the served path.** It reads the SAME `ArangoConfig` the retriever service reads and drives `ArangoCorpusAdapter`, so a later refactor of the adapter moves the script with it.
- **A corrective sweep that clears a grant it should keep.** The sweep's wanted set must be computed from the manifest alone; a partially written manifest silently revokes serving access.

## File Structure

Migration tier (owner: the BFF's `migrationsImage`):
- Create `components/gov-chat-backend/scripts/provision/2026-12-12-service-users.js` (the generic provisioning entry; `up(db)` + CLI, mirroring `run-store/000-provision-agent-store.js`).
- Create `components/gov-chat-backend/scripts/provision/manifest.json` (the ONE source of users, secrets, grants).
- Create `components/gov-chat-backend/scripts/provision/ddl/` (per-owner DDL modules moved from the services).
- Modify `components/gov-chat-backend/scripts/migrations/run-migrations.js` (per-database ledger).
- Modify `components/gov-chat-backend/Dockerfile.migrations` (COPY `provision/`).
- Modify `components/gov-chat-backend/scripts/run-store/000-provision-agent-store.js` (delegate to the shared provisioner helpers; keep its manifest).

Services (DDL removed, demand added):
- `components/okf-server/{index.js,db/collections.js,services/*.js,workers/*.js}` + `__tests__`.
- `components/gov-chat-backend/{services/user-provisioning-service.js,services/query-service.js}` + `__tests__`.
- `components/document-repository/src/services/fileService.js` + `__tests__`.
- `components/retrieval-service/retrieval_service/adapters/arango_corpus.py` + `tests/` (read-only credential demand, measurement script).

Deployment:
- `charts/genieai-umbrella/templates/` (`values.yaml`, `services/*.yaml`, `opea/*.yaml`, `migrate/*`, `_lib/*`).
- `docker-compose.yaml`, `env`, `deploy/ansible/{group_vars/all.yml,templates/env.j2,deploy.yml}`.
- `scripts/ci/config-parity-allowlist.json`, `tests/config-validator/parity-manifest.json` (only credential rows).
- `tests/rag-benchmarks/eval/measure_dense_recall_delta.py` + `test_measure_dense_recall_delta.py` (#2459).
- `CHANGELOG.md`, `docs/database-migrations.md`.

---

### Task 1: The per-database migration ledger

**Files:**
- Modify: `components/gov-chat-backend/scripts/migrations/run-migrations.js`
- Test: `components/gov-chat-backend/__tests__/scripts/run-migrations-ledger.test.js` (new)

**Interfaces:**
- Produces: `ledgerKey(database, migrationKey) -> string` (`"<database>/<migrationKey>"`), exported from `run-migrations.js` for the test. The ledger collection is `<database>_schema_migrations`, created in each database the runner migrates into.
- Consumes: nothing.

Why: `schema_migrations` lives in the corpus database only. The agent store (`genie-agent`) and every future per-owner database would silently re-run their migrations on every deploy (they are idempotent, but the ledger is the record), and a single shared ledger cannot say which database an entry ran in.

- [ ] **Step 1: Write the failing test**

```js
'use strict';
const { ledgerKey, ledgerCollection } = require('../../scripts/migrations/run-migrations');

describe('the migration ledger is per database', () => {
  it('keys one entry by database and migration', () => {
    expect(ledgerKey('genie-ai', '001-create-collections')).toBe('genie-ai/001-create-collections');
  });
  it('names one ledger collection per database', () => {
    expect(ledgerCollection('genie-ai')).toBe('genie-ai_schema_migrations');
    expect(ledgerCollection('genie-agent')).toBe('genie-agent_schema_migrations');
  });
  it('two databases never share an entry', () => {
    expect(ledgerKey('a', 'm')).not.toBe(ledgerKey('b', 'm'));
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd components/gov-chat-backend && npx jest __tests__/scripts/run-migrations-ledger.test.js`
Expected: FAIL, `ledgerKey is not a function`.

- [ ] **Step 3: Implement**

In `run-migrations.js`:

```js
const LEGACY_COLLECTION_NAME = 'schema_migrations';

/** The ledger collection of one database: created inside that database, so an
 * entry records which database it ran in. */
function ledgerCollection(database) {
  return `${database}_schema_migrations`;
}

/** The ledger key of one migration in one database. */
function ledgerKey(database, migrationKey) {
  return `${database}/${migrationKey}`;
}
```

In `main()`, replace the corpus `COLLECTION_NAME` block: for each target database (`dbName` plus every database the provisioned owners name - the runner receives the extra databases as `ARANGO_EXTRA_DATABASES`, comma-separated, set by the provisioning Job), open that database, create its ledger collection when absent, write new entries with `ledgerKey(database, migrationKey)` and `database` stored on the doc. An entry whose `_key` is the bare legacy key in the LEGACY collection counts as applied for the corpus database (adoption, no re-run). Export `{ ledgerKey, ledgerCollection }` alongside the existing shape.

Note: `module.exports` in this file is CLI-only today (`require.main === module`); add the named exports at the end, outside the CLI guard.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd components/gov-chat-backend && npx jest __tests__/scripts/run-migrations-ledger.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add components/gov-chat-backend/scripts/migrations/run-migrations.js components/gov-chat-backend/__tests__/scripts/run-migrations-ledger.test.js
git commit -m "feat(migrations): the ledger records which database each migration ran in (#2457)"
```

---

### Task 2: The provisioning manifest and the generic provisioner

**Files:**
- Create: `components/gov-chat-backend/scripts/provision/manifest.json`
- Create: `components/gov-chat-backend/scripts/provision/2026-12-12-service-users.js`
- Modify: `components/gov-chat-backend/scripts/run-store/000-provision-agent-store.js` (reuse the helpers, keep its manifest)
- Modify: `components/gov-chat-backend/Dockerfile.migrations`
- Test: `components/gov-chat-backend/__tests__/scripts/provision-service-users.test.js` (new), `components/gov-chat-backend/__tests__/scripts/run-store-migration.test.js` (existing, must stay green)

**Interfaces:**
- Produces from `provision/lib.js` (new, the shared helpers):
  - `ensureUser(systemDb, user, password) -> Promise<void>`
  - `heldGrants(systemDb, user) -> Promise<[{database, collection|null, grant}]>`
  - `setGrants(systemDb, user, wanted) -> Promise<{applied, cleared}>` (applies, then sweeps anything not wanted)
  - `readManifest(path) -> object`
- Produces from the entry: `up(db) -> Promise<void>`, plus `wantedGrants(manifest)` exported for the test.
- Consumes: Task 1's ledger (the entry runs once per database through the runner).
- The agent store's entry consumes `ensureUser` / `heldGrants` / `setGrants` from `../provision/lib`.

Manifest shape (the ONE source; every name below is also rendered by the chart from the same values in Task 8):

```json
{
  "_comment": "Per-service ArangoDB users (ADR agentic-018 T15, #2457). Read by 2026-12-12-service-users.js and the deployment templates (compose env, chart values). database: the corpus database key - resolved at run time from ARANGO_DB. Each owner: ddl true when the owner's schema is created by this entry's ddl/<owner>.js. grants: collection -> 'rw' | 'ro'.",
  "database": "corpus",
  "users": {
    "backend": {
      "passwordEnv": "BACKEND_ARANGO_PASSWORD",
      "ddl": true,
      "ddlModule": "ddl/backend.js",
      "collections": {
        "users": "rw", "sessions": "rw", "sessionQueries": "rw", "userSessions": "rw",
        "conversations": "rw", "messages": "rw", "userConversations": "rw",
        "conversationCategories": "rw", "conversationFiles": "rw", "queryMessages": "rw",
        "queries": "rw", "serviceCategories": "rw", "services": "rw",
        "queryCategories": "rw", "categoryServices": "rw",
        "serviceCategoryTranslations": "rw", "serviceTranslations": "rw",
        "serviceCategoryTranslationsEdge": "rw", "serviceTranslationsEdge": "rw",
        "folders": "rw", "userFolders": "rw", "folderConversations": "rw",
        "analytics": "rw", "events": "rw", "weatherRequests": "rw",
        "files": "ro", "labels": "ro", "ingestion_log": "ro",
        "crawl_job": "ro", "crawl_log": "ro", "crawl_metrics": "ro"
      }
    },
    "document-repository": {
      "passwordEnv": "DOCUMENT_REPOSITORY_ARANGO_PASSWORD",
      "ddl": true,
      "ddlModule": "ddl/document-repository.js",
      "collections": {
        "files": "rw", "crawl_job": "rw", "crawl_log": "rw", "crawl_metrics": "rw",
        "ingestion_log": "rw", "labels": "rw"
      }
    },
    "dataprep": {
      "passwordEnv": "DATAPREP_ARANGO_PASSWORD",
      "ddl": false,
      "collections": {
        "GRAPH_SOURCE": "rw", "GRAPH_ENTITY": "rw", "GRAPH_HAS_SOURCE": "rw", "GRAPH_LINKS_TO": "rw",
        "files": "ro", "ingestion_log": "ro"
      },
      "databaseGrant": "rw",
      "_databaseGrant": "dataprep is the graph and vector-index creator (ADR-018 T15): each per-repo graph's four collections, its BM25 view and its vector index are created at ingest, so it keeps database-level rw (collections above are the declared serving set for documentation and the sweep's floor). The sweep skips the database row for an owner that declares databaseGrant rw."
    },
    "retrieval-service": {
      "passwordEnv": "RETRIEVAL_SERVICE_ARANGO_PASSWORD",
      "ddl": false,
      "collections": {},
      "databaseGrant": "ro",
      "_databaseGrant": "read-only on the corpus database (the dense, BM25 and read legs). No collection entry: ArangoDB has no grant-except, so ro at database level is exactly 'reads everything, writes nothing'."
    },
    "okf-server": {
      "passwordEnv": "OKF_SERVER_ARANGO_PASSWORD",
      "ddl": true,
      "ddlModule": "ddl/okf-server.js",
      "collections": {
        "files": "ro", "okf_repositories": "rw", "okf_concepts_meta": "rw",
        "okf_audit_logs": "rw", "okf_sources": "rw", "okf_versions": "rw",
        "okf_bundle_manifest": "rw", "okf_system_config": "rw",
        "okf_pii_scan_runs": "rw", "okf_evaluation_contexts": "rw",
        "okf_head_tuning_ledger": "rw", "okf_async_jobs": "rw",
        "okf_conversion_arms": "rw", "okf_repo_frontmatter": "rw",
        "okf_repo_frontmatter_summary": "rw", "okf_model_configs": "rw",
        "okf_studio_drafts": "rw", "okf_head_test_runs": "rw"
      },
      "databaseGrant": "rw",
      "_databaseGrant": "the OKF graphs (OKF_*_SOURCE/_ENTITY/_HAS_SOURCE/_LINKS_TO) are born at ingest under versioned names the provisioner cannot enumerate: the per-repo graph create/rename at settle needs database-level rw (ADR-018 T15 keeps okf-server's ensureCollections as its own DDL). Narrowing this is a follow-up when the graph names become static."
    }
  }
}
```

- [ ] **Step 1: Write the failing test**

```js
'use strict';
const path = require('path');
const { wantedGrants } = require('../../scripts/provision/2026-12-12-service-users');
const manifest = require('../../scripts/provision/manifest.json');

describe('the provisioning entry', () => {
  it('wants each owner database row exactly once', () => {
    const grants = wantedGrants(manifest, 'genie-ai');
    for (const [user, owner] of Object.entries(manifest.users)) {
      const dbRows = grants.filter((g) => g.user === user && g.collection === null);
      expect(dbRows).toHaveLength(1);
      expect(dbRows[0].database).toBe('genie-ai');
      expect(dbRows[0].grant).toBe(owner.databaseGrant || 'ro');
    }
  });
  it('grants the agent nothing outside its own store', () => {
    const grants = wantedGrants(manifest, 'genie-ai');
    expect(grants.some((g) => g.user === 'agent-service')).toBe(false);
  });
  it('every owner names a password env', () => {
    for (const owner of Object.values(manifest.users)) expect(owner.passwordEnv).toMatch(/_ARANGO_PASSWORD$/);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd components/gov-chat-backend && npx jest __tests__/scripts/provision-service-users.test.js`
Expected: FAIL, `Cannot find module '../../scripts/provision/2026-12-12-service-users'`.

- [ ] **Step 3: Implement**

`provision/lib.js`: move `ensureUser` and `heldGrants` verbatim from `run-store/000-provision-agent-store.js`; add:

```js
async function setGrants(systemDb, user, wanted) {
  for (const grant of wanted) {
    await systemDb.setUserAccessLevel(user, {
      database: grant.database,
      ...(grant.collection ? { collection: grant.collection } : {}),
      grant: grant.grant
    });
  }
  const isWanted = (held) =>
    wanted.some((w) => w.database === held.database && w.collection === held.collection && w.grant === held.grant);
  let cleared = 0;
  for (const held of await heldGrants(systemDb, user)) {
    if (isWanted(held)) continue;
    await systemDb.clearUserAccessLevel(user, {
      database: held.database,
      ...(held.collection ? { collection: held.collection } : {})
    });
    cleared++;
  }
  return { applied: wanted.length, cleared };
}
```

`2026-12-12-service-users.js`: `wantedGrants(manifest, corpusDatabase)` returns `[{user, database, collection, grant}]` - the owner's database row (`databaseGrant || 'ro'`), then each collection entry. `up(db)` loops the owners: read the password from `process.env[owner.passwordEnv]` (fail by name when empty), `ensureUser`, apply database-level `rw` when `ddl`, `require` the `ddlModule` and `await module.up(db, corpusDatabase)`, then `setGrants` with the serving set. The CLI guard connects like `run-migrations.js`.

`run-store/000-provision-agent-store.js`: replace its local `ensureUser`/`heldGrants`/sweep with `require('../provision/lib')`; keep `wantedGrants(manifest)` (store-only) and pass `[{database: manifest.database, collection: null, grant: 'ro'}, ...collections rw]` to `setGrants`. Its test must stay green unchanged.

`Dockerfile.migrations`: add `COPY components/gov-chat-backend/scripts/provision ./scripts/provision`.

- [ ] **Step 4: Run tests**

Run: `cd components/gov-chat-backend && npx jest __tests__/scripts/provision-service-users.test.js __tests__/scripts/run-store-migration.test.js`
Expected: PASS both.

- [ ] **Step 5: Commit**

```bash
git add components/gov-chat-backend/scripts/provision components/gov-chat-backend/scripts/run-store components/gov-chat-backend/Dockerfile.migrations components/gov-chat-backend/__tests__/scripts
git commit -m "feat(migrations): one provisioner for every service's Arango user (#2457)"
```

---

### Task 3: The BFF's DDL moves to the migration tier

**Files:**
- Create: `components/gov-chat-backend/scripts/provision/ddl/backend.js`
- Modify: `components/gov-chat-backend/services/user-provisioning-service.js:304-345`
- Modify: `components/gov-chat-backend/services/query-service.js:400-455`
- Test: `components/gov-chat-backend/__tests__/scripts/provision-ddl-backend.test.js` (new), `components/gov-chat-backend/__tests__/services/user-provisioning-service.test.js`, `components/gov-chat-backend/__tests__/services/query-service.test.js`

**Interfaces:**
- Produces: `ddl/backend.js` `up(db)` - `users.ensureIndex({type:'persistent', fields:['erased_key'], unique:false, name:'idx_users_erased_key'})` and `queries.ensureIndex({type:'persistent', fields:['sessionId','userId','timestamp'], unique:false, sparse:false, deduplicate:false, name:'idx_queries_sessionId_userId_timestamp'})`, the exact definitions the boot code uses today (kept byte-for-byte: ensureIndex-by-name keeps a mismatched first definition).
- Consumes: nothing.

- [ ] **Step 1: Write the failing test**

```js
'use strict';
const ddl = require('../../scripts/provision/ddl/backend');

describe('the BFF DDL entry', () => {
  it('creates exactly the two boot indexes with their pinned definitions', async () => {
    const captured = [];
    const db = { collection: (name) => ({ ensureIndex: async (def) => captured.push({ name, def }) }) };
    await ddl.up(db);
    expect(captured.map((c) => `${c.name}:${c.def.name}`)).toEqual([
      'users:idx_users_erased_key',
      'queries:idx_queries_sessionId_userId_timestamp'
    ]);
    const queries = captured[1].def;
    expect(queries.fields).toEqual(['sessionId', 'userId', 'timestamp']);
    expect(queries.deduplicate).toBe(false);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd components/gov-chat-backend && npx jest __tests__/scripts/provision-ddl-backend.test.js`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

Create `ddl/backend.js` with the two `ensureIndex` calls copied from the boot sites. In `user-provisioning-service.js` `initialize()` and `query-service.js` `initialize()`, delete the `ensureIndex` block and its try/catch; keep the method (it sets `_initialized`/`this.initialized` and does nothing else DDL). Update the `query-service.js` comment to say the index is now created by the migrate tier (`provision/ddl/backend.js`), no longer at boot.

The boot tests that asserted the ensureIndex call now assert its ABSENCE (a `expect(ensureIndex).not.toHaveBeenCalled()`), so the removal is pinned.

- [ ] **Step 4: Run tests**

Run: `cd components/gov-chat-backend && npx jest __tests__/scripts/provision-ddl-backend.test.js __tests__/services/user-provisioning-service.test.js __tests__/services/query-service.test.js __tests__/scripts/arango-schema.test.js`
Expected: PASS (the schema test compares the snapshot and 002, both untouched).

- [ ] **Step 5: Commit**

```bash
git add components/gov-chat-backend
git commit -m "feat(backend): the boot index DDL moves to the migrate tier (#2457)"
```

---

### Task 4: The document repository's DDL moves to the migration tier

**Files:**
- Create: `components/gov-chat-backend/scripts/provision/ddl/document-repository.js`
- Modify: `components/document-repository/src/services/fileService.js:1040-1100`
- Test: `components/gov-chat-backend/__tests__/scripts/provision-ddl-document-repository.test.js` (new), `components/document-repository/__tests__/services/fileService.bundle-lookup.test.js` (existing or new - read the file's own suite first and extend it)

**Interfaces:**
- Produces: `ddl/document-repository.js` `up(db)` - `files.ensureIndex({type:'persistent', fields:['repo_id','bundle_version'], name:'idx_files_repo_id_bundle_version', sparse:false})`.
- Consumes: nothing.

- [ ] **Step 1: Write the failing test** (backend side)

```js
'use strict';
const ddl = require('../../scripts/provision/ddl/document-repository');

describe('the document-repository DDL entry', () => {
  it('creates the files bundle index under its pinned name', async () => {
    const captured = [];
    const db = { collection: (name) => ({ ensureIndex: async (def) => captured.push({ name, def }) }) };
    await ddl.up(db);
    expect(captured).toHaveLength(1);
    expect(captured[0].name).toBe('files');
    expect(captured[0].def.name).toBe('idx_files_repo_id_bundle_version');
    expect(captured[0].def.fields).toEqual(['repo_id', 'bundle_version']);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd components/gov-chat-backend && npx jest __tests__/scripts/provision-ddl-document-repository.test.js`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

Create the ddl module with the definition above. In `fileService.js` `findBundleByRepoVersion`, delete the `_bundleIndexEnsured` flag and its `ensureIndex` block; keep the query unchanged. Update the round-22 comment to name the migrate tier as the index's owner. Extend the doc-repo suite: `findBundleByRepoVersion` no longer calls `ensureIndex` on any handle.

- [ ] **Step 4: Run tests**

Run: `cd components/document-repository && npx jest src/services/fileService --testPathPattern bundle` (adjust to the suite's path) and `cd components/gov-chat-backend && npx jest __tests__/scripts/provision-ddl-document-repository.test.js`
Expected: PASS both.

- [ ] **Step 5: Commit**

```bash
git add components/document-repository components/gov-chat-backend/scripts/provision components/gov-chat-backend/__tests__
git commit -m "feat(document-repository): the bundle index moves to the migrate tier (#2457)"
```

---

### Task 5: okf-server stops creating schema at runtime

**Files:**
- Create: `components/gov-chat-backend/scripts/provision/ddl/okf-server.js`
- Modify: `components/okf-server/index.js:58-70`
- Modify: `components/okf-server/db/collections.js` (keep `COLLECTIONS`/`INDEXES` data, drop the ensure functions)
- Modify: `components/okf-server/services/{crawl-conversion-service.js,frontmatter-service.js,model-config-service.js,pii-service.js,studio-draft-service.js,ragas-suite-service.js,head-suite-service.js,concept-meta-service.js}`
- Test: `components/gov-chat-backend/__tests__/scripts/provision-ddl-okf-server.test.js` (new), `components/okf-server/__tests__/{model-config-service,studio-draft-service,ragas-suite-service,conversion-sweep-strands}.test.js`

**Interfaces:**
- Produces: `ddl/okf-server.js` `up(db)` - every collection and index the okf modules create lazily today, with their exact definitions: `db/collections.js`'s `COLLECTIONS`+`INDEXES` (including the `EXTERNAL_INDEXES` rows on `files`: `repo_id`, `okf_repo_id` - index-only, the collection is the doc-repo's), `okf_repo_frontmatter`(+`summary`), `okf_model_configs(name unique)`, `okf_studio_drafts(updated_at)`, `okf_head_test_runs(repo_id, created_at, repo_id+kind, kind+status)`, `okf_pii_scan_runs(repo_id, created_at)`, `okf_conversion_arms`.
- Consumes: nothing.

- [ ] **Step 1: Write the failing test**

```js
'use strict';
const ddl = require('../../scripts/provision/ddl/okf-server');
const { COLLECTIONS, INDEXES } = require('../../../okf-server/db/collections');

describe('the okf-server DDL entry', () => {
  it('creates every control-plane collection the boot used to ensure', async () => {
    const created = [];
    const db = { collection: (name) => ({
      exists: async () => false,
      create: async () => created.push(name),
      ensureIndex: async (def) => created.push(`${name}.${def.fields.join(',')}`)
    }) };
    await ddl.up(db);
    for (const name of COLLECTIONS) expect(created).toContain(name);
    expect(created).toContain('okf_repo_frontmatter.repo_id');
    expect(created).toContain('okf_model_configs.name');
    expect(created).toContain('files.repo_id');
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd components/gov-chat-backend && npx jest __tests__/scripts/provision-ddl-okf-server.test.js`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

Create the ddl module, assembling the definitions from the source modules' constants (import `db/collections.js`'s data; for the per-service collections paste the exact `createCollection`/`ensureIndex` definitions from each service). Then remove each runtime creator:
- `index.js`: drop the `ensureCollections()` block (keep the `.listen` chain).
- `crawl-conversion-service.js`: drop `ensureArmCollection` and its callers; the arm write assumes the collection.
- `frontmatter-service.js`: drop `ensureCollections(db)` (its local one) and the call at `:1520`.
- `model-config-service.js`: drop `ensureCollection` and its 7 call sites.
- `pii-service.js`, `studio-draft-service.js`, `ragas-suite-service.js`, `head-suite-service.js`: drop the create/ensure blocks.
- `concept-meta-service.js`: drop `ensureTreeIndex` and its calls.
- Add a demand at boot instead (the pattern `memory.py` `require_provisioned` uses): one `assertSchema(db)` in `db/collections.js` that checks `COLLECTIONS` (and the extra service collections) exist and throws a named error pointing at the migrate tier; `index.js` awaits it before listening.

Update each affected suite: it asserts the service works against the mock DB WITHOUT the ensure calls (delete the ensure expectations; the mock already creates collections on demand).

- [ ] **Step 4: Run tests**

Run: `cd components/okf-server && npx jest` (whole suite)
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add components/okf-server components/gov-chat-backend/scripts/provision components/gov-chat-backend/__tests__
git commit -m "feat(okf-server): its schema is the migrate tier's, demanded at boot (#2457)"
```

---

### Task 6: dataprep is the only schema writer at ingest (its own DDL stays)

**Files:**
- Modify: `genie-ai-overlay/dataprep/genieai_dataprep_arangodb.py` (`_ensure_graph_collections`, `_create_bm25_view`, `ensure_vector_index` - comments only)
- Test: `genie-ai-overlay/tests/test_dataprep_vector_index.py` (existing)

**Interfaces:**
- Consumes: the manifest's dataprep row (`databaseGrant: rw`).
- Produces: nothing new.

Why a task at all: the acceptance says "no service creates a collection at runtime" while the ADR says "dataprep remains the vector index's creator". dataprep's graph/BM25/vector-index creation is the ADR's explicit exception (the graph is born at ingest under a name no migration can know), so the code stays and only the reason is made explicit: a comment on each site naming ADR-018 T15 and the database-level rw it requires. The task's test is the existing suite staying green.

- [ ] **Step 1: Run the existing suite (baseline)**

Run: `cd genie-ai-overlay && pytest tests/test_dataprep_vector_index.py -q`
Expected: PASS (record the count).

- [ ] **Step 2: Update the three docstrings** to name the exception and the credential it needs (`database-level rw`, ADR-018 T15). No behavior change.

- [ ] **Step 3: Run the suite again**

Run: `cd genie-ai-overlay && pytest tests/test_dataprep_vector_index.py -q`
Expected: PASS, same count.

- [ ] **Step 4: Commit**

```bash
git add genie-ai-overlay/dataprep/genieai_dataprep_arangodb.py
git commit -m "docs(dataprep): the graph and index DDL is the recorded exception, under its own rw user (#2457)"
```

---

### Task 7: retrieval-service demands a read-only corpus credential (and #2459's measurement script)

**Files:**
- Modify: `components/retrieval-service/retrieval_service/adapters/arango_corpus.py`
- Create: `tests/rag-benchmarks/eval/measure_dense_recall_delta.py`
- Test: `components/retrieval-service/tests/test_adapter_arango_corpus.py`, `tests/rag-benchmarks/eval/test_measure_dense_recall_delta.py` (new)

**Interfaces:**
- Produces (adapter): `ArangoCorpusAdapter.assert_read_only(db) -> None` - raises `ValueError` naming the credential when the connection can create a collection (probed by `db.has_collection` + a creation attempt on a sentinel name that is dropped on success? No - never create: probe with a `POST /_api/collection` inside a try and treat error 11 as the pass; any success is dropped immediately. Simpler and side-effect free: read `db.properties()`? ArangoDB exposes the user's access level only through the refusal - so the probe is a creation attempt that MUST be refused; a granted creation is immediately dropped and then refused as a failure.)
  - The caller: `assembly.py` calls it after connecting, and `/ready` reports the refusal when the credential is root-level.
- Produces (measurement): `measure_dense_recall_delta.py` - CLI `--graphs GRAPH[,GRAPH] --queries FILE --k 20 --out FILE [--sweep NPROBE[,NPROBE]] [--scratch-index]`.
  - It loads `ArangoConfig` from the env (the SAME config the service reads), builds the corpus adapter, and for each query and each probed configuration computes:
    - the exact top-k: the adapter's `dense_search` (the served path, `use_approx_search=False`, `COSINE_SIMILARITY` + `SORT` + `LIMIT k`);
    - the approximate top-k: `APPROX_NEAR_COSINE(doc.embedding, @emb)` over the same collection and k, which ArangoDB serves from the vector index with the index's `defaultNProbe`.
  - Per query: `recall_at_k = |exact_k ∩ approx_k| / k`; aggregated: mean, p5 (nearest-rank), min, and the count below threshold.
  - Thresholds (declared in the output, never enforced silently): `ACCEPT_RECALL_MEAN >= 0.95`, `ACCEPT_RECALL_P5 >= 0.85`. Exit 2 when the mean or the p5 is below its line, 0 otherwise. Always writes the JSON report `{set, graphs, k, index_params, probes: [{nprobe, n_lists, queries, metrics, verdict}], thresholds}`.
  - **`nLists` is why this matters** (measured on the forge venue, 2026-12-12): the live `GRAPH_SOURCE.vector_index` carries `nLists: 1, defaultNProbe: 1`. With one list the approximate scan IS the exact scan - the measured overlap is 5/5 by construction. A delta only exists when the index has many lists and the probe reads fewer. Read-only mode (the default) measures the index as deployed and reports its params honestly; `--scratch-index` creates a scratch vector index under a distinct name with the swept `nLists`/`nProbe` and drops it in a `finally` - it is a DDL write, so it only runs on a venue where the run owns a slot, and the plan never runs it on the shared stack.
  - The query file is one JSON object per line: `{"query": "...", "graph": "GRAPH"}` (the embedding comes from the service's own TEI embedder, so the script measures the served embedding path).
- Consumes: the live vector index (`nLists`, `dimension`, `metric` read from the collection's `vector_index`).

- [ ] **Step 1: Write the failing tests**

Adapter:

```python
def test_read_only_probe_refuses_a_root_credential(monkeypatch):
    class DdlCapableDb:
        def has_collection(self, name): return False
        def create_collection(self, name): return object()  # would succeed
        def delete_collection(self, name): pass
    from retrieval_service.adapters.arango_corpus import ArangoCorpusAdapter
    import pytest
    with pytest.raises(ValueError, match="read-only"):
        ArangoCorpusAdapter.assert_read_only(DdlCapableDb())
```

Measurement (pure functions, no DB):

```python
from measure_dense_recall_delta import recall_at_k, summarize

def test_recall_at_k_counts_the_overlap():
    assert recall_at_k(["a", "b", "c"], ["a", "x", "c"], 3) == 2 / 3

def test_summarize_reports_mean_p5_min_and_the_verdict():
    rows = [{"recall": 1.0}] * 9 + [{"recall": 0.0}]
    s = summarize(rows, {"mean": 0.95, "p5": 0.85})
    assert s["mean"] == 0.9
    assert s["p5"] < 0.85
    assert s["verdict"] == "reject"
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd components/retrieval-service && python -m pytest tests/test_adapter_arango_corpus.py -q -k read_only` and `cd tests/rag-benchmarks && python -m pytest eval/test_measure_dense_recall_delta.py -q`
Expected: FAIL (`AttributeError: assert_read_only`, `ModuleNotFoundError`).

- [ ] **Step 3: Implement** the probe (create-attempt with an immediate drop on success, then `ValueError`; error 11 or 403 = pass), its assembly call, and the measurement script (pure helpers first, the DB main behind `if __name__ == "__main__":`).

- [ ] **Step 4: Run to verify they pass**

Run both commands from Step 2. Expected: PASS.

- [ ] **Step 5: Post the #2459 report skeleton on the issue**

The JSON template and the thresholds, with the measured facts the venue run will fill: the index's params as deployed (`nLists`, `defaultNProbe`), the recall table per probe, and the verdict. One comment on #2459, no flip.

- [ ] **Step 6: Commit**

```bash
git add components/retrieval-service tests/rag-benchmarks/eval
git commit -m "feat(retrieval-service): the read-only credential is demanded, and the dense recall delta is measurable (#2457, #2459)"
```

---

### Task 8: The chart renders one credential per service

**Files:**
- Modify: `charts/genieai-umbrella/values.yaml` (an `arangoCredentials:` block; `Chart.yaml` version bump)
- Modify: `charts/genieai-umbrella/templates/services/{backend.yaml,documentRepository.yaml,retrieval-service.yaml}`, `templates/opea/{dataprep.yaml,okf-server.yaml}`, `templates/migrate/{db-migrations-job.yaml,run-store-migrations-job.yaml}`
- Test: `scripts/ci/render-guards-check.sh` (new guard cases), `scripts/ci/config-parity-allowlist.json`

**Interfaces:**
- Produces: values `arangoCredentials.<user>.secretName` / `.passwordKey` per service (`backend`, `documentRepository`, `dataprep`, `retrievalService`, `okfServer`), defaults `arango-<user>-secret` / `<USER>_ARANGO_PASSWORD`, rendered as `ARANGO_PASSWORD`/`ARANGO_USERNAME` rows by each service template. The provisioning Job (`templates/migrate/provision-service-users-job.yaml`, new, weight 6) runs the entry of Task 2 with the root credential plus every per-service password Secret (the same pattern as the run-store Job).
- Consumes: Task 2's manifest names.

- [ ] **Step 1: Write the failing guard cases** in `render-guards-check.sh`:

```bash
expect_render_contains "the backend authenticates with its own user" \
  'name: ARANGO_USERNAME' \
  $(valid_flags) --set agent.enabled=true --set opea.gpu.nodeHost=https://gpu.ci-render.local:444 $(cat "$(dirname "${CHART}")/ci/render-agent-flags")
expect_render_lacks "no service except the migrate Jobs reads the root Secret" \
  'arango-root-secret' ...
```

(The `lacks` case is refined in Task 9 into a document-scoped gate; here it pins the backend's own row and the new provisioning Job.)

- [ ] **Step 2: Run to verify they fail**

Run: `./scripts/ci/render-guards-check.sh charts/genieai-umbrella 2>&1 | grep -c FAIL` (expect ≥1).

- [ ] **Step 3: Implement** the values block, the per-service env rows (`ARANGO_USERNAME` literal + `ARANGO_PASSWORD` secretKeyRef on the service's Secret), the provisioning Job template (init: wait-for-arango; container: `node scripts/provision/2026-12-12-service-users.js` with the root Secret plus one env per service password), its NetworkPolicy (Arango egress), and the allowlist rows for the new secrets. Bump `Chart.yaml` (`version: 0.2.247`, `appVersion: 0.2.247`).

- [ ] **Step 4: Run the guards**

Run: `./scripts/ci/render-guards-check.sh charts/genieai-umbrella`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add charts/genieai-umbrella scripts/ci
git commit -m "feat(chart): each service authenticates with its own Arango user (0.2.247, #2457)"
```

---

### Task 9: The render gate - no foreign grants

**Files:**
- Create: `scripts/ci/arango-credential-check.py`
- Modify: `.gitlab-ci.yml` (invoke it in the chart:contract render step)
- Test: `scripts/ci/test_arango_credential_check.py` (new, pytest - the repo's CI-script test convention, cf. `test_chart_version_check.py`)

**Interfaces:**
- Produces: `arango-credential-check.py <render.yaml>` - parses every workload (Deployment/StatefulSet/Job), collects each container's `env` rows, and fails when any container outside the migrate Jobs (`genieai-umbrella-db-migrations`, `genieai-umbrella-agent-run-store-migrations`, `genieai-umbrella-provision-service-users`) references `arango-root-secret`. It also fails when a service's `ARANGO_USERNAME` is `root` or absent where an `ARANGO_PASSWORD` row exists, and prints one line per service: `<service>: user=<user> secret=<secret> -> no foreign grants` / `-> FOREIGN`.
- Consumes: Task 8's render.

- [ ] **Step 1: Write the failing test**

```python
import yaml
from arango_credential_check import check

def _render(env_rows, name="backend"):
    return [{"kind": "Deployment", "metadata": {"name": name},
             "spec": {"template": {"spec": {"containers": [{"name": "c", "env": env_rows}]}}}}]

def test_a_service_on_the_root_secret_is_foreign():
    docs = _render([{"name": "ARANGO_USERNAME", "value": "root"},
                    {"name": "ARANGO_PASSWORD", "valueFrom": {"secretKeyRef": {"name": "arango-root-secret", "key": "password"}}}])
    assert check(docs)["backend"] == "FOREIGN"

def test_a_service_on_its_own_secret_has_no_foreign_grants():
    docs = _render([{"name": "ARANGO_USERNAME", "value": "backend"},
                    {"name": "ARANGO_PASSWORD", "valueFrom": {"secretKeyRef": {"name": "arango-backend-secret", "key": "BACKEND_ARANGO_PASSWORD"}}}])
    assert check(docs)["backend"] == "no foreign grants"

def test_the_migrate_job_may_use_root():
    docs = _render([{"name": "ARANGO_PASSWORD", "valueFrom": {"secretKeyRef": {"name": "arango-root-secret", "key": "password"}}}], name="genieai-umbrella-db-migrations")
    assert check(docs)["genieai-umbrella-db-migrations"] == "no foreign grants"
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd scripts/ci && python -m pytest test_arango_credential_check.py -q`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement** `arango-credential-check.py` with `check(docs) -> {workload: verdict}` and a CLI. Add to the chart:contract script list right after `networkpolicy-crosscheck.py`:

```yaml
    - python3 scripts/ci/arango-credential-check.py /tmp/rendered.yaml
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd scripts/ci && python -m pytest test_arango_credential_check.py -q`
Then render and run the gate: `helm dependency update charts/genieai-umbrella && helm template test charts/genieai-umbrella -n genieai --kube-version $(cat charts/ci/kube-version) $(cat charts/ci/render-base-flags) --set opea.enabled=true --set opea.legacyQuery.enabled=true --set okf.enabled=true --set agent.enabled=true $(cat charts/ci/render-agent-flags) --set opea.gpu.nodeHost=https://gpu.ci-render.local:444 > /tmp/rendered.yaml && python3 scripts/ci/arango-credential-check.py /tmp/rendered.yaml`
Expected: PASS, every service line reads `-> no foreign grants`.

- [ ] **Step 5: Commit**

```bash
git add scripts/ci/arango-credential-check.py scripts/ci/test_arango_credential_check.py .gitlab-ci.yml
git commit -m "feat(ci): the chart proves no service holds a foreign Arango grant (#2457)"
```

---

### Task 9b: The legacy retriever's credential (same template family)

**Files:**
- Modify: `charts/genieai-umbrella/templates/opea/retriever.yaml:105`
- Test: Task 9's gate covers it (the retriever is a workload).

- [ ] **Step 1** - Task 9's gate run on a render with `opea.legacyQuery.enabled=true` fails on the retriever's root Secret.
- [ ] **Step 2** - Point the retriever at `arangoCredentials.retriever.secretName` (default `arango-retriever-secret`, key `RETRIEVER_ARANGO_PASSWORD`); add the owner to the manifest (`databaseGrant: ro`, the same row as retrieval-service).
- [ ] **Step 3** - Re-run the gate: PASS.
- [ ] **Step 4: Commit** with Task 9's commit (same `git add`).

---

### Task 10: Compose and Ansible carry the same credentials

**Files:**
- Modify: `docker-compose.yaml` (the seven service blocks), `env` (§ the new password rows), `deploy/ansible/{group_vars/all.yml,templates/env.j2}`
- Test: `tests/config-validator` (`npm test` - env coverage + parity manifest), and `docker compose config -q` is NOT available on this host (no docker): run the repo's compose parse in the config-validator suite, and `python3 -c "import yaml; yaml.safe_load(open('docker-compose.yaml'))"`.

**Interfaces:**
- Consumes: Task 2's manifest names.
- Produces: compose env rows `ARANGO_USERNAME=${<SERVICE>_ARANGO_USERNAME:-<user>}` and `ARANGO_PASSWORD=${<SERVICE>_ARANGO_PASSWORD}` on each service; `env` template rows; ansible vars `backend_arango_password`, `document_repository_arango_password`, `dataprep_arango_password`, `retrieval_service_arango_password`, `okf_server_arango_password` rendered by `env.j2`.

- [ ] **Step 1: Add the failing validator expectation** - extend the env-coverage test with the five new variables (the test fails while `env` lacks them).
- [ ] **Step 2: Run** `cd tests/config-validator && npm ci && npm test` - FAIL naming the five.
- [ ] **Step 3: Implement** the compose rows (replace `ARANGO_PASSWORD=${ARANGO_PASSWORD}` and the `:-root` username defaults on the five services), the `env` section, and the ansible vars/template. Keep `ARANGO_PASSWORD` for the migrate tiers and ArangoDB itself. Update `scripts/ci/config-parity-allowlist.json` rows whose text names the old default (retrieval-service's ARANGO_USERNAME/ARANGO_PASSWORD, the okf/dataprep/backend/doc-repo password rows: each becomes `secretProvided` with its new Secret name).
- [ ] **Step 4: Run** `cd tests/config-validator && npm test` - PASS.
- [ ] **Step 5: Commit**

```bash
git add docker-compose.yaml env deploy/ansible scripts/ci/config-parity-allowlist.json tests/config-validator
git commit -m "feat(deploy): compose and ansible name each service's own Arango credential (#2457)"
```

---

### Task 11: The changelog and the migration doc

**Files:**
- Modify: `CHANGELOG.md` (`[Unreleased]` - one entry per issue), `docs/database-migrations.md`

- [ ] **Step 1: Write the entries**

```markdown
### Changed
- **Every service now authenticates to ArangoDB with its own least-privilege user (#2457).** ...deployers must provide the new passwords: five new variables in `.env` (or five Secrets on Kubernetes)... the migrate tier provisions the users and their grants...
```

Plus the #2459 entry: `- **The dense-search recall delta is measurable (#2459).** ... nothing flips...`.

- [ ] **Step 2: Update `docs/database-migrations.md`** - the owner table (which user owns which collections, which DDL lives in the migrate tier), and the per-database ledger.
- [ ] **Step 3: Commit**

```bash
git add CHANGELOG.md docs/database-migrations.md
git commit -m "docs: the per-service Arango credentials and the recall measurement (#2457, #2459)"
```

---

### Task 12: The full local validation

- [ ] **Step 1** - `cd components/gov-chat-backend && npm test`
- [ ] **Step 2** - `cd components/okf-server && npm test`
- [ ] **Step 3** - `cd components/document-repository && npm test`
- [ ] **Step 4** - `cd components/retrieval-service && python -m pytest -q` (venv via `uv venv && uv pip install -e .[test]` if absent)
- [ ] **Step 5** - `cd genie-ai-overlay && pytest -q` (only the touched dataprep suite if the venv is unavailable, and say so)
- [ ] **Step 6** - `cd tests/config-validator && npm test`
- [ ] **Step 7** - `./scripts/local-test.sh` equivalent for this host: `helm dependency update charts/genieai-umbrella && helm lint --strict charts/genieai-umbrella` and `./scripts/ci/render-guards-check.sh charts/genieai-umbrella`
- [ ] **Step 8** - record every failure with its output; no "expected" pass without the command's output.
