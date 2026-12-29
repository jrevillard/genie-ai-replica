---
title: "Quickstart: Developer — ship a service change in 30 minutes"
weight: 4
description: "Pick any service (backend, frontend, document-repository, dataprep), edit code on the host, rebuild one image, see the change live through NGINX, and run its test suite. All in Compose on a single laptop."
mode: tutorial
persona: developer
owner: "docs-stewards"
last_reviewed: 2026-09-29
---

## Goal

In **30 minutes** you will have the GENIE.AI stack running in Docker Compose,
edited one source file in the service you care about, rebuilt only that
service's image, hit the change through NGINX to confirm it works, and run
the service's test suite green inside the running container. No GPU
services, no OPEA stack required.

The dev loop is **service-agnostic** — the same five commands work whether
you touched `components/gov-chat-backend` (Node.js), `gov-chat-frontend`
(Vue), `gov-chat-document-repository`, or `genie-ai-overlay/dataprep`
(Python). The only thing that changes is which `<service>` name you pass
to `docker compose`. Path B at the end covers the rarer case of adding
a brand-new route.

## Prerequisites

| What | Why | Verify |
|---|---|---|
| Docker Engine 23+ with Compose v2 | Container runtime + compose file format | `docker --version` (≥ 23) and `docker compose version` (v2.x) |
| 8 GB RAM free on the host | ArangoDB + Redis + Keycloak + PostgreSQL + Kong + NGINX + backend + frontend + document-repository | `free -h` |
| Git | Clone the repo | `git --version` |
| A POSIX shell | `bash`, `zsh`, or `fish` (examples use `bash`) | `echo $SHELL` |
| A code editor | Whatever your service uses — Node/Vue (backend/frontend), Dart (Flutter), Python (OPEA/dataprep) | VS Code, IntelliJ, Neovim, … |

{{< callout type="info" >}}
You **do not** install Node.js / Python / Flutter on the host. The dev
loop runs each service inside its own container (`node:22-trixie`,
`python:3.11`, `flutter:3.10`), so the runtime version and native deps
match CI exactly. Skip `npm install` / `pip install` on the host.
{{< /callout >}}

## Architecture: where the service fits

Every service in `docker-compose.yaml` sits on a single overlay network.
Only **NGINX** publishes ports 80/443 to the host; every other service is
internal (Kong API gateway at 8000, backend at 3000, frontend at 8090,
document-repository at 3001, dataprep at 5000, etc.).

```mermaid
flowchart TB
    Browser["Browser"]
    Nginx["NGINX<br/>(host: 80, 443)"]
    Kong["Kong<br/>(8000) — API gateway"]
    Backend["backend (3000)<br/>Node.js / Express"]
    Frontend["frontend (8090)<br/>Vue 3 SPA"]
    DocRepo["document-repository<br/>(3001)"]
    Dataprep["dataprep (5000)<br/>Python / FastAPI"]
    Arango["arango-vector-db (8529)"]
    Redis["redis-cache (6379)<br/>(translation cache + provisioning invalidation)"]
    Keycloak["keycloak (8080)"]
    ClamAV["clamav (3310)"]

    Browser --> Nginx
    Nginx -- "/ → static SPA" --> Frontend
    Nginx -- "/api/*" --> Kong
    Kong --> Backend
    Kong --> DocRepo
    Backend --> Dataprep
    Dataprep --> Arango
    Backend --> Keycloak
    DocRepo --> ClamAV
```

`docker-compose.yaml` declares the full topology. Each service has its own
`depends_on:` block that pulls in the minimum dep set, so `docker compose up
-d <service>` starts only what's needed for that service to run.

## Step 1 — Clone and seed `.env`

```bash
git clone https://gitlab.com/international-telecommunications-union/genie-ai.git
cd genie-ai

cp env .env
$EDITOR .env      # set at minimum:
                  #   ARANGO_PASSWORD, POSTGRES_PASSWORD,
                  #   KONG_DB_PASSWORD, KEYCLOAK_DB_PASSWORD,
                  #   KEYCLOAK_ADMIN_PASSWORD, KEYCLOAK_CLIENT_SECRET,
                  #   KC_DATAPREP_CLIENT_SECRET,
                  #   AGENT_ARANGO_PASSWORD, AGENT_AUDIT_KEY
```

The two `AGENT_*` secrets belong to the agent stack. It is always on (no
profile), so any `docker compose up -d` that reaches it needs both: the
store migrations fail on an empty `AGENT_ARANGO_PASSWORD`, and with an
empty `AGENT_AUDIT_KEY` the agent service starts but answers 503 to every
run.

