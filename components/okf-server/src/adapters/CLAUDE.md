# src/adapters/ — the connectors

One directory per TOOL; inside, one file per port implemented.

- **May import**: `ports/`, `domain/`, its own tool directory, and its tool's
  own libraries (gate C3). Packages are pinned per tool directory in the
  gate's `KNOWN_ADAPTER_PACKAGES` ratchet (visible MR edit to change).
- **Owns** the tool's vocabulary: AQL, HTTP shapes, fs calls. Nothing above
  sees them.
- `shared-lib` is a logical module (Docker copies `shared/lib` to
  `/app/shared-lib`): from `src/adapters/<tool>/x.js` spell it
  `../../../shared-lib/<file>`; the gate classifies by resolved path.
- Port connectors assert their port shape at construction:
  `assertPort(connector, '<port>', PORT_MEMBERS)`. A few older adapters do
  not yet self-assert (`evaluation-context-store`, `ingest-store`,
  `producer-documents-store`) — the domain factory asserts them today;
  #3010 closes the gap.
- It never imports another tool's directory or a legacy area. A legacy helper
  it still needs is listed in the gate's `KNOWN_ADAPTER_IMPORTERS` ratchet
  (empty — shrink-only if ever seeded).

## Tools

`arangodb` · `crawl` · `csv` · `doc-repo` · `documents` · `frontmatter` ·
`http` · `markdown` · `pii` · `xlsx` · `zip`

## Traps

- A test must not assume a wrong shared-lib depth is caught by Jest: the
  `moduleNameMapper` entry can mask a depth that fails only in the image.
- Adapter tests live in `__tests__/adapters/`.
