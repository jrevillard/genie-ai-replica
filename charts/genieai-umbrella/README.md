# genieai-umbrella

Single-install Helm chart for GENIE.AI. Renders the full GENIE.AI service
topology — stateless tier (backend, frontend, document-repository, clamav,
redis-cache), data layer (CNPG, kube-arangodb, Keycloak CR), OPEA
AI/ML tier (six orchestrators + four in-cluster model Deployments + shared
model-weights PVC), the Gateway API edge (Envoy Gateway dependency +
Gateway/HTTPRoute/Certificate; nginx is NOT part of the k8s data path), and
the Keycloak realm-convergence + ArangoDB migrations hook Jobs — with one
`helm install`.

Chart version: see `Chart.yaml` (it moves with the chart's content —
the deploy repo's overlay names the version it installs; Flux ignores the
field for a Git-path source). `appVersion` mirrors `version` deliberately
(chart layout, not product release; deployed image tags are governed by
`values.yaml`, never `latest`).

Local library dep: `genieai-common` (`charts/genieai-common/`). The
umbrella intentionally avoids `import-values` because Helm 4 injects the
`global` subtree into every dependency — importing the library's values
tree would carry the library's schema down the same path and
double-validate keys the umbrella schema already accepts. The umbrella's
own `values.schema.json` is the source of truth.

## Quickstart

The chart defaults to the GENIE.AI GitLab Container Registry image layout,
so a baseline install pulls the right service images without extra flags.
Operator overrides only what differs on the target cluster.

```bash
# 1. Verify the cluster operators are installed (one-time per cluster).
#    See "Cluster prerequisites" below. The opentelemetry.io and
#    operator.victoriametrics.com CRDs are part of this list: the
#    DEFAULT install renders the collector and the VLSingle (the log tier
#    is on by default), so an install without those two operators fails
#    with "no matches for kind".
kubectl get crd | grep -E 'keycloak|sealedsecret|cluster\.arangodb|cnpg|opentelemetry\.io|operator\.victoriametrics\.com'

# 2. Create the namespace and the operator-provided Secrets. The chart
#    never creates a secret; every one below is mounted through a
#    non-optional secretKeyRef, so a missing one leaves the pod in
#    CreateContainerConfigError — the hook Jobs (db-migrations, realm
#    convergence) never start and `helm install` fails on the hooks.
#    Use whatever secret backend you run cluster-wide — these are the
#    plain kubectl equivalent. The key names are the ones the chart and
#    the operators read.
kubectl create namespace genieai
kubectl -n genieai create secret generic arango-root-secret \
  --from-literal=username=root \
  --from-literal=password="$(openssl rand -hex 16)"
kubectl -n genieai create secret generic arango-jwt-secret \
  --from-literal=token="$(openssl rand -hex 16)"
kubectl -n genieai create secret generic keycloak-db-credentials \
  --from-literal=username=keycloak \
  --from-literal=password="$(openssl rand -hex 16)"
kubectl -n genieai create secret generic keycloak-admin-credentials \
  --from-literal=username=admin \
  --from-literal=password="$(openssl rand -base64 24)"
kubectl -n genieai create secret generic translation-cache-password \
  --from-literal=password="$(openssl rand -hex 16)" \
  --from-literal=TRANSLATION_CACHE_PASSWORD="$(openssl rand -hex 16)"
# The password suffix is not decoration: the realm's password policy
# requires one special character, and a bare `openssl rand -base64 24`
# yields none roughly every other run (its alphabet is [A-Za-z0-9+/])
# — the convergence Job would then reject the credential and the
# install would fail with an invalid-password error far from this
# command.
kubectl -n genieai create secret generic keycloak-convergence-credentials \
  --from-literal=GENIE_ADMIN_PASSWORD="$(openssl rand -base64 24)Aa1!" \
  --from-literal=EMAIL_PASSWORD="$SMTP_PASSWORD"
kubectl -n genieai create secret generic keycloak-proxy-client-secret \
  --from-literal=KEYCLOAK_PROXY_CLIENT_SECRET="$(openssl rand -hex 16)"
kubectl -n genieai create secret generic kc-dataprep-client-secret \
  --from-literal=KC_DATAPREP_CLIENT_SECRET="$(openssl rand -hex 16)"
kubectl -n genieai create secret generic kc-grafana-client-secret \
  --from-literal=KEYCLOAK_GRAFANA_CLIENT_SECRET="$(openssl rand -hex 16)"

# 3. Render + install. The chart creates the `genieai` namespace;
#    pass --create-namespace so helm propagates it before any pre-install
#    hooks (which create ServiceAccounts inside the namespace) run.
#
#    ingress.host and data.keycloak.adminEmail are `required`: without a
#    public hostname Keycloak's issuer is unresolvable and the realm gets
#    no operator contact, so the render fails on the knob rather than at
#    the first browser request.
#
#    data.keycloak.smtp is required for the same reason: the realm
#    verifies addresses and resets passwords by default (the Compose
#    values), and a realm that sends mail needs a mail server. Point it
#    at YOUR relay — `smtp.gmail.com`, port 587, starttls, auth — and
#    keep the flags on. A deployment that genuinely sends no mail turns
#    `verifyEmail` and `resetPasswordAllowed` off instead, where the
#    choice is visible.
#
#    The five convergence rows point the Job at the Secrets from step 2.
#    `data.keycloak.clientSecrets.*` is NOT what reaches Keycloak: those
#    three values are read by the render-time guard only (with
#    failOnPlaceholderSecrets on — the default, prod posture — a
#    `change-me-*` value aborts the render). The secrets the realm
#    actually carries are the ones the rows below reference.
helm install genieai charts/genieai-umbrella/ \
  --create-namespace --namespace genieai \
  --set ingress.enabled=true \
  --set ingress.host=genie.example.org \
  --set data.keycloak.adminEmail=ops@example.org \
  --set data.keycloak.smtp.from=no-reply@genie.example.org \
  --set data.keycloak.smtp.host=smtp.example.org \
  --set data.keycloak.smtp.port=587 \
  --set data.keycloak.smtp.starttls=true \
  --set data.keycloak.clientSecrets.proxyClient="$(openssl rand -hex 16)" \
  --set data.keycloak.clientSecrets.dataprep="$(openssl rand -hex 16)" \
  --set data.keycloak.clientSecrets.grafana="$(openssl rand -hex 16)" \
  --set data.keycloak.convergence.envSecrets[0].envVar=KC_PROXY_CLIENT_SECRET \
  --set data.keycloak.convergence.envSecrets[0].secretName=keycloak-proxy-client-secret \
  --set data.keycloak.convergence.envSecrets[0].secretKey=KEYCLOAK_PROXY_CLIENT_SECRET \
  --set data.keycloak.convergence.envSecrets[1].envVar=KC_DATAPREP_CLIENT_SECRET \
  --set data.keycloak.convergence.envSecrets[1].secretName=kc-dataprep-client-secret \
  --set data.keycloak.convergence.envSecrets[1].secretKey=KC_DATAPREP_CLIENT_SECRET \
  --set data.keycloak.convergence.envSecrets[2].envVar=KC_GRAFANA_CLIENT_SECRET \
  --set data.keycloak.convergence.envSecrets[2].secretName=kc-grafana-client-secret \
  --set data.keycloak.convergence.envSecrets[2].secretKey=KEYCLOAK_GRAFANA_CLIENT_SECRET \
  --set data.keycloak.convergence.envSecrets[3].envVar=GENIE_ADMIN_PASSWORD \
  --set data.keycloak.convergence.envSecrets[3].secretName=keycloak-convergence-credentials \
  --set data.keycloak.convergence.envSecrets[3].secretKey=GENIE_ADMIN_PASSWORD \
  --set data.keycloak.convergence.envSecrets[4].envVar=EMAIL_PASSWORD \
  --set data.keycloak.convergence.envSecrets[4].secretName=keycloak-convergence-credentials \
  --set data.keycloak.convergence.envSecrets[4].secretKey=EMAIL_PASSWORD

# 4. Smoke-test the release.
helm test genieai -n genieai
```

