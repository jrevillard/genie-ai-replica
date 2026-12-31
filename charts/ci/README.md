# CI / chart-testing configuration

`charts/ci/ct.yaml` configures [chart-testing](https://github.com/helm/chart-testing)
for the umbrella chart. Locally:

```bash
make test
```

`ct` v3.15+ requires an explicit Chart.yaml schema and yamllint config — both
live beside the ct config (`chart_schema.yaml`, `lintconf.yaml`) and must be
passed on the CLI:

```bash
ct lint --config charts/ci/ct.yaml \
  --chart-yaml-schema charts/ci/chart_schema.yaml \
  --lint-conf charts/ci/lintconf.yaml \
  --charts charts/genieai-umbrella
```

Pinned K8s version: **1.33.0** — `kube-version`, the file every render
names. The chart:crd-validate and chart:install clusters boot a kind
node image carrying the version as its tag (`kindest/node:v<version>`,
derived by those jobs from `kube-version`); `ct install` creates its
own cluster on kind's DEFAULT node image. There is no ct config key
and no ct CLI flag for the node image (verified against chart-testing
v3.15.0 source).

`kube-version` holds the version the chart is RENDERED against, and it
is one value for every surface: the pipeline's renders, the CI jobs'
renders, the gate scripts' own renders (`scripts/ci/*.py`), the render
guards, `scripts/local-test.sh`, `charts/Makefile`, the kubeconform
gate's schema version and the kind node image the chart:crd-validate and
chart:install clusters boot from. Without an explicit `--kube-version`, helm
compares the chart's `kubeVersion` constraint against the Kubernetes
version COMPILED INTO the helm binary — so the same chart renders on
one machine and fails on another, and a helm release that ships a newer
k8s breaks every render in the pipeline for a reason that has nothing
to do with the chart. The file holds the range's LOW bound (the CI
validates against it; the laptop cluster runs the high bound).

The kubeconform gate names the same file for its schema version
(`-kubernetes-version`), so the schema set it selects is the one for the
version the render's capabilities carry. The pin must name a version the
schema store has PUBLISHED — per PATCH, not per minor: the store
(`yannh/kubernetes-json-schema`) publishes one `v<version>-standalone`
directory per version, and a version it has not published makes the gate
skip every resource instead of failing (the gate runs with
`-ignore-missing-schemas`) — a green gate that checked nothing. The
summary the gate prints carries the tell:
`Valid: 0, Invalid: 0, Errors: 0, Skipped: N`.

## The GPU node host every CI render names

`https://gpu.ci-render.local:444` — one value, in every job's render
(`chart:lint`, `chart:parity`, `chart:crd-validate`) and in the gate
scripts' own renders (`scripts/ci/clearable-blocks-check.py`). The external
GPU mode refuses to render without a node host, so every surface that
enables the OPEA tier names one; when two jobs named two different hosts,
their "prod" renders stopped being the same surface, and a defect that
only shows for one host shape (a DNS name with dots, an explicit port, an
IP literal — which changes the derived egress ipBlock) was covered in one
job and missing from the other.

## The agent's GPU peer is a NAMED CIDR

`render-base-flags` carries `opea.gpu.allowedCIDRs={203.0.113.0/24}` —
the documentation range (RFC 5737), never a routable address. The
agent's NetworkPolicy refuses a GPU peer it cannot NAME (a NetworkPolicy
cannot express a hostname, so a DNS node host with no allowed CIDRs
would render a rule admitting every destination on the port — issue
#2454). The CI's GPU host is a DNS name, so every render that enables
the agent tier must name the peer, and the flag file is where they all
pick it up (each of them reads it).

## The API versions the renders declare

`--api-versions <group>/<version>/<Kind>` — one line per operator-owned
CR, in `render-base-flags`, so every render (the pipeline's jobs and
the gate scripts' own) declares them:

| operator | kinds |
|---|---|
| OpenTelemetry Operator | `opentelemetry.io/v1beta1/OpenTelemetryCollector` |
| Victoria Metrics Operator | `operator.victoriametrics.com/v1/VLSingle`, `.../v1/VTSingle`, `.../v1beta1/VMSingle`, `.../v1beta1/VMServiceScrape` |
| Grafana Operator | `grafana.integreatly.org/v1beta1/Grafana`, `.../GrafanaDatasource`, `.../GrafanaFolder`, `.../GrafanaDashboard`, `.../GrafanaAlertRuleGroup` |

The chart renders these CRs only where the operator's CRD is served:
the operators are cluster bootstrap prerequisites (the Grafana one
conditional — `--with-grafana`), and a cluster without one cannot map
the kind — which aborts the WHOLE atomic Helm upgrade. The guard reads
Helm's `Capabilities.APIVersions`, which an OFFLINE render (`helm
template`) fills with nothing, so the CRs would silently vanish from
every CI render — and with them the coverage `chart:contract` (the
collector's config) and `chart:crd-validate` (the CR against the
installed CRD) exist to provide. Declaring the API versions explicitly
restores them.

The guard names the VERSION per kind, not the group alone: the
vmoperator serves its group at two versions (`VLSingle`/`VTSingle` at
`v1`, `VMSingle`/`VMServiceScrape` at `v1beta1`), so a guard naming
only the group would match neither.

A flag file carries no comments: the readers split each line on
whitespace and pass it straight to `helm`, so a `#` line would reach
the binary as an argument.

## The realm's placeholders, and the Job that must export them

`configs/keycloak/genie-realm.yaml` carries `$(env:VAR)` placeholders that
keycloak-config-cli substitutes at import time. The chart ships a COPY of
that file (`charts/genieai-assets/files/genie-realm.yaml`) and CI compares
the two with `cmp` — a copy that drifts changes what the chart imports, so
the check is a hard gate.

The chart's own render-time guard checks the placeholders against `$known`,
a list written out BY HAND in the convergence Job template, in parallel
with that Job's env block. The two lists are not derived from each other:
a name in `$known` is not necessarily exported, and a placeholder that is
declared but never rendered passes every render and aborts the import at
runtime with a kcc parse error that names nothing.

`scripts/ci/realm-placeholder-export-check.py` closes that hole from the
RENDER — the env names the convergence Job actually exports, against the
placeholders the realm actually carries. It runs in `chart:lint`, right
after the base render. A render that carries no convergence Job is
refused as vacuous rather than passing.

It proves a placeholder is EXPORTED, not that its value is right: the
name is the contract this gate owns, the value belongs to the template
that computes it.

## The parity floor is a measurement

`config-parity-check.py --min-compared=N` floors how many variables the
run actually COMPARED. Every allowlist category (`mayDiffer`,
`codeDefault`, `composeOnly`, `notRead`, `secretProvided`) removes
variables from that set, so a reclassification lowers the count — and a
floor left where it was stops noticing. The floor equals the count, not
one below it.

So it is a MEASUREMENT, not a constant: re-measure it whenever the
allowlist changes (the gate prints the count in its first line) and
update the invocation in `.gitlab-ci.yml` in the same commit. A floor
that is even one below the count hides exactly the reclassification it
exists to catch.
