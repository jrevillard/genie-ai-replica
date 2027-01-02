# src/host/ — composition and the HTTP edge

The composition root and the DRIVING adapters (what calls INTO the app).

- **May import**: `src/{host,domain,ports,adapters}` and `shared-lib`; gate C4
  keeps any other target off except through the equality-pinned
  `KNOWN_HOST_LEGACY_IMPORTS` ratchet (today: the two
  `components/okf-server/services/authz-resolver-service.js` edges, owned by #2997).
- `main.js` is the entry point (`CMD ["node", "src/host/main.js"]`). It keeps
  the composition root for the app boot; `composition.js` is the per-service
  barrel the `src/host/**` modules (and the out-of-src container scripts)
  read — domain/ and adapters/ receive injected dependencies instead. Both
  are the only files allowed by H1 to require `src/adapters`.
- `config.js`, `db/` live here; the old root shims that forwarded to them are
  retired. OTel tracing comes from `shared-lib/tracing`, not from this zone.
- `composition.js` composes each service LAZILY behind a getter (a memoized
  build on first access) so consumer `jest.mock` seams land. The in-container
  scripts (`data/okf/smoke-test/`, `scripts/okf-testing-lab/`) read those
  getters too: renaming or removing one breaks them before any test runs.

## http/

| Directory           | Role                                                                          |
| ------------------- | ----------------------------------------------------------------------------- |
| `http/routers/`     | Express routers (the old `routes/`) — thin driving adapters, one per API area |
| `http/controllers/` | request/response shaping for routers                                          |
| `http/middleware/`  | auth (Keycloak), role/scope guards, error handler                             |
| `http/validators/`  | request validators                                                            |
| `http/lib/`         | HTTP helpers                                                                  |

## Rules

- Wire dependencies here: instantiate connectors, inject them into consumers.
- Prefer `path.join(__dirname, ...)` over cwd-relative paths.
- A dynamic `require` here is ratcheted (`KNOWN_DYNAMIC_REQUIRES`); prefer
  static literal maps the gate can see.