**Two knobs decide whether the release is reachable.** `ingress.enabled`
defaults to `false`, so the install above sets it `true` explicitly —
without it the chart renders no `Gateway` and no `HTTPRoute`, and the
release has no public entry point. And the chart does **not** create the
`GatewayClass` (`ingress.createGatewayClass` defaults to `false`): the
`Gateway` references a class named `envoy`, which the cluster must
already carry. On a single-stack cluster you own, add
`--set ingress.createGatewayClass=true`; on a shared cluster, pre-create
the class instead (a release that owns it deletes it on uninstall).

**`helm test` does not probe the edge.** The test pods reach the
backend, frontend and document-repository **Services** on port 80 (plus
TCP checks for clamav and redis). A release whose `Gateway` points at a
missing `GatewayClass` — or with `ingress.enabled: false` — passes the
test green while being unreachable. Probe the edge separately:

```bash
kubectl -n genieai port-forward svc/envoy-genieai-genieai-<hash> 4443:4443
curl -sk -H "Host: genieai.local" https://localhost:4443/api/health
```

(The Envoy Service port is the one `ingress.host` carries — `4443` for a
port-bearing origin, `443` for a bare hostname.)

Override the image registry (air-gapped mirror) or the per-service image
tag/policy (laptop-build workflow with local minikube images):

```bash
helm install genieai charts/genieai-umbrella/ \
  --create-namespace --namespace genieai \
  --set ingress.host=genie.example.org \
  --set data.keycloak.adminEmail=ops@example.org \
  --set data.keycloak.smtp.from=no-reply@genie.example.org \
  --set data.keycloak.smtp.host=smtp.example.org \
  --set data.keycloak.smtp.port=587 \
  --set data.keycloak.smtp.starttls=true \
  --set data.keycloak.clientSecrets.proxyClient="$PROXY_SECRET" \
  --set data.keycloak.clientSecrets.dataprep="$DATAPREP_SECRET" \
  --set data.keycloak.clientSecrets.grafana="$GRAFANA_SECRET" \
  --set global.imageRegistry=my-registry.example.com/myproject \
  --set services.backend.image.repository=genie-ai-backend \
  --set services.backend.image.tag=dev \
  --set services.backend.image.pullPolicy=Never
```

Image precedence (highest wins):

1. `services.<svc>.image.{repository,tag,pullPolicy}` — per-service.
2. `global.imageRegistry` — prefixes the `genie-ai-*` factory images and
   the db-migrations image (charts render `global.imageRegistry`
   first, then the top-level `imageRegistry`, which defaults to
   `registry.gitlab.com/international-telecommunications-union/genie-ai`). The clamav, redis
   and OPEA model images are upstream names that stay unprefixed —
   they do not exist in the ITU registry.
3. Chart default — `genie-ai-<svc>:main` per service.

`imagePullSecrets` is taken from `global.imagePullSecrets` (list).

## Cluster prerequisites

Operator controllers are **cluster bootstrap prerequisites** — installed
once per cluster, before any GENIE.AI release. Per-release installs would
create competing cluster-scoped controllers (sealed-secrets keypair
fights, duplicate CNPG / kube-arangodb reconcilers). The chart renders
only the custom resources they manage.

