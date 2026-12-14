# src/host/ — composition and the HTTP edge

The composition root and the DRIVING adapters (what calls INTO the app).

- **May import**: anything (it is the root; gate C4 still keeps it off the
  legacy areas except through its equality-pinned ratchet).
- `main.js` is the entry point (createApp, registerRoutes, initializeServices,
  start). It preserves the `require.main === module` auto-start guard, so
  `package.json` `main`/`start`/`dev` and the Dockerfile `CMD` run it directly.
- `config.js`, `tracing.js` (OTel SDK init, FIRST import), `metrics.js` (meter
  wrapper) live here; the old root shims that forwarded to them are retired.

## http/

| Directory           | Role                                                                         |
| ------------------- | ---------------------------------------------------------------------------- |
| `http/routers/`     | Express routers (the old `routes/`): thin driving adapters, one per API area |
| `http/controllers/` | request/response shaping for routers                                         |
| `http/middleware/`  | auth (Keycloak), metrics                                                     |
| `http/swagger/`     | OpenAPI definition, schemas, OAuth2 base                                     |

## Rules

- Wire dependencies here: instantiate connectors, inject them into consumers.
- Prefer `path.join(__dirname, ...)` over cwd-relative paths (a cwd-relative
  route path silently skipped every route once).
- A dynamic `require` here is ratcheted (`KNOWN_DYNAMIC_REQUIRES`); prefer
  static literal maps the gate can see.