**Never commit `.env`** — it is gitignored, contains secrets, and passwords
with characters like `+` or `)` break `source .env`. Extract individual
values with `grep ^KEY .env | cut -d= -f2-` instead.

## Step 2 — Start the dependency stack (no GPU)

The host binds that used to need a manual pre-create are automated:
`backend-init` creates and chowns `data/database_backups`
at first up and `secrets-ssl-init` creates `secrets/ssl` — no manual
pre-create step, even on a clean clone.

```bash
docker compose up -d \
  postgres kong-migrations kong kong-config \
  keycloak keycloak-config postgres-init \
  arango-vector-db db-migrations \
  redis-cache clamav \
  backend frontend document-repository \
  nginx
```

What you are **not** starting:

- the `gpu-models` / `rocm-models` profiles (`vllm`, `tei`,
  `vllm-embedding`, …) and the `opea` profile (`dataprep-arango-service`).
  Those need a GPU and are not on the dev path;
- the always-on agent stack (`agent-run-store-migrations`,
  `agent-service`, `retrieval-service`, `mock-scheduler`). It has no
  profile, and chat is answered only through the agent run API: a chat
  message on this stack fails until you start it with
  `docker compose up -d agent-service retrieval-service`. It needs the two
  `AGENT_*` secrets from Step 1, and it answers only with a model endpoint
  running.

If you only need one service (e.g. frontend-only), bring up only the
required deps — `depends_on:` chains pull the rest:

```bash
# frontend-only: Compose pulls kong, keycloak-config, db-migrations automatically
docker compose up -d frontend

# document-repository only: pulls postgres, redis-cache, clamav, etc.
docker compose up -d document-repository
```

## Step 3 — Verify dependencies are healthy

```bash
docker compose ps
```

Healthy lines you should see (the exact set depends on which services
you started in Step 2):

| Service | Expected state | Why it matters |
|---|---|---|
| `postgres` | `running (healthy)` | Kong's DB |
| `kong-migrations`, `kong-config` | `exited (0)` | One-shots, prepare Kong schema + declarative config |
| `kong` | `running (healthy)` | API gateway |
| `keycloak` | `running (healthy)` | OIDC issuer |
| `keycloak-config` | `exited (0)` | One-shot, imports the `genie` realm |
| `postgres-init` | `exited (0)` | One-shot, creates Keycloak/Kong DBs |
| `arango-vector-db` | `running (healthy)` | Graph + vector store |
| `db-migrations` | `exited (0)` | One-shot, creates Arango collections |
| `redis-cache` | `running (healthy)` | Backend / dataprep cache |
| `clamav` | `running (healthy)` | Document-repository AV |
| `<the-service-you-care-about>` | `running (healthy)` | The thing you edit |
| `nginx` | `running (healthy)` | Host entry point |

While you wait for the one-shots (typically 10–30 s; `keycloak-config`
can take ~2 min the first time):

```bash
docker compose logs -f <service>                    # live tail
docker compose logs --tail=200 keycloak-config db-migrations   # one-shots
```

## Step 4 — Pick the service you touched

| You edited … | Service name | Build / recreate |
|---|---|---|
| `components/gov-chat-backend/` | `backend` | `docker compose build backend && docker compose up -d backend` |
| `components/gov-chat-frontend/` | `frontend` | `docker compose build frontend && docker compose up -d frontend` |
| `components/document-repository/` | `document-repository` | `docker compose build document-repository && docker compose up -d document-repository` |
| `genie-ai-overlay/dataprep/` | `dataprep-arango-service` | `docker compose --profile opea build dataprep-arango-service && docker compose --profile opea up -d dataprep-arango-service` |
| `components/agent-service/` | `agent-service` | `docker compose build agent-service && docker compose up -d agent-service` |
| `components/retrieval-service/` | `retrieval-service` | `docker compose build retrieval-service && docker compose up -d retrieval-service` |
| `components/okf-server/` | `okf-server` | `docker compose build okf-server && docker compose up -d okf-server` |
| `mobile/genie_ai_mobile/` | Flutter app | `cd mobile/genie_ai_mobile && flutter run -d <device>` (separate from Compose) |
| `components/shared/` (shared lib) | rebuild all images that depend on it | `grep -RE "FROM shared\|COPY.*shared" components/ genie-ai-overlay/` first |

The rest of this quickstart uses `<service>` — substitute your real service
name (`backend`, `frontend`, `document-repository`, `dataprep-arango-service`,
…).

