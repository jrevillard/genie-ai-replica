# src/ — the BFF hexagon

The backend is migrating from a flat tree (`services/`, `routes/`,
`controllers/`, `middleware/`) into four layers. The flat tree is the legacy
side; this directory is the target. A file is migrated by MOVING it (with a
one-line shim at the old path only when out-of-tree consumers exist), never by
copying.

## The four layers and the one dependency rule

| Layer       | Contents                                                                                                                                                                | May import                                     |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `domain/`   | pure core: error hierarchy, translation helpers, security helpers, analytics/user vocabulary                                                                            | only `domain/` and `ports/`                    |
| `ports/`    | one JSDoc contract per capability the domain names                                                                                                                      | nothing concrete                               |
| `adapters/` | one directory per tool: arangodb, cpu-translation, keycloak, local-fs, okf, open-meteo, redis, self-probe, victorialogs, vllm                                                                         | `ports/`, `domain/` and its own tool directory |
| `host/`     | composition root (`main.js`, `config.js`, `tracing.js`, `metrics.js`) and HTTP driving adapters (`http/routers`, `http/controllers`, `http/middleware`, `http/swagger`) | anything                                       |

Dependencies point inward: domain knows nobody, ports know no implementation,
adapters know ports and the pure core, the host wires everything.

## The gate: `__tests__/architecture.test.js`

It runs in the normal Jest job and fails CI. It parses each file with espree
(never a regex over raw text), so every load shape is one edge: static
`import`/`export from`, dynamic `import()`, aliased or parenthesized `require`.
Rules: **C1** domain imports only domain/ports; **R1** domain imports no
package except the pure builtins listed in `PURE_LIBS`; **C2** ports import
nothing concrete; **C3** adapters reach only ports, domain and their own tool
dir; **C3-P** each adapter tool dir imports exactly its pinned packages;
**C4** host reaches anything outside `src/` only through its ratchet; **H1**
only `main.js` reaches `src/adapters`; **S1** a legacy service reaches the
composition barrel only through the wired shim; **D-ENV/D-DB/D-NET/D-CLOCK/
D-CONSOLE** domain purity (no ambient env, database, network, clock/random/
timers, console); **PORT_MEMBERS** every port exports its member list and
consumers assert the imported identifier, never an inline list. The ratchets
are equality-pinned (`KNOWN_ADAPTER_IMPORTERS`, `KNOWN_HOST_LEGACY_IMPORTS`,
`KNOWN_DYNAMIC_REQUIRES`, `KNOWN_ADAPTER_PACKAGES`, `DOMAIN_PURITY_RATCHET`):
the list must match the tree EXACTLY, so a new edge and a stale entry both go
red. Shrink a ratchet when a migration removes an edge; never add an entry to
silence a violation.

## Adding a port or an adapter

1. State the capability in `ports/<need>.js` (JSDoc typedef; business
   vocabulary, never the tool's API: a port with `query`/`rawRequest` methods
   is the leak signal).
2. Implement it under `adapters/<tool>/<need>.js`.
3. Have the consumer take it by injection (constructor or setter), with a
   port-shape check that throws a `TypeError` at construction.
4. The connector may require its tool's library (a bare spec); the consumer
   never does.

## Traps

- **shared-lib depth**: in the Docker image `shared-lib/` sits at the app
  root (`/app/shared-lib`, `COPY shared/lib ./shared-lib`), so a file at
  `src/adapters/<tool>/x.js` reaches it as `../../../shared-lib`. Jest maps by
  EXACT spec text (`moduleNameMapper`): a new depth needs its own entry.
- **Dynamic requires** (`require(variable)`) are invisible to the gate; they
  are ratcheted per file. Prefer a static literal map.
- **Jest mocks resolve by spec text too**: moving a module means repointing
  every `jest.mock(...)` in the same commit.
- A `moduleNameMapper` entry can MASK a wrong path that only fails in the
  image: verify depth arithmetic against the Dockerfile layout, not just Jest.
