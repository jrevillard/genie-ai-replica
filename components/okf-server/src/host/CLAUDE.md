# src/host/ — composition and the HTTP edge

The composition root and the DRIVING adapters (what calls INTO the app).

- **Import boundaries**: host reaches `src/{host,domain,ports,adapters}` and
  `shared-lib` only (gate C4). Any other target is listed in the gate's
  `KNOWN_HOST_LEGACY_IMPORTS` ratchet (equality-pinned; today two edges to
  the residual `services/authz-resolver-service.js`, tracked by #2997).
- **H1**: only `main.js` (app boot) and `composition.js` (the per-service
  composition barrel) may require `src/adapters`. Every other host module
  goes through the composition getters.
- **Dynamic loaders**: aliased `require`, `createRequire`, `Module._load`
  and computed `import()` are reported; `KNOWN_DYNAMIC_REQUIRES` is empty —
  prefer static literal maps the gate can see.
- `main.js` is the entry point (`createApp`, route registration, service
  init, start; keeps the `require.main === module` guard).
- `composition.js` exports memoized getters (services, controllers, the
  shared-transport helpers). `config.js`, `db/`, `workers/` live here too.

## http/

| Directory           | Role                                                                          |
| ------------------- | ----------------------------------------------------------------------------- |
| `http/routers/`     | Express routers: thin driving adapters, one per API area                      |
| `http/controllers/` | request/response shaping for routers                                          |
| `http/middleware/`  | auth (Keycloak), require-role/require-scope, error handling                   |
| `http/validators/`  | request payload validation                                                    |

## Rules

- Wire dependencies here: instantiate adapters, inject them into domain
  factories, expose through composition getters.
- Prefer `path.join(__dirname, ...)` over cwd-relative paths.
- `services/authz-resolver-service.js` is the only surviving legacy shim
  (S1: its barrel edges are equality-pinned until #2997 dissolves it).