## Step 5 — Edit the file

Open the source file you want to change in your editor. The host tree
is bind-mounted read-only at runtime, but the build **copies** the host
tree into the image — so any edit you save is picked up by the next
`docker compose build`.

A typical backend edit is a route handler:

```js
// components/gov-chat-backend/src/host/http/routers/<name>-routes.js
router.get('/<your-endpoint>', (req, res) => {
  res.json({ /* your change */ });
});
```

A typical frontend edit is a Vue component or a service module:

```vue
<!-- components/gov-chat-frontend/src/views/<YourView>.vue -->
<template>
  <!-- your change -->
</template>
```

A typical dataprep edit is a Python module:

```python
# genie-ai-overlay/dataprep/genieai_dataprep_arangodb.py
async def your_function(...):
    # your change
```

## Step 6 — Rebuild the `<service>` image

The host source tree is **not** bind-mounted at runtime — it is copied in at
**build** time. Every code change therefore needs a rebuild:

```bash
docker compose build <service>
```

Build context is `components/` (or `genie-ai-overlay/` for OPEA services);
the Dockerfile is `components/<service>/Dockerfile` (the OPEA services name
theirs per image — dataprep builds from
`genie-ai-overlay/dataprep/Dockerfile-dataprep_genie-ai`). First build is
slow (~1 min); subsequent builds are incremental thanks to BuildKit layer
cache. To force a cold rebuild (e.g. after `package.json` changes):

```bash
docker compose build <service> --no-cache
```

## Step 7 — Recreate the `<service>` container

```bash
docker compose up -d <service>
```

Compose tears down the old container, starts a fresh one from the new image,
and waits for the healthcheck. Watch it come up:

```bash
docker compose ps <service>                    # should be "running (healthy)" within ~30s
docker compose logs -f --tail=100 <service>    # exit with Ctrl-C
```

## Step 8 — Verify the change

How you verify depends on which service you touched:

**Backend / API changes** — hit through NGINX (the host entry point):

```bash
curl -sk https://localhost/<your-endpoint> | jq .
# or, with auth:
curl -sk https://localhost/<your-endpoint> -H "Authorization: Bearer $GENIE_TOKEN"
```