| Operator | Version | Install (generic) |
|---|---|---|
| CloudNativePG | a CRD serving `postgresql.cnpg.io/v1` (the pinned chart 0.22.0 ships operator 1.24.0) | `helm install cnpg cloudnative-pg --repo https://cloudnative-pg.github.io/charts` |
| kube-arangodb | 1.4.x | `helm install arango kube-arangodb --repo https://arangodb.github.io/kube-arangodb` |
| sealed-secrets | ≥0.40 | `helm install sealed-secrets sealed-secrets --repo https://bitnami.github.io/sealed-secrets` |
| keycloak-operator | 26.8.3 | From the repo root: `./scripts/install-prereqs.sh` (Kustomize overlay that overrides the upstream `keycloak` namespace to `keycloak-system`; Quarkus-based modern operator, 4 CRDs in `k8s.keycloak.org`). The operator version also pins the Keycloak **server** image the operator hands to a `Keycloak` CR without an explicit `spec.image` (upstream sets `RELATED_IMAGE_KEYCLOAK` to the same version) — 26.8.3 fixes CVE-2026-127227 (account takeover via identity brokering) and carries the OpenJDK build that fixes CVE-2026-114938 ("Java4Shell"). Alternatives: OLM (`installPlanApproval: Manual` recommended — auto-upgrade causes unintended Keycloak version bumps), or `oci://quay.io/keycloak/keycloak-operator-helm` (experimental, cluster-wide). |
| OpenTelemetry Operator | latest | (required by `observability.*`; the collector Service it creates is what `otlpEndpoint` points at) |
| victoria-metrics-operator (vm-operator) | ships `operator.victoriametrics.com/v1` (the VLSingle/VMSingle/VTSingle CRs — **the log tier is on by default**, so this is required by the default install) | `helm install vmoperator victoria-metrics-operator --repo https://victoriametrics.github.io/helm-charts` |
| GPU operator (NVIDIA) | latest | (required by `opea.gpu.mode=in-cluster`; the in-cluster model Deployments target `gpu=true` nodes) |
| cert-manager | latest | (only when `ingress.tls.enabled` with an issuer) |
| Envoy Gateway | — | NOT a prerequisite — chart dependency (`envoyGateway.enabled`, default on) |

## Status

