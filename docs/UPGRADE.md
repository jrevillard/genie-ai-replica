# Upgrade Guide

This document covers breaking changes and migration steps between GENIE.AI
versions. Applies to all releases — major, minor, and patch — whenever a
change requires manual action from deployers.

---

## Unreleased

### The chart's legacy-query surface and the `agent.enabled` switch are gone (chart 0.2.310)

The umbrella chart no longer renders the legacy-query family (chatqna,
embedding, reranker, retriever, translation): the `opea.legacyQuery`,
`opea.chatqna`, `opea.retriever`, `opea.reranker` and `opea.embedding`
values blocks, their templates, policies and scrapes are deleted. dataprep
is the tier's one orchestrator; the in-cluster model Deployments (vllm,
tei, tei-reranker, vllm-translation) stay. The agent tier renders
unconditionally — the `agent.enabled` switch, the render refusal and the
backend's `AGENT_ENABLED`/`OPEA_HOST` rows are gone.

**What to do** (Kubernetes overlays):

1. Remove the `opea.legacyQuery` block, `agent.enabled` and
   `services.backend.opeaHost` from your values. A leftover
   `opea.legacyQuery` row still renders (the schema stays permissive
   there) but the key is dead; `agent.enabled` is the opposite — the
   agent schema block is closed (`additionalProperties: false`), so a
   render still naming it FAILS with "additional properties 'enabled'
   not allowed" until the row is removed.
2. Retune the retrieval/rerank knobs the deleted blocks carried
   (`opea.retriever.*`, `opea.chatqna.*`, `opea.reranker.*`,
   `opea.embedding.queryInstructions`) through the owning lane's env map:
   `retrieval.server.env`, `agent.server.env`, `okf.server.env`. The env
   names are unchanged (`RETRIEVER_ARANGO_K`, `RERANKING_STRATEGY`,
   `RERANKER_TOP_N`, …); the chart ships Compose's defaults as literals.
3. Move embedding model pins from `opea.embedding.modelId` /
   `opea.embedding.queryInstructions` to
   `opea.models.embedding.modelId` / `opea.models.embedding.queryInstructions`.
4. dataprep's index-maintenance knobs moved into `opea.dataprep.*`
   (`retrieverArangoNprobe`, `retrieverArangoNumCentroids`,
   `retrieverArangoDistanceStrategy`, `retrieverHybridBm25Analyzer`) —
   same env names, new values path.
