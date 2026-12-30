---
title: "Kubernetes Deployment"
description: "Helm chart deployment of GENIE.AI on Kubernetes: cluster prerequisites, install paths, required Secrets, GPU modes, and validation."
weight: 7
section: "deploy"
aliases:
  - /docs/deployment/kubernetes/
mode: how-to
persona: deployer
owner: "docs-stewards"
last_reviewed: 2026-11-17
---

This guide covers GENIE.AI on Kubernetes via the `genieai-umbrella` Helm chart.
For single-host container deployments, see
[Docker Compose Setup](/docs/deploy/docker-compose-setup/); for multi-node
container orchestration, see [Docker Swarm Setup](/docs/deploy/docker-swarm-setup/).

## Overview

One chart, one release: `charts/genieai-umbrella` renders the full stack
(namespace, data tier, application tier, edge) from a single values file.
Environments diverge through overlays — a small per-env values file that
overrides `clusterProfile`, `ingress`, image tags, and Secret references.

GitOps is the supported distribution model. A companion `genie-ai-deploy`
repo holds the Flux `Kustomization` + `HelmRelease` for each environment.
Flux reconciles from the deploy repo at a fixed interval; the chart itself
lives under `charts/` in the application repo and is referenced by path.

Two consequences of that wiring are worth knowing before an upgrade:

- The `HelmRelease`'s `spec.chart.spec.version` is **ignored** for a
  Git-path source — helm-controller reconciles on the SOURCE artifact, so
  the chart version that installs is the one in the branch the
  `GitRepository` points at. The overlay's `version:` field is a label
  that keeps the overlay and the chart in agreement; changing it does not
  select a chart.
- A chart branch is usually tracked by **branch tip, not a commit pin**,
  so a push to that branch reaches the cluster on the next reconcile
  interval — with no CI gate in between. On a development cluster that is
  the wanted behaviour; on production, gate at the merge step.

## What differs from Docker Compose

The chart deploys the **same applications with the same configuration** — a
CI gate compares every environment variable both surfaces give an
application and fails the build when they drift. What differs is the
machinery around them. This table is the whole delta; each row links to the
page that carries the detail.

| Domain | Docker Compose / Swarm | Kubernetes |
|---|---|---|
| Edge | nginx in front of Kong | [Envoy Gateway](/docs/reference/routes/) (`Gateway` + `HTTPRoute`); Kong is not deployed |
| Rate limiting | Kong enforces 1000/min on the API service | no rate-limit rule on the chart's routes — a client never sees a 429 |
| Dotfile paths | nginx rejects them | no equivalent: the SPA catch-all answers them, the backend never sees them |
| Secrets | one `.env` file | operator-provided Secrets in the namespace; the chart creates no credential Secret (only the realm definition) and works with any backend (SealedSecrets, External Secrets) |
| Keycloak | a GENIE.AI image | the official operator's CR; the realm converges through a Helm hook Job — see [Required Secrets](#required-secrets) |
| Databases | `postgres` and `arangodb` containers | CloudNativePG `Cluster` and a kube-arangodb `ArangoDeployment`; switching the ArangoDB mode is an uninstall + install |
| Database name | `genie-ai` | `_system` — an existing database is migrated, not repointed |
| Observability | containers behind a profile | vmoperator CRs plus the OpenTelemetry operator's collector; the log tier is **on** by default ([details](/docs/observe/configuration/)) |
| AI tier | vLLM/TEI containers; a remote GPU through `GPU_NODE_HOST` | `opea.gpu.mode`: `external` (a GPU node) or `in-cluster` (the chart renders the model Deployments — needs the NVIDIA device plugin and `gpu=true` nodes) ([GPU modes](/docs/deploy/gpu/)) |
| OKF tier | `OKF_ENABLED=0` | `okf.enabled: false` — the same dark default ([OKF variables](/docs/configure/okf-variables/)) |
| Health probes | compose healthchecks | per-service probes: `/api/health` on the backend, `/health` on the document repository and okf-server, a TCP dial on dataprep ([probes](/docs/operate/health-checks/)) |
| Update | `docker compose pull && up -d`, `docker stack deploy` | `helm upgrade`, or a Flux reconcile of the overlay; the install/upgrade hooks run on every release ([updates](/docs/operate/updates/)) |
| Rollback | redeploy the previous tag | revert the overlay commit and reconcile — the branch tip is what installs, the overlay's version field is a label |
| Backup | volume copies | `arangodump`, `pg_dumpall` on the CNPG cluster, PVC copies; no Velero, and the operator CRs are re-created after the data is back ([backup](/docs/operate/backup-restore/)) |

## Prerequisites

**Cluster.**

- Kubernetes **1.33 – 1.37** (the range the chart is validated on: CI
  renders and dry-runs against 1.33, the laptop cluster runs 1.37 with
  NetworkPolicy enforced by Calico). The chart declares it in
  `kubeVersion`, so Helm refuses an install outside the range and names
  the range in the error.
