# src/ports/ — the contracts

One file per capability the domain names, written from the CONSUMER's point
of view. JSDoc typedefs only; each port file exports `PORT_MEMBERS` (and,
where the contract owns one, its domain constant — e.g. `studio-draft-store`
exports `DRAFTS_COLLECTION`).

- **Import nothing concrete** (gate C2). No adapter, no library, no host.
- A port never mirrors the tool's API: `query`, `aggregate`, `rawRequest`,
  `get/post` are leak signals. Name the need (`probe`, `findUserSessions`,
  `fetchJson`).
- It grows one method per real need: no speculative surface.

## PORT_MEMBERS and assertPort (#2998)

Every `src/ports/*.js` file declares and exports its store member names
(alongside any domain constant the contract owns):

```js
const PORT_MEMBERS = ['append', 'listByRepo', 'listByAction'];
module.exports = { PORT_MEMBERS };
```

The domain factory and the adapter both check the connector shape at
construction with the shared helper (`src/domain/port-check.js`):

```js
const { assertPort } = require('../port-check');
const { PORT_MEMBERS } = require('../../ports/audit-store');
assertPort(store, 'audit-store', PORT_MEMBERS);
```

The gate (`__tests__/architecture.test.js`, test `PORT_MEMBERS`) fails on a
port without a non-empty `PORT_MEMBERS` export or an `assertPort` call that
names a port with an inline list. `assertPort` lives in `src/domain/` (the
domain owns the check); the `*-deps` mini-contracts assert a different object
and label themselves `<port>-deps`, so they are exempt from the port rule.

## Existing ports

`access-directory`, `audit-store`, `backing-file-store`, `bundle-rows`,
`concept-dedup-store`, `concept-meta-store`, `concept-rename-store`,
`conformance-store`, `crawl-conversion-store`, `crawl-source-stream`,
`edge-store`, `evaluation-context-store`, `frontmatter-store`,
`graph-lifecycle-store`, `graph-retract-store`, `ingest-store`,
`keycloak-admin`, `model-config-store`, `pii-store`,
`producer-documents-store`, `repository-store`, `retrieval-config-store`,
`studio-draft-store`, `tei-embed`, `token-mint`, `topic-link-store`,
`version-store`.

## Adding a port

State the need, list who implements it, export `PORT_MEMBERS`, and never
require an implementation here. The host injects the connector; the consumer
checks its shape at construction with `assertPort`.
