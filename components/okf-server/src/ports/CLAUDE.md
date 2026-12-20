# src/ports/ — the contracts

One file per capability the domain names, written from the CONSUMER's point of
view. Each port file carries JSDoc typedefs plus its runtime contract export
`PORT_MEMBERS` — the list of member names the gate and `assertPort` check.
(A port may also export a plain shared constant, e.g. `studio-draft-store`
also exports `DRAFTS_COLLECTION`.)

- **Import nothing concrete** (gate C2). No adapter, no library, no host, no
  shared-lib.
- `PORT_MEMBERS` must be a non-empty array literal declared in the file and
  exported (`module.exports = { PORT_MEMBERS }`); the gate's `portMembers`
  rule rejects a missing export or an empty list.
- The domain factory and the adapter call
  `assertPort(x, '<port-name>', PORT_MEMBERS)` with the IMPORTED identifier
  (a few ends still lack the call — #3010 tracks them). The gate rejects an
  inline array literal (whatever the label) and a port label passed an
  identifier not imported from that exact port.
- A port never mirrors the tool's API: `query`, `getDb`, `rawRequest`,
  `get/post` are leak signals. Name the need (`findDoc`, `listByRepo`,
  `append`).
- It grows one method per real need: no speculative surface.

## Contents

27 store/service ports today: `repository-store`, `ingest-store`,
`concept-meta-store`, `version-store`, `graph-lifecycle-store`,
`graph-retract-store`, `edge-store`, `audit-store`, `backing-file-store`,
`bundle-rows`, `concept-dedup-store`, `concept-rename-store`,
`conformance-store`, `crawl-conversion-store`, `crawl-source-stream`,
`evaluation-context-store`, `frontmatter-store`, `keycloak-admin`,
`model-config-store`, `pii-store`, `producer-documents-store`,
`retrieval-config-store`, `studio-draft-store`, `tei-embed`, `token-mint`,
`topic-link-store`, `access-directory`.

## Adding a port

Create `src/ports/<name>.js` exporting `PORT_MEMBERS`, implement the adapter
under `src/adapters/<tool>/`, assert the shape at construction in both, and
wire it in `src/host/composition.js`.
