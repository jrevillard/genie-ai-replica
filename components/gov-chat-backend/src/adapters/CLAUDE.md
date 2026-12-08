# src/adapters/ — the connectors

One directory per TOOL; inside, one file per port implemented.

- **May import**: `ports/`, `domain/`, its own tool directory, and its tool's
  own libraries (gate C3).
- **Owns** the tool's vocabulary: AQL, HTTP shapes, fs calls, worker threads.
  Nothing above sees them.
- It never imports another tool's directory or a legacy area. A legacy helper
  it still needs is listed in the gate's `KNOWN_ADAPTER_IMPORTERS` ratchet
  (shrink-only).

## Tools

`arangodb` · `keycloak` · `opea` · `okf` · `vllm` · `victorialogs` · `docrepo`
· `redis` · `clamav` · `smtp` · `cpu-translation` · `open-meteo` · `local-fs`
· `self-probe`

## Traps

- **shared-lib**: in the image it is at the app root, so a file at
  `src/adapters/<tool>/x.js` requires it as `../../../shared-lib` (three
  levels). Jest maps by exact text: a new depth needs its own
  `moduleNameMapper` entry, and a mapper entry can MASK a wrong depth that
  only fails in the image.
- Test files for adapters live in `__tests__/adapters/`.