- On 1.35 and above, the pinned cluster-scoped components run in their
  upstream **best-effort** mode: Keycloak's tested range ends at 1.34
  and cert-manager's at 1.36, and neither upstream publishes a build
  that claims 1.37. 1.33 and 1.34 are inside every component's tested
  range — prefer them for a production cluster.
- A default StorageClass that supports dynamic provisioning (used by the
  Arango, document-repository, Redis, and (in-cluster mode) model-cache PVCs)
- `kubectl` access to the target cluster from the operator workstation

**Cluster-scoped operators.** The chart renders custom resources, but it
does **not** install the operators that reconcile them. Each is a one-time
cluster bootstrap — installing them per-release causes competing
reconcilers and failed releases.

| Operator | Min version | Purpose |
|---|---|---|
| `kube-arangodb` | 1.4.x | ArangoDB `ArangoDeployment` / `ArangoMember` |
| CloudNativePG (`cnpg`) | a CRD serving `postgresql.cnpg.io/v1` | The Keycloak Postgres cluster (`keycloak-db`) |
| `keycloak-operator` | 26.8.3 | `Keycloak` CR + realm import infrastructure |
| `sealed-secrets` (or alternative) | ≥ 0.40 | Encrypts Secrets into the deploy repo |
| **OpenTelemetry Operator** | ships the `opentelemetry.io/v1beta1` CRDs | The collector gateway **and** the filelog agent — **required by the default install**: `observability.logs.enabled` defaults to `true`, so a release without it fails with `no matches for kind "OpenTelemetryCollector"` |
| **victoria-metrics-operator** (vm-operator) | ships `operator.victoriametrics.com/v1` | The `VLSingle` / `VMSingle` / `VTSingle` CRs — **required by the default install** for the same reason (`observability.logs.enabled: true`) |
| `cert-manager` | latest | Per-env TLS — required when `ingress.tls.enabled` names an issuer |

Two more CRD sets come from the chart's own dependency: the **Gateway API**
CRDs (`gateway.networking.k8s.io`) and the Envoy Gateway bundle ship with
the `gateway-helm` dependency, so an install that owns its edge needs
nothing extra — but an install that points `gatewayClassName` at a
controller installed by other means needs the Gateway API CRDs present.

`scripts/install-prereqs.sh` (repository root) installs the whole set —
keycloak-operator, cnpg, kube-arangodb, sealed-secrets, cert-manager,
vm-operator and the OpenTelemetry Operator — and the Gateway API CRDs.
Re-running it is safe (each install is gated on an existing namespace and
release).

