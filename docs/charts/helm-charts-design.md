# GENIE.AI Helm Charts — Design Spec

**Author:** Superpower brainstorming + bmad-party-mode panel
**Date:** 2026-10-08
**Status:** Historical design of record — the draft the chart was built from

> **Read [`migration-status.md`](migration-status.md) first.** It is the
> live map of what shipped, what was superseded and what remains; this
> document is the design as it was written before the build, so parts of it
> never happened and parts of it changed. Where the two disagree, the
> status map is right.

---

## 1. Goals

Ship a Helm-based deployment of GENIE.AI on any CNCF-conformant Kubernetes cluster (1.33+), with:

1. **One-command install** — `helm install genieai-genie charts/genieai-umbrella` brings up the entire GENIE.AI stack in a single transaction.
2. **Pluggable infrastructure choices** — secrets delivery, ingress controller, storage class, container runtime are all values-driven; no chart-level rebuild required.
3. **Operators-first for stateful services** — PostgreSQL via CloudNativePG, ArangoDB via kube-arangodb, Keycloak via the official operator, observability stack via vmoperator. The chart consumes these as Helm `dependencies` with `condition:` toggles.
4. **Phased migration compatibility** — the chart can be installed partial-by-partial (per group) so a phased group-by-group cutover from Docker Swarm is supportable.
5. **Multi-environment values layering** — `values.yaml` (default), `values-<env>.yaml` (dev/staging/prod/sovereign) for env-specific overrides; no chart forks per env.
6. **Tested in CI** — `helm lint --strict`, four `helm template` renders, `kubeconform`, the NetworkPolicy cross-check, the Compose↔chart parity gate, the values schema check and a CRD validation against a kind cluster run on every push. `ct lint` / `ct install` and `helm-docs` are NOT wired to a pipeline: the ct suite runs locally through `charts/Makefile` (it needs a kind cluster), and the chart READMEs are hand-written. There are no status badges on `charts/README.md`.

## 2. Non-Goals

- **GitOps choice** (ArgoCD vs Flux) — chart must satisfy any GitOps engine that consumes Helm. We do not pick. Pilot target: `ArgoCD` per user habit; written so Flux also works.
- **K8s distribution choice** (AKS/EKS/GKE/on-prem/k3s/RKE2) — chart assumes CNCF-conformant cluster. Distribution-specific work is **out of scope**; documented, not authored.
- **Continuous secret rotation** beyond TLS certs — secrets delivery is pluggable; auto-rotation across all backends is not a v1 problem.
- **Disk image authoring** (`genie-ai-overlay/` Dockerfile maintenance) — out of scope. Chart consumes pre-built images referenced by tag.
- **Mobile Flutter build pipeline**, **frontend Vue build pipeline**, **backend Node build pipeline** — unchanged. Chart deploys pre-built artefacts.
- **Multi-cluster** (federated, replicated, hub-spoke) — single-cluster per `helm install` only. Multi-cluster is a future epic.
- **Auto-scaling based on AI/ML workload characteristics** — manual replica sizing for v1. KEDA/HPA is a v2+ concern.

## 3. Chart topology

```
genie-ai/
├── charts/
│   ├── genieai-common/                # Library chart (reusable templates + helpers)
│   │   ├── Chart.yaml
│   │   ├── templates/
│   │   │   ├── _deployment.tpl       # standard 3-replica-style Deployment
│   │   │   ├── _service.tpl          # standard Service + serviceMonitor toggle
│   │   │   ├── _configmap.tpl        # env-on-ConfigMap pattern
│   │   │   ├── _pvc.tpl              # PVC + storageClassName + accessModes
│   │   │   ├── _networkpolicy.tpl    # default-deny + per-tier allowlist
│   │   │   ├── _serviceaccount.tpl   # dedicated SA + RoleBinding
│   │   │   └── _helpers.tpl          # name/fullname/labels/selectors/annotations
│   │   ├── values.schema.json        # JSON schema for values validation
│   │   └── README.md
│   ├── genieai-assets/               # Cargo chart (realm, theme tarball, dashboards as FILES, no templates)
│   ├── genieai-identity-assets/      # Own release: the Keycloak theme ConfigMap, out of the umbrella snapshot (#3061)
│   └── genieai-umbrella/             # Umbrella chart (single install, 28 services)
│       ├── Chart.yaml                # depends on genieai-common + operators-as-deps
│       ├── values.yaml               # DEFAULTS only (chart is generic + org-shareable)
│       ├── templates/
│       │   ├── _data-deps/           # CloudNativePG Cluster, kube-arangodb, etc.
│       │   ├── _services/            # 26 app-tier Deployments+Services+NetworkPolicies
│       │   ├── _ingress.yaml         # Gateway resource (Envoy Gateway by default)
│       │   ├── _secrets.yaml         # external secrets wrapper
│       │   └── _namespace.yaml
│       ├── tests/
│       ├── ci/
│       └── README.md
├── deploy/
│   ├── ansible/                      # existing Swarm Ansible (unchanged)
│   └── environments/                 # K8s per-env config (NEW in this epic)
│       ├── base/                     # Kustomize base (mirrors Helm defaults)
│       ├── dev/                      # k3s single-node dev
│       │   ├── kustomization.yaml    # patches over base + values files ref
│       │   └── values-override.yaml  # env-specific Helm values
│       ├── staging/
│       ├── prod/
│       └── el-salvador/              # high-customization env (uses release/el-salvador branch)
│           ├── kustomization.yaml
│           ├── values-override.yaml
│           └── sovereign-patches.yaml  # air-gap, FIPS, sovereign DNS, etc.
├── _bmad-output/                     # existing BMAD artefacts (unchanged)
├── site/                             # docs site (unchanged)
└── (rest of the repo unchanged)
```

`genieai-common` is a library chart (`type: library` in Chart.yaml). It provides templating primitives consumed by `genieai-umbrella` via `dependencies:`. **AMENDED 2026-10-09 (execution finding, see `docs/charts/plan-defects.md` Wave 8):** no `import-values` — Helm 4 injects the reserved `global` key into every subchart's coalesced values, which the library schema's `additionalProperties: false` rejects; template definitions are callable from the consuming chart without it. Subordinate umbrellas (e.g. `genieai-edge` for sovereign deployments) can also consume `genieai-common` later without duplicating template files.

**Per-env config lives OUTSIDE the chart** in `deploy/environments/<env>/`. Rationale: the chart stays generic + org-shareable; env config is project-specific and has its own evolution cadence (el-salvador gets 10× more changes than `prod`). Mirrors the Ansible convention of `group_vars/<env>/` for env config sitting beside deployment code.

## 4. Dependency model

**AMENDED at data-layer execution (2026-10-09):** ALL operator controllers with cluster-scoped CRDs are **cluster bootstrap prerequisites, NOT chart dependencies** — cloudnative-pg (CNPG), kube-arangodb, and sealed-secrets joined keycloak-operator and gpu-operator in that posture. Rationale: these controllers watch the whole cluster; the per-env model (§13.1: one namespace per environment, one cluster) would deploy N competing controllers per cluster — the sealed-secrets keypair fight (decrypt races, overwritten derived Secrets, cross-controller Synced=False) is the worst case but CNPG/kube-arangodb duplicate operators have the same shape. The chart renders ONLY the custom resources the operators manage; the `data.*.enabled` / `secrets.*.enabled` values keys remain as CR gates. Chart.yaml's only Helm dependency is the local `genieai-common` library; `Chart.lock` is committed (reproducible), vendored tarballs stay gitignored.

| Helm dep | Repo | Version constraint | Default `condition:` | Pulled iff |
|---|---|---|---|---|
| `genieai-common` | local file:// | `~> 0.1.0` | unconditional | always |

**Cluster bootstrap prerequisites (NOT chart dependencies)** — installed once per cluster before `helm install`:

| Prerequisite | Install path | Version | Notes |
|---|---|---|---|
| keycloak-operator | OLM / static YAML per keycloak.org | operator 26.x | chart renders Keycloak + KeycloakRealmImport CRs |
| cloudnative-pg (CNPG) | helm/OLM per cloudnative-pg docs | operator 1.30.x (chart line 0.29.x equivalent); any operator whose CRD serves `postgresql.cnpg.io/v1` works — the bootstrap pins chart 0.22.0 (operator 1.24.0) | chart renders the Cluster CR |
| kube-arangodb | helm/static manifests per arangodb docs | 1.4.x | chart renders the ArangoDeployment CR |
| sealed-secrets | helm (bitnami repo) / static YAML | controller ≥ 0.40.0 (chart line 2.20.x equivalent) | cluster-wide keypair; ONE controller per cluster, always |
| gpu-operator | OLM / NVIDIA static YAML | v25.x | chart only schedules onto GPU nodes (`ai.gpu.*`) |
| external-secrets-operator (ESO) | `https://charts.external-secrets.io` | `~> 0.10.0` (CRD shape changed 0.9→0.10) | only when `pluggable.secretsBackend: externalSecrets` is exercised |
| victoria-metrics-operator | `https://victoriametrics.github.io/helm-charts` | `~> 0.68.0` | single chart provides ALL CRDs: VMSingle/VMCluster, VLSingle, VTSingle, VMAgent, VMServiceScrape, VMRule… |
| opentelemetry-operator | `https://open-telemetry.github.io/opentelemetry-helm-charts` | `~> 0.124.0` | profile-gated |
| cert-manager | `https://charts.jetstack.io` | `~> 1.21.0` | if `ingress.tls.issuer: cert-manager` |
| envoy-gateway | `https://gateway.envoyproxy.io/charts` (or local OCI) | `~> 1.9.0` | if Envoy Gateway chosen |
| Flux (optional GitOps), Velero (opt-in backups) | per their docs | — | never chart deps |

The chart's README documents this table as the operator-facing prerequisite checklist.

**Version-pin discipline (`~>` for CRD owners)**: CRD schemas change between minor releases for `cloudnative-pg`, `kube-arangodb`, `keycloak-operator`, `external-secrets-operator`, and `vmoperator`. `>= X.Y.Z` allows silent breaking changes in CRD shape between patch bumps; `~> X.Y.Z` constrains to the same minor. `~>` is mandatory for these. **Off-CRD deps** (GPU operator, cert-manager, gateway) tolerate `~>` less strictly but use it for reproducibility.

**ESO controller `~> 0.10.0`** (separate from keycloak-operator pin) — the ExternalSecret CRD shape changed in 0.9→0.10. Pin strictly.

**No `appVersion:` chaos** — each dep's `appVersion` propagates via its own chart; umbrella's `appVersion` = chart version, **not** GENIE.AI app version (semver divide between chart layout and product release).

## 5. Values schema (umbrella)

Top-level keys in `values.yaml`. JSON schema in `genieai-common/values.schema.json`.

```yaml
# genieai-umbrella values schema — v1
namespace: genieai
releaseName: ""           # let helm set this

global:
  imageRegistry: ""       # default "" = docker.io; plugable for sovereign/airgap
  imagePullSecrets: []
  imagePullPolicy: IfNotPresent

pluggable:
  # =========================================================================
  # DEPRECATED in v1 — `pluggable.secretsBackend` is informational only.
  # Canonical config in v1 lives under `secrets.<backend>.enabled`:
  #   secrets.sealedSecrets.enabled: true      # default; what Plan 2 renders
  #   secrets.eso.enabled: false               # plug-point, future
  #   secrets.secretProviderClass.enabled: false # plug-point, future
  #
  # `pluggable.secretsBackend` value here is read ONLY for deprecation
  # warnings at install time. It does NOT toggle condition: keys in
  # Chart.yaml (those use `secrets.<backend>.enabled`).
  # =========================================================================
  secretsBackend: sealedSecrets     # DEPRECATED — see above
  ingressClassName: envoy           # envoy | nginx-fabric | traefik
  storageClassName: ""              # default = cluster default
  containerRuntime: containerd      # containerd (K8s 1.24+ standard)

data:
  postgres:
    enabled: true
    storageSize: 10Gi
    instances: 3                    # HA
  arangodb:
    enabled: true
    storageSize: 50Gi
    mode: cluster                   # single | cluster
  keycloak:
    enabled: true
    realmImport: true               # apply KeycloakRealmImport CRs

observability:
  enabled: false                    # profile-gated default off
  metrics: { enabled: false, retention: 30d }
  logs:    { enabled: false, retention: 30d }
  traces:  { enabled: false, retention: 30d }
  otel:    { enabled: false }

ingress:
  enabled: true
  className: envoy
  host: genieai.local
  tls:
    enabled: true
    issuer: cert-manager            # cert-manager | external | none
    secretName: ""                  # use cert-manager annotation if empty

services:
  backend:           { enabled: true, replicas: 1, resources: {...} }
  frontend:          { enabled: true, replicas: 1, resources: {...} }
  documentRepository: { enabled: true, replicas: 1 }
  nginx:             { enabled: true, replicas: 1 }
  # ... 21 more service entries, each `{enabled, replicas, resources, ...}`

gpu:
  enabled: false                    # require `services.*` group 6 to be flagged
  nodeSelector:
    nvidia.com/gpu: present

migration:
  swarmFallback: false              # dual-stack bridge to legacy Docker Swarm
  swarmEndpoint: ""                 # if true, app tier routes partly to Swarm
```

**Per-service entry shape**:

```yaml
services:
  backend:
    enabled: true
    replicas: 2
    image:
      repository: genieai-backend
      tag: latest
    resources:
      requests: { cpu: 100m, memory: 256Mi }
      limits:   { cpu: 1,    memory: 1Gi }
    env: []                         # raw list; `_env-from-secret` helper resolves
    secrets: []                     # names in `secretsVault.genieai`
    pvc: null                       # optional PVC mount spec
    probes: { readiness: httpGet, liveness: httpGet, startup: null }
    podDisruptionBudget: { minAvailable: 1 }
    serviceMonitor: false           # if observability enabled, attach Prometheus scrape
```

### 5.1 Dependency graph + pre-install validation

Services and data layers have **declared dependencies** that must be satisfied before install. The chart ships `genieai-umbrella/templates/_lib/dependency-graph.yaml`:

```yaml
# Each entry: <service> requires <other-services-and-data-enabled>
dependencies:
  services:
    backend:           [data.arangodb, keycloak]
    frontend:          [services.backend]            # SPA calls BFF
    documentRepository:[services.backend]            # shared auth chain
    clamav:            []                            # standalone
    redis:             []
    vllm:              []
    tei:               []
  data:
    postgres:          []
    arangodb:          []
    keycloak:          [data.postgres]
  observability:
    otel:              [observability.metrics|observability.logs]  # otel only useful if data sink exists
```

Pre-install validation is a **chart hook** (a Job in `templates/hooks/pre-install-dependency-check.yaml`) that reads two hook-mounted ConfigMaps the chart renders — `dependency-graph.json` and `enabled.json` (flattened service/data toggles, fail-safe `false` defaults) — and verifies:

1. Every `services.<X>.enabled: true` has its declared dependencies `enabled: true`.
2. If a user disables a dependency (e.g., `data.arangodb.enabled: false` with `services.backend.enabled: true`), the Job **fails** with a clear error listing the missing deps.
3. ClusterProfile is **auto-detected** when the Job runs (looks for `genieai.io/cluster-profile` label on the namespace); if profile=`prod` and `observability.enabled: false`, Job warns (but does not fail) — operators can override via annotation `genieai.io/skip-observability-warning: "true"`.

CI runs the same Job in dry-run mode on every MR that touches `charts/` or `deploy/environments/`. Fail-fast at PR review.

### 5.2 ClusterProfile-based defaults

**Mechanism**: `clusterProfile` is a value that drives chart-derived defaults (CNPG instances, arangodb mode, replicas, observability default). Two ways to set:

