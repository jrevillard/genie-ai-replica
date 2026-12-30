# GENIE.AI Helm charts

Kubernetes-deployment Helm charts for GENIE.AI.

## Charts

| Chart | Purpose |
|---|---|
| `genieai-common` | Library chart. Templates + helpers shared by the umbrella. Not installed directly. |
| `genieai-umbrella` | Single-install chart. Renders the full GENIE.AI service topology (stateless tier, data layer, OPEA AI/ML tier, Gateway API edge, keycloak-config-cli convergence) in one `helm install`. |
| `genieai-identity-assets` | Own Helm release carrying the Keycloak theme ConfigMap (rendered from the genieai-assets tarball) — out of the umbrella's release snapshot, whose Secret is capped at 1 MiB (#3061). Ordering is two paths: a FRESH install puts this release first (the deploy overlays' `dependsOn`; the Keycloak CR mounts the ConfigMap by name); a MIGRATING venue upgrades the umbrella FIRST (its prune deletes its own ConfigMap; the identity release then creates it fresh, with `resource-policy: keep` so an out-of-order prune skips it) — the two-path contract lives on the chart and in `.claude/rules/K8s-WORKFLOW.md`. |

## Status

`genieai-umbrella`: foundation, service tier, data layer, OPEA tier, observability, and the Gateway API edge (Envoy Gateway as an optional chart dependency, nginx removed from the data path) — all live-validated on a minikube laptop cluster via Flux. The chart version lives in `genieai-umbrella/Chart.yaml` and moves with the chart's content — the deploy repo's overlay names it, so a release that changes the chart without bumping the version names a release the cluster is not running (Flux itself ignores the field for a Git-path source: the install decision is the source's artifact digest). Keycloak custom theme ships at runtime (ConfigMap tarball + initContainer — `make keycloak-theme` to regenerate; CI guards drift). The theme ConfigMap itself is rendered by the separate `genieai-identity-assets` release since #3061: the tarball (≈512 KB base64 of raster artwork) was the largest single payload in the umbrella's snapshot, and carrying it in its own release keeps both releases comfortably under the 1 MiB cap. Frontend branding externalizes the same way (#3102, `services.frontend.branding.image`): a branding image's `/config/` tree is copied over the image-baked `/app/dist/config` by an initContainer — the k8s analog of the compose `CONFIG_DIR_FRONTEND` bind mount, with a UX difference (rebrand = build/push a small asset image — one carrying a POSIX shell at /bin/sh and world-readable files — not a file swap; the branding tree measures 5.4 MB, over both the ConfigMap cap and this release's snapshot cap, so a file-swap surface needs the asset-slimming campaign first and is tracked separately).

The live map of what shipped, what was superseded and what remains is [`docs/charts/migration-status.md`](../docs/charts/migration-status.md); the design of record is [`docs/charts/helm-charts-design.md`](../docs/charts/helm-charts-design.md).

## Releasing the chart

The chart is released on its **own axis**, independent of the product
release (which tags images and moves `CHANGELOG.md`).

**Any commit touching `charts/genieai-umbrella/**`,
`charts/genieai-common/**` or `charts/genieai-assets/**` must move the
umbrella's version** — the library renders into the umbrella's output, and
the assets chart's files (realm, theme tarball, dashboards) ride the
release, so all three change what the umbrella installs. A commit touching
`charts/genieai-identity-assets/**` must move THAT chart's version the
same way — it is its own release; and the two shared-dependency changes
(`charts/genieai-assets/**` tarballs, `charts/genieai-common/**` helpers)
change what BOTH releases install/render, so they bump BOTH versions.
The gate is `scripts/ci/chart-version-check.py` (the `chart:lint` job), run
once per release against each chart's own watched paths: it fails when
the content moved without the version moving, and when the version the
change lands is one the release line already spent over a different
chart tree. The full contract — the release line, the exit codes and
the knob — is in `.claude/rules/K8s-WORKFLOW.md`.

The bump is **two repositories, two commits, always together**:

| File | Field |
|---|---|
| `charts/genieai-umbrella/Chart.yaml` | `version` (and `appVersion`, which mirrors it deliberately — it tracks the chart layout, not the product release) |
| `genie-ai-deploy/overlays/<cluster>/<env>/helmrelease.yaml` | `spec.chart.spec.version` — **every** overlay, not just the one you are testing on |

Push the chart first, then the overlay (the overlay must never name a
chart version that does not exist yet), then
`flux reconcile helmrelease genieai -n flux-system`.

The full workflow — when the bump is mandatory, the push order, the
verification, the rollback, and how the chart axis relates to the product
release — is in [`.claude/rules/K8s-WORKFLOW.md`](../.claude/rules/K8s-WORKFLOW.md)
§ *Chart version bump*.

## Cluster prerequisites

Operator controllers (CNPG with a CRD serving `postgresql.cnpg.io/v1`, kube-arangodb 1.4.x, sealed-secrets ≥0.40, keycloak-operator 26.x, OpenTelemetry Operator, victoria-metrics-operator) are cluster bootstrap prerequisites — installed once per cluster, before any release. Per-release operator installs would create competing cluster-scoped controllers. `scripts/install-prereqs.sh` automates the set. Conditional prerequisites: cert-manager (only when `ingress.tls.enabled` with an issuer), GPU operator (only when `opea.gpu.mode=in-cluster`), grafana-operator 5.25.0 (only when `observability.grafana.enabled=true`; `./scripts/install-prereqs.sh --with-grafana` adds it). The Envoy Gateway is NOT a prerequisite — it ships as a chart dependency (`envoyGateway.enabled`, default on).

A cluster missing one of the OBSERVABILITY operators does NOT break the release: every operator-owned CR of the OBSERVABILITY tiers (the OpenTelemetry Collector, the VictoriaMetrics, VictoriaLogs and VictoriaTraces CRs, the Grafana CRs) is rendered only where its CRD is served, and the absence is RECORDED in a `*-prereq` ConfigMap (`<collector CR name>-prereq` — `genieai-collector-prereq` by default — `genieai-agent-prereq`, `<fullname>-victoria-prereq`, `<fullname>-grafana-prereq`) naming the operator to install and the kinds that stayed dark. Before that guard, one unmappable kind aborted the whole atomic Helm upgrade and the release stayed `Ready=Unknown` until the operator was installed by hand.

The DATA-TIER CRs (the CNPG `Cluster`, the `ArangoDeployment` (one per mode), the Keycloak instance) and the cert-manager `Certificate` are NOT guarded: they are hard prerequisites of the whole stack, so a cluster missing one of them still aborts the atomic upgrade — install the operator rather than expecting the release to come up dark. The cert-manager one is a CONDITIONAL prerequisite (only with `ingress.tls.enabled` and an issuer), so it is the odd one out.

The three data-bearing CRs (VLSingle, VMSingle, VTSingle) carry `helm.sh/resource-policy: keep`: they own their tier's PVC, and a guard that flips off on a served-CRD change — or a chart uninstall — would otherwise take the tier's storage with it. They are left behind on purpose: delete them by hand when you mean to destroy the tier's data.

A policy-enforcing CNI must also let **node-to-pod traffic through on the health port**. The OTel operator probes its collectors on the health extension (13133), and kubelet sends that probe from the node — a peer no `namespaceSelector` can name, so the chart cannot admit it in the collectors' NetworkPolicy. Calico and kube-router allow it unconditionally; a CNI that defaults to denying host-to-pod (Cilium with `--allow-localhost=policy`) leaves the collector pods permanently un-Ready, which stalls the whole observability tier. Verify on any new cluster with `kubectl -n genieai get pods -l app.kubernetes.io/managed-by=opentelemetry-operator`.

A laptop cluster additionally needs a **policy-enforcing CNI**: minikube's default (kubenet) stores the chart's NetworkPolicies and never applies them, so a broken egress graph stays invisible. `scripts/laptop-cluster-bootstrap.sh` builds the whole cluster (`--cni=calico`) and restores the state that lives only inside a cluster — the sealed-secrets key, the Flux PAT, the selfsigned issuer. The procedure, the installation order and the SealedSecret/SOPS split are documented in [`docs/charts/laptop-cluster-bootstrap.md`](../docs/charts/laptop-cluster-bootstrap.md).

## CI gates

Four merge-blocking jobs run on every MR that touches the chart. The
`chart:install` job is **manual** (a full install pulls ~20 GB and takes
~30 min on the shared runner pool — not tenable per push; it stays
available on demand, on any branch).

| Job | What it proves |
|---|---|
| `chart:lint` | `helm lint --strict`, a strict YAML parse of `values.yaml` and of four renders (default, full, prod, in-cluster GPU) that rejects duplicate mapping keys, `kubeconform` on each, the NetworkPolicy ingress/egress cross-check, the boolean-leaf schema check, and the version gate that reads the change's OWN commit range over the whole history the job checks out (a red chart:lint may be the gate reporting that it could not READ the history it judges over, rather than a missing version bump). It also guards the vendored copies the chart carries: the realm file (`configs/keycloak/genie-realm.yaml`), the Grafana dashboards + alert rules (`configs/grafana/provisioning/`, `make chart-dashboards` to re-sync) and the agent tool catalog (`configs/agent/tool-catalog.json`) — a copy without a guard drifts silently, and the compose deployment and the Kubernetes deployment then answer the same question differently. |
| `chart:contract` | Renders with overlay-shaped values and asserts the operator-facing contract: the OTel collector's service names, the PII redactor smoke test, the keycloak-config-cli image. |
| `chart:crd-validate` | A kind cluster with the operator CRDs installed; every rendered object goes through `kubectl create --dry-run=server`, so a custom resource is checked against the CRD that will own it. Renders the laptop shape AND the prod shape with TLS — the prod profile is the only one that emits a PodDisruptionBudget, and `ingress.tls.enabled` the only one that emits a Certificate. |
| `chart:parity` | Compares the rendered chart against `docker-compose.yaml` variable by variable, with a floor on how many variables were actually compared and a source-level check of every `notRead` claim. |

Local equivalents:

```bash
helm lint charts/genieai-umbrella --strict
make -C charts lint
make -C charts template          # writes /tmp/genieai-rendered.yaml
```

A byte-diff of the render against a captured baseline is a good habit for
refactors (the render is the operator-facing surface, and it is what
`helm upgrade` will apply):

```bash
make -C charts template && cp /tmp/genieai-rendered.yaml /tmp/baseline.yaml
# after an intentional change:
make -C charts template && diff -u /tmp/baseline.yaml /tmp/genieai-rendered.yaml
```

`ct lint` / `ct install` are **not** wired: a full `ct install` suite and a
kind+Calico install gate (the CNI that enforces the NetworkPolicies) are
still to come. `helm test` smoke jobs run inside the manual `chart:install`
job.

## Conventions

- Helm API v2, Helm 3.16.x (CI pins dtzar/helm-kubectl:3.16.0).
- No secrets in `values.yaml` or `values-override.yaml`. Secrets are operator-materialized (SealedSecret, External Secrets Operator, SOPS, manual, etc.).
- Tests live in each chart's `templates/tests/` (Helm convention).
- The application namespace is **not** a chart resource. The chart renders only the observability
  namespace (`genieai-obs`); the application namespace belongs to the deploy repo's Kustomization, so a
  failed install does not delete it and take the SealedSecrets with it. A `helm install` outside Flux must
  create it first (`-n <ns> --create-namespace`).
- Vendored dep tarballs are generated, not tracked — run `make -C charts deps` after cloning or dep changes. `Chart.lock` IS tracked.
- Hook Jobs live in `templates/hooks/*.yaml` with explicit `helm.sh/hook` annotations (phase + weight). The subdirectory is organizational; Helm scans `templates/` recursively.
- The pre-upgrade cluster-profile hook and the test-pod init containers download `kubectl` from public release URLs (nothing else — no jq; the pre-install Job downloads nothing). Set `global.kubeletToolsMirror` for air-gapped clusters.
- NetworkPolicy: every rendered service gets a default-deny + explicit allowlist policy. The OPEA model Deployments get ingress-only policies; orchestrators see per-peer egress rules scoped to the call graph.
- PodDisruptionBudget: only emitted when `replicas >= 2`.
- **One image tag for the whole stack.** `imageTag` (root) is the VERSION every GENIE.AI image
  carries — a release tag `vX.Y.Z` or a branch tag like `main`. The per-service
  `services.<svc>.image.tag` (and `opea.<svc>.image.tag`, `okf.<svc>.image.tag` for the OKF
  trio) pin ONE image and win over it; they ship EMPTY, not `main`, so the global can apply.
  `global.imageTag` (the Helm `global.*` convention) wins over the root key, like
  `global.imageRegistry` does.
- **The image variant is a knob, not a tag edit.** `opea.imageTagSuffix` appends a suffix to the
  tag of the model-serving images — the reranker, the retriever and the dataprep. `""` is the
  default build (the one that ships the model stack); `-slim` is the slim build (no PyTorch, no
  CUDA wheels, no local weights — issue #2000), for a node whose model calls all go to an
  external GPU API. The set of images it applies to is a BUILD fact (the CI's slim lanes exist
  for exactly those three), so it lives in the template helper, not in the values. A per-service
  pin names the EXACT tag and never gets the suffix. The pull policy judges the tag's BASE
  (`main-slim` is mutable like `main`; `v2.1.0-slim` is immutable like `v2.1.0`).
  The agentic tier carries the same rule on its own knob: `agent.runtime.imageTagSuffix` appends
  the runtime variant (`-pydantic-ai` / `-deep-agents`) to the agent-server image's tag, the same
  build-fact / pin-exempt / base-tag-policy trio. `agent.runtime` is ONE value carrying both facts
  of that image — the runtime id the service serves and the variant suffix — and the tier refuses
  to render without it: a deployment that names no runtime would serve the base loop in silence.

## Other directories

- `deploy/environments/` — empty; per-environment overlays live in the
  `genie-ai-deploy` repo under `overlays/<cluster>/<env>/` and are applied by
  Flux, not from this tree (see `deploy/environments/README.md`).
- `docs/charts/` — dev-internal reference docs (operator selection, migration playbooks).