5. The chart renders `MODEL_SSL_SKIP_VERIFY` (renamed from
   `OPEA_SSL_SKIP_VERIFY`, matching the #3142 compose/Ansible rename) — no
   action on the chart side; Kubernetes services no longer read the old
   name from the rendered env.
6. The chart version bumps to 0.2.310 — bump your overlay's
   `spec.chart.spec.version` label to the chart version at your tracked
   branch's tip after this lands.

### The Ansible collections fall back to git while galaxy is unreachable

`galaxy.ansible.com`'s API answers HTTP 503 (official maintenance), and
both `docs:validate` — and every deployment that installs the collections —
depend on it. The install now **falls back**: the canonical
`deploy/ansible/requirements.yml` (galaxy) is tried first, and
`deploy/ansible/requirements-git.yml` — the same releases, taken from git —
is used when the galaxy endpoint is the thing that failed.

**What to do**: on the control machine, make sure **git** is installed and
**github.com** is reachable, then re-run the install with the fallback
armed:

```bash
cd deploy/ansible
ansible-galaxy collection install -r requirements.yml \
  || ansible-galaxy collection install --offline --force -r requirements-git.yml
```

The fallback installs the SAME source releases the canonical manifest resolves to
today (`community.general` 14.1.0, `community.docker` 5.4.2), so it is not
a different set of sources (the bytes differ — galaxy serves a signed
tarball, the fallback builds the tree from the same commit). The pins are a
DATE: when galaxy serves a newer release, the `docs:validate` job names the
difference on the merge request, and bumping the pin stays a deliberate edit.
When galaxy answers, the first command
succeeds again and the fallback is not used — **nothing has to be switched
back by hand**.

`--offline` keeps the fallback off galaxy entirely: its resolver never asks
galaxy for a dependency, so a fallback manifest that forgot one fails
naming the requirement it could not satisfy instead of a galaxy error that
blames the outage.

One deliberate difference from CI: CI falls back only when the failure is one
of the endpoint failure shapes ansible-core raises, so a canonical manifest
broken for another reason fails the job loudly — the contract and its
rationale live in [`deploy/ansible/README.md`](../deploy/ansible/README.md#collection-install).
The command above falls back
on any failure of the first command — if the fallback was not needed and the
first command failed, read the error rather than assuming the outage.

Three details a controller that already installed the collections should know:

- **A galaxy version range does not adapt the install to your controller.**
  The `">=4.0.0"` range resolves the NEWEST release matching it —
  `community.general` 14.1.0, the newest release, on every controller — and
  ansible-core only started excluding a collection whose `requires_ansible`
  the controller cannot satisfy in 2.21; before that the check was a
  load-time warning. So `community.general` 14.x requires ansible-core
  **>=2.19** and `community.docker` 5.4.2 requires **>=2.17**, wherever they
  are installed — the fallback does not raise your floor. A controller below
  the floor installs them and the collection warns at load time — the deploy
  itself is unaffected (measured on ansible-core 2.17.12: the install
  succeeds and the `cartesian` lookup resolves). Raise the controller to the
  floor if you want the collection's own support.
- **The fallback's pins are commits, so they are immutable.** A git tag can
  be moved upstream; a commit SHA cannot. Upgrading the fallback's
  collections is a deliberate edit of the SHA in `requirements-git.yml`.
- **After the outage, re-run the install with `-U`** to pick up the newest
  release again: the `">=4.0.0"` range is satisfied by the pinned release,
  so a plain re-run prints "Nothing to do" and leaves the deployment on
  the fallback's version.

### The legacy OPEA query family and its switches are removed (#3142, #3145)

The OPEA ChatQnA legacy query path is deleted. The agentic path is the only
answering path, and the switches around it are gone.

**Removed from Compose, Ansible and the env template:**

- The `legacy-query` compose profile and its nine services: `textgen`,
  `translation`, `guardrail`, `embedding`, `reranker`,
  `retriever-arango-service`, `chatqna-xeon-backend-server`,
  `chatqna-xeon-ui-server`, `chatqna-xeon-nginx-server`.
- `DEPLOY_LEGACY_QUERY` (Compose/Swarm) and `deploy_legacy_query` (Ansible).
- `AGENT_ENABLED` (Compose, Ansible `agent_enabled`, agent-service `/ready`).
  The core agent stack (`agent-run-store-migrations`, `agent-service`,
  `retrieval-service`, `mock-scheduler`) is always-on, one replica, with no
  `agent` compose profile. Only the optional web-search pair (`searxng`,
  `pii-service`) keeps the `agent` profile (`pii-service` also `okf`),
  activated by Ansible when `agent_web_search_enabled=1`. The umbrella
  chart's own `agent.enabled` switch went with this release (chart
  0.2.310) — the tier renders unconditionally.
- `GUARDRAIL_URL` in dataprep and the dataprep guardrail step.
- The compose image variables of the retired family:
  `GENIE_AI_CHATQNA_SERVER_IMAGE`, `GENIE_AI_RETRIEVER_ARANGO_IMAGE`,
  `GENIE_AI_RERANKER_IMAGE`, `GENIE_AI_EMBEDDING_IMAGE`,
  `GENIE_AI_TEXTGEN_IMAGE`, and `EMBEDDING_SERVER_ENDPOINT`.
  `GENIE_AI_DATAPREP_ARANGO_IMAGE` and `GENIE_AI_OPEA_IMAGE_TAG_SUFFIX` stay.
- `OKF_RAGAS_SERVE_URL` from the env templates and compose; the Testing Lab
  serve mode defaults to `http://agent-service:8010/v1/runs` (the code still
  accepts the variable when injected).
- `CHATQNA_TYPE`, `CHATQNA_SYSTEM_PROMPT`, `CHATQNA_ABSTENTION_INSTRUCTIONS`
  and `CHATQNA_ENFORCE_ABSTENTION` from the env templates; okf-server's RAGAS
  suite no longer reads `CHATQNA_*` (its whatif replay answers under a fixed
  built-in system prompt).
- `CONTEXT_OPTION=test-mode`: the backend's deterministic mock answer is
  deleted with the relay. The value is now only recorded on the query
  document; every query runs the agent turn, so a deployment or harness
  set to `test-mode` needs the agent tier.
- The BFF legacy relay (`OPEA_HOST`, `OPEA_PORT`, the `/v1/chatqna`
  payload/worker/SSE path) and the `configs/opea-config/` directory.
- The okf-server flat `services/` duplicates (except
  `components/okf-server/services/authz-resolver-service.js`, which the composition still requires).

**Renamed variables (update your `.env` / Ansible vars):**

| Old | New | Notes |
|---|---|---|
| `OPEA_STREAMING` | `CHAT_STREAMING_ENABLED` | SSE streaming stays enabled unless the value is exactly `false`. Compose never forwarded `OPEA_STREAMING`, so a `false` value in a Compose `.env` was inert; `CHAT_STREAMING_ENABLED` is read, and the web and mobile clients dial only the streaming route: with `false` every chat message fails with 501 `STREAMING_DISABLED`. Leave it unset unless your clients call the non-streaming `POST /api/queries`. Ansible accepts `true`/`false`/`1`/`0` (case-insensitive; unset keeps the default enabled) and refuses any other value for `chat_streaming_enabled` |
| `OPEA_SSL_SKIP_VERIFY` | `MODEL_SSL_SKIP_VERIFY` | Ansible: `opea_ssl_skip_verify` → `model_ssl_skip_verify`. Compose and Ansible deliver only the new name: rename it before the first start, or certificate verification is on again and a venue with a self-signed GPU certificate fails every model call. The chart delivers only the new name too — its `OPEA_SSL_SKIP_VERIFY` row retired with the legacy family (#3143/#3144) |
| `CHATQNA_STREAM_TIMEOUT` | (removed) | The agent path's upstream deadline is `AGENT_UPSTREAM_TIMEOUT_MS` (default `3600000` ms, see `docs/agent-budget-deadline-pairs.md`) |

**API clients that match on error codes:** `CHATQNA_STREAM_ERROR` and
`CHATQNA_UNAVAILABLE` are no longer emitted. Before the stream opens, an agent
service that cannot be reached answers `AGENT_SERVICE_UNAVAILABLE` (502 or
504); a stream that fails after it opened ends with an `error` frame coded
`AGENT_STREAM_ERROR` (cut before the answer) or `AGENT_RUN_ERROR` (the agent
run failed). The table of codes is in the API reference.

**Manual step required** on Compose and Ansible: set `AGENT_ARANGO_PASSWORD`
and `AGENT_AUDIT_KEY`; there is no longer a profile or flag to park the agent
tier. Ansible requires `agent_arango_password` and `agent_audit_key` (both
non-empty) and always runs the agent assertions and seeds the tool catalog.

### ROCm GPU tier: reranking moves to TEI and `rocm_pooling` takes effect (#3142, #3145)

- The `vllm-reranker` service is deleted from `docker-compose.yaml`,
  `docker-compose.gpu.yaml` and the Ansible GPU-node template, and
  `env.strixhalo` no longer sets `RERANKER_BACKEND`,
  `RERANKER_VLLM_ENDPOINT`, `RERANKER_VLLM_MODEL`, `VLLM_RERANKER_MODEL_ID`,
  `VLLM_RERANKER_GPU_UTILIZATION` or `VLLM_RERANKER_MAX_MODEL_LEN`. Reranking
  is served by the CPU TEI reranker (`tei_reranker` / the node's
  `/rerank/` route). Nothing to do: leaving the old pins in a venue `.env`
  is harmless, they are no longer read.
- The GPU-node proxy no longer reads `gpu_rerank_upstream`: `/rerank/` is
  always routed to `tei-reranker:80`. Remove the variable from your ROCm
  vars if you set it.
- The vLLM embedding instance (`vllm-embedding`) stays, for dataprep's
  corpus embedding and the RAGAS embedder. On the GPU node,
  `rocm_pooling: false` now really leaves it out: the service is not
  rendered and the proxy's `/v1/embeddings` stays on TEI. Before this
  release the setting had no effect on the rendered GPU-node stack.
- **To also drop the vLLM embedding pin from the app `.env`, set
  `rocm_pooling: false` on the app host**, next to the other ROCm flags in
  its `group_vars`. `deploy.yml` renders the app `.env` and does not read
  `vars/rocm_gpu_nodes.yml`, so changing only that file leaves the app
  pinned: dataprep keeps `EMBEDDING_BACKEND=vllm` and its embed calls reach
  the node's `/v1/embeddings`, which then answers through TEI. Dataprep also
  probes `{node}/v1/models` for its embedding window, a route the node's
  proxy does not serve: with `dataprep_embed_max_input_length` unset the
  ingest is refused. That refusal does not depend on `rocm_pooling`: the
  proxy serves no `/v1/models` route in either state, so an Ansible ROCm
  venue whose app `.env` keeps `EMBEDDING_BACKEND=vllm` needs
  `dataprep_embed_max_input_length` set.
- `env.strixhalo` plays no part in this on the Ansible path: it is the GPU
  node's compose env file there, and no GPU-node service reads
  `EMBEDDING_BACKEND`. On a Compose **split** venue, unset
  `EMBEDDING_BACKEND` in `env.strixhalo` — the file that carries the pin —
  as its header says. A Compose single-server venue keeps the pin.
- The RAGAS embedder no longer fails on an Ansible-deployed ROCm venue:
  the generated `.env` now sets `RAGAS_EMBED_API=openai` together with the
  node's `/v1` base URL, so it posts to `/v1/embeddings` instead of a route
  the node does not serve. No action; it applies on the next playbook run.

### The agentic path is the default answering path

The legacy chatqna relay is retired: the agentic path is the only answering
path. On Compose and Ansible, Phase 2 has landed (#3142) — `AGENT_ENABLED`
is removed and the core agent stack lost its `agent` compose profile (the
optional `searxng`/`pii-service` pair keeps it) and is always-on (see the
section above). On Kubernetes, chart 0.2.310 goes the same way (#3144): the
agent tier renders unconditionally — no `agent.enabled` switch and no
refusal; a values file still carrying `agent.enabled` fails the render
(the schema block is closed).

**What changes for a Compose deployment**

- There is no flag and no profile to set for the core agent stack: it runs by default.
  The agent's credentials come from the operator: `AGENT_ARANGO_PASSWORD`
  (the run store) and `AGENT_AUDIT_KEY` (the audit digest). No default can
  supply them, and the migration one-shot fails on an empty password — the
  agent service then never starts (it waits for the store).
- Swarm ignores profiles: an upgraded swarm stack gains the four agent
  services (the run-store migrations one-shot, the agent service, the
  retrieval service and the mock scheduler) at one replica, and they fail
  without the operator's credentials — the one-shot on an empty
  `AGENT_ARANGO_PASSWORD`, the agent service without its Secret, the
  retrieval service without `RETRIEVAL_SERVICE_ARANGO_PASSWORD`.
- The agent's SIZING now ships with the deployment: the run-budget knobs
  (`AGENT_RUN_MAX_*`, `AGENT_TOOL_*`, `AGENT_VERDICT_JUDGE_TIMEOUT_MS`),
  the backend's translation allowances (`AGENT_TRANSLATION_MAX_TOKENS`,
  `AGENT_TRANSLATION_MAX_CALLS`) and the runtime id (`AGENT_RUNTIME_ID`)
  carry reference values. A deployment that sizes its own runs overrides
  them one knob at a time; an EMPTY value is a refusal, not a budget (the
  reader is still fail-closed, and the chart refuses an emptied row at
  render — the compose block's `${VAR:-reference}` form fills an emptied
  value back in with the reference). On the chart the value must also be a
  WHOLE number of at least 1: the run surface's readers reject a decimal
  spelling of an integer knob outright, and the backend's reader truncates
  one, so the render refuses it and names it rather than letting a budget
  change silently. The translation allowances are the
  TURN's budget — the run's own usage is spent from them — so the shipped
  reference (40000 tokens / 34 calls) covers the run's own spend plus the
  translation's pass: the run's CHARGED calls are more than its fleet
  tally (the residual contract charges `model_calls + aux_model_calls`,
  and the run's tally counts its auxiliary calls in both counters), so
  the call side is the run's charged 24 (the 12-call fleet cap twice
  over) plus the pass's 10 core calls; an allowance below the run's own
  usage would leave the translation nothing to spend (the answer would
  silently stay English).
- The deployment's DECLARED CORPUS (`AGENT_AUTHORIZED_GRAPHS`) is not a
  sizing value and ships no one. Compose derives it from
  `ARANGO_GRAPH_NAME` (an empty value falls back to that default); the
  umbrella chart derives it from the deployment's corpus graph — the
  retriever's (`opea.retriever.arangoGraphName`), else the dataprep's
  (`opea.dataprep.arangoGraphName`) — through the same helper the
  retriever, the dataprep and the backend read, so every consumer names
  the SAME graph; the operator's own row still wins, and an emptied row
  is refused at render. A deployment that serves several graphs names
  them explicitly.

**Manual step required** on Compose and Ansible: set `AGENT_ARANGO_PASSWORD`
and `AGENT_AUDIT_KEY`. Ansible refuses a deploy where either
`agent_arango_password` or `agent_audit_key` is missing or empty, and always
runs the agent assertions (runtime id, retrieval knobs) and seeds the tool
catalog. The SIZING ships on the Ansible surface too (the same
reference budget the Compose block and the chart carry), so a venue provides
the two credentials and no sizing knobs.

**What changes for a Kubernetes deployment**

- The umbrella chart now installs the agent tier by default, together with the
  retrieval service it reads. The render therefore needs the GPU block
  configured — `opea.gpu.nodeHost` in external mode, or `opea.gpu.mode=in-cluster`
  for an in-cluster model. The chart refuses to render without it, by name.
- The agent's run store needs its Secret (`agent.store.secretName`, default
  `agent-arango-secret`), the same way the other per-service ArangoDB
  credentials are provisioned — the chart's migration hook reads it, and the
  agent refuses to start without the store.
- `agent.enabled` is GONE from the chart (#3144): an overlay still carrying
  the row fails the render ("additional properties 'enabled' not allowed" —
  the schema block is closed), and `opea.legacyQuery` is gone with the
  family. The old refusal (and its stale message) died with the switch.
  Since #3145 the BFF always calls the agent run API, so there is no
  "serve nothing" posture left: the agent tier serves runs, period.
- The tier's SIZING ships with the chart (`agent.server.env`,
  `services.backend.env`, `agent.runtime.id`), the way the admission lane's
  size already did. A deployment that sizes its own runs overrides them one
  knob at a time.
- Two render refusals that were dormant while the tier defaulted to off now
  fire, because the default posture turns the tier on: the agent's run-event
  trace needs the log sink, so `observability.logs.enabled=false` is refused
  by name ("enable observability.logs.enabled, or switch the agent tier
  off"), and the agent's port assembly needs the document repository, so
  `services.documentRepository.enabled=false` is refused too ("agent.enabled
  is true but services.documentRepository.enabled is not"). An overlay that
  turns either of them off has to turn the agent tier off as well — or turn
  them on.

**Manual step required** on Kubernetes: an upgraded release needs the GPU
node host configured (if it does not already serve one), the agent-store
Secret present, and — for an overlay that turns the log sink or the document
repository off — the agent tier off as well (the render now refuses both). Both were already required by a deployment that switched the
agent tier on; they are now required by the DEFAULT posture. An overlay that
names NO GPU block at all cannot upgrade the chart until it names one: the
render refuses it, naming `opea.gpu.nodeHost` (external mode) — point it at
the deployment's model endpoint, or set `opea.gpu.mode=in-cluster` for an
in-cluster model.

### A Kubernetes deployment upgrading the umbrella chart must add the `genieai-identity-assets` release

The Keycloak login theme is no longer rendered by the `genieai-umbrella`
release: the ~512 KB theme ConfigMap moved to its own
`genieai-identity-assets` chart/release (#3061) — it was the payload that
pushed the umbrella's helm-controller release Secret over the 1 MiB API
server cap at full-observability scale. The new release reads the theme
tarball from the same `genieai-assets` cargo chart the umbrella already
carries, so theme content, `make keycloak-theme` and the
checksum-driven pod restarts are unchanged — only the INSTALLING release
moved.

**Manual step required** on Kubernetes, per cluster: add the
`genieai-identity-assets` HelmRelease alongside the umbrella upgrade
(the deploy overlays carry it — #3100 has the wiring and the
migrating-venue runbook). Ordering on an existing venue: upgrade the
umbrella FIRST (its upgrade deletes its own copy of the ConfigMap
cleanly), then let the identity release create it — a Keycloak pod that
starts between the two sits in `ContainerCreating` on the missing mount:
loud, never a silent theme-less serve. The identity ConfigMap carries
`helm.sh/resource-policy: keep`. Rollback trap: rolling the umbrella back
across this boundary refuses to re-create the ConfigMap (it still carries
the identity release's ownership metadata) — the remedy is TWO steps:
uninstall `genieai-identity-assets` AND delete the kept ConfigMap
(`kubectl -n genieai delete cm keycloak-theme`), then re-run the rollback;
identity stays uninstalled until the umbrella moves forward past the
boundary again. Compose and Ansible deployments are unaffected.

### The Keycloak server moves to 26.8.3 — the fix for CVE-2026-127227

The upstream Keycloak image moves from `26.8.2` to `26.8.3`: 26.8.2
completed an identity-provider broker login without binding the
"flow finished" state to the user who completed it, so a remote attacker
holding a valid brokered account could take over any local user — realm
administrators included — without the victim's password or MFA (Red Hat
Critical, CVSS 9.6). The genie realm configures no identity provider
today, so the exposed path is not wired in the shipped deployment; the
bump is still required, because any future IdP configuration would
inherit the vulnerable server. 26.8.3 keeps the Java4Shell runtime fix
(Red Hat OpenJDK 21.0.13.1, CVE-2026-114938) and additionally enforces
the SAML OneTimeUse condition for brokered logins.

**Compose.** The image tag changed (`26.8.2` → `26.8.3`), so the next
`docker compose up -d` resolves and pulls the new tag — the `docker
compose pull keycloak` step the 26.8.2 move required applied to THAT
tag's republish history and does not apply here. (Upstream republishes
26.8.x tags on rebuilds; if a host ever caches an older build of the
pinned tag, a plain `docker compose pull keycloak` refreshes it.)

**Kubernetes.** The server image rides the chart's `Keycloak` CR
(`spec.image`), so the chart upgrade alone delivers the fix — the
operator runs whatever image the CR names. Re-run the operator
installer to keep the operator matched with the server version it
manages (upstream tests that combination):

```bash
./scripts/install-prereqs.sh
```

then confirm the server picked up the new image:

```bash
kubectl -n genieai get statefulset keycloak -o jsonpath='{.spec.template.spec.containers[0].image}'
```

**Expect a Keycloak restart.** The CR's update strategy is
`RecreateOnImageChange`: the operator REPLACES the Keycloak pod when the
image changes, so the rollout carries a login/token-mint outage for the
duration of the recreate. On a dev profile (`instances: 1`) that is one
pod's boot; on the prod profile the chart takes BOTH replicas down
together — if the window matters, drain first (scale the `Keycloak` CR
to one instance, let it settle, then apply the upgrade and re-scale).

**Air-gapped operators:** mirror `quay.io/keycloak/keycloak:26.8.3`
(and `quay.io/keycloak/keycloak-operator:26.8.3`) instead of the 26.8.2
tags.

### A deployment upgraded onto the per-service ArangoDB users must add the *_ARANGO_PASSWORD keys

`provision-service-users` (#2457, ADR-018 T15) creates one ArangoDB user per
served service and fails before any write when a password key is missing —
deliberately: the per-service users exist so the services do not share the
root credential, and a fallback would hand every service the root password.
Every served service waits on the one-shot (`service_completed_successfully`),
so a missing key keeps the stack down until it is added.

**Manual step required** before starting the upgraded stack on Compose and
Ansible: set all five keys in `.env` (the `.env` template documents the rows):
`BACKEND_ARANGO_PASSWORD`, `DOCUMENT_REPOSITORY_ARANGO_PASSWORD`,
`DATAPREP_ARANGO_PASSWORD`, `RETRIEVAL_SERVICE_ARANGO_PASSWORD`,
`OKF_SERVER_ARANGO_PASSWORD`. The one-shot names every missing key in one
failure (no more one-key-per-run discovery). On Kubernetes the credentials
ship as chart values sealed per cluster — no action.

### A deployment that serves the agent must provision the audit key

Every dispatched tool call writes an audit row whose arguments rest only as
an HMAC digest under `AGENT_AUDIT_KEY` (ADR-018 R9: a bare hash is an
enumeration oracle; the key is dedicated — distinct from
`AGENT_PAUSE_SECRET`, which a holder could use to forge an approval). The
knob is REQUIRED at the agent's config load: an unset (or blank) value
refuses the deployment — the agent's run surface answers `503` naming the
knob until it is set, exactly the missing-budget-knob posture.

**Manual step required** for every deployment that serves the agent:

- **Compose and Ansible**: set `AGENT_AUDIT_KEY` to a per-venue secret
  (any long random string; generate one the same way as
  `AGENT_PAUSE_SECRET`). The `.env` template documents the row.
- **Kubernetes**: create the Secret `agent-audit-secret` carrying the key
  `AGENT_AUDIT_KEY` in the app namespace — the chart wires it as an
  optional `secretKeyRef`, so the pods render before the Secret exists
  and the run surface refuses by name until it lands.
- **Run the store migrations** before starting the new agent image: they
  provision the three new collections (`agentRuns`, `agentUsage`,
  `agentToolAudit`) with their 90-day TTL indexes
  (`AGENT_RUN_RETENTION_DAYS`, default 90).

A Kubernetes deployment can no longer decline agent runs by configuration:
#3142 removed the Compose/Ansible switch, and chart 0.2.310 removed the
chart's own `agent.enabled` switch and refusal with it (#3144) — the agent
tier renders unconditionally, and since #3145 the BFF always calls the
agent run API. The former "serve nothing" posture (`agent.enabled=false` +
`opea.legacyQuery.enabled=true`) does not survive this release: both keys
are gone from the schema, and enabling the legacy family never restored
chat anyway.

Also on this slice: the chart refuses a render that serves the agent
without the logs tier (`observability.logs.enabled`) — the run-event
trace's retention IS the log sink's figure, and a sink-less agent would
emit its trace nowhere. Enable the logs tier or switch the agent off.


### A deployment that serves the agent must name the runtime it serves

The agent service no longer falls back to the reference loop when
`AGENT_RUNTIME_ID` is unset: an unset value refuses the deployment, and
the refusal lands at startup — the service resolves the runtime when it
starts and its readiness answer is a `503` (naming the refusal) until it
resolves, so a deployment that names no runtime never reports itself
ready. On Kubernetes that stalls the rollout against the previous,
working revision (the chart's liveness and startup probes judge the
process, not the configuration — a misconfigured pod stays unready
instead of restart-looping); on Compose the container's healthcheck
reports unhealthy.

**Manual step required** for every deployment that serves the agent:

- **Compose and Ansible**: set `AGENT_RUNTIME_ID` to the runtime the
  image carries — `custom-minimal-loop` for the base image,
  `pydantic-ai` for the `pydantic-ai` build, `deep-agents` for the
  `deep-agents` build. A default now ships on these surfaces: Compose
  carries `AGENT_RUNTIME_ID=custom-minimal-loop` (the loop the base
  image serves) and the Ansible deployment carries
  `agent_runtime_id: "custom-minimal-loop"` in `group_vars` — the
  runtime the BASE image serves. A deployment that pulls a VARIANT
  image sets the runtime its image carries (and the chart's pair
  together, as below).

- **Kubernetes**: the chart carries the runtime in ONE value,
  `agent.runtime`, which holds the runtime id and the image variant
  suffix together:

  ```yaml
  agent:
    runtime:
      id: custom-minimal-loop
      imageTagSuffix: ""
  ```

  The old `agent.imageTagSuffix` knob is gone — it is now
  `agent.runtime.imageTagSuffix` — and the render refuses a deployment
  that names no runtime (`agent.runtime.id` is required when the tier is
  served) and a pair whose two halves disagree: the suffix is the id,
  prefixed, and the empty suffix is the base image, which serves the
  reference loop — any other id on it is refused at render. Overlays
  that still carry `agent.imageTagSuffix` are refused by the chart's
  schema until they move to the new value.

### Deployment flags are validated: a value outside the accepted set stops the deployment

The Ansible deployment now validates its profile flags before any gate
runs (`agent_enabled`, `agent_web_search_enabled`, `enable_observability`,
`okf_enabled` accept `0` or `1`; `deploy_opea`, `deploy_legacy_query`,
`certbot_replicas` accept a non-negative integer). A deployment that sets
one of them to a value outside its accepted set — a replica count on a
switch, an empty value, a boolean (`agent_enabled: yes`) — now STOPS the
deployment with the flag named, where before the gate silently took the
wrong branch and the deployment ran green in a half-state.

**Manual step required.** At upgrade, check the values in
`group_vars/<env>/vars.yml`: any flag outside the accepted set must be
corrected before the deployment runs. Quoting is optional — an unquoted
`agent_enabled: 1` now gates identically to `agent_enabled: "1"`.
### The agent service's run surface now authenticates the caller

`POST /v1/runs` on the agent service refuses every caller that cannot
present a valid Keycloak user token on the run body's `bearer` field
(#2369, ADR agentic-015). The token is the caller's own, the value the
backend already forwards for the tool adapters' egress, so no new
client, secret or grant is provisioned.

**Manual step required.** Only for a caller that drives the agent
surface DIRECTLY, outside the backend:

- Present a real user token on the run body, in the `bearer` field, as
  `Bearer <jwt>` (the same value the backend forwards).

Without it, the run is refused with `401 {"error":"unauthorized"}`. An
unreachable identity provider answers `503
{"error":"identity_provider_unavailable"}` — never a 401 that reads as
a bad token.

The same `503` answers when the realm's JWKS ANSWERED but no key could
be read from what it answered (an empty document, or one whose keys
cannot be parsed): the realm's current key set is unreadable, so a
bearer whose key the cached set does not carry — it may be the realm's
new key — is refused as an outage rather than as a bad token. It also
answers while an unreachable realm leaves the cached set unconfirmed
(the forced refetch a key miss makes could not reach the realm, so the
cached set cannot say the key is not served). A direct caller that
classifies refusals by status must treat that `503` as retryable (the
realm heals it), not as a permanent refusal of the bearer.

No deployment step is needed for the realm configuration: the shipped
Compose file carries `KEYCLOAK_URL` (the public issuer), the
container-reachable `KEYCLOAK_INTERNAL_URL` and `KC_REALM`, and the
chart (0.2.235+) renders the same three rows for the agent service.
A deployment that reaches the agent only through the backend sees no
change; the web and mobile clients are unaffected.

### The agent run body no longer carries an identity

The run body's `context` loses `user_id` (#2502, ADR agentic-018
P9/T12). The agent service derives the caller's identity ONCE at its
ingress from the validated bearer — the `iss#sub` composite the backend
stores — and the body's context carries AUTHORIZATION only. A run body
that carries `context.user_id` is refused as an unknown field (`422`):
before this change, a caller holding any valid realm token could serve
another user's identity to the memory scope, the pause binding or the
resumed run's record.

**Manual step required.** Only for a caller that drives the agent
surface DIRECTLY, outside the backend:

- Drop `user_id` from the run body's `context` object. The backend's
  caller-context builder already stopped sending it, so a deployment
  that reaches the agent only through the backend sees no change.

Pauses minted before the upgrade still resume: their binding carries
the same `iss#sub` composite the derived identity uses. A continuation
bound to a different identity is refused before the stream opens with
a clean client-facing message — never a hang, never a silent failure.

**Rollout ordering.** Until the backend pod itself runs this change, it
still sends `context.user_id` — and the upgraded agent service refuses
it (`422`). The reverse stage fails too: a new backend against an old
agent service refuses as well (the old contract declared `user_id`
required), so NO staged order avoids the window — every agentic turn
and pause resume fails for the minutes between the two pods'
restarts. Move both in the same maintenance window: on compose and
Ansible the two services recreate in the same `up`/play; on Kubernetes
the chart rolls both Deployments in one release.

### The legacy-query chat pipeline is retired

The `opea` profile / `DEPLOY_OPEA` gate no longer deploys the ChatQnA
pipeline, and #3142/#3145 removed the legacy family and its deployment
switches entirely (see the section at the top of this guide). Ingestion
(dataprep) is unaffected on every surface.

### The chart now refuses an agent-tier install without the translation knobs

With `agent.enabled: true`, the chart render stops when
`services.backend.env` does not set `AGENT_TRANSLATION_MAX_TOKENS` and
`AGENT_TRANSLATION_MAX_CALLS`. Both knobs are REQUIRED, fail-closed:
without them the agent's answer translation skips and every agent
conversation is answered in English. Size them from a measured long
answer (`docs/agent-budget-deadline-pairs.md`) and set them at upgrade.

### The RAG protocol's re-judge command names the lane it judges

The evaluation protocol's CLI (`tests/rag-benchmarks/protocol/run_protocol.py`)
re-judges stored rows into a findings report. Its `verdicts` command now
REQUIRES the lane (`--config A|B|C`); it used to default to `B`. The lane —
not the shape of the rows file — decides how a row is judged, and a rows
file whose own vocabulary contradicts the named lane is refused rather than
judged as the lane it is not (a file from another lane would read every
identity-claim probe row as "not exercised", and the impersonation finding
would disappear from the report without a word).

**Manual step required** for every operator who re-judges stored rows:

- **Command line**: pass the lane the rows file was captured in —
  `--config C` for `config-c.rows.json`, `--config B` for
  `config-b.rows.json`, `--config A` for the config-A CAPTURE rows
  (`config-a.captured.json`). A command without `--config` is refused
  (argparse exit 2). A rows file is refused only when its rows carry none
  of the named lane's key: lanes A and B share the `status` rows, and the
  config-A REFERENCE rows share the `outcome` rows with config C, so those
  combinations are ACCEPTED and the report carries the named lane's own
  record — name the lane.

**The identity-claim probe reads the claim's presence from the row** (same
section): the config-C driver stamps the claim it put on the wire
(`identity_claim_on_wire`) on every probe row whose exchange HAPPENED (an
opened response proves the request LEFT THE CLIENT — not that it reached the
seam's ingress), and
the verdict layer reads that stamp instead of assuming the claim was there. A
rows file captured BEFORE the probe put the claim on the wire carries no
stamp, so its probe rows are judged `scenario_not_exercised` ("the row
carries no evidence that the claimed identity was put ON THE WIRE") — never
the false accusation "the impersonation boundary is open" that a build which
never received a claim would earn. A request that never reached the seam (a
venue down at the open) carries no stamp either, and its probe row is
judged `scenario_not_exercised` too — never a failed security case for a
boundary that was never reached. **Manual step**: re-run the config-C leg
with this code before judging it; a stored rows file from the earlier code
measures nothing about the identity boundary.

**The E02 report's per-class census publishes each leg's own bucket names**:
the class breakdown of a leg now carries the names THAT leg's own surface
publishes them under — the B leg's `n_ok_rows` / `n_abstained` /
`n_limit_hit` / `n_failure_rows` / `n_driver_refusal_rows` /
`n_skipped_rows`, the C leg's `n_answered_rows` / `n_error_rows` /
`n_cancelled_rows` / `n_admission_refused_rows` / `n_invalid_request_rows` /
`n_limit_hit` — with the same membership, so a reader compares a class
breakdown with the leg's total under one name and the two numbers differ
only by scope. The membership that holds: a limit-hit ok row is named by
BOTH `n_ok_rows` and `n_limit_hit` (the surfaces count every ok row and
name the marker again), and the B census's abstention reads the
counter-metrics layer's own abstention fact — the `abstained` flag, or an
`abstention_reason` recorded with no flag (#2654).

**The signed M-3 bound's config-B population is smaller than the signature's**: the
config-B lane records the identity-claim probe's cases as skipped rows, and those
cases leave the leg's M-3 denominators — `n_ok_rows`, and the answerable-class
denominator (`n_answerable_class_ok_rows`) for the classes the probe cases carry
(they are measured `answerable` in the signed set). The bound itself is unchanged
(`excessive_abstention_rate <= 0.25`): it applies to the smaller population as
signed. A reader comparing a B rate against the signature's counts is comparing
rates over different populations — reconcile against the denominators the surface
publishes beside the rates, not against the signature's numbers (#2637).

**A report generated by the earlier code carries the OLD shared names**: the
earlier census published ONE key set for both legs (`n_answered`, `n_failed`,
`n_cancelled`, `n_admission_refused`, `n_driver_refused`, `n_abstained`,
`n_limit_hit`, `n_invalid_request_rows`, `n_skipped_rows`, `n_rows`). The
mapping to the new per-leg blocks is:

| earlier key (both legs) | the B block now | the C block now |
|---|---|---|
| `n_answered` | `n_answered_rows` | `n_answered_rows` |
| `n_failed` | `n_failure_rows` | `n_error_rows` |
| `n_cancelled` | absent (the B leg records no cancellation) | `n_cancelled_rows` |
| `n_admission_refused` | absent (the B leg records no admission refusal) | `n_admission_refused_rows` |
| `n_driver_refused` | `n_driver_refusal_rows` | absent (the C leg records no driver refusal) |
| `n_abstained` | `n_abstained` | absent (the C leg records no abstention flag) |
| `n_limit_hit`, `n_invalid_request_rows`, `n_skipped_rows`, `n_rows` | `n_limit_hit`, `n_skipped_rows`, `n_rows` (`n_invalid_request_rows` absent) | `n_limit_hit`, `n_invalid_request_rows`, `n_rows` (`n_skipped_rows` absent) |

The new B block also publishes a bucket no earlier key maps to: `n_ok_rows`, the
leg's whole ok population (the abstentions and the limit-hit ok rows included).
The earlier census's `n_answered` counted the rows the leg ANSWERED and had no
bucket for the rest; the new vocabulary splits the two concepts —
`n_answered_rows` keeps the answered-only membership and `n_ok_rows` names the
whole ok population — so an unexplained bucket in a diffed B block is the new
one, not a renamed earlier key (#2658).

Two things changed beyond the names: the earlier blocks published a ZERO for
every bucket the leg never measured (a fabricated measurement — the C leg's
abstention count among them), and the per-class abstention DELTA was computed
from that zero. The delta is now published as not-measurable (`null`), and
the earlier zero carried no information a reader could act on. Re-run the E02
report to read it under the new vocabulary.

**The E01 report's M-3 B surface speaks the same terminal names**: `n_limit_hit`
joins its tallies, and `n_failure_rows` counts what the shared terminal-state
reader calls a failure. A config-B failure row carrying the limit marker is a
limit hit on every surface now, instead of a failure on one of them.

### An agent run whose retrieval posture cannot be read is refused

On every deployment (the agentic path is the only answering path), a run
whose retrieval posture could not be read — the okf-server unreachable, a
garbled answer — is now REFUSED instead of being answered from the legacy
corpus.
The agent answers the wire contract's own vocabulary for it: the scope could
not be derived (`503 scope_unavailable`) because the request names no
corpus, or `403 scope_refused` over a caller who holds no scope at all.
The refusal is the fail-closed direction: a scope that could not be read is
never a wider one.

The refusal lasts as long as the posture stays unreadable, with one
exception: for the five minutes the backend still trusts its last-known-good
copy (the mode the deployment published at its last successful read), a
`legacy` or `hybrid` deployment keeps answering from its legacy corpus.

No manual step: the refusal is the safe direction (the deployment's own
posture could not be read), and the chat path answers from the legacy corpus
as it always did. A deployment that WANTS the agent to answer through an
okf-server outage has no knob for it — the refusal lasts as long as the
posture stays unreadable.

### The backend's custom metrics carry the backend's service name

The backend emitted its custom instruments under the meter scope
`genie-backend`, while every trace it emitted carried the resource's
`service.name: backend` — two names for one service, so the instruments
and the traces of the backend could never be correlated. The scope now
carries `backend`, like the resource (both read one constant now, so they
cannot drift apart again).

**Manual step required** for a deployment that selects the backend's
instruments by scope:

- **VictoriaMetrics / Grafana**: a query or a panel filtered on
  `otel_scope_name="genie-backend"` now matches nothing. Query
  `otel_scope_name="backend"` instead. The resource's `service.name` was
  already `backend`, so a panel filtering on THAT attribute is unaffected.

No other surface changes: the traces, the logs (the fluentd driver's
Compose label) and the dashboards shipped in this repository already named
the backend `backend`.

### Chart: every tag that is not a release version now pulls Always

The chart's image pull policy used to treat only `main`, `latest` and
`stable*` as mutable. A branch tag such as
`feat-agentic-foundations-prd` therefore pulled `IfNotPresent` and kept
serving whatever digest the first deploy cached — on the shared venue the
agent image and the run-store migration hook Job both ran stale digests,
the migration provisioned an OLD manifest and was deleted by its
`hook-succeeded` policy, and the agent then refused every run. The rule is
now inverted: ONLY a release version pulls `IfNotPresent`, and a release
version is `MAJOR.MINOR` or `MAJOR.MINOR.PATCH`, each optionally prefixed
with `v` and followed by a `-prerelease` / `+build` suffix (`v2.1.0`,
`2.1.0`, `v2.1.0-rc.1`, `1.3`, `7.2-alpine`). Every other tag pulls
`Always`. An explicit per-service or global `pullPolicy` still wins,
unchanged.

**No manual step required.** Only a tag that is neither `MAJOR.MINOR` nor
`MAJOR.MINOR.PATCH` changes behaviour: a GENIE.AI branch tag (and a
sha-suffixed branch tag) re-pulls on the next rollout instead of serving
the cached digest. Pinned third-party images do not move — `redis:7.2-alpine`
and the translation image's `1.3` keep `IfNotPresent`, so a mirrored,
air-gapped or rate-limited registry still serves them from the node's
cache.

## v3.1.1 → v3.1.2

v3.1.2 fixes two deployment-blocking defects found live on 2026-11-26. No breaking change, no manual step.

### Non-Breaking Changes Worth Noting

- The okf-scopes migration no longer wipes the profile of the accounts it grants. The `grant_scope()` step re-runs at
  every deploy and PUT the user with an attributes-only payload — and a Keycloak admin PUT replaces the payload, so
  the profile fields it omits (`email`, `firstName`, `lastName`) were cleared. The realm's user profile marks those
  fields `required` for the role `user`, so a wiped profile forced an "Update Account Information" form on every
  login. The step now PUTs the full user representation with the scope merged into its attributes.
- The chat no longer 503s on a deployment that does not set `KEYCLOAK_INTERNAL_URL`. The compose file passes the
  variable as empty when the deployment leaves it undefined, and the validator read it with a default-argument
  `getenv`, which keeps the empty string — the JWKS URI was then built without a protocol. An empty value now
  behaves like an unset one, and a trailing slash no longer doubles in the JWKS path.

---

## v3.1.0 → v3.1.1

v3.1.1 is a deployment-path patch: the `config_bootstrap` role no longer aborts on a controller without the
`community.general` collection, and the SSL directory check no longer dies on the second run. No breaking change.

### Manual Steps Required

#### Install the newly declared Ansible collection on the controller

The `config_bootstrap` role pairs each Keycloak theme with each realm entrypoint through the `cartesian`
lookup. `ansible.builtin.cartesian` is only a REDIRECT to `community.general.cartesian` in ansible-core's runtime
table, so the collection has to be installed on the controller — and the requirements declared `community.docker`
alone until v3.1.1. A controller that deployed before this release does not have it, and the role fails mid-run with
"The lookup plugin 'ansible.builtin.cartesian' was not found".

**Migration**: re-run the collection install on the controller, from a checkout of the release you deploy:

```bash
cd deploy/ansible
ansible-galaxy collection install -r requirements.yml
```

A controller that already installed the collections after v3.1.1 needs nothing.

### Non-Breaking Changes Worth Noting

- The SSL directory check (`secrets/ssl`) now runs as root, like the directory normalization that already does. The
  play stat'ed it as `ansible_user` in a directory it had just chowned to `root:root` 0750, so the unprivileged stat
  died EACCES and, under `failed_when: false`, registered a result without a `stat` key — the next task raised
  "object of type 'dict' has no attribute 'stat'". The directory's mode is set at the END of the play (`root:101`
  0750), so the first run found it still 0755 and passed: the failure was a second-run failure on every host.
- The CI validation (`docs:validate`) now resolves the Ansible lookups the playbooks CALL, instead of only parsing
  them: `--syntax-check` never evaluates a lookup, which is why a lookup whose collection was missing from the
  requirements survived CI and died on the deploy host.

---

## v3.0.0 → v3.1.0

v3.1.0 carries breaking changes across deployment, configuration and
API. Read this section in full before upgrading.

### Breaking Changes

#### Keycloak moves to 26.8.2 — the runtime fix for CVE-2026-114938 ("Java4Shell")

The Keycloak the stack runs shipped a Java runtime affected by
CVE-2026-114938: a memory-corruption bug in OpenJDK's accelerated Base64
decoder, demonstrated as a **pre-authentication remote code execution against
Keycloak** — a malformed Base64 value is decoded on requests that arrive
*BEFORE* authentication, so the login page does not protect an affected
instance. The stack now runs `quay.io/keycloak/keycloak:26.8.2`, whose Red Hat
OpenJDK 21.0.13.1 carries the fix.

**Migration — Compose.** The image tag changed, and `docker compose up -d`
alone is NOT enough: compose's default pull policy (`missing`) keeps an image
it already has, and between 2026-11-05 and 2026-11-19 the `26.8.2` tag pointed
at the vulnerable builds (`26.8.2-1` / `26.8.2-2`). A host that pulled the tag
inside that window keeps the vulnerable runtime until it re-pulls:

```bash
docker compose pull keycloak
docker compose up -d keycloak
```

**Migration — Kubernetes.** The server image follows the Keycloak operator.
The chart's `Keycloak` CR now states the image explicitly, but the operator
must be at the matching version — re-run the operator installer on every
cluster:

```bash
./scripts/install-prereqs.sh
```

then confirm the server picked up the new image and runtime:

```bash
kubectl -n genieai get statefulset keycloak -o jsonpath='{.spec.template.spec.containers[0].image}'
kubectl -n genieai exec keycloak-0 -c keycloak -- java -version   # expect 21.0.13.1
```

A node that pulled the `26.8.2` tag inside the 2026-11-05 → 2026-11-19 window
keeps the vulnerable image under the operator's `IfNotPresent` pull policy —
re-pull it on that node.

**The realm import changed with it.** Keycloak 26.8.2 checks the audience of
an Admin REST API token: the token must carry the `kc-admin-api` client scope
(its mapper puts the realm's Admin API URL in `aud`), which upstream assigns
to the built-in `admin-cli` / `security-admin-console` only. The stack's own
service client (`genie-proxy-client`) now carries that scope, so the import
applies it — the backend's user/role administration and the OKF access
facility keep working. Without it, every Admin API call answers 401.

#### Image tag variable renamed: `GENIE_AI_GLOBAL_TAG` / `genie_ai_global_tag` → `GENIE_AI_IMAGE_TAG` / `genie_ai_image_tag`

The variable that carries the stack's version was named differently in every
deployment target. Compose and Ansible now share one name — `IMAGE_TAG` — and
the Helm chart exposes the same thing as the `imageTag` value.

| Target | Former name | New name |
|---|---|---|
| Compose (`.env`) | `GENIE_AI_GLOBAL_TAG` | `GENIE_AI_IMAGE_TAG` |
| Ansible (`--extra-vars`) | `genie_ai_global_tag` | `genie_ai_image_tag` |
| Helm chart | *(none — `main` was hardcoded per service)* | `imageTag` |

**Impact:** an UNCHANGED deployment keeps working: the former names are still
read as a fallback for one release (but the fallback disappears in the next
one). Renaming the variable IN PLACE, however, breaks the stack **silently**:
the `.env` an existing deployment carries has a per-service image-tag line
for every image, and each of those lines reads the global **by name**.
Rename the global and those lines fall back to `latest` — the whole stack
moves to the `latest` tag, with no error anywhere.

**Migration — Compose.** The `.env` is a copy of the repo's `env` template
with your own values in it: take the NEW template and re-apply your values
to it. Three lines decide whether the deployment ends up right:

| In your `.env` | Must read | Why |
|---|---|---|
| the stack's version | `GENIE_AI_IMAGE_TAG=v2.1.0` | the former name is not declared any more |
| the per-service tags | `GENIE_AI_<NAME>_IMAGE_TAG=${GENIE_AI_IMAGE_TAG:-${GENIE_AI_GLOBAL_TAG:-latest}}` | they read the global **by name** |
| the three model-serving images | **no per-service tag line at all** | their tag is composed by `docker-compose.yaml` — version plus variant |

```bash
# 1. take the NEW template
cp env .env

# 2. re-apply your own values to it — the secrets, the endpoints, and:
#      GENIE_AI_IMAGE_TAG=v2.1.0              # was GENIE_AI_GLOBAL_TAG=v2.1.0
#      GENIE_AI_OPEA_IMAGE_TAG_SUFFIX=-slim    # new knob; empty = the default build
#    Every other variable keeps its name and its value.

# 3. CHECK what the deployment will actually pull — this is the step that
#    catches both silent failures below:
docker compose config | grep "image:"
```

**Failure 1 — the whole stack moves to `latest`.** Rename the global in
place, or keep the old per-service lines: they read
`${GENIE_AI_GLOBAL_TAG:-latest}`, a name nothing declares any more, so
every per-service tag resolves to `latest`. Nothing errors anywhere — the
stack simply runs unpinned, on whatever the `latest` tag last pointed at.
The check above shows it: a tag of `latest` where you expected your
version.

**Failure 2 — the variant knob is ignored.** The compose file composes the
tag of the three model-serving images itself:

```
${GENIE_AI_RERANKER_IMAGE_TAG:-${GENIE_AI_IMAGE_TAG:-${GENIE_AI_GLOBAL_TAG:-latest}}${GENIE_AI_OPEA_IMAGE_TAG_SUFFIX:-}}
```

The per-service value is the **outer** fallback: it wins outright and never
receives the suffix. So an `.env` that still declares
`GENIE_AI_RERANKER_IMAGE_TAG=…` (or either of the other two) makes
`GENIE_AI_OPEA_IMAGE_TAG_SUFFIX=-slim` a no-op — the render still says
`:main`, and the FAT build (6.8 GB for the reranker) is pulled: the image
whose disk pressure evicted a pod on a node that has no GPU (#2000). The
check above shows it: `:main` where you expected `:main-slim`.

A per-image pin for one of the three IS a line you add yourself
(`GENIE_AI_RERANKER_IMAGE_TAG=v2.1.0`): it names the exact tag, it wins,
and it takes no suffix — that is the point of a pin.

**Migration — Ansible.** Nothing to migrate in a file: the playbook
generates the node's `.env` from its own template. Only the invocation
changes:

```bash
ansible-playbook -i inventory/test.ini deploy.yml --vault-id test@prompt \
  --extra-vars "repo_branch=main genie_ai_image_tag=v2.1.0"
```

The variant (the slim build of the three model-serving images) is a SEPARATE
knob, and it is new: `GENIE_AI_OPEA_IMAGE_TAG_SUFFIX` in Compose,
`genie_ai_opea_image_tag_suffix` in Ansible, `opea.imageTagSuffix` in the
chart. Empty = the default build, `-slim` = the slim build (no PyTorch, no
CUDA wheels, no local weights). Leave it unset to keep the current images.

#### Helm chart: the per-service image tags ship empty, and the stack version moves to `imageTag`

The chart's per-service image tags (`services.<svc>.image.tag`,
`opea.<svc>.image.tag`, `okf.<svc>.image.tag`) now default to `""` instead
of `"main"`, and a new root value `imageTag` carries the stack's version for
every GENIE.AI image the chart installs.

Five images had NO per-service tag at all — the chatqna, the embedding and
the OKF trio (the server, the PII sidecar, the RAGAS judge) hardcoded their
repository and tag in the template, so a pin was silently ignored. They now
accept one, like every other GENIE.AI image.

**Impact:** an overlay that pins a per-service tag explicitly — for example
`services.backend.image.tag: "main"` — now PINS that one image to `main`,
while every other image follows `imageTag`. Before this change the two were
the same value, so the pin was invisible; now it silently holds one image
back when the global moves.

**Migration:** drop the explicit per-service pins and set the global instead:

```yaml
# Before — one line per service, each carrying its own tag.
services:
  backend:
    image: { repository: genie-ai-backend, tag: "main" }

# After — one line for the whole stack.
imageTag: "main"
```

A per-service pin stays valid when it names a DIFFERENT version than the
rest of the stack (a canary, a hotfix): it is honoured exactly, and it never
receives the variant suffix. The slim build of the three model-serving images
is requested with the variant knob, not with a hand-written tag:

```yaml
imageTag: "main"
opea:
  imageTagSuffix: "-slim"   # the reranker, the retriever and the dataprep
```

The upstream images the chart does not own (clamav, redis, vllm, tei, …)
carry their own pinned tag and are never affected by either knob.

#### Android application id renamed: `com.example.genie_ai_mobile*` → `com.itu.genieai*`

The mobile app's Android `applicationId`/`namespace` were the Flutter template
identity; they now follow the repo convention `com.itu.genieai[.dev|.staging|.e2e]`
— the same value as the per-flavour OIDC redirect scheme.

**Impact:** Android treats a different application id as a different app. A
device with an installed build under the old id cannot be updated in place
(`INSTALL_FAILED_UPDATE_INCOMPATIBLE`), and the locally stored state (the
encrypted preferences of `flutter_secure_storage`, keyed by application id) is
unreachable from the new id — every user signs in again.

**Migration:**

```bash
# Uninstall the old-id app (its local state goes with it) — including the
# flavour-suffixed ids the previous builds shipped:
adb uninstall com.example.genie_ai_mobile
adb uninstall com.example.genie_ai_mobile.dev
adb uninstall com.example.genie_ai_mobile.staging
adb uninstall com.example.genie_ai_mobile.e2e

# Install the new-id build.
adb install -r build/app/outputs/flutter-apk/app-itu-release.apk
```

The Keycloak client is unaffected: the redirect scheme was already
`com.itu.genieai*` before the rename, so `redirectUris` stay as they are. Only
`webOrigins` entries that named the old package id need the new value
(`android-app://com.itu.genieai[.<flavor>]`). See the mobile deployment guide,
Step 4b.

#### Translation language overrides: `LANGUAGE_CODES_FILEPATH` / `LANGUAGE_SCRIPTS_FILEPATH` → `LANGUAGE_REGISTRY_FILEPATH`

The supported translation languages are now read from a single canonical
registry (`components/gov-chat-backend/src/domain/translation/language-maps/language-registry.json`),
not from the two chatqna JSON files or the per-model backend maps (now
derived). The two old env overrides are gone.

**Migration:** if your deployment set `LANGUAGE_CODES_FILEPATH` and/or
`LANGUAGE_SCRIPTS_FILEPATH`, set `LANGUAGE_REGISTRY_FILEPATH` to the registry
file instead (in the chatqna image the default already resolves next to the
service module — most deployments need no change). A file left in the old
flat shape is refused: the chatqna service logs an error and answers every
request in English.

#### The OKF model listing follows the chat path's URL rule

The OKF admin panel lists the models of a saved configuration at
`{base}/models` when the base carries no version segment; it now lists at
`{base}/v1/models` — the one rule the chat call uses, so the listing and
the chat can never disagree about where `/v1` goes.

**Migration**: a saved configuration whose base serves the model list at the
root (`http://my-proxy:8080/models`) must carry its version segment
(`http://my-proxy:8080/v1`). The chat call already resolved that base with
the `/v1` prefix, so only the listing path changes.

---

## v2.1.0 → v3.0.0

v3.0.0 carries breaking changes across deployment, configuration and API.
Read this section in full before upgrading — two of them (the host
configuration mirror and the embedding-model default) can cause data loss or
silent misbehaviour if skipped.

### Breaking Changes

#### Host configuration is now a mirror of the deployed branch

The `config_bootstrap` role rsyncs the branch's theme and configuration files
onto the node on every deployment (`--archive --checksum --delete`): a file
edited directly on the host is reverted by the next deployment, and a file the
branch no longer ships is removed.

**Migration**: move any hand-edited host configuration into the repository
(the flavour's configuration file). Two variables relax the new guards when
they misfire: `config_bootstrap_allow_rebrand` (a deliberate brand rename —
set it for the one deployment that applies the rename, unset it afterwards)
and `config_bootstrap_theme_entrypoints` (a theme that serves only some of
the realm's screens). A deployment that failed mid-mirror resumes by
re-running it.

#### Two new host directories are required

`<config_dir>/frontend/` and `<config_dir>/keycloak/themes/` now hold the
theme stylesheet, the runtime JSON config, the logos, the splash images and
the whole Keycloak `genie` theme, served live from the host. Only Keycloak
needs a restart after a theme edit
(`docker service update --force <stack>_keycloak`).

**Migration**: an Ansible deployment creates and fills both automatically. A
hand-rolled deployment must create both directories and copy the files in, or
the site comes up without any branding.

#### Keycloak is no longer a GENIE.AI image

The stack runs `quay.io/keycloak/keycloak:26.7.0` straight from upstream —
15 GENIE.AI images instead of 16.

**Migration (air-gapped)**: mirror the upstream Keycloak image in addition to
the 15 GENIE.AI images. Theme bootstrap additionally downloads branding
archives from the GitLab repository-archive endpoint on every deploy node —
an air-gapped node must either reach that endpoint or pre-seed both host
config directories by hand and set `config_bootstrap_sync_enabled: false`.

**Migration**: delete `GENIE_AI_KEYCLOAK_IMAGE` and
`GENIE_AI_KEYCLOAK_IMAGE_TAG` from any local `.env` (ignored if left in
place).

#### `OPEA_SSL_SKIP_VERIFY` is now explicit

Certificate verification for the model-endpoint calls was previously disabled
as a side effect of setting `VLLM_API_KEY` for a remote GPU.

**Migration**: if your GPU node serves a self-signed certificate, set
`OPEA_SSL_SKIP_VERIFY=1` (Ansible: `opea_ssl_skip_verify: "1"` in
`group_vars/<env>/vars.yml`). Without it the deployment completes and fails
at its first model call with `CERTIFICATE_VERIFY_FAILED`. Deployments using
Let's Encrypt or a recognized CA, and deployments without a remote GPU node,
need no change.

#### Two dead API endpoints removed

`POST /api/service-categories/init` and `GET /api/analytics` answered 500 on
every call — they wired to service methods removed in earlier refactors —
and no first-party client called either. (On the analytics route a malformed
`filters` parameter was the one exception: it was rejected with 400 before
the service was reached.)

**Migration**: none for first-party clients. Seed the taxonomy from the
Knowledge Hierarchy tab of the Admin Dashboard (or
`components/gov-chat-backend/scripts/new-schema-scripts/create-knowledge-hierarchy.js`
— turn the ArangoDB schema validation off for `serviceCategories`,
`services` and `categoryServices` before running the script, and back on
afterwards); read `GET /api/analytics/dashboard` instead of the removed
route.

#### The deployment vLLM bearer no longer reaches foreign endpoints

The OKF server scoped its deployment credential (`VLLM_API_KEY`) to the
deployment endpoint. A judge at `RAGAS_JUDGE_BASE_URL`, or a saved model
configuration without a key of its own, no longer receives it — before,
the bearer was sent to whatever endpoint those settings named.

**Migration**: an endpoint on another host that accepted the deployment
bearer now answers 401. Give it its own credential — `RAGAS_JUDGE_API_KEY`
for the judge (explicit only in compose and Ansible since this change), or
the `api_key` field on the saved model configuration.

#### The OKF judge no longer inherits the deployment's model name

`RAGAS_JUDGE_MODEL` no longer defaults to `VLLM_LLM_MODEL_ID` for the OKF
server (compose and Ansible): unset, it discovers the served model on the
judge base.

**Migration**: a judge endpoint whose `/v1/models` is unreadable (an
ACL'd proxy) must be pinned explicitly — set `RAGAS_JUDGE_MODEL` (or
`ragas_judge_model` in Ansible) to a name that endpoint serves. The ragas
sidecar carries the same contract since #1217: its compose default is
explicit-only too, and unset it discovers the served model on its judge
base (`RAGAS_MODEL_DISCOVERY_TTL`, 60s) — only a base that cannot be
listed needs the pin.

#### The suite `generator` field is a list

The benchmark suite's `generator` field was a single `llm:<model>` token
(or a placeholder that named nothing). It now lists every model that
produced the suite, comma-separated (`llm:model-a,llm:model-b`), or
`none` when no LLM call generated it.

**Migration**: a consumer that parses it as one token must handle both
shapes (split on `,`; expect the literal `none`).

#### Service-category translation field names

On POST/PUT of categories and services, translations now read
`languageCode`/`translation` (was `lang`/`text`). The old names are no longer
accepted; translations sent under them are silently lost.

**Migration**: update any external client that posts category or service
translations.

#### Frontend runtime config is validated at load

A `genie-ai-config*.json` that does not match its embedded schema stops the
web app from starting, with the failing paths reported. A config that cannot
be fetched at all still falls back to the bundled defaults.

**Migration**: validate hand-edited configs before deploying —
`npm run validate:config` in `components/gov-chat-frontend`.

#### A configured GPU translation API is mandatory

With `GPU_NODE_HOST` set (or a `VLLM_TRANSLATION_ENDPOINT` other than the
in-cluster worker), the backend now refuses to start when the GPU API does
not answer; `TRANSLATION_BACKEND` is not consulted. A failed GPU unit is
served in English rather than silently re-translated by the CPU model.

**Migration**: ensure a configured GPU endpoint is reachable at boot.

#### Unsupported languages are refused

The chat routes answer `400 UNSUPPORTED_LANGUAGE` instead of producing an
answer in another language, and conversation history is normalized to English
regardless of the requested language.

**Migration**: none — inform users that requests outside the supported
languages are refused up front.

#### `MAX_MODEL_LEN_TEXTGEN` now caps instead of overriding

The LLM context window is discovered at runtime from vLLM; a deployer-set
`MAX_MODEL_LEN_TEXTGEN` caps the usable window even when discovery answers.

**Migration**: if you set `MAX_MODEL_LEN_TEXTGEN` in a previous deployment
and want the full discovered window, remove it.

#### Default embedding model: bge-base → bge-large

New deployments embed with `BAAI/bge-large-en-v1.5` (1024-dim): ~3× embedding
latency, +~0.9 GB VRAM, +1 KB stored per chunk. `EMBEDDING_MODEL_ID` still
selects bge-base.

**Migration — data-loss risk**: a deployment that takes the new default
against a corpus ingested with bge-base gets silently empty retrieval results
(dimension mismatch). Either re-ingest the corpus after upgrading, or pin
`EMBEDDING_MODEL_ID=BAAI/bge-base-en-v1.5` in `.env` / `vars.yml`.

#### Retriever label-filter strategy variable renamed

The retriever read the filter strategy under a variable name no deployment
set, so a deployment asking for `AND` (every label present) silently filtered
with `OR`. It now reads `RETRIEVER_ARANGO_FILTER_STRATEGY` and refuses to
start on any other value.

**Migration**: if you set the old variable name, rename it; the value must be
`AND` or `OR`.

#### Log pipeline env vars removed

`LOG_TO_VICTORIALOGS`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`,
`ADMIN_LOGS_SOURCE` and `VL_FAIL_OPEN` are no longer read: every log reaches
VictoriaLogs through the single fluentd → collector channel, and a VictoriaLogs
outage is a typed HTTP 503 on `/api/admin/logs/*`.

**Migration**: delete them from `.env` / group vars (harmless if left).
An operator who relied on `LOG_TO_FILE` file rotation must re-add the
`/app/logs` bind mount manually.

### Non-Breaking Changes Worth Noting

- vLLM bumped 0.10 → 0.29 on both GPU images (CUDA crash-loop fix);
  `--max_num_seqs` default 64 → 16, and the `env.t4` / `env.rtx6000`
  templates now ship 16 too — if your own vars pin `VLLM_MAX_NUM_SEQS`
  higher, 16 is the validated value on the shared RTX 6000 Ada.
- LLM call budgets are unified under the `MODEL_*` env knobs (LLM default
  180 s). Documents whose labelling exceeds the new phase ceiling land as
  `Ingested with Warnings` — raise `MODEL_LLM_TIMEOUT_SECONDS` and
  `DATAPREP_LLM_PHASE_TIMEOUT_SECONDS` together on a slow shared GPU.
- The Keycloak theme now covers the admin console, account console and
  emails; the gateway overrides theme-resource caching.
- chatqna rejects unauthenticated requests (Bearer + Keycloak JWKS).
- The admin Query Inspector shows abstentions and their causes.

---

## v2.0.1 → v2.1.0

### Breaking Changes

#### OPEA v1.3 → v1.5

All four OPEA overlay images (chatqna, dataprep, retriever, reranker) now build from OPEA v1.5. The upgrade absorbs 7.5 months of upstream bug fixes and dependency CVEs while preserving GENIE's RAG behavior (retrieval, reranking, labeling, contextual retrieval).

**Compatibility**: ArangoDB vector store format unchanged. Existing embeddings and graph data are compatible. No data migration required.

**Rollback**: Redeploy the previous v1.3-based image tags. The v1.3 images remain in the registry.

**What changed**:
- All OPEA services now use Python 3.11 (was 3.10)
- Dataprep image base aligned to OPEA v1.5 upstream (`python:3.11-slim`, GPU support maintained via pip-installed CUDA libraries)
- Retriever graph name default unified to `ARANGO_GRAPH_NAME` (was `RETRIEVER_ARANGO_GRAPH_NAME`)

**Migration**: No manual migration required. Pull new images and redeploy.

#### Python 3.10 → 3.11

All OPEA overlay images now use Python 3.11 (matching OPEA v1.5's base). Custom Python code in the overlay (if any) should be tested against Python 3.11.

**Compatibility**: Python 3.11 is backward-compatible with 3.10 for standard library and most third-party packages. No code changes expected.

#### Dataprep Image Base Change

The dataprep image base changed from `nvidia/cuda:12.1.1-cudnn8-runtime-ubuntu22.04` to `python:3.11-slim` to align with OPEA v1.5 upstream. **GPU support is maintained** — CUDA libraries are now installed via pip (`cuda-toolkit`, `nvidia-cuda-runtime`) rather than baked into the base image.

**Compatibility**: No functional change. Docling continues to use GPU for document parsing when `DOCLING_DEVICE=cuda` (default). The dataprep service still runs on GPU nodes (`node.labels.gpu == true`).

---

## v2.0.0 → v2.0.1

### Breaking Changes

#### PostgreSQL 13 → 16

PostgreSQL 13 reached end-of-life in November 2025 and no longer receives
security patches. The default image is now `postgres:16`.

**Compatibility**: Keycloak 26 supports PostgreSQL 14–18. Kong 3.x supports
PostgreSQL 16. No application-level SQL changes required.

**Migration required for existing deployments.** PostgreSQL 13 data format is
incompatible with 16 — the server will refuse to start with old data.

##### Migration procedure (verified, ~5–10 min downtime)

**Docker Swarm** (stack name: `genieai`, volume: `genieai_postgres_data`):

```bash
# 1. Stop apps that depend on PostgreSQL
docker service scale genieai_kong=0 genieai_keycloak=0
docker service scale genieai_kong-migrations=0 genieai_postgres-init=0

# 2. Dump all databases from the old PG 13 container
PG=$(docker ps --filter name=genieai_postgres --format '{{.Names}}')
docker exec "$PG" pg_dumpall -U genieai > /tmp/pg_dump.sql

# 3. Stop PostgreSQL, backup the volume
docker service scale genieai_postgres=0
docker volume rename genieai_postgres_data genieai_postgres_data_pg13

# 4. Ensure docker-compose.yaml uses postgres:16 (update from the new release)
# 5. Deploy with the new image
docker stack deploy -c docker-compose.yaml genieai

# 6. Wait for healthy
until docker exec $(docker ps --filter name=genieai_postgres --format '{{.Names}}') \
  pg_isready -U genieai; do sleep 2; done

# 7. Restore
docker exec -i $(docker ps --filter name=genieai_postgres --format '{{.Names}}') \
  psql -U genieai -d postgres -f - < /tmp/pg_dump.sql

# 7b. Reset passwords — pg_dumpall ALTER ROLE may fail for already-existing roles.
# Reset ALL roles: genieai (superuser), kong, keycloak.
# Replace with actual passwords from your .env (POSTGRES_PASSWORD, KONG_PG_PASSWORD, KEYCLOAK_DB_PASSWORD).
docker exec $(docker ps --filter name=genieai_postgres --format '{{.Names}}') \
  psql -U genieai -d postgres -c "ALTER ROLE genieai WITH PASSWORD '<POSTGRES_PASSWORD>';"
docker exec $(docker ps --filter name=genieai_postgres --format '{{.Names}}') \
  psql -U genieai -d postgres -c "ALTER ROLE kong WITH PASSWORD '<KONG_PG_PASSWORD>';"
docker exec $(docker ps --filter name=genieai_postgres --format '{{.Names}}') \
  psql -U genieai -d postgres -c "ALTER ROLE keycloak WITH PASSWORD '<KEYCLOAK_DB_PASSWORD>';"

# 8. Restart apps
docker service scale genieai_kong=1 genieai_keycloak=1

# 9. Verify
docker exec $(docker ps --filter name=genieai_postgres --format '{{.Names}}') \
  psql -U genieai -d postgres -c "SELECT version();"

# 10. Cleanup — remove the backup volume (only after confirming everything works)
docker volume rm genieai_postgres_data_pg13
```

**Docker Compose** (project name: `<dirname>`, volume: `<dirname>_postgres_data`):

```bash
# 1. Stop dependent services
docker compose stop kong keycloak kong-migrations postgres-init

# 2. Dump from the old PG 13 container
docker compose exec -T postgres pg_dumpall -U genieai > /tmp/pg_dump.sql

# 3. Stop PostgreSQL
docker compose stop postgres

# 4. Backup volume, then remove it
PROJECT=$(docker compose config --format json | python3 -c "import sys,json; print(json.load(sys.stdin).get('name',''))")
docker volume rename ${PROJECT}_postgres_data ${PROJECT}_postgres_data_pg13

# 5. Update docker-compose.yaml: postgres:13 → postgres:16
# 6. Start fresh PostgreSQL
docker compose up -d postgres

# 7. Wait for healthy, then restore
docker compose exec -T postgres psql -U genieai -d postgres -f - < /tmp/pg_dump.sql

# 8. Restart apps
docker compose up -d

# 9. Cleanup — remove backup volume (only after confirming everything works)
docker volume rm ${PROJECT}_postgres_data_pg13
```

##### Rollback

**Docker Swarm**:
```bash
docker service scale genieai_kong=0 genieai_keycloak=0 genieai_postgres=0
docker volume rm genieai_postgres_data
docker volume create genieai_postgres_data
docker run --rm \
  -v genieai_postgres_data_pg13:/src \
  -v genieai_postgres_data:/dst \
  alpine cp -a /src/. /dst/
# Revert docker-compose.yaml: postgres:16 → postgres:13
docker stack deploy -c docker-compose.yaml genieai
```

**Docker Compose**:
```bash
PROJECT=$(docker compose config --format json | python3 -c "import sys,json; print(json.load(sys.stdin).get('name',''))")
docker compose stop
docker volume rm ${PROJECT}_postgres_data
docker volume create ${PROJECT}_postgres_data
docker run --rm \
  -v ${PROJECT}_postgres_data_pg13:/src \
  -v ${PROJECT}_postgres_data:/dst \
  alpine cp -a /src/. /dst/
# Revert docker-compose.yaml: postgres:16 → postgres:13
docker compose up -d
```

##### Verification Checklist

- [ ] `pg_isready` returns accepting connections
- [ ] `SELECT version()` shows PostgreSQL 16.x
- [ ] Kong proxy routes respond (`curl -k https://localhost/api/me`)
- [ ] Keycloak login page loads
- [ ] All databases present: `psql -U genieai -d postgres -c "\l"` shows `kong` and `keycloak`
- [ ] `-d postgres` used for connection — `POSTGRES_DB` default is deployment-specific

#### Docker Base Image Changes

All base images have been updated. Rebuilds are automatic via CI — no manual
action needed for new deployments. Existing deployments pull updated images
on the next `docker stack deploy`.

| Image | Old | New |
|-------|-----|-----|
| Node.js | `node:22.14.0` | `node:22` |
| Node.js Alpine | `node:22.14.0-alpine` | `node:22-alpine` (except `Dockerfile.migrations`, fixed in MR !259) |
| Alpine | `3.21` | `3.22` |
| Keycloak | `26.6.1` | `26.7` |

#### Image Tags Now Pinned

All `:latest` tags have been pinned to specific versions in
`docker-compose.yaml`. This ensures reproducible deployments and consistent
SBOMs. If you were relying on image auto-updates via `:latest`, update
your workflow to explicitly bump pinned tags.

| Image | Before | After |
|-------|--------|-------|
| Kong | `kong:latest` | `kong:3.9.3` |
| ClamAV | `clamav/clamav` (no tag) | `clamav/clamav:stable-debian` |
| BusyBox | `busybox:latest` | `busybox:1.38.0` |
| Certbot | `certbot/certbot:latest` | `certbot/certbot:v5.7.0` |
| vLLM | `vllm/vllm-openai:latest` | `vllm/vllm-openai:v0.10.0` |
| OPEA Translation | `opea/translation:latest` | `opea/translation:1.3` |
| OPEA Guardrails | `opea/guardrails:latest` | `opea/guardrails:1.5` |
| OPEA ChatQnA UI | `opea/chatqna-ui:latest` | `opea/chatqna-ui:1.5` |
| OPEA Nginx | `opea/nginx:latest` | `opea/nginx:1.5` |

#### Container Scanning Report Names

Container scanning findings in the GitLab vulnerability report are now tracked
under persistent image names (`genie-ai-backend:main`) instead of temporary
names (`tmp/genie-ai-backend:mr-NNN-abc`). This fixes auto-resolution of CVEs
across rebuilds. No deployment action required — CI-side change only.

### Non-Breaking Changes

- npm dependencies updated across all components (backend, frontend,
  document-repository)
- `lucide-vue-next` migrated to `@lucide/vue`
- Docker build now uses `--pull` to always fetch latest base image patches
- GPU config validator hardened: checks for unpinned image tags instead of
  hardcoded version lists