1. **`values.yaml` (default `dev`)**: operator passes `--set clusterProfile=prod` at install.
2. **Pre-upgrade drift hook (`templates/hooks/pre-upgrade-clusterprofile-detect.yaml`)**: reads the namespace label `genieai.io/cluster-profile=dev|staging|prod` and, when it differs from the profile this release renders, emits a Kubernetes `Event` of type `Warning` `reason: ClusterProfileDetected` and warns on stderr. The hook is ADVISORY — it never blocks the upgrade. It runs on upgrade only (there is nothing to drift from on a first install), and it does NOT mutate Helm-rendered values and does NOT write any annotation — Helm does not re-render mid-install, and Helm releases do not have annotations in the K8s object sense (only Secrets/ConfigMaps do).

**Who owns the label**: the ENVIRONMENT, not the chart. The chart does not render the Namespace at all (the deploy repo's namespace Kustomization owns it, and a plain `helm install` creates the namespace without the label). The deploy repo's overlay sets the label to its own `clusterProfile`, and that is the pair the hook compares. An install without the deploy repo always takes the hook's advisory "label absent" branch.

**Practical consequence**: auto-detection is **decorative** — the namespace label feeds the drift warning, but the chart's CNPG instances / Arango mode are determined by what the operator passed to `helm install`. Labeling the namespace after install changes the next **upgrade** (if `--set clusterProfile=...` is also passed), not the current install.

For an operator to make auto-detection authoritative, the operator must ALSO pass `--set clusterProfile=$(kubectl get ns $NS -o jsonpath='{.metadata.labels.genieai\.io/cluster-profile}')` at install time. The hook's job is to make that workflow more discoverable (via the Event), not to bypass Helm's rendering model.

```yaml
# ClusterProfile from label on namespace
# genieai.io/cluster-profile=dev|staging|prod|sovereign
# Mutually exclusive with values.yaml bootstrapping until first install.
# Without `--set`, the chart renders with `clusterProfile: dev` defaults
# regardless of the namespace label.

clusterProfile: dev  # set by helm install --set, not auto-detected at runtime
```

When `clusterProfile: prod`:
- `data.postgres.instances: 3`
- `data.arangodb.mode: cluster`
- `keycloak.replicas: 2`
- `replicas.*: 2` minimum for stateless services

When `clusterProfile: dev`:
- `observability.enabled: false` (default)
- `data.postgres.instances: 1`
- `data.arangodb.mode: single`
- `replicas.*: 1`

When `clusterProfile: sovereign`:
- `pluggable.secretsBackend: sealedSecrets` (matches v1 ship; future `externalSecrets` toggles this)
- `pluggable.ingressClassName: envoy`
- `pluggable.storageClassName: ""` (operator-determined)
- `ingress.tls.issuer: cert-manager` with DNS-01 to sovereign DNS

## 6. Pluggability surface

Each pluggable point has a values key, a `_lib` template that branches on it, and a documented backend. Implementing a backend means writing one or two template files; no chart-level rewrite.

| Plug point | Values key | Default backend | Backends supported (v1) |
|---|---|---|---|
| Secrets delivery | `pluggable.secretsBackend` | `sealedSecrets` | `sealedSecrets` (default; chart ships Bitnami-published sealed-secrets helm chart), `externalSecrets` (ESO with Vault), `secretProviderClass` (Azure CSI). Single-backend ship per YAGNI, plug-point design documented for future backends. |
| Ingress | `pluggable.ingressClassName` | `envoy` | `envoy` (Envoy Gateway), `nginx-fabric` (NGINX Gateway Fabric), `traefik` |
| TLS issuer | `ingress.tls.issuer` | `cert-manager` | `cert-manager`, `external` (cert volume), `none` |
| Storage class | `pluggable.storageClassName` | cluster default | cluster-default, SC name, empty = dynamic provisioning |
| Image registry | `global.imageRegistry` | `docker.io` | any OCI-compliant registry |
| Container runtime | `pluggable.containerRuntime` | `containerd` | `containerd` (1.24+ standard), `cri-o` |

For each plug point, the chart ships a **default backend's templates**, with the plug-point design (template directory per backend + a `when:` clause in `_helpers.tpl`) ready for new backends without chart-level rewrite. **New backends** are added to template directories under `_lib/<plugpoint>-<backend>/` and registered in `when:` clauses.

### 6.1 Migration path between secrets backends

Switching `pluggable.secretsBackend` between installs (`externalSecrets` → `sealedSecrets`, etc.) leaves the prior backend's CRs (`ExternalSecret`, `SealedSecret`, `SecretProviderClass`) in the cluster. The chart does not delete them on uninstall or swap. Manual reconciliation needed.

**Secret-backend switching playbook** — NOT WRITTEN. The doc planned as
`docs/charts/secrets-migration.md` was never authored; the transitions it
would have covered are recorded here for the record (the chart ships only
the `sealedSecrets` backend today, so none of these transitions is
reachable without adding the other backends first):

- `externalSecrets → sealedSecrets`: Vault paths stay the same; on next deploy, ESO controllers offline the synced K8s Secrets, then `kubeseal`-encrypted files rotate in. Rollback within 24h if Vault path reconciliation fails.
- `externalSecrets → secretProviderClass`: AKV targets must already exist; chart's `templates/_lib/secrets-aks-spn/` references the AKV URI; manual `kubectl delete externalsecret,secretstore` first.
- `secretProviderClass → externalSecrets`: AKV vault setup required; chart does not auto-create Vault roles.

**Upgrade-time hook** (`pre-upgrade-secrets-reconcile` Job) reads `pluggable.secretsBackend` (new) vs the label `genieai.io/secrets-backend` (last deployed) on the release, and **fails** the upgrade if they differ without an annotation `genieai.io/acknowledge-secrets-migration: "<from>→<to>"`.

### 6.2 Single-backend ships; document others as plug-points

Per YAGNI discipline (Code Review pass, Y2): the chart ships only **`sealedSecrets`** rendered (per §6 table and §8 — v1's default and only backend). Templates for `externalSecrets` (ESO) and `secretProviderClass` (Azure CSI) are **not yet authored**; the plug-point design is sketched in this section (the doc planned as `docs/charts/pluggable-backends.md` was never written) so a later MR can add them. This avoids premature template triplication while preserving the pluggability surface area. (An earlier draft of this paragraph named `externalSecrets` as the shipped backend — inverted; corrected.)

## 7. Component surface (app tier, 28 services)

Service inventory from the existing Swarm `docker-compose.yaml` (surveyed 2026-10-08). Each service in the chart gets:
- a `services.<name>` toggle block in values
- a `<name>-deployment.yaml` template under `templates/services/`
- a `<name>-service.yaml` template
- a `<name>-networkpolicy.yaml` (default-deny + explicit allowlist)
- an entry in `tests/connectivity_test.yaml` if `enabled: true`

**Group 5 (stateless app, move first)**: backend, frontend, document-repository, nginx, clamav.

**Group 2 (cache, ephemeral state)**: redis.

**Group 1 (observability)**: victoria-{metrics,logs,traces}, opentelemetry-collector (gateway + agent), grafana (via grafana-operator). **No tempo-proxy**: VictoriaTraces implements the Tempo HTTP API natively (verified 2026-10-08, `docs.victoriametrics.com/victoriatraces/querying/grafana/`), so Grafana's Jaeger datasource queries VT directly — the Swarm `tempo-proxy` service is a vestige and is NOT ported.

**Group 4 (identity)**: keycloak, postgres cluster (CloudNativePG) — **mirror before cutover**.

**Group 6 (AI/ML)**: vllm, vllm-translation-guardrail, tei, **tei-reranker / reranker** (Swarm service `tei_reranker` per `docker-compose.yaml`; env var `TEI_RERANKING_ENDPOINT=http://tei_reranker:80`), chatqna-xeon-{backend,ui,nginx}, embedding, reranker, textgen, translation, guardrail, dataprep-arango-service, retriever-arango-service.

**Group 3 (vector DB, last)**: arangodb.

**Count**: 28 services total (Group 5=5 + Group 2=1 + Group 1=5 + Group 4=2 + Group 6=14 + Group 3=1). `redis` lives in Group 2 (cache role; the Swarm service is `redis-cache`, consumed by the backend via the `TRANSLATION_CACHE_*` env prefix); it is **not** duplicated into Group 5, but its chart templates, values entry (`services.redisCache`) and `TRANSLATION_CACHE_PASSWORD` secret are authored by the service-tier plan alongside the backend (its sole consumer). `tei_reranker` is rendered as a single service in Group 6 (Swarm calls it `tei_reranker`; chart uses kebab-case `tei-reranker` with the Swarm service name preserved via Helm template variables). Services like `httpService` do not appear in current Swarm and are scoped to a later epic if reintroduced.

Each group's chart enabling is independent. Day 0 install: `data.postgres.enabled=false data.arangodb.enabled=false services.*.enabled=true` for a partial install pattern during phased migration.

## 8. Secrets model

**Sole pattern**: chart does NOT bake secrets into templates. Every secret reference resolves at runtime via a pluggable backend.

**Default (`pluggable.secretsBackend: sealedSecrets`)** — **v1 ships sealedSecrets templates only** (YAGNI per §6.2 single-backend principle):

`SealedSecret` CRs (per required secret) reference the in-cluster controller. Encrypted blobs ship in Git; controller decrypts on the cluster using its in-memory private key.

- Helm dep: `sealed-secrets/sealed-secrets` chart at `https://bitnami.github.io/sealed-secrets` (the org-migrated chart repo; `bitnami/sealed-secrets` README is authoritative for this URL). Version pin `~> 2.20.0`. **NOTE: earlier drafts of this spec cited CVE-2026-22728 and CVE-2026-59341 as anchors for the 2.20.0 pin. These CVE IDs are NOT verified — the upstream sealed-secrets advisory feed and NVD should be checked at adoption time. The `~> 2.20.0` pin stands; the CVE narrative is removed pending verification.**
- `SealedSecret` resources per service / data dependency. Each resource references the controller's public key during `kubeseal` encryption (offline workflow).
- Service envFrom:
  ```yaml
  envFrom:
    - secretRef:
        # PLAIN secret names — the chart renders SealedSecrets with these
        # exact names (keycloak-client-secret, arango-root-secret, ...);
        # fullname-prefixing the ref would match no rendered Secret.
        name: {{ .service.secretName }}
  ```

**Rotation story (HONEST — replacing earlier fabricated claims)**:
- **Cluster master key**: rotation is **operator-initiated**, NOT auto-rotating. Workflow:
  1. `kubeseal --fetch-cert --controller-name sealed-secrets > pub-cert.pem` (capture public)
  2. **F7 fix** (per round-8 review): there is NO `kube-secrets-rotate` in-Pod command. The real workflows are:
     a. Controller flag `--key-renew-period=720h` at startup (auto-renewal of the in-memory controller key — **renewal of in-controller key material**, NOT rotation of cryptographic secrets on disk), OR
     b. One-shot rotation: restart the controller with a fresh key by re-sealing every committed SealedSecret with the new public cert, then atomically swap the controller's key (the standard pattern: `kubectl rollout restart` after `kubeseal --fetch-cert` against the NEW controller)
  3. Pull the new public cert; **re-encrypt every committed SealedSecret** with the new public key, otherwise older ciphertexts become invalid (drift detection hook, Plan 2 Task 11, catches this).
- **Service-token secrets** (the actual K8s `Secret` resources): manual. To rotate, re-encrypt with `kubeseal --cert pub-cert.pem --scope cluster-wide --name secret-name` and commit. (F6 fix: `--scope namespace` is NOT a valid scope; real values are `strict` (default) | `namespace-wide` | `cluster-wide`.)
- **Audit**: Git history records who/what/when for each `SealedSecret` change. Sufficient for sovereignty P0; not equivalent to Vault's audit device for compliance attestations.

(An earlier draft of this section claimed "v0.40.0 auto-rotates cluster master key every 30 days by default"; that claim was based on a verifier's paraphrase of release notes that did not survive a second review. The accurate position above supersedes it.)

**Operational workflow** (sovereign / air-gap):
1. CI/dev holds the cluster public key (fetched via `kubeseal --fetch-cert` against the cluster or downloaded from controller Service).
2. Engineer runs `kubeseal --cert pub-cert.pem --context=kubeseal-staging --scope cluster-wide --name secret-name` locally to produce an encrypted blob.
3. Encrypted blob committed in Git under `deploy/environments/<env>/secrets/<name>.yaml`.
4. `helm install` re-renders the chart; controller decrypts on next sync, K8s Secret materialises.
5. Rotation: pull latest cert, re-encrypt, commit, deploy.

**Single-backend ship (per §6.2)**:
- **v1**: ONLY `sealedSecrets` rendered as actual templates. Spec sections + plug-point design are documented for the others.
- **Why this matters**: §4 dep table lists sealed-secrets, §6 pluggability surface mentions both `externalSecrets` and `sealedSecrets` as plug-points. **§6.2 explicitly limits v1 templates to sealedSecrets**. Reviewing code that adds `ExternalSecret` resources is off-spec until §6.2 changes.

**Fallbacks (documented, NOT shipped in v1 — plug-point design per §6.2)**:
- `secretsBackend: externalSecrets` — chart would ship `ExternalSecret` CRs; requires HashiCorp Vault + auditor + rotation policy. Deferred to whoever needs it.
- `secretsBackend: secretProviderClass` — chart would ship Azure CSI `SecretProviderClass`; requires AKS + AKV. Deferred.

**Migration input**: 13 secrets required (after Kong removal drops `kongDbPassword` — decision 7). The `.env`-style key names from the current Swarm stack map to K8s `Secret` names rendered by the chart as follows:

| `.env` key name | K8s `Secret` resource name | Rendered in plan | Notes |
|---|---|---|---|
| `arangoPassword` | `arango-root-secret` (key `password`) | Plan 2 (data layer) | ArangoDB root password |
| (Arango JWT signing key) | `arango-jwt-secret` (key `password`) | Plan 2 | Arango internal JWT signing key |
| `postgresPassword` | _(unused after `data.postgres.enabled=false`)_ | — | Dropped with Kong removal |
| `kongDbPassword` | _(unused)_ | — | Kong removed (decision 7) |
| `keycloakDbPassword` | `keycloak-db-credentials` (key `password`) | Plan 2 | keycloak user's role password on CNPG `keycloak-db` cluster |
| `keycloakAdminPassword` | `genie-admin-credentials` (key `password`) | Plan 2 | KeycloakRealmImport `genie-admin` user |
| `keycloakClientSecret` | _(TBD)_ | Plan 3 (frontend SPA client secret) | Rendered under `keycloak` component |
| `keycloakProxyClientSecret` | _(TBD)_ | Plan 5 (AI/ML OPEA microservices) | `proxy` client for service-account auth |
| `kcDataprepClientSecret` | _(TBD)_ | Plan 5 | dataprep client's secret |
| `genieAdminPassword` | (same as `keycloakAdminPassword`) | — | alias for the Keycloak `genie-admin` user |
| `emailPassword` | _(TBD)_ | Plan 3 | SMTP password for admin notifications |
| `grafanaAdminPassword` | _(TBD)_ | Plan 4 | Grafana admin user |
| `kcGrafanaClientSecret` | _(TBD)_ | Plan 4 | Grafana OIDC client secret for SSO |
| `huggingFaceHubToken` | `huggingface-hub-token` (key `HUGGING_FACE_HUB_TOKEN`) | Plan 3 | Model pulls (vLLM/TEI) |
| `VLLM_API_KEY` | `vllm-api-key` (key `VLLM_API_KEY`) | Plan 5 | GPU-node bearer auth — consumed by backend, tei, reranker, retriever, chatqna |
| `TRANSLATION_CACHE_PASSWORD` | `translation-cache-password` (key `TRANSLATION_CACHE_PASSWORD`) | Plan 3 | Redis translation-cache auth (consumed by backend + redis-cache) |

The mapping is **deliberately bijective**: each K8s `Secret` resource name maps back to exactly one `.env`-style key name (or none if K8s-only). Operators can grep the chart tree for any `Secret` name and trace back to its origin via this table. Spec §8 lists the .env-side keys; this table is the canonical K8s reference.

(Operators migrating from Swarm run `env | grep <key>` and `kubectl get secret <kss-name> -o jsonpath='{.data.password}' | base64 -d` to confirm parity.)

## 9. Ingress + TLS

**Default**: Envoy Gateway (`Gateway` + `HTTPRoute` resources).

- Requires **K8s ≥ 1.33** (Envoy Gateway v1.9 support matrix — user-confirmed bump 2026-10-08).
- CORS + rate limiting via Envoy Gateway policies (replaces the removed Kong plugin surface — audit decision 7).
- `Gateway` listens on 80/443 with TLS termination.
- `HTTPRoute` for `/api/*` → backend:3000 service (Kong REMOVED — audit decision 7).
- `HTTPRoute` for `/*` → nginx:80 service (frontend SPA).
- TLS via `cert-manager` ClusterIssuer (default) for internet-reachable CAs. Sealed Secrets does not directly cover TLS certs; for offline sovereign deploys, certificates are pre-baked into a `Secret` and the chart's `values-override.yaml` references them via `secretName` (no `cert-manager` resource emits).

**Fallback**: `nginx-fabric` for teams that need NGINX semantics; `traefik` if user fancies it.

**Underlying relay**: Gateway API resources are the public abstraction; concrete Gateway impl is a `parametersRef` on the Gateway spec.

## 10. Observability stack

Explicit values only. **`observability.enabled` defaults to `false` for every profile** — profile-driven auto-enablement was dropped (deliberate, observability plan round-7): overlays for staging/prod/sovereign set `observability.enabled: true` in their `values-override.yaml`, keeping the knob visible in per-env config instead of hidden in template logic.

When on:
- `vmoperator` deploys `VMSingle`/`VMCluster`, `VLSingle`, `VTSingle` (all single-node for dev; cluster for staging+).
- `opentelemetry-operator` deploys the collector topology: **gateway** (Deployment, OTLP traces/metrics, all transforms) + **agent** (DaemonSet, filelog container logs → gateway). Replaces the Swarm fluentd-driver pipeline, which does not exist on containerd.
- All services get `serviceMonitor` emissions conditionally.
- **`grafana-operator`** (official `grafana/grafana-operator`, v5) manages Grafana via CRs: `Grafana` (instance), `GrafanaDatasource` (VM/VL/Jaeger→VT), `GrafanaDashboard` (the 9 existing dashboards ported as CRs). K8s-native per the audit principle — replaces the earlier "grafana subchart + ConfigMap sidecar" posture.
- **No tempo-proxy**: VictoriaTraces implements the Tempo HTTP API natively; Grafana's Jaeger datasource queries `vtraces` directly (verified 2026-10-08).
- **Alerting**: Grafana-provisioned alert rules migrate to `VMRule` (+ `VMAlertmanager`) CRs under vmoperator — operator-native alerting instead of Grafana-internal rules.
- **Instrumentation stays manual (deliberate)**: the OTel Operator's auto-instrumentation (`Instrumentation` CR + annotation injection) is the native mechanism, but it cannot reproduce the app-level span taxonomy (`dataprep.llm.label_batch`, `with_span`, …) the dashboards depend on. Manual SDK init (`tracing.js` / `tracing.py`) is retained and documented as a conscious deviation from the native-first principle. See `docs/charts/k8s-native-audit.md`.

PII redaction, currently in the Swarm `fluentd` driver config, becomes an OpenTelemetry Collector `transform` processor (same regex rules, ported once — see `docs/charts/otel-migration.md`).

## 11. GPU / AI workloads

The GPU operator / device plugin is a **cluster bootstrap prerequisite** (audit decision 8) — NOT installed by the chart. Per-service scheduling lives under `ai.gpu.*`: `nodeSelector: { genieai.io/gpu: "true" }` + toleration of the optional `genieai.io/gpu=true:NoSchedule` taint + `nvidia.com/gpu` resource limits (Plan 5). Remote-GPU deployments (`ai.remoteGpu.enabled=true`) skip GPU scheduling entirely.

vLLM/TEI resources remain governed by `services.*.resources`; `gpu.limitsPerService` is a v2+ knob (24GB cards + MIG vs time-slicing).

## 12. Migration tie-in

**What shipped is the Flux path**, not the ArgoCD/`deploy/environments/`
model this section originally described. The per-environment overlays live
in the **separate `genie-ai-deploy` repository**, under
`overlays/<cluster>/<env>/`, and are reconciled by **Flux v2** (the
`genie-ai-deploy` README carries the operator bootstrap). The
`deploy/environments/` directory in this repository is intentionally empty
— its README states it plainly: "It is not the model that shipped."

The shipped install path:

```bash
# The deploy repo owns the environment. Flux reconciles it; the operator
# never runs helm against the cluster by hand.
flux reconcile helmrelease genieai -n flux-system
flux get hr genieai -n flux-system
```

The chart's own README (`charts/genieai-umbrella/README.md`) carries the
plain-`helm install` equivalent for an operator who runs the chart
directly, with the full Secret and `envSecrets` recipe.

**Never shipped — kept here as design history:**

- **Pattern B (partial install during a phased migration).** The
  dependency-graph pre-install Job refuses an install where a service's
  declared data dependencies are disabled (e.g. `services.backend`
  requires `data.arangodb`); `--no-hooks` was to be the documented escape
  hatch. The `dependencyGraph` values block shipped instead, and the Job
  now fails the install **by name** ("dependency not satisfied") rather
  than hanging.
- **Pattern C (Swarm bridge).** `migration.swarmFallback`,
  `migration.swarmEndpoint` and `migration.swarmAllowedCIDRs` are **not
  chart values** — no `migration.*` key exists in `values.yaml`. The
  equivalent capability shipped as the OPEA tier's own egress knobs
  (`opea.gpu.allowedCIDRs`, `services.backend.externalApiCIDRs`,
  `services.documentRepository.crawlAllowedCIDRs`).
- **Per-env `release/<env>` branches carrying `deploy/environments/<env>/`.**
  Replaced by per-cluster overlays in the deploy repo.

## 13. Test strategy

Three layers:

1. **Template/structure** — `helm lint`, `helm template --strict`, `chart-testing ct lint`, `helm-docs --check`.
2. **Cluster** — `ct install` (kind cluster), `helm test` (Pods with `assert` images).
3. **Functional** — smoke tests in `tests/connectivity_test.yaml` that hit the deployed umbrella with `curl` against the gateway and verify `/api/health`, `/api/auth/...`, `/` (frontend SPA).

**Pre-merge** (CI `lint` stage): template-only tests + `--dry-run --debug`.
**Pre-merge** (CI `integration` stage): `ct install` against kind + `helm test` + smoke against forwarded gateway port.
**Pre-release** (`scan` stage): Trivy on the umbrella plus a `trivy` config scan.

CI integration: `.gitlab-ci.yml` adds three new jobs (`charts:lint`, `charts:integration`, `charts:scan`). Every MR touching `charts/**` triggers them. Status badges in `charts/README.md`.

### 13.1 Uninstall safety + pre-install backup hook

Stateful chart uninstalls are a **P0 day-1 risk**. `helm uninstall` on a successful install removes all rendered manifests including the StatefulSet's PVCs (CloudNativePG, kube-arangodb, keycloak-db Postgres, victoria-* stores, document-uploads). Data destroyed.

Two protections:

**(a) Pre-install backup hook** — an OPT-IN `Job` chart-hook annotated `pre-upgrade` only (NOT `pre-install`; fresh installs have no data to back up). The hook runs `velero backup create` (or `pg_basebackup` + `arangodump` for databases if Velero unavailable). Operators MUST install Velero separately as a cluster-bootstrap prerequisite — the chart does not include Velero. The hook fires only when the release annotation `genieai.io/run-backup-on-upgrade: "true"` is set; default is OFF.

```bash
# opt-in (namespace annotation — plain Helm releases carry no annotations):
kubectl annotate ns genieai genieai.io/run-backup-on-upgrade=true --overwrite
helm upgrade genieai-prd charts/genieai-umbrella -n genieai
```

If Velero is not installed and the annotation is set, the hook fails the upgrade with a clear error: `velero: command not found`. Operator must install Velero first. The hook does NOT block install (annotations default to false → no backup Job runs); upgrade operators explicitly opt in.

**(b) Confirmation gate** — a `pre-delete` chart-hook **blocks** `helm uninstall` unless the operator confirms via the RELEASE NAMESPACE annotation `genieai.io/allow-destructive-uninstall: "true"` (plain Helm releases carry no annotatable object; the namespace is the stable carrier — see the code paths below). The two gating mechanisms are **mutually exclusive**:

```bash
# Refused by hook (default state):
helm uninstall genieai-prd -n genieai
# helm exits with: Error: pre-delete hook failed: ...

# Acceptable paths:
# (1) Annotate the RELEASE NAMESPACE (plain Helm releases have no annotatable
#     object; the namespace is the stable carrier), then uninstall:
kubectl annotate ns genieai genieai.io/allow-destructive-uninstall=true --overwrite
helm uninstall genieai-prd -n genieai    # (gate accepts because annotation is set)

# (2) Skip the hook entirely — destruction is the operator's call:
helm uninstall genieai-prd -n genieai --no-hooks   # (gate never fires)
```

**Important**: `--no-hooks` is the **break-glass path** that bypasses the gate. Standard policy is path (1) — annotate-and-uninstall — to keep an auditable trail. `--no-hooks` is reserved for emergency operations where the gate itself is corrupted. **Both paths are supported; neither requires the other.**

For non-stateful-only installs (e.g., dev cluster with all PVCs ephemeral), the hook shortcuts to "just uninstall" by checking the `genieai.io/pvc-transient: "true"` annotation on the release NAMESPACE; if set, the gate immediately approves.

### 13.2 Secret-leak lint rule

CI runs `conftest` (OPA Rego) on `deploy/environments/**/*.yaml` and rejects:

```rego
# policies/secret-leak.rego
deny[msg] {
  input.kind == "ConfigMap"
  some k, v
  input.data[k]
  regex.match(`(?i)(password|secret|token|apikey)`, k)
  v != ""
  msg := sprintf("configmap has secret-shaped key %q — use ESO instead", [k])
}

deny[msg] {
  input.kind == "Secret"
  not input.metadata.annotations["genieai.io/managed-by"]
  not input.metadata.annotations["sealedsecrets.bitnami.com/managed"]
  not input.metadata.annotations["external-secrets.io/managed"]
  not input.metadata.annotations["azure.workload.identity/client-id"]   # AKV/SPN CSI
  msg := "raw Secret resource; secrets must go through ESO / Sealed / SecretProviderClass"
}

# Block high-entropy strings in known value paths
deny[msg] {
  input.kind == "ConfigMap"
  val := input.data["value"]
  is_high_entropy(val)  # Shannon entropy threshold 4.5 over 20+ chars
  msg := "configmap value has high-entropy string — likely a leaked secret"
}
```

A leaked secret triggers **CI fail** with file:line + suggested fix (`run ESO external-secret with vault path: secret/data/genieai/<name>`).

### 13.3 Chart-schema-drift vs env-override CI alert

CI rule on every MR touching `charts/genieai-umbrella/values.yaml`:

```python
# scripts/check-env-overrides.py
# Compares keys present in charts/.../values.yaml (the chart's defaults) vs
# keys present in deploy/environments/*/values-override.yaml on release branches.
# Alert (PR comment) if a release-branch env override is missing the new key —
# it'll silently fall through to the new default at the next deploy.
#
# Uses git ls-tree + git show + PyYAML safe_load.
# `git show <branch>:<glob>` DOES NOT EXPAND GLOBS — git treats the path
# as a literal tree path. Must enumerate via `git ls-tree -r` first.

import subprocess
import yaml
import sys
from pathlib import Path

CHART_VALUES = "charts/genieai-umbrella/values.yaml"
ENV_OVERRIDES_REL = "deploy/environments"  # tree root; per-env file is
                                            # {env}/values-override.yaml
WATCHED_BRANCHES = ["release/el-salvador"]   # configurable per epic


def git_ls_tree(branch: str, path: str) -> list[str]:
    """List all files under `path` at `branch` (recursive)."""
    out = subprocess.run(
        ["git", "ls-tree", "-r", "--name-only", branch, path],
        capture_output=True, text=True, check=True,
    )
    return out.stdout.splitlines()


def git_show(branch: str, path: str) -> str:
    """Return content of file at `path` in `branch`."""
    out = subprocess.run(
        ["git", "show", f"{branch}:{path}"],
        capture_output=True, text=True, check=True,
    )
    return out.stdout


def load_yaml(text: str) -> dict:
    return yaml.safe_load(text) or {}


# Drift semantics: warn only on keys NEWLY INTRODUCED by this MR
# (head vs merge-base), not on every default an override happens to
# omit — sparse overrides are legitimate.
def chart_defaults_at(rev: str) -> set:
    return set(load_yaml(git_show(rev, CHART_VALUES)).keys())

BASE = subprocess.run(["git", "merge-base", "HEAD", "origin/main"],
                      capture_output=True, text=True, check=True).stdout.strip()

new_keys = chart_defaults_at("HEAD") - chart_defaults_at(BASE)

for branch in WATCHED_BRANCHES:
    for path in git_ls_tree(branch, ENV_OVERRIDES_REL):
        if not path.endswith("/values-override.yaml"):
            continue
        env_name = Path(path).parent.name
        override = load_yaml(git_show(branch, path))
        if not isinstance(override, dict):
            continue
        missing_keys = new_keys - set(override.keys())
        if missing_keys:
            print(
                f"WARN: env={env_name} on {branch} lacks newly-introduced key(s) "
                f"{missing_keys} — they will silently use new defaults at next deploy",
                file=sys.stderr,
            )
```

**P1, not blocker** — drift is silent at deploy, loud at next incident.

## 14. CI integration

Existing `.gitlab-ci.yml` has stages `lint → test → config → build → scan → e2e → promote`. Insert:

- `lint` stage: `charts:lint` (helm lint + helm-docs check + ct lint).
- `scan` stage: `charts:scan` (Trivy, configuration scan only).
- A new stage `charts:integration` between `build` and `scan` (cluster install + helm test on kind).

OCI registry promotion: `publish:charts` job uploads the umbrella to the existing GitLab Container Registry (`<registry>/genieai/umbrella:<version>`). Tag-on-main. Track via Renovate for dep version bumps.

### 14.1 Image signing + verification

Every chart published to the registry is **cosign-signed** in CI:

```yaml
# .gitlab-ci.yml (chart publish job)
publish:charts:
  stage: charts:publish
  script:
    - helm package charts/genieai-umbrella -d .publish/
    # PUSH FIRST, SIGN AFTER: cosign resolves the tag's digest from the
    # registry — signing before the artifact exists fails with
    # manifest-unknown. The env-var key reference is `--key env://COSIGN_KEY`
    # (upstream cosign CLI docs): cosign reads the PEM from the masked CI
    # variable, keeping key material out of argv and logs.
    - helm push .publish/genieai-umbrella-${CHART_VERSION}.tgz oci://${CI_REGISTRY_IMAGE}/genieai
    - cosign sign --key env://COSIGN_KEY ${CI_REGISTRY_IMAGE}/genieai/genieai-umbrella:${CHART_VERSION}
    - cosign attest --predicate release-audit.json --type slsaprovenance ${CI_REGISTRY_IMAGE}/genieai/genieai-umbrella:${CHART_VERSION}
```

Cluster-side enforcement via **Kyverno** policy (chart installs as part of bootstrap). **CORRECTED (code-review Wave 10):** the earlier "F3 fix" above inverted the truth — verified against the Kyverno CRD (`config/crds/kyverno/kyverno.io_policies.yaml`): the real field is `publicKeys` (12 occurrences, described as accepting directly-specified X.509 keys); `keyData` appears nowhere in the schema and would be silently pruned by structural-schema validation, killing verifyImages while appearing Enforced. We use `publicKeys:` with inline PEM:

```yaml
# ClusterPolicy — image signature verification
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: verify-chart-image-signatures
spec:
  validationFailureAction: Enforce
  rules:
    - name: verify-signature
      match:
        any:
          - resources:
              kinds: ["Pod"]
      verifyImages:
        - imageReferences:
            - "registry.gitlab.com/international-telecommunications-union/genie-ai/*"
          attestors:
            - entries:
                - keys:
                    # INLINE PEM only — Kyverno does NOT accept
                    # Secret/ConfigMap references here. The
                    # `{{- ... | nindent 22 }}` indents the multi-line
                    # PEM block inside the YAML scalar.
                    publicKeys: |-
                      -----BEGIN PUBLIC KEY-----
                      ...
                      -----END PUBLIC KEY-----
```

Without cosign signing + Kyverno enforcement, a registry compromise yields full cluster take (research flagged CVE-2025-1974's "default-Secrets-read" as the same attack shape — chart's installer must not lower the bar).

**Alternative path** (Plan 7 implementation): `kyverno apply` of a chart-rendered `imagepullsecret-pubkey` ConfigMap (whose data is the PEM), and the ClusterPolicy uses a Kyverno `mutation` rule to inject the publicKeys from that ConfigMap. This avoids the helm templating escape inside the literal Kyverno policy. **Pinned in Plan 7 — flagged here so future plans don't rely on the URI syntax.**

### 14.2 Renovate for dep version bumps

Renovate bot tracked in `renovate.json` updates `charts/genieai-umbrella/Chart.yaml` `dependencies:` blocks weekly. Locked-via-`~>` versions update within minor, never silently break CRD shapes. PR auto-opens with the pre-install-dependency-check job running against the new chart artifact.

## 15. Documentation

Spec'd under `site/content/en/docs/deployment/kubernetes-helm.md` (new page,
public docs site). **The page shipped under a different path** —
`site/content/en/docs/deploy/kubernetes.md` (the site's `deployment/`
section was renamed `deploy/`). Pull-down of:
- installation matrix (env → values file → expected install time) — **not written**
- values.yaml field reference — **not written**
- pluggable backends table — **not written**
- phased migration playbook — **not written**

Internal ops docs under `docs/charts/` (K8s-only, dev-internal, not
published). **These four were planned and never written** — the list is
kept so the gap stays visible instead of hiding behind a dangling link:

- `docs/charts/operator-selection.md` — why these deps — **not written**
- `docs/charts/migration-playbook.md` — group-by-group cutover — **not written**
- `docs/charts/secrets-backend-matrix.md` — ESO/Vault/AKV/Sealed — **not written**
- `docs/charts/ci-cd.md` — gitlab-ci integration notes — **not written**

What exists instead: `docs/charts/migration-status.md` (the live ledger),
`docs/charts/laptop-cluster-bootstrap.md` (a cluster bootstrap procedure),
and the CI gates themselves (`scripts/ci/`, documented in
`charts/README.md`).

## 16. Open questions

These are deliberate unknowns NOT blocking v1, but documented for follow-up:

1. **Pluggable secrets delivery default**: `sealedSecrets` is current default. Helm dep pinned to `~> 2.20.0` (pin rationale in `docs/charts/k8s-native-audit.md`; the CVE IDs cited by early research were NOT verified and are retracted — rotation is operator-initiated, see §8). Chart ships ONLY this backend in v1. Adding `externalSecrets` (ESO + Vault) and `secretProviderClass` (Azure CSI) later is sketched in this section (the doc planned as `docs/charts/pluggable-backends.md` was never written). Self-rationale (2026-10-08): sovereign public-sector posture + no Vault infrastructure available.
2. **Multi-cluster topology**: not v1. Documented in roadmap.
3. **GPU sharing (MIG/MPS/time-slicing)**: per-service fine-grained control on 24GB cards is a v2 epic; v1 keeps simple `nodeSelector` and `replicas`. **GPU nodePool validation** (G2) — `gpu.enabled: true` should require `gpu.nodePoolRef` to be set against a labelled node pool; without GPU nodes, the NVIDIA operator DaemonSet crashloops. P2 to add in v1.1.
4. **Connection pooling (PgBouncer)**: CloudNativePG has native support; whether `services.backend` connects via pooler or direct is a v1.1 decision.
5. **Sticky dev workflow**: out-of-tree dev loop (helm-up + exec into container) is not specified. Solve during Day-1 onboarding.
6. **Vault audit logging** (V4 from review): if externalSecrets is the default backend, Vault's audit device must be enabled for compliance; cross-reference (the doc planned as `docs/charts/secrets-audit-compliance.md` was never written). P2.
7. **Library-chart vs `_helpers.tpl` naming** (Y1 from review): `genieai-common` IS conceptually the umbrella's `_helpers.tpl` plus standalone templates. Clarify in chart README: "library chart contains template definitions; consuming charts call them via `{{ include }}` — NO `import-values:` (dropped: Helm 4 injects the reserved `global` key into subchart values, which the library schema rejects; see §3 amendment), and helpers.tpl contains labels/selectors/name conventions." P2 doc clarification.
8. **Service template generator** (Y3 from review): 28 services × 4 templates = ~112 files. v1 ships them hand-authored for transparency; **v1.1 introduces `make render-services` from a single service-list YAML**. P2 deferred.

## 17. What lands in v1.0 (this epic)

- `charts/genieai-common/` (library, full)
- `charts/genieai-umbrella/` (full)
- `charts/README.md`
- `charts/Makefile`
- `deploy/environments/base/kustomization.yaml` (Kustomize base for Helm)
- `deploy/environments/dev/` (k3s single-node dev)
- `deploy/environments/staging/` (shared test env)
- `deploy/environments/prod/` (HA production)
- `deploy/environments/el-salvador/` (customization template — populated by future work on that env)
- `deploy/environments/README.md`
- `site/content/en/docs/deploy/kubernetes.md` (shipped — the page planned
  as `docs/deployment/kubernetes-helm.md`)
- `site/content/en/docs/deployment/per-env-branches.md` — **not written**
- `.gitlab-ci.yml` integration (`charts:lint`, `charts:integration`, `charts:scan`)
- `docs/charts/helm-charts-design.md` (this doc)
- `docs/charts/operator-selection.md` — **not written**
- `docs/charts/migration-playbook.md` — **not written**
- `docs/charts/per-env-config.md` — **not written**
- One Phased-migration example values file per documented group (5, 2, 1, 4, 6, 3) — **not written**

## 18. What lands later

- `genieai-edge` (sovereign-only sub-umbrella) — v1.1
- `genieai-cloud-eks` and `genieai-cloud-gke` per-distro overlays — v1.2
- HPA/KEDA integration for AI/ML autoscale — v2
- Multi-cluster federation — v2.x
- Operator lifecycle hooks (OLM-bundled chart) — v3

## 19. Per-environment configuration model

GENIE.AI today uses Ansible for deployment, with `release/<env>` branches carrying per-env customisations (most active: `release/el-salvador` per CLAUDE.md history). The K8s port preserves this discipline 1:1.

### 19.1 Branching model

Per `.claude/rules/EL-SALVADOR-WORKFLOW.md`: chart source under `charts/` is **untouched** on release branches — same source across all envs, differing only in overlay values. Spec adopts this strict discipline.

| Branch | Modifies | ArgoCD target |
|---|---|---|
| `main` | Chart source under `charts/` (always); `deploy/environments/{base,dev,staging,prod}/` | dev, staging, prod clusters |
| `release/el-salvador` | ONLY `deploy/environments/el-salvador/` — **never `charts/`**. Cherry-pick fixes from `main` into the release branch (if a chart change applies). | el-salvador cluster (`.102`) |

`release/<env>` branches are the K8s equivalent of today's Ansible workflow: long-lived, hosting env-specific overlay values (custom UI keys, mobile app topology, RAG tuning constants, sovereign DNS). Upstream chart fixes flow from `main` via cherry-pick onto the release branch.

`main` carries the chart + plain envs. Branches diverge only on `deploy/environments/<env>/`. This makes merge-of-env-changes into main clean: only the env-specific overlay changes, never the chart core. The `release/<env>` workflow discipline is enforced: chart source modifications on a release branch are out-of-policy and break sovereign-deploy reproducibility.

### 19.2 Kustomize overlay pattern

`deploy/environments/<env>/kustomization.yaml` references the umbrella chart via `helmCharts:` (ArgoCD) or as a Flux `HelmRelease` source. Patches overlay on top:

```yaml
# deploy/environments/dev/kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization

helmCharts:
  - name: genieai
    releaseName: genieai-dev
    chart: ../../../charts/genieai-umbrella
    version: 0.1.0
    includeCRDs: false
    valuesFile: values-override.yaml

namespace: genieai-dev
```

The matching `values-override.yaml` MUST set `namespace: genieai-dev` —
the chart fails the render when the values namespace diverges from the
release namespace (guard shipped with the foundation).

```yaml
# deploy/environments/dev/values-override.yaml
# Overrides only — inherits all defaults from charts/genieai-umbrella/values.yaml
# namespace MUST match the kustomization's release namespace (render guard).
namespace: genieai-dev
replicas:
  backend: 1
ingress:
  host: dev.genieai.local
  tls:
    enabled: false
observability:
  enabled: false
```

### 19.3 GitOps Application

GitOps sync layer is **pluggable**, mirroring the per-env config model itself. Three valid options, ordered by **GENIE.AI-recommended**:

#### 19.3.1 GitLab Agent for Kubernetes (KAS) + Flux — recommended when GitLab Ultimate is available

GENIE.AI's instance runs on `gitlab.com` under the open source program (**GitLab Ultimate**), which gives us the GitLab Agent for Kubernetes (KAS). The architecture has **two distinct layers** with separate roles — conflating them is a common mistake:

**Layer 1 — KAS (outbound, GitLab-side trigger)**:
The KAS agent runs in-cluster, registers with GitLab over an outbound connection (no inbound K8s API exposure, no webhook tokens). Its role is **connection + CI/CD authentication bridge**:
- Authenticated, scoped K8s API access from GitLab CI jobs (no `.kubeconfig` shared)
- Environment-scoped CI/CD variables + secrets at the agent level
- Protected environments (manual deploy approval gates by group/role)
- Direct link from MR → environment → live state ("deployment view")

KAS does **NOT** reconcile state on its own. It does not watch Git and apply diffs. It exposes an authenticated API that GitLab CI jobs call to push manifests.

**Layer 2 — Flux (in-cluster, continuous reconciliation)**:
After GitLab CI renders manifests via `helm template` + Kustomize, **Flux** (installed separately in the cluster by the bootstrap script) watches the Git repo and reconciles manifest state to cluster state. Flux's `Kustomization` CRDs provide the reconciliation policy knobs the chart needs:

- `interval` / `retryInterval` — polling cadence
- `retries` — transient failure tolerance
- `force: false` — refuse on manifest conflict (no silent overwrite)
- `prune: true` — remove stale resources on env overlays dropping services
- `healthChecks` — block sync until key Deployments report Ready

```yaml
# Per-env Flux Kustomization (lives inside the cluster, not in this chart)
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: genieai-dev
  namespace: flux-system
spec:
  interval: 5m
  retryInterval: 1m
  retries: 5
  sourceRef:
    kind: GitRepository
    name: genieai
  path: ./deploy/environments/dev
  prune: true
  wait: true
  timeout: 5m
  force: false                       # refuse on manifest conflict; do not overwrite
  healthChecks:
    - apiVersion: apps/v1
      kind: Deployment
      name: genieai-dev-backend
      namespace: genieai-dev
```

The matching `values-override.yaml` MUST set `namespace: genieai-dev` —
the chart fails the render when the values namespace diverges from the
release namespace (guard shipped with the foundation).

**The chart does NOT install Flux** (sovereign deploys that cannot tolerate an additional in-cluster controller can use KAS alone with GitLab CI pushes). Flux is a cluster-bootstrap concern; the chart ships the `Kustomization` CR manifests as **documentation only**. Operators install Flux once per cluster, separately.

**GitLab CI does the heavy lifting**:
- `deploy:genieai:$env` job runs `helm template charts/genieai-umbrella -f deploy/environments/$env/values-override.yaml` and renders manifest
- Renders through Kustomize base + env overlay
- Pushes rendered manifest to a `gitops` repo (or branches in main + env) that Flux watches
- KAS authenticates the push-side; Flux watches the read-side

**ReconciliationPolicy** (idempotency):
- `flux force: false` refuses to overwrite cluster state on manifest conflict; surfaces a reconciler error to GitLab CI
- `retries: 5` handles transient API errors
- `prune: true` removes stale resources when an env overlay drops a service
- `healthChecks` block sync until critical Deployments report Ready
- **KAS does not have a ReconciliationPolicy** (it's a thin transport); reconciliation knobs live on Flux

`force: false` is the structural answer to "MR-rebase-during-deploy": on conflict, Flux refuses, surfaces to GitLab CI, MR must rebase before the next sync.

#### 19.3.2 ArgoCD — alternative for non-GitLab-Ultimate users

For teams without GitLab Ultimate, and as a fallback option:

```yaml
# argocd/apps/genieai-dev.yaml (lives in this repo)
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: genieai-dev
  namespace: argocd
spec:
  project: genieai
  source:
    repoURL: https://gitlab.com/international-telecommunications-union/genie-ai.git
    targetRevision: main  # or release/<env>
    path: deploy/environments/dev
  destination:
    server: https://kubernetes.default.svc
    namespace: genieai-dev
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
    syncOptions:
      - CreateNamespace=true
```

For envs that need `release/<env>` branches, change `targetRevision`. The mechanism is identical — only the Git ref differs.

#### 19.3.3 Flux — alternative for teams committed to GitOps Toolkit

Same idea via `HelmRelease` + `Kustomization` — which is what shipped (option C; the doc planned as `docs/charts/per-env-config.md` was never written).

#### 19.3.4 Why this is three options, not one

The chart itself is **GitOps-agnostic** — the artifact rendered by `helm template` is just YAML. Any tool that consumes manifest changes will do. Picking GitLab Agent for Kubernetes here reflects our specific deployment (Ultimate + ultra-private K8s over outbound), but the chart must NOT depend on any one of these — a contributor forking this repo to deploy elsewhere must be able to swap ArgoCD or Flux in without chart changes.

### 19.4 What stays in Ansible

`deploy/ansible/` is **not migrated** in v1. Continuing responsibilities:
- VM provisioning (`govstack@10.0.0.100/110/102`) before cluster exists
- Docker Swarm deploy (`release/el-salvador` Swarm target)
- CI runners + on-prem registry mirrors
- Cross-cutting ops (SSL cert renewal, offsite backups) — until K8s-native equivalents exist

`deploy/environments/` **augments**, doesn't replace. Ansible handles bootstrap; Helm/Kustomize/ArgoCD handles ongoing releases.

---

**Approval gate:** user review of this spec before any implementation plan. Per Superpower brainstorming skill path.
