# src/domain/ — the pure core

Decides, computes, validates. Knows nobody outside itself and `ports/`.

- **May import**: `domain/`, `ports/` only (gate C1).
- **Packages**: none except the pure builtins in `PURE_LIBS` of the gate
  (`path` today; R1). I/O libraries (`fs`, `http`, `express`, `arangojs`,
  `shared-lib`) are forbidden here.
- **No platform vocabulary**: an identifier is an opaque token; never encode a
  database's or counterparty's format, never derive a value from an id.

## Contents

| Area                                | What                                                                                         |
| ----------------------------------- | -------------------------------------------------------------------------------------------- |
| `errors.js`                         | the typed error hierarchy (`AppError` → 404/403/400) and `isClientError`                     |
| `translation/`                      | pure helpers: language maps/logs, text edges, markdown normalize, stream boundary, cache key |
| `security/path-sanitizer.js`        | `sanitizePath` (traversal guard), `isValidDateStr`                                           |
| `user/jit-fields.js`                | JIT-managed field sets and the reset-preserved sets                                          |
| `analytics/satisfaction-periods.js` | week-axis keys of the satisfaction series                                                    |
| `chat/pick-user-text.js`            | which request text is the user's question                                                    |
| `chat/pick-language.js`             | which language the caller asked for                                                          |

## Adding to the domain

Pure functions and plain objects. If you need a logger, take it as a
parameter (see `sanitizePath`). If you need data, declare a port in
`../ports/` and let the host inject the connector.