Mint a realm token first if your route is gated (see [Reference →
API contracts](/docs/reference/api-contracts/#how-to-call-these-endpoints)).

**Frontend changes** — reload the browser (`Cmd-R` / `Ctrl-R`). NGINX serves
the rebuilt SPA on `https://localhost/`.

**Document-repository changes** — upload a test file via the admin UI
(`/api/admin/system-health` → Logs tab) or curl:

```bash
curl -sk -F "file=@/tmp/test.pdf" https://localhost/api/files/upload -H "Authorization: Bearer $GENIE_TOKEN"
```

**Dataprep changes** — start the ingestion tier
(`docker compose --profile opea up -d`) and trigger ingestion through the
document repository or admin API. The retired chatqna endpoint on 8888 is
gone (#3142): the BFF answers through the agent run API.

If you do not see your edit, the most likely cause is that you skipped
Step 6 — go back and `docker compose build <service> && docker compose up -d
<service>`.

## Step 9 — Run tests

Backend tests run on the host: the backend image ships only its runtime
sources and no tests, so there is nothing to exec into. Install once (the
backend resolves the shared library through its sibling checkout), then run
them from the component directory:

```bash
(cd components/shared/lib && npm ci)
(cd components/gov-chat-backend && npm ci)

# backend (Jest) — on the host, from the backend directory
cd components/gov-chat-backend
npm test                                             # full suite
npx jest --testPathPatterns='__tests__/routes/'      # route handlers only
npx jest __tests__/routes/<file>.test.js             # one file
cd ../..
```

The remaining suites run **on the host, from their component directory** —
the images ship only what the runtime needs (the frontend runtime image is
nginx carrying `/app/dist` only), so there is nothing to exec into. The full
per-component commands (installs, venv, one-file runs) are in
[Contribute → Build and run → Testing](/docs/contribute/build-and-run/#testing):

```bash
(cd components/gov-chat-frontend && npm ci && npm test)     # Jest
(cd genie-ai-overlay && source .venv/bin/activate && pytest)  # venv setup: see Testing
(cd mobile/genie_ai_mobile && flutter test)
```

One image still carries its suite — a known outlier, not the doctrine:
the document-repository image copies `src/__tests__` and jest into the
image (the convergence with the runtime-only surface of the backend and
okf-server images is tracked as #3294), so its tests
run in the container until then:

```bash
docker compose exec document-repository npm test
```

A green run ends with `Test Suites: N passed, N total` (Jest),
`N passed in X.Ys` (pytest) or `All tests passed!` (Flutter).

{{< callout type="warning" >}}
`MODULE_NOT_FOUND` (Node) or `ModuleNotFoundError` (Python) inside the
container means the image is older than the host's
`package.json` / `requirements.txt` / `package-lock.json`. **Always
rebuild** before re-running tests: `docker compose build <service>
&& docker compose up -d <service>`.
{{< /callout >}}

## Path B — Add a brand-new route (backend-specific, optional)

If your change is **adding a route that didn't exist before** — not
editing an existing handler — you also need to register the new file
in the `routeModules` map and the `ROUTE_CONFIGS` array in
`components/gov-chat-backend/src/host/main.js` — the require map is the
only place the file is loaded, the table is where the loader learns its
path prefix. Skipping this step will leave your route returning 404 even
after a rebuild.

> Path B is **specific to the backend service** and **only needed
> when adding new routes**. Editing existing routes, services other
> than the backend, or non-route backend code does not require it.

### B.1 — Create the route file

Routes live in `components/gov-chat-backend/src/host/http/routers/<name>-routes.js`.
New route modules export a factory that takes the injected service and returns an
`express.Router()` (existing exceptions are special-cased in
`components/gov-chat-backend/src/host/main.js:638-642`: `admin-routes.js` takes
two services and `auth-routes.js` exports a plain router):

```js
// components/gov-chat-backend/src/host/http/routers/dev-routes.js
'use strict';
const express = require('express');

module.exports = (devService) => {
  const router = express.Router();

  router.get('/whoami', (req, res) => {
    res.status(200).json({
      status: 'ok',
      serverTime: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      nodeVersion: process.version,
      git_sha: 'dev',
    });
  });

  return router;
};
```

{{< callout type="tip" >}}
Use `@swagger` JSDoc above each handler — `swagger-jsdoc` picks it up and
publishes it on `/api-docs`. See existing route files for the pattern.
{{< /callout >}}

### B.2 — Register the route

Add the router to the literal `routeModules` map (`src/host/main.js:603-615`):

```js
// components/gov-chat-backend/src/host/main.js
const routeModules = {
  // … existing entries …
  'dev-routes': require('./http/routers/dev-routes'),
};
```

Then add its mount to `ROUTE_CONFIGS` (`src/host/main.js:191-227`):

```js
// components/gov-chat-backend/src/host/main.js
const ROUTE_CONFIGS = [
  // … existing entries …
  { file: 'dev-routes', paths: ['/api/dev'], serviceName: null },
];
```

Two flags:

- `serviceName: null` — no service dependency. The loader does
  `app.use(path, router)` directly.
- `keycloakAuth: true` — add it when the route must reject anonymous
  calls. Internally this adds `keycloakAuthMiddleware.authenticate` in
  front of your router. Skip for public endpoints (`/api/health`,
  `/api/dev/whoami`).

### B.3 — Verify and test

Re-run Steps 6–9:

```bash
docker compose build backend && docker compose up -d backend
curl -sk https://localhost/api/dev/whoami | jq .
```

If you added a test for the route (`__tests__/routes/dev-routes.test.js`),
run it from the component directory:

```bash
cd components/gov-chat-backend && npx jest --testPathPatterns=dev-routes
```

If you get 404, the most likely cause is missing one of the two `main.js`
entries — `docker compose logs backend | grep -E "Mounting|Skipping"` tells
you which: `Mounting dev-routes` means the route is registered but the
prefix doesn't match; `Skipping dev-routes` means the loader could not
instantiate it (a file missing from the require map is never loaded; a
plain-router export instead of a factory fails the router check).

## What's next

- **Where to put a new route** — [Reference → API contracts](/docs/reference/api-contracts/).
- **Branching, commits, and the test pyramid** — [Contribute → Dev workflow](/docs/contribute/dev-workflow/).
- **Open a merge request** — [Contribute → How to open a MR](/docs/contribute/how-to-mr/).
- **OTel spans in your route** — [Operations → Tracing](/docs/operate/tracing-howto/).
- **Trace failures end-to-end** — [Observability → Dashboards](/docs/observe/dashboards/).
- **Service topology in detail** — [Architecture → Overview](/docs/architecture/architecture/).
- **Full bring-up including TLS and secrets** — [Quickstart: Deployer](/docs/get-started/quickstart-deployer/).

## Tips

- **Live-reload logs** — `docker compose logs -f --tail=200 <service>` shows
  stdout/stderr as it flows. Add `--no-log-prefix` to drop the `[service]`
  prefix when grepping.
- **Shell into the running container** — `docker compose exec <service> sh`
  gives you a debug shell in the runtime image, which carries only the
  runtime sources (no tests, no host source mount). To verify a route file
  parses, run Node on the host from the backend directory:
  `node -e "require('./src/host/http/routers/<name>-routes')"`.
- **Reset one service** — `docker compose restart <service>` reuses the
  current image; `docker compose up -d --force-recreate <service>`
  rebuilds the container without rebuilding the image.
- **Skip the rest of the stack** — bring up only the deps you need:
  `docker compose up -d backend` pulls `arango-vector-db`, `redis-cache`,
  `clamav`, `keycloak-config`, `db-migrations` automatically through
  `depends_on:`.
- **Iterate faster** — `docker compose build --no-cache <service>` rebuilds
  a single service from scratch (skip the rest of the stack). Pin the
  cache with `BUILDKIT_CACHE_DIR` (Compose dev only — for Swarm/registry
  cache see the [install guide](/docs/deploy/install-guide/)).
- **Skip the wait** — most one-shots run in 10–30 s. `keycloak-config`
  can take ~2 min the first time it imports the realm.
- **Frontend hot-reload** — `docker compose up -d frontend` rebuilds and
  reloads the SPA. For component-only changes, the browser refresh is
  enough; for build-config changes (vue.config.js, package.json),
  rebuild the image.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `docker compose build <service>` re-downloads every layer | BuildKit cache evicted (after `docker system prune`, low disk) | Run once to warm the cache; subsequent builds are incremental. Pin the cache with `BUILDKIT_CACHE_DIR`. |
| `docker compose up -d <service>` shows `Up` but never reaches `healthy` | Old container still holding the network alias, or stale image | `docker compose down <service> && docker compose up -d <service>`. If still stuck, `docker image rm <image-sha> && docker compose build <service>`. |
| Edit does not appear at the endpoint | Skipped the rebuild — host source is **build-time** copy, not bind-mount | Re-run Steps 6–7 (`docker compose build <service> && docker compose up -d <service>`). |
| `npm test` crashes with `MODULE_NOT_FOUND` (backend/frontend) or `ModuleNotFoundError` (dataprep) | Image built before a `package.json` / `requirements.txt` change landed on the host | Rebuild: `docker compose build <service> && docker compose up -d <service>`, then re-run the test. |
| NGINX returns 502 / 503 | A dependency is not healthy (most often `keycloak-config` or `db-migrations` still running) | `docker compose ps` and wait for the one-shots to reach `exited (0)` and the rest to be `(healthy)`. |
| `curl https://localhost/api/<endpoint>` returns 404 | Route not registered in `main.js` (Path B: require map or `ROUTE_CONFIGS`), or path mismatch, or container was not rebuilt | Verify `src/host/main.js` has both the `routeModules` entry and the `ROUTE_CONFIGS` entry, the path matches, and you ran Steps 6–7. `docker compose logs backend \| grep -E "Mounting\|Skipping"`. |
| Port 80 / 443 already in use on the host | Another web server or leftover container | `sudo lsof -iTCP:80 -sTCP:LISTEN` to find the offender; stop it or remap `NGINX_HTTP_PORT`/`NGINX_HTTPS_PORT` in `.env`. |
| Host edit picked up by the **wrong** service | You edited `components/shared/` (used by multiple images) and only rebuilt one | `grep -R "<file>" components/*/Dockerfile* genie-ai-overlay/*/Dockerfile*` to find dependents, rebuild each. |
| `docker compose exec <service>` returns `Error response from daemon: Container ... is not running` | The service container crashed on boot | `docker compose logs <service>` — most often a missing `.env` secret or a syntax error. |
| Backend test reaches the real ArangoDB and hangs | Ran a database setup script instead of `npm test`, or a test imports a setup script | The default Jest config does not load setup scripts — verify you used `npm test`. For tests against the real DB, see `tests/` (not `__tests__/`). |

## Related

- **Deploy the stack to a Swarm cluster** — [Quickstart: Deployer](/docs/get-started/quickstart-deployer/) (adds TLS, secrets, observability).
- **Pick the right env-var profile for your hardware** — [Deployment → Topologies](/docs/deploy/topologies/) (single-host, Swarm 2-node / 3-node, remote GPU).
- **Understand the request flow you just debugged** — [Architecture → Overview](/docs/architecture/architecture/).