# src/ — the OKF server hexagon

The okf-server is organized in four layers. The legacy flat tree
(`services/`, `controllers/`, `routes/`, `middleware/`, `workers/`, `db/`,
`validators/`, `lib/`) has dissolved into `src/`; only
`components/okf-server/services/authz-resolver-service.js` remains, tracked by #2997.

## The four layers and the one dependency rule

| Layer       | Contents                                                                                                                                             | May import                                     |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `domain/`   | pure core: use cases, domain services, errors, vocabularies                                                                                          | only `domain/` and `ports/`                    |
| `ports/`    | one JSDoc contract per capability the domain names; each file exports `PORT_MEMBERS`                                                                 | nothing concrete                               |
| `adapters/` | one directory per tool: arangodb, crawl, csv, doc-repo, documents, frontmatter, http, markdown, pii, xlsx, zip                                       | `ports/`, `domain/` and its own tool directory |
| `host/`     | composition root (`main.js`, `composition.js`), config/db, HTTP driving adapters (`http/routers`, `http/controllers`, `http/middleware`), `workers/` | anything (`C4` ratchet for legacy edges)       |

Dependencies point inward: domain knows nobody, ports know no implementation,
adapters know ports and the pure core, the host wires everything.

## The gate: `__tests__/architecture.test.js`

It runs in the normal Jest job and fails CI (32 tests, AST-based scan via
acorn). Rules: **C1** domain imports only domain/ports; **R1** domain imports
no package except the pure builtins; **C2** ports import nothing concrete;
**C3** adapters reach only ports, domain and their own tool dir; **C3-P**
adapter package imports are pinned per tool dir; **C4** host reaches only
`src/{host,domain,ports,adapters}` and `shared-lib` (anything else is the
ratcheted legacy list); **H1** only `src/host/main.js` and
`src/host/composition.js` may require `src/adapters`; **S1** the `services/` ->
composition-barrel edges; **PORT_MEMBERS** every port exports its list and
every `assertPort` passes the imported `PORT_MEMBERS` of that exact port.
It also pins no symlinks under `src/` or `services/`, the dynamic-load
ratchet (aliased loaders, `createRequire`, computed `import()`, ...) and the
domain purity ratchets **D-ENV**, **D-DB**, **D-NET**, **D-CLOCK**,
**D-RANDOM**, **D-TIMER**, **D-CONSOLE** (equality-pinned debt lists).
The ratchets are equality-pinned: a new edge and a stale entry both go red.

See the zone docs: `domain/CLAUDE.md`, `ports/CLAUDE.md`,
`adapters/CLAUDE.md`, `host/CLAUDE.md`.