Later tiers add: GPU device plugin + node feature discovery (when
`opea.gpu.mode=in-cluster`). The Envoy Gateway is NOT a prerequisite — it
ships as a chart dependency (`envoyGateway.enabled`, default on); see
[Exposure topologies](#exposure-topologies).

**Node labels** (when running models in-cluster):

```bash
kubectl label node <gpu-node> gpu=true
```

The chart selects the GPU node with `opea.models.nodeSelector`, which
defaults to `gpu: "true"`. A cluster that labels its GPU nodes
differently (NVIDIA GPU Feature Discovery ships
`nvidia.com/gpu.present=true`) sets the map in its overlay — it replaces
the default outright, so the pods need only the labels you declare.

**Air-gapped clusters.** Set `global.kubeletToolsMirror` to an internal
URL (`[http(s)://]host[:port 1-65535][/multi/segment/prefix]`,
lowercase scheme or none, no trailing slash); the chart's pre-upgrade
cluster-profile hook and its two kubectl-carrying helm-test Pods
(`test-namespace`, `test-data-deps`) `wget`-download `kubectl` with
busybox — which validates no TLS certificates, so the download is
verified against the release's pinned sha256 — from a default public
mirror otherwise.

## Install paths

Two paths exist; both end at the same release. Pick by how secrets are
managed cluster-wide.

### Path A — plain `helm install`

Use when Secrets are managed out-of-band (manual `kubectl apply`, External
Secrets Operator, HashiCorp Vault Agent). Render and apply:

```bash
helm install genieai charts/genieai-umbrella/ \
  --create-namespace --namespace genieai \
  -f my-values.yaml
```

The chart renders NO Namespace object for the release namespace — helm
creates it, so pass `--create-namespace` to have it propagated before the
pre-install hooks run (without it the first hook Job never schedules:
"namespaces \"genieai\" not found"). The chart does render one other
Namespace, `<release-namespace>-obs`: the observability tier's file-log
agent reads the node's `/var/log/pods` through hostPath volumes, which
the release namespace's pod-security baseline forbids.

A release installs **with no public entry point** unless you ask for one:
`ingress.enabled` defaults to `false` (no `Gateway`, no `HTTPRoute`). Set
it `true`, and make sure a `GatewayClass` named `envoy` exists in the
cluster (or set `ingress.createGatewayClass: true` on a cluster this
release owns) — see [Exposure topologies](#exposure-topologies).

`my-values.yaml` must
carry the values the render requires — the public origin, the operator
contact, a mail server and the client-secret placeholders (see
[Configuration highlights](#configuration-highlights) and the chart
README's Quickstart for a complete working set).

### Path B — Flux deploy-repo overlay

Use for GitOps. Each environment lives under `genie-ai-deploy/overlays/<cluster>/<env>/`:

```
overlays/<cluster>/<env>/
├── kustomization.yaml            # resource list (incl. SealedSecrets)
├── gitrepository-chart.yaml      # Flux GitRepository for genie-ai repo
├── helmrelease.yaml              # HelmRelease → charts/genieai-umbrella
├── helmrelease-kube-arangodb.yaml # per-namespace ArangoDB operator HelmRelease
├── helmrelease-cert-manager.yaml  # cert-manager, when ingress.tls uses an issuer
├── helmrelease-observability-operators.yaml # vm-operator + OpenTelemetry Operator
├── helmrepository-arango.yaml    # chart source for that operator
├── helmrepository-jetstack.yaml  # chart source for cert-manager
├── helmrepository-observability.yaml # chart sources for the observability operators
├── namespace-genieai.yaml        # the genieai Namespace
├── values.yaml                   # ConfigMap values (cluster-shared, public)
├── secrets.template.yaml         # plaintext source for SOPS encryption (committed)
├── secrets.sops.yaml             # encrypted output (committed; decrypts via Flux SOPS integration when configured)
├── mailpit.yaml                  # optional mail sink (dev clusters)
└── secrets/                      # SealedSecret materializations
    ├── arango-root-secret.yaml
    ├── keycloak-admin-credentials.yaml
    └── ...
```

The `HelmRelease` references the operator-owned values through
`valuesFrom`: a `ConfigMap` in the Flux namespace carries them (the
reference overlay calls it `genieai-<cluster>-public`), and an overlay
that also ships SOPS-encrypted values adds a `Secret` entry beside it.
Most overlays carry **no inline `values:` block** — the ConfigMap is the
single source of the values, and inline entries are for per-cluster
overrides only. The chart's
placeholder guard (`data.keycloak.failOnPlaceholderSecrets`) stays at
its default — **on**: an overlay that feeds the realm's client secrets
through the convergence Job's `envSecrets` rows declares non-placeholder
values for `data.keycloak.clientSecrets.*`, and the render then fails if
a realm placeholder has no row to resolve it from (kcc would otherwise
fail at import time with an opaque parse error). The Application
Secrets consumed by the chart (the
table above) are materialized in the `genieai` namespace as regular
Secrets by the SealedSecret controller (one `SealedSecret` per Secret,
committed in the overlay's `secrets/` directory) and mounted by the
chart's pods directly — they do not flow through `valuesFrom`.

per-overlay deltas:

```yaml
valuesFrom:
  - name: genieai-public        # ConfigMap, in the Flux namespace
    kind: ConfigMap
  # - name: genieai-secrets     # operator-override Secret (SOPS path;
  #   kind: Secret              # encrypted-only until the Flux SOPS
  #                              # decryption provider is installed)
# Inline `values:` — per-cluster overrides only.
```

Set `spec.timeout` (the HelmRelease-wide bound) to **60m**, and
`spec.install.timeout` to **2700s** — the install pulls every image
(~20 GB on a cold cluster) before the pods can start, and the pull alone
outran a 15-minute bound on the laptop cluster; two real installs hit the
helm-controller's 5-minute default with "context deadline exceeded".
`spec.upgrade.timeout` covers the Keycloak convergence hook (kcc) and the
operator CRD reconciliation, and **900s** is enough for it.

## Required Secrets

The chart references these Secrets by name; it never materializes them.
Bring them into the `genieai` namespace with your secret backend before
the release completes.

| Secret | Keys | Consumed by |
|---|---|---|
| `arango-root-secret` | `password` | `ARANGO_PASSWORD` (wired via `secretKeyRef`); root user setup |
| `vllm-api-key` | `VLLM_API_KEY`, `HF_TOKEN` | Backend translation endpoint; OPEA tier (HF_TOKEN gates `google/gemma-3-4b-it` and other gated models) |
| `keycloak-admin-credentials` | `username`, `password` | `Keycloak` CR `bootstrapAdmin.userSecret`; master realm convergence |
| `keycloak-db-credentials` | `username`, `password` | CNPG cluster; Keycloak `spec.db` |
| `keycloak-convergence-credentials` | `GENIE_ADMIN_PASSWORD`, `EMAIL_PASSWORD` | kcc convergence Job (`$(env:VAR)` placeholders in the realm body) — `EMAIL_PASSWORD` is the realm's SMTP password: the `smtpServer` block always renders, so the Job resolves it on every install |
| `keycloak-proxy-client-secret` | `KEYCLOAK_PROXY_CLIENT_SECRET` | Backend env (`genie-proxy-client` service account) |
| `kc-dataprep-client-secret` | `KC_DATAPREP_CLIENT_SECRET` | Dataprep client-credentials grant |
| `kc-grafana-client-secret` | `KEYCLOAK_GRAFANA_CLIENT_SECRET` | Grafana OIDC client — the key name is **not** the env var the Job exports |
| `translation-cache-password` | `TRANSLATION_CACHE_PASSWORD` | Backend translation cache |

The key names are load-bearing: a Secret created with the wrong key name
leaves the pod in `CreateContainerConfigError` (`secretKeyRef` cannot
resolve the key) — the pod never starts.

Additional Secrets used in the SealedSecret pattern: `keycloak-db-credentials`,
`arango-jwt-secret`. A `kc-grafana-client-secret` is required when Grafana
SSO is enabled (planned Observability tier). The OKF tier, when enabled
(`okf.enabled: true`), adds `okf-server-client-secret` (key
`KC_OKF_SERVER_CLIENT_SECRET`) and `okf-internal-secret` (key
`OKF_INTERNAL_SECRET`).

**`data.keycloak.db.username`** must equal the `username` key of the
`keycloak-db-credentials` Secret: CloudNativePG derives the bootstrap
role from that key, and a mismatch fails at `initdb` (a CNPG event), not
at render time.

### The five convergence rows

The realm body carries `$(env:VAR)` placeholders that the convergence
Job (kcc) must resolve at import time. With the placeholder guard on
(the default, prod posture), the **render fails** naming any variable the
Job does not export — so every Secret-backed variable needs a row in
`data.keycloak.convergence.envSecrets`:

| `envVar` | `secretName` | `secretKey` |
|---|---|---|
| `KC_PROXY_CLIENT_SECRET` | `keycloak-proxy-client-secret` | `KEYCLOAK_PROXY_CLIENT_SECRET` |
| `KC_DATAPREP_CLIENT_SECRET` | `kc-dataprep-client-secret` | `KC_DATAPREP_CLIENT_SECRET` |
| `KC_GRAFANA_CLIENT_SECRET` | `kc-grafana-client-secret` | `KEYCLOAK_GRAFANA_CLIENT_SECRET` |
| `GENIE_ADMIN_PASSWORD` | `keycloak-convergence-credentials` | `GENIE_ADMIN_PASSWORD` |
| `EMAIL_PASSWORD` | `keycloak-convergence-credentials` | `EMAIL_PASSWORD` |

`data.keycloak.clientSecrets.proxyClient` / `.dataprep` / `.grafana` are
**not** the secrets that reach Keycloak — the render-time guard reads
them; the rows above carry the real values. Set them to any
non-placeholder string.

Setting `data.keycloak.convergence.enabled=false` skips the kcc hook and
the realm is never imported — useful for smoke installs.

## Configuration highlights

**`clusterProfile`** — drives replica counts and (where implemented) data-tier
topology. Valid values: `dev`, `staging`, `prod`. `sovereign` is reserved
until that profile lands. Per-service overrides go through
`clusterProfileReplicas` in your overlay; the data tier's instance counts
(Keycloak, Postgres) come from `clusterProfileInstances`. Both tiers
resolve their count the same way: an **explicit** value wins, then the
cluster profile, then 1. `services.<svc>.replicas` and
`data.<tier>.instances` are null by default, and that null is what keeps
"unset" (the profile applies) distinguishable from "the operator pinned a
count" (it wins). Pinning a count of 0 switches a stateless tier off on
every profile: the profile used to win, so an operator on `prod` who
scaled a tier off got the profile's count back — plus a
PodDisruptionBudget for pods they had switched off. A data-tier count of
0 is rejected at render time (a CNPG Cluster or a Keycloak CR cannot
scale to zero).

**`ingress.host` and `ingress.scheme`** — public origin, **required** (no
chart default: the render fails with a supply-it message when unset).
`host` may carry a port (`genieai.local:4443`) — the port is kept for the
OIDC issuer and redirect URLs, and stripped where Kubernetes expects a
bare hostname (HTTPRoute hostnames, TLS `dnsNames`). `scheme` feeds
`KC_PUBLIC_ORIGIN` (realm `redirectUris`/`webOrigins`). See
[Exposure topologies](#exposure-topologies) below for the full matrix.

**`imageTag`** — the version every GENIE.AI image the chart installs
carries: a release tag `vX.Y.Z`, or a branch tag like `main`. **One line
to bump the whole stack.** A per-service pin
(`services.<svc>.image.tag`, `opea.<svc>.image.tag`) wins over it and
names the EXACT tag of that one image; those values ship empty, so the
global applies. `global.imageTag` (the Helm `global.*` convention) wins
over the root key, like `global.imageRegistry` does.

**`opea.imageTagSuffix`** — the variant of the dataprep image: `""` is the
default build, the one that ships the model stack; `-slim` is the slim
build — no PyTorch, no CUDA wheels, no local weights — for a node whose
model calls all go to an external GPU API (the reranker/retriever slim
builds died with the legacy-query family, #3143). The slim dataprep
delegates the document conversion to a remote docling-serve, so it needs
`opea.gpu.paths.docling` set. The set of
images the suffix applies to is a build fact, not a value: the CI's slim
lane exists for exactly the dataprep. See
[Slim Image Variants](/docs/deploy/slim-images/).

**`agent.runtime`** — the runtime this deployment serves, in ONE value
carrying both facts of the agent-server image: `id` (the runtime the
service runs — `custom-minimal-loop`, `pydantic-ai`, `deep-agents`) and
`imageTagSuffix` (the runtime variant of the image: `""` is the base
build, `-pydantic-ai` and `-deep-agents` are the runtime variants the CI
publishes per harness). **The chart names the base runtime by default**, so
a default install serves the reference loop without a decision; what it
refuses is an EMPTY value (a deployment that cleared it would serve the
base loop in silence on any image) and a pair whose two halves name
different runtimes — refused by name. The set of images the suffix applies to is a build fact (the
publishing tier's variant lanes exist for exactly one image), a
per-service pin (`agent.server.image.tag`) names the exact tag and never
receives the suffix, and the pull policy judges the base tag like every
variant. On Compose there is no suffix knob: set
`GENIE_AI_AGENT_SERVER_IMAGE_TAG=v1.2.3-deep-agents` directly, and name
the runtime in `AGENT_RUNTIME_ID` so it matches the image.

**`opea.enabled`** and **`opea.gpu.mode`** — enable the OPEA ingestion
tier (dataprep) and pick the model-source world for the deployment (in-cluster
models also serve the agent tier's generation leg). The agent tier
(agent-service, retrieval-service) is ALWAYS on — it is not gated by
this switch:

| Mode | Models run where | Endpoint layout |
|---|---|---|
| `external` | A standalone GPU node reachable by HTTPS (e.g. `https://10.0.0.110:444`) | `opea.gpu.nodeHost` + `opea.gpu.paths.{llm,embedding,reranker,translation,docling}` — orchestrators point at the URL the operator defines |
| `in-cluster` | Pods on `gpu=true` nodes; weights on a ReadWriteOnce PVC | `models.{llm,reranker}.modelId` + `models.cache` PVC; orchestrators reach models by in-cluster Service name |

Both modes rely on the `vllm-api-key` Secret.

**`data.keycloak.smtp` and the realm's mail flags** — the chart mirrors the
Compose deployment: `verifyEmail` and `resetPasswordAllowed` default to
`true`, and the render **fails** when either is on without a mail server.
A deployment that owns a mailbox names its relay here
(`from`, `host`, `port`, `ssl`, `starttls`, `auth`, and `user` when
`auth` is on) and keeps the defaults. A deployment that genuinely sends
no mail turns the two flags off in its overlay, where the choice is
visible — the chart never infers it from the absence of an `smtp` block,
because the realm's `smtpServer` block always renders.

**`services.backend.translation.streamingEnabled`** — stream the
target-language chat translation during generation (issue #829). Default
`true`. Set `false` only when the target LLM-translation backend cannot
keep up with the chat stream.

**`services.backend.translation.endpoint`** — the GPU-node translation API.
Naming one is a commitment, not a preference: the application treats a
named API as **mandatory**, waits for it at startup and refuses to come up
if it does not answer. Leaving it unset (with the OPEA tier off) means no
GPU API is named, and the answer is translated by the in-process CPU model
(Xenova/nllb-200-distilled-600M — ~6 Gi at ONNX load and a core of steady
inference). A named endpoint that resolves to an in-cluster Service must
publish the port its container listens on (`targetPort` == `port`): a
NetworkPolicy's egress port is matched after DNAT, against the pod's port,
while the chart derives the rule's port from the URL — it cannot read an
operator-named Service's `targetPort`. A destination outside the cluster
(an IP literal, a node reached directly) has no such gap.

**`pluggable.storageClassName`** — the chart-wide default StorageClass for
every persistent volume the chart creates (the data-tier PVCs — ArangoDB,
the Keycloak Postgres, document-repository uploads, redis appendonly, clamav
signatures, model cache, ragas judge cache — and the observability
VLSingle/VMSingle/VTSingle storage). Empty string (the default) = each volume
lands on the cluster's default StorageClass.

Every surface also carries its own `storageClassName` key beside its size key
(`data.arangodb.storageClassName`, `data.postgres.storageClassName`,
`services.documentRepository.pvc.storageClassName`,
`services.redisCache.pvc.storageClassName`,
`services.clamav.cache.storageClassName`,
`opea.models.cache.storageClassName`, `okf.ragasCacheStorageClassName`,
`observability.{logs,metrics,traces}.storageClassName`). The precedence is:
the surface's own key wins, `pluggable.storageClassName` is the fallback,
and the cluster default is the last resort. A dev venue can point the
chart-wide value at a tmpfs-backed StorageClass to pull the cache-class
volumes into RAM — but that also moves the database volumes: exempt
`data.postgres.storageClassName` and `data.arangodb.storageClassName` back to
a disk-backed class, or the dev database dies with every pod restart.

Applied at PVC creation only: `storageClassName` is immutable on a bound
PVC, so changing these values later does not migrate existing volumes.

**`global.progressDeadlineSeconds`** — the progress window every Deployment
the chart renders carries (default 1800s), with a per-service override
(`services.<svc>.progressDeadlineSeconds`) that wins. The Envoy Gateway
subchart's own Deployment is the subchart's to size — the umbrella
cannot set it. Kubernetes defaults
`spec.progressDeadlineSeconds` to 600s, and that clock starts when the
DEPLOYMENT is created — not when the pod runs. On a first install the pod
is created minutes later (multi-GB images still pulling) and inherits only
what is left of the window; past it the Deployment reports
`ProgressDeadlineExceeded`, Helm declares the release failed and
uninstalls it, deleting the resources the next attempt needs, so the
install restarts from scratch and can loop indefinitely. Raise it on a
venue with slow disks or large images; a value below 1 second fails the
render by name.

**`data.arangodb.resources`** — the Kubernetes resources the ArangoDB
member renders into the `ArangoDeployment` (kube-arangodb
`ServerGroupSpec.resources`). The chart default is a cpu request only
(`requests.cpu: 500m`): a member with no request runs on the node's
leftovers, and its exec readiness probe — an in-container process spawn
the kube-arangodb operator issues with a two-second timeout — then
misses its window, so the pod flaps NotReady, the Service loses its
endpoints and every ArangoDB client crash-loops, while the database
itself answers fine. The request is the guaranteed share that keeps the
probe answering. No memory request and no limits by default: arangod
self-sizes its heap to the node, and a memory limit on a database is an
OOMKill waiting for the first large query. The render rejects an
override that drops the request. Cluster mode applies the same map to
agents, dbservers and coordinators (eight members × the request) —
size it for the mode.

**`data.arangodb.probeTimeoutSeconds`** — the timeout (default 10s) the
operator writes into the member's exec liveness/readiness/startup
probes. Upstream kube-arangodb fixes it at 2s; spawning a process inside
the container can miss 2s on a CPU-saturated node and the pod is
declared NotReady while the database answers. One value for all three
probe specs.

**External HTTPS egress (`services.backend.externalApiCIDRs`,
`services.documentRepository.crawlAllowedCIDRs`)** — the backend dials
public HTTPS APIs directly (the weather feature talks to
api.open-meteo.com, whose DNS round-robin pool no `/32` pin can cover),
and the document-repository crawler fetches arbitrary user-supplied
URLs. NetworkPolicy peers cannot express a domain, so both rules are
port-scoped `ipBlock`s over 80/443: pin resolved CIDRs in the list to
restrict them, or leave empty (the default) for the compose-equivalent
open egress on the HTTP(S) ports — compose, the reference venue, has no
egress restriction at all. Without the backend rule every
externally-backed backend feature is dead on a NetworkPolicy-enforced
cluster.

**`observability.grafana.version`** — the Grafana image the CR pins
(default 12.4, the version docker-compose pins). Without it the
grafana-operator substitutes its own default, and on v5.25.0 that default
is 13.1.3 — a Docker Hub tag whose amd64 entrypoint script is 0 bytes, so
every fresh pull crashloops with `exec /run.sh: exec format error`.

## Exposure topologies

The chart ships an Envoy Gateway as an optional dependency
(`envoyGateway.enabled`, default `true`) and renders Gateway API
resources (`Gateway`, `HTTPRoute`, optional cert-manager `Certificate` and
CORS `SecurityPolicy`). **There is no nginx in the Kubernetes data path**
— Envoy routes every public path (`/` SPA, `/api/`, `/api-docs/`,
`/auth/` Keycloak, `/api/files/` + `/uploads/` document repository).

Two knobs decide whether an edge exists at all:

| Knob | Default | Effect |
|---|---|---|
| `ingress.enabled` | `false` | `false` renders **no** `Gateway` and no `HTTPRoute` — the release installs with no public entry point |
| `ingress.createGatewayClass` | `false` | `false` renders **no** `GatewayClass` — the `Gateway` references `gatewayClassName: envoy`, so a cluster with no such class has no data plane and every request 404s |

Set `ingress.createGatewayClass: true` only when this release owns the
cluster-scoped class (a single-stack dev cluster); on a shared cluster,
pre-create the `envoy` GatewayClass out of band and leave the knob
`false` — a release that owns it deletes it on uninstall, taking other
Gateways' data planes with it.

Pick one of three scenarios:

### Scenario 1 — Edge deployed, port-forward as the local front (laptop/dev)

The full edge tier is deployed exactly as in Scenario 2 (Gateway API
resources rendered, Envoy routes everything), but there is no LoadBalancer
or DNS — a `kubectl port-forward` fronts the Envoy data-plane Service as
the stand-in. Use a **non-privileged local port** carried in
`ingress.host` (e.g. `genieai.local:4443`) so the browser origin matches
the OIDC issuer without root.

```mermaid
flowchart LR
    dev["Developer browser<br/>https://genieai.local:4443"]
    pf["kubectl port-forward<br/>4443 → envoy svc 4443"]
    edge["Envoy data-plane<br/>(Gateway + HTTPRoute active)"]
    subgraph cluster ["namespace: genieai"]
        edge --> spa["frontend (SPA)"]
        edge --> api["backend"]
        edge --> kc["keycloak"]
    end
    dev --> pf --> edge
```

| Knob | Value |
|---|---|
| `ingress.enabled` | `true` |
| `envoyGateway.enabled` | `true` |
| `ingress.host` | `genieai.local:4443` (port-bearing, `https://` scheme) |

> `ingress.enabled: false` renders no Gateway/HTTPRoute at all — Envoy has
> nothing to route and any port-forward to it 404s. With the edge off, the
> NetworkPolicies also become ingress default-deny for the SPA: that mode
> assumes a CNI that does not enforce NetworkPolicy (minikube kubenet).
> Real clusters should run one of the scenarios above.

### Scenario 2 — Envoy Gateway in-chart (default)

`ingress.enabled: true` + `envoyGateway.enabled: true` (default). The chart
installs Envoy Gateway, terminates TLS (cert-manager `Certificate` from
`ingress.tls.issuerName`, or a pre-baked Secret via
`ingress.tls.secretName`), and NetworkPolicies only admit the Envoy
data-plane pods as external peers.

The `GatewayClass` is **not** chart-owned by default — see
[`ingress.createGatewayClass`](#exposure-topologies). With the knob
`false`, the cluster must already carry an `envoy` GatewayClass
(`controllerName: gateway.envoyproxy.io/gatewayclass-controller`); the
`Gateway` below references it by name.

```mermaid
flowchart LR
    user["Users<br/>https://genie.example.org"]
    subgraph chart ["chart-managed edge"]
        gc["GatewayClass: envoy"]
        gw["Gateway genieai<br/>(TLS terminate)"]
        hr["HTTPRoute genieai<br/>/ → frontend · /api/ → backend<br/>/auth/ → keycloak · /api/files/ → doc-repo"]
    end
    eg["Envoy Gateway controller<br/>(chart dependency)"]
    dp["Envoy data-plane pods<br/>(Gateway's namespace)"]
    subgraph app ["namespace: genieai"]
        spa["frontend"]
        api["backend"]
        kc["keycloak"]
        dr["document-repository"]
    end
    eg -- adopts --> gc
    gc --> dp
    user --> dp --> gw
    hr -.routes.- dp
    gw --> hr
    hr --> spa & api & kc & dr
```

| Knob | Value |
|---|---|
| `ingress.enabled` | `true` |
| `envoyGateway.enabled` | `true` (default) |
| `ingress.createGatewayClass` | `true` on a cluster this release owns; `false` (default) when the class already exists |
| `ingress.tls.enabled` / `issuerName` / `secretName` | cert-manager flow (`issuerKind`: `ClusterIssuer` by default, set `Issuer` for a namespace-scoped one) or pre-baked certificate |
| `ingress.cors.allowOrigins` | optional CORS `SecurityPolicy` (empty = same-origin, no policy rendered) |

Two operational notes on this scenario:

- The certificate SAN is always the **port-stripped** hostname; an external
  issuer workflow must align its identifiers with that form.
- `GatewayClass.spec.controllerName` is immutable — upgrading a cluster
  that still carries a GatewayClass created with an older chart's
  controller name requires a one-time `kubectl delete gatewayclass envoy`.
  It is recreated **only** when `ingress.createGatewayClass: true`; with
  the default `false`, recreate it out of band (a `Gateway` whose
  `gatewayClassName` points at a missing class gets no data plane and
  answers 404).

### Scenario 3 — External controller / off-cluster edge

`ingress.enabled: true` + `envoyGateway.enabled: false`. The chart still
renders the `Gateway`/`HTTPRoute` set; your own controller implements the
`envoy` class (`ingress.className`). Typical sovereign shape: a DMZ edge
outside the cluster fronts Envoy (TLS re-encrypt or SNI passthrough) while
Envoy stays the single in-cluster path router — one routing table, no
second aggregator to keep in sync.

```mermaid
flowchart LR
    user["Users"]
    dmz["DMZ edge<br/>(site-owned: LB / firewall / VIP)"]
    subgraph cluster ["Kubernetes cluster"]
        ctl["your Gateway API controller<br/>(implements class: envoy)"]
        dp["Envoy data-plane"]
        subgraph app ["namespace: genieai"]
            svc["frontend · backend · keycloak · doc-repo"]
        end
    end
    user --> dmz -- "TLS re-encrypt or SNI passthrough" --> dp
    ctl -.adopts.-> dp
    dp --> svc
```

| Knob | Value |
|---|---|
| `ingress.enabled` | `true` |
| `envoyGateway.enabled` | `false` |
| `ingress.className` | your controller's class (default `envoy`) |
| `ingress.dataplaneNamespace` | set when the data-plane runs outside the app namespace (NetworkPolicy peers) |

### In-cluster transport security

The chart deliberately ships **no application-level TLS inside the
cluster**: TLS terminates at the edge, and service-to-service traffic
(frontend → backend, backend → agent-service, JWTs included) rides the pod
network in the clear. Clusters that require wire encryption for that
traffic should enable it at the CNI (WireGuard encryption in Cilium or
Calico) at cluster bootstrap — that covers every pod, including same-node
veth traffic, without per-service certificates or a mesh.

## Access

**Dev port-forward** (Scenario 1 — the validated laptop loop):

```bash
kubectl -n genieai port-forward svc/envoy-genieai-genieai-<hash> 4443:4443
# Browse https://genieai.local:4443  (self-signed certificate)
```

The overlay sets `ingress.host: genieai.local:4443` and `scheme: https`;
`/etc/hosts` maps `genieai.local` to `127.0.0.1`. The browser origin must
carry the same port as the OIDC issuer or login redirects mismatch.

**The Service port is the one in `ingress.host`, not a fixed 443.** The
Gateway's HTTPS listener binds the public port (the port `ingress.host`
carries), so a `genieai.local:4443` origin yields a data-plane Service
exposing `4443` — forward `4443:4443`. A bare hostname yields `443` and
forwarding `4443:443` fails.

**Exposed environments** (Scenarios 2–3): browse the `ingress.host`
origin directly; TLS is the edge's concern.

## Validation

**Helm tests** — two test pods verify namespace + data-tier wiring:

```bash
make -C charts test                        # ct install on a throwaway kind cluster
helm test genieai -n flux-system           # the chart's test pods, against a running release
```

The namespace is where the release STORAGE lives, not where the stack
runs. Flux's helm-controller keeps the release Secret in its own
namespace (`flux-system`), so `helm test -n genieai` answers **release:
not found** — the application namespace holds no release Secret at all. A
release installed by `helm install -n genieai` stores its Secret in the
application namespace, and that is the namespace to pass there.

`make -C charts test` boots its own kind cluster, installs the chart
with the data tier off (the operators and their CRDs are cluster
prerequisites, absent there) and tears the cluster down — it proves the
render and the install ordering, not a working stack. The helm-test
pods run against a release you already installed, and both need
`kubectl`; the chart's init container downloads it into a shared
`emptyDir`. There is no `make test` at the repository root.

The test pods probe the **Services** (backend, frontend, document
repository on port 80; TCP reach for clamav and redis). They do **not**
probe the edge — a release with no `Gateway`, or a `Gateway` pointing at
a missing `GatewayClass`, passes `helm test` green while being
unreachable. Check the edge separately (the health probe below).

**Service health** — through the edge:

```bash
curl -sk -H "Host: genieai.local" https://localhost:4443/api/health   # backend
```

**Full live set** (per release cycle): themed login page, Register link,
French streamed chat, document upload → scan → ingestion, and a RAG answer
citing the freshly ingested document.

**Flux reconciliation:**

```bash
flux get hr genieai -n flux-system
flux reconcile hr genieai -n flux-system
```

**Pre-install hook failures** — the chart runs a dependency-graph Job
before any regular resource lands. If a `services.*` entry references a
disabled data tier, the Job fails the install with a clear
`dependency not satisfied` message naming the missing component.

## Reference

- Chart source: `charts/genieai-umbrella/` (`values.yaml`, `README.md`)
- Chart shipped versions: `charts/genieai-umbrella/Chart.yaml`
- Migration status, plan map, and remaining phases:
  `docs/charts/migration-status.md`
- Deploy repo: `genie-ai-deploy/overlays/<cluster>/<env>/`

> **The chart version is not the product version.** The chart is released
> on its own axis (`0.2.N`), independent of the product release (`vX.Y.Z`)
> and of the image tags a deployment runs. The overlay's
> `spec.chart.spec.version` names the chart the cluster installs; the
> images come from the values.
