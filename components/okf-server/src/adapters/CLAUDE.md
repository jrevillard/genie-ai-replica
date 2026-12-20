# src/adapters/ — the connectors

One directory per TOOL; inside, one file per port implemented.

- **May import**: `ports/`, `domain/`, its own tool directory, and its tool's
  own libraries (gate C3).
- **Owns** the tool's vocabulary: AQL, HTTP shapes, fs calls, archive parsing.
  Nothing above sees them.
- It never imports another tool's directory or a legacy area. A legacy helper
  it still needs would be listed in the gate's `KNOWN_ADAPTER_IMPORTERS`
  ratchet (shrink-only; empty today).

Tool directories live under `src/adapters/` (the current list is in the
`../CLAUDE.md` layer table).

## C3-P: adapter packages are pinned

`KNOWN_ADAPTER_PACKAGES` in `__tests__/architecture.test.js` pins the package
imports per tool directory (bare packages only). `shared-lib` spellings
collapse to one token; a new package is one visible ratchet edit.

## Traps

- **shared-lib depth**: in the image it is at the app root, so a file at
  `src/adapters/<tool>/x.js` requires it as `../../../shared-lib` (three
  levels). Jest's `moduleNameMapper` regex `shared-lib/(.*)$` maps every
  depth — a wrong relative depth can still pass Jest and fail only in the
  image, so verify the depth against the Dockerfile layout.
- Test files for adapters live in `__tests__/adapters/`.