| Layer | Status |
|---|---|
| Foundation (namespace, ArgoCD example, chart-testing baseline) | ✅ Shipped |
| Data layer (CNPG, kube-arangodb, Keycloak CR + convergence Job) | ✅ Shipped |
| Service tier (backend + frontend + document-repository + clamav + redis-cache) | ✅ Shipped |
| OPEA AI/ML (six orchestrators + four in-cluster models + NetworkPolicies + endpoint helpers) | ✅ Shipped |
| Agentic tier (agent-service + its Service + the tool-catalog ConfigMap + the backend's routing rows + NetworkPolicy peers) | ✅ Shipped |
| Observability (vmoperator + collector gateway + filelog agent + Grafana CRs) | ✅ Shipped |
| Edge (Envoy Gateway dependency, Gateway API templates, TLS, nginx removed) | ✅ Shipped |
| Keycloak theme at runtime (ConfigMap tarball + initContainer) | ✅ Shipped |
| CI completion (`chart:contract` render-gate, ct full suite on kind) | ⏳ Residual |

## Required Secrets

The chart references the Secrets below by name; it never reads their
values. Operators materialize them by whatever secret backend they use
cluster-wide (SealedSecret, SOPS, External Secrets Operator, HashiCorp
Vault Agent, manual `kubectl apply`, etc.). A missing Secret produces
`CreateContainerConfigError` at pod start.

| Secret | Keys consumed | Used by |
|---|---|---|
| `keycloak-admin-credentials` | `username`, `password` | `Keycloak` CR `bootstrapAdmin.user.secret`; convergence Job `KEYCLOAK_USER` / `KEYCLOAK_PASSWORD` |
| `keycloak-db-credentials` | `username`, `password` | CNPG `Cluster` + `Keycloak` CR `spec.db` |
| `keycloak-proxy-client-secret` | `proxyClient` | convergence Job `KC_PROXY_CLIENT_SECRET` |
| `keycloak-convergence-credentials` | `GENIE_ADMIN_PASSWORD`, `EMAIL_PASSWORD` | convergence Job — the `EMAIL_PASSWORD` row is the realm's SMTP password (the `smtpServer` block always renders, so the Job resolves it on every install) |
| `translation-cache-password` | (the cache password) | backend `TRANSLATION_CACHE_PASSWORD` |
| `arango-root-secret` | `password` | backend `ARANGO_PASSWORD` (wired via explicit `secretKeyRef`, not `envFrom`) |
| `vllm-api-key` | `VLLM_API_KEY`; `HF_TOKEN` | every GPU consumer (backend translation, OPEA orchestrators, in-cluster vLLM/TEI). Two-key contract: the Secret carries BOTH keys — `VLLM_API_KEY` (GPU-node bearer) and `HF_TOKEN` (Hugging Face pulls; gemma is gated). The `HUGGINGFACEHUB_API_TOKEN` env row is an alias that reads the `VLLM_API_KEY` key. |

The convergence Job additionally needs one `data.keycloak.convergence.envSecrets`
row per secret-backed `$(env:VAR)` in `files/genie-realm.yaml` —
five rows, no more: `KC_PROXY_CLIENT_SECRET`, `KC_DATAPREP_CLIENT_SECRET`,
`KC_GRAFANA_CLIENT_SECRET`, `GENIE_ADMIN_PASSWORD`, `EMAIL_PASSWORD`.

## Keycloak configuration

The realm has exactly one owner: `keycloak-config-cli`, run as a Helm
`post-install,post-upgrade,post-rollback` hook Job. The operator's
`KeycloakRealmImport` CR is create-only — a changed `spec.realm` is
ignored while the CR still reports `Done=True`, which leaves a GitOps
pipeline green against a realm that has drifted.

The realm body is `files/genie-realm.yaml`, parameterised by `$(env:VAR)`
placeholders. The chart does not re-render it; it wires the environment
those placeholders resolve from:

| Parameter class | Wiring |
|---|---|
| Deployment values (realm name, `ingress.host`, locale, password policy, mobile client id) | plain `env` on the Job, from chart values |
| Secrets (client secrets, admin password, SMTP password) | `valueFrom.secretKeyRef`, declared in `data.keycloak.convergence.envSecrets` |

A render-time guard (`data.keycloak.failOnPlaceholderSecrets`, default
`true`) fails `helm install` when `data.keycloak.clientSecrets.*` still
holds a `change-me-*` placeholder, so a default install never silently
produces an OIDC client whose secret no consumer in the cluster holds.
CI's `chart:lint` job (which supplies no `envSecrets` rows) and dev / kind
overrides set it to `false`. kcc itself is guarded a second time at
runtime: a `$(env:VAR)` in the realm that the Job does not export fails
the Job pod with an opaque parse error.

### Mail is not optional

`data.keycloak.verifyEmail` and `data.keycloak.resetPasswordAllowed`
default to **true**, the same as the Compose realm
(`KEYCLOAK_VERIFY_EMAIL`, `KEYCLOAK_RESET_PASSWORD`). Both send mail, so
both **fail the render** when `data.keycloak.smtp` is unset — an operator
who runs no mail server says so by setting them `false` in the
environment overlay, where the choice is visible, rather than inheriting
a chart that quietly disables a feature every deployment is supposed to
have. `smtp: null` in `values.yaml` is a placeholder for a value every
real deployment fills in, not a statement that mail is optional.

Which relay an environment uses is that environment's business, and the
two cases look different on purpose:

- a deployment that owns a mailbox names its relay — the compose and
  ansible path reads `EMAIL_*` from `.env` (`smtp.gmail.com`, port 587,
  starttls, auth) and a production overlay names the same thing under
  `data.keycloak.smtp`. Nothing changes in the realm;
- a validation cluster that must not send real mail to real addresses
  points `smtp.host` at a sink that catches the message (the laptop
  overlay runs mailpit for this, and the message stays readable on
  :8025). The feature stays enabled and becomes testable.

Neither case turns the flags off.

Setting `data.keycloak.convergence.enabled: false` (default in the
dev-repo overlays) renders neither the Job nor the realm Secret. The
`Keycloak` CR still renders, so the chart installs an identity tier with
**no realm**: `genie-admin` cannot log in and no client exists. Treat it
as a smoke path, not a working install.

The hook fires on every release. Because every realm parameter reaches
the import through a values-derived `env` or an `envSecrets` row, a
parameter change moves the values digest and triggers the release.
`HelmRelease.spec.upgrade.timeout` bounds the Job — set it to at least
`900s`.

## Migrations

`templates/migrate/db-migrations-job.yaml` is a `pre-install,pre-upgrade`
hook Job (weight 5) that runs the ArangoDB collection / index migrations using the
`genie-ai-db-migrations` image (same registry / tag conventions as the
service images, configurable via `services.backend.migrationsImage`).
Since chart 0.2.272 (#3052) the whole migrate chain is pre-phase —
db-migrations (w5), run-store-migrations (w6), provision-service-users
(w7) — so the collections, the agent store and the per-service ArangoDB
users all exist before any workload rolls, on a fresh install AND on an
upgrade. The migrations are forward-only and irreversible: a rollback of
a 0.2.272+ revision runs the OLD app against a forward-migrated schema,
and no schema-affecting hook re-runs on rollback — schema-restore is a
deploy-time operation, not a hook.

## Pre-install hooks

The chart's pre-install / pre-upgrade hooks run in ascending
`helm.sh/hook-weight` order. Regular resources land only AFTER all hooks,
so anything a hook needs must itself be a lower-weight hook:

1. `-11` — ServiceAccount (hook-owned, `before-hook-creation` — it lingers past the release by design, so the helm-test pod can still bind to it; the weight sits before the pre-upgrade clusterprofile-detect Job, removing the same-weight tie-break from the contract).
2. `-30` — Role + RoleBinding (namespaced, hook-owned, `before-hook-creation` — they linger past the release by design).
3. `-30` — ClusterRole + ClusterRoleBinding (cluster-scoped, hook-owned `before-hook-creation`; they LINGER past the release by design — the helm-test pod's `kubectl get ns` call relies on them after install/upgrade. The `-5` dep-check Job itself makes no API calls at all — it mounts two JSON files — so the only `kubectl get ns` consumers, clusterprofile-detect (-10) and the helm-test pod, all run after `-30` and always find the ClusterRole in place).
4. `-20` — dep-graph ConfigMap (`dependency-graph.json` + `enabled.json`).
5. `-10` — cluster-profile drift detection (pre-upgrade only; emits a Warning Event on namespace-label / render mismatch).
6. `-5`  — dependency-graph validation (services / data require their deps; iterates the `dependencyGraph` map).
7. `-4` / `-3` — arango-bootstrap (#3052): a ConfigMap carrying the rendered ArangoDeployment CR plus a kubectl Job that applies it BEFORE the release resources land, so the operator reconciles the database while the migrate chain runs. The CR renders from one shared helper (`_lib/_arango-deployment-manifest.tpl`) that also feeds the main-manifest resource — no drift; the CR itself stays a regular resource.
8. `-2` — the three migrate egress fences (NetworkPolicies selecting the migrate Jobs' labels; `before-hook-creation,hook-succeeded` — the fence exists exactly while the fenced pods do, delete-then-create inside the -2 hook step at each release's hook phase. Their enforce-by time leans on the pods' own startup latency outrunning the CNI's asynchronous policy programming).
9. `5` / `6` / `7` — the migrate chain: db-migrations, run-store-migrations, provision-service-users (the last creates the per-service ArangoDB users; #2457, #3052).

## Values surface

The umbrella's `values.yaml` groups values by tier. Every entry below is
the current source of truth.

| Tier | Top-level key | Purpose |
|---|---|---|
| Global | `global.imageRegistry`, `global.imagePullSecrets`, `global.toolingArch`, `global.toolingImageRegistry`, `global.kubeletToolsMirror`, `global.progressDeadlineSeconds` | Image + tooling registry knobs; the Deployment progress window (default 1800s) |
| Profile | `clusterProfile`, `clusterProfileReplicas`, `clusterProfileInstances` | `dev` \| `staging` \| `prod`; `sovereign` reserved |
| Pluggable | `pluggable.storageClassName` | PVC storage class; `""` = cluster default |
| Ingress | `ingress.host`, `ingress.scheme` | Public origin; feeds `KC_PUBLIC_ORIGIN` (issuer pin) |
| Observability | `observability.collectorCRName`, `observability.collectorPort` | OTLP exporter endpoint overrides |
| Data | `data.postgres`, `data.arangodb`, `data.keycloak` | Data-layer CRs + Keycloak convergence |
| Services | `services.<backend\|frontend\|documentRepository\|clamav\|redisCache>` | Stateless-tier per-service config |
| OPEA | `opea.enabled`, `opea.gpu`, `opea.<orchestrator>`, `opea.models.<llm\|reranker>.modelId`, `opea.models.cache` | AI/ML tier |
| Agent | `agent.enabled`, `agent.laneSlots`, `agent.server.<image\|replicas\|securityContext\|resources\|env>` | The agentic tier - the governed document-QA agent (the agent-service). ON by default (it is the default answering path); ONE switch (`agent.enabled`) decides both the workload and the backend's routing row. `laneSlots` sizes the admission lane (default 1) |
| Dependency graph | `dependencyGraph.services`, `dependencyGraph.data` | Read by the dep-check hook |

Top-level `namespace` must equal the release namespace (`-n`) — the chart
fails the render otherwise.

## GPU modes

The OPEA tier's GPU backend is a binary choice.

### `opea.gpu.mode=external`

Model endpoints live on a remote GPU node. Set:

```yaml
opea:
  enabled: true
  gpu:
    mode: external
    nodeHost: "https://gpu-node.lan:444"   # required
    paths:
      llm: /llm
      embedding: /embed
      reranker: /rerank
      translation: /translation
      docling: /docling
```

`opeaGpuEndpoint` returns `https://gpu-node.lan:444/llm` (etc.) for each
path. An empty `nodeHost` fails the render — empty strings would reach
the pods as a literal empty-string endpoint and only fail at runtime.

`opeaGpuHostname` strips scheme + port + path and feeds `GPU_NODE_HOST`
to the model-id auto-detection gates.

`opeaSslSkipVerify` returns `"1"` only when `opea.gpu.skipTlsVerify` is
true, which is `OPEA_SSL_SKIP_VERIFY=1` on the five orchestrators. It is
**not** inferred from `nodeHost`: an `https://` endpoint says nothing
about whether its certificate is in the trust store, and Compose —
where the variable exists with the same meaning — defaults it to `0`
and is not derived either. Set it per environment when the GPU node
serves a certificate the trust store does not carry; the alternative is
a model endpoint that answers `CERTIFICATE_VERIFY_FAILED` on every
call.

### `opea.gpu.mode=in-cluster`

vLLM / TEI Deployments are rendered by the chart and the endpoint URLs
point at in-cluster Service names. `opeaGpuEndpoint` returns:

| Path key | Service URL |
|---|---|
| `llm` | `http://vllm.<ns>.svc.cluster.local:8000` |
| `embedding` | `http://tei.<ns>.svc.cluster.local:80` |
| `reranker` | `http://tei-reranker.<ns>.svc.cluster.local:80` |
| `translation` | `http://vllm-translation.<ns>.svc.cluster.local:9031` |
| `docling` | (empty — no in-cluster docling Deployment; dataprep falls back to its in-process docling converter) |

The four model Deployments share a `_model-deployment.tpl` skeleton; they
differ in image, args, port, model-cache mount path, probe thresholds, and
the occasional initContainer or extra env row. All four read from the
shared `opea.models.cache` PVC (ReadWriteOnce — assumes single `gpu=true`
node; multi-GPU clusters need RWX or per-model claims).

## Backend OPEA wiring

The backend's chat and translation endpoints derive from values + OPEA tier state:

- `services.backend.translation.endpoint` empty + `opea.enabled` + `opea.gpu.mode=in-cluster` → defaults to `http://vllm-translation.<ns>.svc.cluster.local:9031`. Otherwise the explicit value wins (point at a remote GPU's translation API). Fully empty → no translation API is named, and the answer is translated by the in-process CPU model.
- A named translation API is **mandatory**: the backend waits for it at startup and refuses to start when it does not answer. It will not fall back to another model — a GPU blip takes the backend down instead of quietly loading ~6 GiB of in-process model. `services.backend.translation.probeTimeoutSeconds` (default 30 s) is the budget for that startup probe; raise it for a cold TLS handshake to a busy GPU node.
- `services.backend.opeaHost` empty + `opea.enabled` → defaults to `chatqna.<ns>.svc.cluster.local`. Empty without `opea.enabled` → no `OPEA_HOST` env row (the BFF's chat route expects a value when the OPEA tier is enabled).
- `services.backend.translation.streamingEnabled` must be a YAML boolean — non-bool values fail the render (`0`, `"0"`, `"false"` are not coerced).

## Per-service environment

Every service takes its environment as a **map**, not a list:

```yaml
services:
  backend:
    env:
      CORS_ALLOWED_ORIGINS: "https://genieai.example.org"
      NODE_TLS_REJECT_UNAUTHORIZED: "0"
```

Helm merges maps key by key, so an overlay that sets one variable keeps
every default the chart declares beside it. A list would be replaced
wholesale, and one overlay value would silently drop the rest. The same
map exists for the OPEA tier under `opea.<service>.env`.

The values the chart sets by default are the ones Docker Compose sets on
the same service: the parity gate (`scripts/ci/config-parity-check.py`, the
`chart:parity` CI job) fails the build when the two surfaces drift. The
differences that ARE the Kubernetes adaptation — the addresses each surface
reaches, the secret delivery, the observability toggle — are declared in
`scripts/ci/config-parity-allowlist.json`, each with its reason, and every
Compose service that has no comparable counterpart is declared there too:
the gate refuses to pass with a service it does not account for.

## Stateless service tier

Renders each enabled entry as a Deployment + Service + default-deny
NetworkPolicy. Probes, resources, security contexts, volumes, and PVCs
all live on `values.yaml` — except redisCache, whose hand-written
template renders the probes itself (edit
`templates/services/redis-cache.yaml`; `services.redisCache.port` moves
the probe commands with the listener).

| Service | `services.<name>` key | Container port | Service port | Default → prod replicas |
|---|---|---|---|---|
| Backend | `backend` | 3000 | 80 | 1 → 3 |
| Frontend | `frontend` | 8090 | 80 | 1 → 2 |
| Document repository | `documentRepository` | 3001 | 80 | 1 → 2 |
| ClamAV | `clamav` | 3310 | 3310 | 1 |
| Redis cache | `redisCache` | 6379 | 6379 | 1 |

Per-service `secrets:` lists mount the named Secret via `envFrom` with
`optional: true` — the chart references Secrets it does NOT create, and
without `optional`, a missing Secret produces `CreateContainerConfigError`
at pod start and the operator can only fix it by hand-creating it,
defeating the chart-driven install path. The backend's `ARANGO_PASSWORD`
is the one exception — wired via explicit `secretKeyRef`, not `envFrom`,
to avoid duplicating the var.

### The agentic tier

`agent.enabled` is the tier's ONE switch, and it decides two things at
once: whether the agent-service workload renders, and whether the backend
routes the agentic branch to it (the backend's `AGENT_ENABLED` row is
DERIVED from the same switch). One knob for one activation is the rule the
architecture decision AD-9 states - two knobs for one activation is the
half-activated deployment the decision exists to prevent, and
`scripts/ci/chart-agent-tier-check.py` fails the pipeline when the two
halves disagree.

ON by default: the agentic path is the default answering path (#3127
Phase 1, ADR agentic-018 R3) and the legacy family is being retired, so a
deployment whose agent tier is off carries NO answering path - the chart
REFUSES that posture ("agent off, legacy retired",
`templates/services/backend.yaml`). The Compose file ships the same posture
(`AGENT_ENABLED=1`). With the tier on, the chart renders:

- the agent-service Deployment (single replica - its admission lane is a
  flock slot pool inside the container, so a second replica would double
  the concurrency the pool bounds), its Service on port 8010, and its
  default-deny NetworkPolicy (ingress from the BFF; egress to the
  document repository, the OKF server, ArangoDB, the model endpoints and
  the collector);
- the tool-catalog ConfigMap, the deployment file that decides what a run
  may call - the bytes are the repo's own `configs/agent/tool-catalog.json`,
  carried by the assets chart and compared against the source by the
  `chart:lint` copy guard;
- the backend's agentic rows (`AGENT_ENABLED`, `AGENT_SERVICE_URL`, and the
  three budget knobs the agent leg reads).

The tier needs the GPU block configured: the model endpoints are derived
from `opea.gpu`, and the render fails BY NAME when the block is not
(`opea.gpu.nodeHost` in external mode, `opea.gpu.mode=in-cluster` for an
in-cluster model). An agent tier with no reachable model is exactly the
deployment that must not come up half-configured. Since the tier is the
default, EVERY install now needs the GPU block configured.

The tier's SIZING is shipped with the chart: the run-budget knobs
(`agent.server.env`), the backend's translation allowances
(`services.backend.env`) and the runtime id (`agent.runtime.id`) carry
reference values, because the deployment configuration is where the size
lives and the code never invents a number. A deployment that sizes its own
runs overrides them one knob at a time; an EMPTY value is a refusal, not a
budget.

**The tool catalog names an MCP upstream the chart does not ship.**
`configs/agent/tool-catalog.json` carries five tools; three of them are
MCP entries pointing at a `scheduler` server. The chart renders no MCP
upstream of its own (the Compose surface's `mock-scheduler` is a demo
dependency of the errand pipeline, dark behind the `agent` PROFILE while
the tier itself is on by default, and the parity gate records it as
not-compared). The
agent rows carry `AGENT_MCP_SERVER_SCHEDULER_URL` empty - the same unset
default Compose ships - and the assembly's own rule costs the entries that
name it: the three scheduler tools are dropped with a LOUD error naming
the knob at startup, never a refusal (the run surface stays up; one
missing demo server must not take a deployment's runs down).

Operators who need those tools DECLARE the upstream under
`agent.mcpServers`, one entry per server name:

```yaml
agent:
  mcpServers:
    scheduler:
      url: http://mock-scheduler:8080/mcp
      port: 8080            # the POD's port - the policy is evaluated after DNAT
      podSelector:
        matchLabels:
          app: mock-scheduler
```

One declaration carries BOTH halves of the upstream, and the chart renders
them together: the agent container's `AGENT_MCP_SERVER_SCHEDULER_URL` row
and the egress rule the agent-service NetworkPolicy needs to reach that
pod on that port. The tier's policy is default-deny and names only the
peers the run surface dials (the document repository, the OKF server,
ArangoDB, the model endpoints, the collector and DNS), so an upstream
declared any other way - a hand-set `AGENT_MCP_SERVER_*_URL` row in
`agent.server.env` - leaves the row reaching the pod while the call is
dropped: on a policy-enforcing CNI the scheduler call becomes a tool
timeout, and the agent refuses every catalog entry naming that server.
That half-wired state is therefore not renderable: a non-empty
`AGENT_MCP_SERVER_*_URL` row in `agent.server.env` that no
`agent.mcpServers` entry declares fails the render, naming the row and
the knob. A declared server's own row comes from the declaration and
supersedes an operator row of the same name, so the URL and the egress
rule cannot disagree. Nothing is left to extend by hand.

### document-repository image requirement

The chart points the document repository at the ClamAV Service
(target host `services.documentRepository.clamavHost`; the port follows
`services.clamav.port`, pinned to 3310 by the render guard), and at Keycloak
for both the JWKS and the expected token issuer
(`KEYCLOAK_EXPECTED_ISSUER`, derived from `ingress.scheme` + `ingress.host`
when the service itself reaches a different origin). Two of those variables
only take effect in an image that reads them:

- `CLAMSCAN_HOST` — an image that drops it dials `localhost:3310`, fails the
  scanner's connection probe at startup and errors on every scan.
- `KEYCLOAK_EXPECTED_ISSUER` — an image without it validates tokens against
  the in-cluster issuer and rejects every token issued at the public origin.

Point `services.documentRepository.image.tag` at an image built from a commit
that carries both. An image older than that fails loudly rather than quietly:
without the first, every upload dies on `clamav.scan.failed` in the log (the
file is written only after the scan returns); without the second, every
request comes back `TOKEN_INVALID`.

### PodDisruptionBudget

A PDB is rendered **only when `replicas >= 2`** for that service. With
baseline `replicas: 1`, no PDB lands until `clusterProfileReplicas.prod`
activates (backend, frontend, document-repository qualify; clamav,
redis-cache stay singletons). Avoids voluntary-disruption blocks
on services that cannot survive a drain.

### CORS

Handled at the edge tier (Envoy Gateway policy); origins derive from
`ingress.host`. No per-service CORS plumbing.

## NetworkPolicy posture

Every rendered service gets a default-deny NetworkPolicy with explicit
allowlists. Two patterns:

**Stateless tier** (`templates/services/*.yaml`): per-service
`podSelector: { genieai.io/component: <svc> }`. Egress uses
port-scoped `ipBlock 0.0.0.0/0` rules for data-tier peers because the
operator-managed peers (kube-arangodb, CloudNative-PG, Keycloak
operator) expose their real pod labels only at runtime; guessed labels
silently block traffic. Backend's egress adds explicit
`podSelector`-scoped rules for document-repository (TCP/3001) and
chatqna (TCP/8888) when the OPEA tier is enabled.

**OPEA orchestrators** (`templates/opea/networkpolicies.yaml`): per-
orchestrator default-deny with ingress allowlists mirroring the real
call graph and egress scoped to the in-cluster peers each orchestrator's
env actually dials. Egress to other orchestrators uses `podSelector`;
egress to the model Deployments uses the `app: <model>` label the
model skeleton writes.

**OPEA model Deployments** (vllm, tei, tei-reranker, vllm-translation;
in-cluster mode only): ingress-only policies. Inference endpoints accept
traffic solely from the orchestrators that call them. Egress stays open
(weights pull, DNS).

**External GPU mode** (`opea.gpu.mode=external` AND `nodeHost` set):
backend + orchestrator egress widens to `0.0.0.0/0` on TCP 443 + 444 for
the GPU node's TLS ports. Port family is intentionally broad — the chart
does not parse the host's URL.

## Observability

The OpenTelemetry Operator collects the `OpenTelemetryCollector` CR and
exposes a Service named `<cr-name>-collector` (default `genieai-collector`,
override via `observability.collectorCRName`). Every service that emits
OTLP gets `OTEL_EXPORTER_OTLP_ENDPOINT` derived from
`templates/_lib/_observability.tpl`:

```
http://<observability.collectorCRName>-collector.<namespace>.svc.cluster.local:<observability.collectorPort>
```

Default port `4318` matches the OpenTelemetry Operator's default
`spec.ports[0].port`. Override `observability.collectorPort` for clusters
that change the operator's listener port (e.g. port collisions on a
shared node).

**The collector CR is rendered only where the operator is.** The
OpenTelemetry Operator is a cluster bootstrap prerequisite, and a cluster
without it cannot map the kind — which aborts the WHOLE atomic Helm
upgrade. So the CR renders only where the operator's CRD is served; where
it is not, the chart records the skip in a ConfigMap
(`<collectorCRName>-prereq`) instead of passing silently, and the next
reconcile brings the collector up as soon as the operator lands.

**The Victoria CRs take `extraArgs`.** `observability.{logs,metrics,
traces}.extraArgs` is rendered onto the VLSingle / VMSingle / VTSingle CR
as `spec.extraArgs`; each key is the flag name WITHOUT its leading dash
(`fs.disableMmap` → `-fs.disableMmap=true`). The logs and traces tiers
default to `fs.disableMmap: "true"` — the remedy the binary names in its
own "cannot mmap" panic, on a node whose filesystems cannot back the
mmap of the index files. The metrics tier carries no mmap default.

## Data layer

| Tier | Operator CR | Default mode |
|---|---|---|
| Postgres | CNPG `Cluster` (`keycloak-db`) | `instances: null` → the profile's count (prod → 3, else 1); an explicit number wins |
| ArangoDB | kube-arangodb `ArangoDeployment` (`arangodb-single` / `arangodb-cluster`) | `mode: single`; cluster on staging + prod |
| Keycloak | `Keycloak` v2beta1 (`keycloak`) | `instances: null` → the profile's count (prod → 2, else 1); an explicit number wins; `RecreateOnImageChange` strategy |

The chart's ArangoDeployment template honors `data.arangodb.mode` ONLY
and does NOT auto-promote on `clusterProfile` changes — kube-arangodb
requires a fresh uninstall + install for mode switches. Operators switch
by editing `data.arangodb.mode`, then running `helm uninstall` +
`helm install`.

The Arango `Service` hostname derives from the mode via
`templates/_lib/_arango-host.tpl`:
- `single` → `arangodb-single.<ns>.svc.cluster.local`
- `cluster` → `arangodb-cluster.<ns>.svc.cluster.local`

`arangoURL` (`templates/_lib/_urls.tpl`) prepends the scheme + port and
feeds backend `ARANGO_URL`.

`data.arangodb.database` feeds `ARANGO_DB` on the backend, the document
repository, dataprep, the retriever and the migrations Job. It defaults to
`_system`, ArangoDB's own database, which exists on a fresh instance — the
Compose deployment uses a dedicated `genie-ai` database instead, and that
difference is declared in `scripts/ci/config-parity-allowlist.json`. Pointing
an existing deployment at another database moves every collection: the
migrations Job creates collections, it does not move them.

## Template helpers (`templates/_lib/`)

| Helper | Signature | Purpose |
|---|---|---|
| `genieai-umbrella.keycloakContextPath` | `include "..." .` | `data.keycloak.httpRelativePath` (default `/auth`) — the single source: the Keycloak CR's `additionalOptions`, both URL helpers and the HTTPRoute `/auth` rules all read it |
| `genieai-umbrella.keycloakInternalURL` | `include "..." .` | `http://keycloak-service.<ns>.svc.cluster.local:8080<context-path>` (backchannel base — token endpoints, JWKS) |
| `genieai-umbrella.keycloakPublicIssuer` | `include "..." .` | `<scheme>://<ingress.host><context-path>` (pinned `iss` claim; must match token `iss`) |
| `genieai-umbrella.arangoURL` | `include "..." .` | `http://<arango-host>.<ns>.svc.cluster.local:8529` |
| `genieai-umbrella.arangoHost` | `include "..." .` | Mode-aware Arango Service name |
| `genieai-umbrella.serviceURL` | `include "..." (dict "root" . "name" "X" "port" "N")` | `http://<name>.<ns>.svc.cluster.local:<port>` |
| `genieai-umbrella.otlpEndpoint` | `include "..." .` | `http://<cr>-collector.<ns>.svc.cluster.local:4318` |
| `genieai-umbrella.opeaGpuEndpoint` | `include "..." (dict "root" . "path" "<key>")` | Mode-aware GPU endpoint (`external` joins `nodeHost` + `paths.<key>`; `in-cluster` returns a fixed `service:port` map) |
| `genieai-umbrella.opeaGpuHostname` | `include "..." .` | Bare host of `opea.gpu.nodeHost` (scheme + port + path stripped; feeds `GPU_NODE_HOST` to model-id auto-detection) |
| `genieai-umbrella.opeaSslSkipVerify` | `include "..." .` | `"1"` when `opea.gpu.skipTlsVerify` is true, else `"0"` (Node `NODE_TLS_REJECT_UNAUTHORIZED=0` analogue) |
| `genieai-umbrella.secretKeyRefEnv` | `include "..." (dict "var" "X" "secret" "Y" "key" "Z" "optional" true)` | One env row as JSON object |
| `genieai-umbrella.gpuApiKeyEnv` | `include "..." (dict "keys" (list "HF_TOKEN" "VLLM_API_KEY"))` | Array of `vllm-api-key` Secret env rows (`HUGGINGFACEHUB_API_TOKEN` alias reads the same `VLLM_API_KEY` key) |
| `genieai-umbrella.serviceDeployment` | `include "..." (dict "name" "X" "component" "X" "Values" .Values ...)` | Standard Deployment body. Per-service call passes `component` at the TOP of the dict (not merged into `.Values`) so `genieai-common.labels` reads it directly |

## Render gates

```bash
# Schema + conventions + cross-references — both must pass.
helm lint charts/genieai-umbrella --strict
make -C charts lint

# Byte-diff operator-facing surface against the previous release.
make -C charts template                       # writes /tmp/genieai-rendered.yaml
diff -u <previous-render> /tmp/genieai-rendered.yaml
```

`values.schema.json` validates operator overrides. `genieai-common`'s
schema is NOT applied here (no `import-values`); keys the umbrella
schema does not declare at the top level (`component`, `nameOverride`,
`fullnameOverride`) pass unchallenged.

## Tests

```bash
make -C charts test          # ct install + helm test against kind
helm test genieai -n genieai
```

The two helm-test pods (`<release>-genieai-umbrella-test-namespace`,
`<release>-genieai-umbrella-test-data-deps`) and the pre-upgrade
cluster-profile detection hook Job all need `kubectl`. The chart no
longer pins an image that ships that binary preinstalled
(`registry.k8s.io/kubectl` is distroless, the `bitnami/kubectl` version
tags were purged); each Pod runs an init container that downloads the
static kubectl binary into a shared `tools` emptyDir and the main
container (alpine) picks it up via the PATH env.

### Air-gapped deployments

The init container downloads the static `kubectl` binary from public
release URLs by default. For air-gapped / sovereign clusters, set
`global.kubeletToolsMirror` to an internal mirror —
`[http[s]://]host[:port 1-65535][/multi/segment/prefix]`, no trailing
slash; the
scheme is optional but LOWERCASE-only (busybox wget rejects
mixed-case schemes; scheme-less makes wget use plain HTTP against the
local proxy) and the init container appends the well-known release
path (`/release/v1.33.0/bin/linux/<arch>/kubectl`). The init
container verifies the download against the release's sha256, PINNED
in the chart (busybox wget performs no TLS certificate validation and
the CDN intermittently drops its handshakes — a fetched checksum file
failed the install twice; the pinned literal needs no second fetch).
The mirror must serve
that path from its base URL — the chart does not fall back to upstream
when the mirror is unreachable.

## Secrets backend

The chart is **agnostic to the secret mechanism**. Service deployments
declare the Secret names they consume via `envFrom` (`secrets: [{name: <secret-name>}]`
lists under each `services.<svc>.secrets` and `data.<tier>.secrets`
block); operators materialize the Secret in the target namespace by
whatever mechanism they use cluster-wide (SealedSecret, SOPS-decrypted
Secret, External Secrets Operator, HashiCorp Vault Agent, manual
`kubectl apply`, etc.). The chart does not endorse, require, or assume
any particular mechanism.

## Per-environment overlay

Apply per-env config via `genie-ai-deploy/overlays/<cluster>/<env>/values.yaml`.
See that directory's `README.md`.