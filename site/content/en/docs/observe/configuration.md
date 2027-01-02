---
title: Configuration
description: Environment variables, retention, sampling, and how to enable or disable the GENIE.AI observability stack.
weight: 5
aliases:
  - /docs/observability/configuration/
mode: reference
persona: deployer
owner: "docs-stewards"
last_reviewed: 2026-11-17
pins:
  - "components/gov-chat-backend/src/host/tracing.js:18: const SERVICE_NAME = 'backend';"
  - "deploy/ansible/templates/env.j2:817: KONG_TRACING_INSTRUMENTATIONS={{ kong_tracing_instrumentations | default('request', true) }}"
  - "docker-compose.yaml:377: KONG_TRACING_INSTRUMENTATIONS=${KONG_TRACING_INSTRUMENTATIONS:-request}"
  - 'docker-compose.yaml:3795: #   - "${GRAFANA_PORT:-3002}:3000"'
---

The observability stack has **two layers** with different defaults. VictoriaLogs
and the OTel Collector are **always-on** (no environment opt-out) — the admin
logs UI queries VictoriaLogs directly and every container ships logs via the
fluentd driver, so VL is not gated. The in-app OTel SDK is **opt-in** via
`ENABLE_OBSERVABILITY=0|1` (default `0`). Profile-gated services (Grafana,
VictoriaMetrics, VictoriaTraces, tempo-proxy) come up with the `observability`
profile in Compose, or `ENABLE_OBSERVABILITY=1` in Swarm.

**Prerequisites:** an existing GENIE.AI deploy with an editable `.env` file.
See the deployment guides for setup —
[Docker Swarm Setup]({{< relref "/docs/deploy/docker-swarm-setup" >}}) or
[Docker Compose Setup]({{< relref "/docs/deploy/docker-compose-setup" >}}).
Also: ensure enough disk for the retention windows below (defaults are 30
days of metrics, logs, and traces).

## Telemetry pipeline

```mermaid
flowchart LR
    subgraph Apps[App + AI services]
        BE[Backend<br/>Node.js OTel SDK]
        DR[Document Repository]
        OPEA[OPEA Python<br/>FastAPI OTel]
        KONG[Kong<br/>OTel plugin]
    end
    subgraph Ingest[Container stdout / fluentd driver]
        FL[fluentd]
    end
    OC[OTel Collector<br/>4318 OTLP, 24224 fluent_forward]
    VM[(VictoriaMetrics<br/>8428)]
    VL[(VictoriaLogs<br/>9428)]
    VT[(VictoriaTraces<br/>10428)]
    GF[Grafana<br/>Kong /grafana/]

    BE -->|OTLP traces + metrics| OC
    DR -->|OTLP traces + metrics| OC
    OPEA -->|OTLP traces + metrics| OC
    KONG -->|OTLP traces| OC
    Apps --> FL --> OC
    OC --> VM
    OC --> VL
    OC --> VT
    VM --> GF
    VL --> GF
    VT --> GF
```

Three signal paths converge on the OTel Collector: (1) app and OPEA SDKs
push traces + metrics over OTLP, (2) Kong pushes traces via its OTel
plugin, (3) every container's stdout/stderr is tailed by the fluentd
log driver and forwarded over `fluent_forward` (port 24224,
localhost-only). The Collector fans out to the three Victoria* stores;
Grafana queries all three behind `/grafana/`.

## Enabling

| Variable | Default | Required | Notes |
|---|---|---|---|
| `ENABLE_OBSERVABILITY` | `0` | No | **Must be `0` or `1`** (not `true`/`false`). |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://otel-collector:4318` | No | OTLP base URL instrumented services export traces + metrics to. The collector appends `/v1/traces` and `/v1/metrics` itself. Override only for an external collector. |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | `http://otel-collector:4318/v1/logs` | No | OTLP logs endpoint (backend + doc-repo + OPEA). Setting the signal-specific endpoint makes the SDK use it as-is instead of appending `/v1/logs` to `OTEL_EXPORTER_OTLP_ENDPOINT`. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | `grpc://127.0.0.1:4317` | No | Legacy OTLP gRPC traces endpoint (pre-OTel-Collector setup). Leave at default unless you have a specific reason to use gRPC. |

> **The defaults above are the Compose service names.** On Kubernetes the
> collector is an OpenTelemetry Operator custom resource and its Service
> is named `genieai-collector-collector` — the chart wires the app
> services to it itself, so an operator never sets
> `OTEL_EXPORTER_OTLP_ENDPOINT` there. Overriding it by hand to
> `http://otel-collector:4318` points at a Service that does not exist.
> The Kubernetes observability topology is described in
> [Kubernetes observability](#kubernetes-observability) below.

### How it is enabled per deployment mode

- **Docker Compose** — `docker compose --profile observability up -d`. The
  profile gates `victoriametrics`, `victoriatraces`, `tempo-proxy`, and
  `grafana`. The OTel Collector and VictoriaLogs are **always on** (the
  Collector is required for the fluentd logging driver to ship container logs,
  and VictoriaLogs is required by the admin log endpoints).
- **Docker Swarm** — `ENABLE_OBSERVABILITY=1` in `.env`. The same four
  services scale from `replicas: 0` to `replicas: 1`; the Collector and VL
  are always on.
- **Ansible** — `enable_observability: "1"` in `group_vars/all.yml` (the
  playbook provisions the Grafana dashboards and provisioning only when the
  flag is `1`).

## Sampling

| Variable | Default | Honored? | Notes |
|---|---|---|---|
| `OTEL_TRACES_SAMPLER_RATE` | 100.0 | Yes | Probability percentage applied by the collector's `probabilistic_sampler` processor. Lower for high-volume prod; raise when diagnosing. Metrics and logs are not sampled. |
| `KONG_TRACING_SAMPLING_RATE` | 1.0 | **No** | Declared for future use. The Kong OTel plugin config in `api-gateway-solution/new-config/kong_config.json` hardcodes `sampling_rate: 1.0`, and `restore-kong-config.sh` never PATCHes `config.sampling_rate` from the env var. Treat the Kong sampling rate as fixed at 1.0 today. |
| `KONG_TRACING_INSTRUMENTATIONS` | `request` | **No** | Injected into the Kong container's environment by `docker-compose.yaml:377` and `deploy/ansible/templates/env.j2:817`, but the Kong OTel plugin schema does not expose an `instrumentations` field — neither in `kong_config.json` nor in `restore-kong-config.sh`. The env var has no effect on what spans Kong emits. |

## Retention

Each Victoria store keeps data for a configurable window; lower it to save
disk, raise it for longer historical analysis.

| Variable | Default | Effect |
|---|---|---|
| `VICTORIAMETRICS_RETENTION` | `30d` | Metrics retention period. |
| `VICTORIALOGS_RETENTION` | `30d` | Logs retention period. |
| `VICTORIATRACES_RETENTION` | `30d` | Traces retention period. |

## Grafana access

Grafana is served behind the Kong gateway at `/grafana/` (no direct host port
exposed) with Keycloak OIDC SSO.

| Variable | Default | Required | Notes |
|---|---|---|---|
| `GRAFANA_PORT` | `3002` | No | Optional local-debug host port (default of `${GRAFANA_PORT:-3002}` is **commented out** in `docker-compose.yaml:3795`). Grafana is normally reached via Kong `/grafana/`. Uncomment the `ports:` block for local debugging only. |
| `GRAFANA_ADMIN_USER` | `admin` | No | Local admin username (break-glass only — the login form is disabled by `GF_AUTH_DISABLE_LOGIN_FORM=true`). |
| `GRAFANA_ADMIN_PASSWORD` | _(empty)_ | **Yes, when enabled** | Local admin password. |
| `KC_GRAFANA_CLIENT_ID` | `grafana` | No | Keycloak OIDC client id for Grafana SSO. Created by `keycloak-config-cli`. |
| `KC_GRAFANA_CLIENT_SECRET` | _(empty)_ | **Yes, when enabled** | Keycloak OIDC client secret. |

> **SSO is the intended access path.** The local admin is a break-glass
> account; day-to-day access goes through Keycloak, so access is governed by
> the same identity provider as the rest of the platform.

### Verify SSO works

1. Browse to `https://<your-domain>/grafana/`.
2. You should be redirected to the Keycloak realm login — sign in with a
   realm user.
3. After login you land in Grafana with your Keycloak username.
4. If the **local admin login form** appears instead of the Keycloak redirect,
   `KC_GRAFANA_CLIENT_SECRET` is wrong (or `KC_GRAFANA_CLIENT_ID` does not
   match what `keycloak-config-cli` created).

## Collector placement

**Docker Compose / Swarm.** The OTel Collector runs in Docker Swarm `mode: global` with **no node
placement constraint** — one collector on **every** node (gateway, genieai,
gpu). **You do not need to do anything for collector placement** — the stack
already runs one collector per Swarm node, so container logs are captured
regardless of where the scheduler lands a service.

The collector's `fluent_forward` receiver (port 24224) is bound to
`0.0.0.0:24224` inside the container, but the Swarm port mapping is
`mode: host, host_ip: 127.0.0.1`, so only the local Docker daemon can push
container logs into it. External log injection is blocked by design.

> Verify on the **Observability stack health** dashboard — `otelcol_*` metrics
> are non-zero from every Swarm node.

### Kubernetes observability

The Helm chart renders the same three signal paths with **different
objects**, and it is not a 1:1 rename — the collector becomes an
OpenTelemetry Operator custom resource and the Victoria* stores become
vm-operator custom resources:

| Piece | Compose / Swarm | Kubernetes |
|---|---|---|
| Log agent | fluentd log driver → collector | `OpenTelemetryCollector` **DaemonSet** `genieai-agent` (namespace `genieai-obs`), image `opentelemetry-collector-k8s` |
| Collector | container `otel-collector` | `OpenTelemetryCollector` **Deployment** `genieai-collector` (namespace `genieai`), image `opentelemetry-collector-contrib` |
| Collector Service | `otel-collector:4318` | `genieai-collector-collector:4318` (`-extension:13133` health, `-headless`, `-monitoring:8888`) |
| VictoriaLogs | container `victorialogs` | `VLSingle` CR → Service `vlsingle-victorialogs:9428` |
| VictoriaMetrics | container `victoriametrics` | `VMSingle` CR → Service `vmsingle-vmetrics:8428` |
| VictoriaTraces | container `victoriatraces` | `VTSingle` CR → Service `vtsingle-vtraces:10428` |
| Grafana | container `grafana` | Grafana Operator CR → Service `genieai-grafana-service` |

The tiers are separate values: `observability.logs.enabled` (default
**true** — the admin logs UI reads VictoriaLogs), `observability.metrics.enabled`
and `observability.traces.enabled` (default false), plus
`observability.grafana.enabled`.

**The cluster prerequisites are the OpenTelemetry Operator and the
vm-operator** — the default install renders the collector and the
`VLSingle` CR, so both operators must be present before the release
installs. `scripts/install-prereqs.sh` installs them.

Two knobs that fail quietly when the cluster is not what the chart
assumes:

- `observability.collectorImage` — the chart pins the **contrib**
  distribution because the collector's `prometheusremotewrite` exporter
  needs it. Point it at the plain `k8s` distribution and the collector
  refuses to start (`unknown type: "prometheusremotewrite"`), taking the
  logs and traces pipelines with it.
- `observability.collectorAgent.apiServerCIDRs` — the agent's
  `k8sattributes` processor needs the API server, which a NetworkPolicy
  cannot name. Empty (the default) means the CNI's own default applies.
  On a CNI that denies host-to-pod traffic (Cilium with
  `--allow-localhost=policy`, a hardened Calico), the agent's watch dies
  **silently**: logs still arrive, but every row loses its
  `k8s.pod.name` / `service.name`. Set this to the control plane's
  address range when the cluster blocks it.

## Disabling

Set `ENABLE_OBSERVABILITY=0` (Swarm) or omit the `observability` profile
(Compose). What stops and what does not:

- **Always-on regardless of the flag** — `otel-collector` (the fluentd logging
  driver needs it) and `victorialogs` (admin endpoints depend on it).
- **Gated by the flag** — `victoriametrics`, `victoriatraces`, `tempo-proxy`,
  and `grafana` scale to `replicas: 0` and are not started under the
  `observability` profile.

The Collector continues to receive OTLP, but every exporter is configured
with `sending_queue` and `retry_on_failure`, so traces/logs/metrics are
**buffered on disk** (file-backed for traces) and retried — telemetry is not
lost unless the queue is full. Application services continue to run
unaffected.

> **Practical consequences of disabling.** Grafana dashboards stop refreshing
> (Grafana is off); the **OTel Collector Down** alert will fire (no
> VictoriaMetrics to scrape — silence the rule while observability is off, or
> the on-call channel gets woken up nightly). Backend log records continue to
> reach VictoriaLogs (always-on), so the Admin Logs UI keeps working.

## Identity model (service.namespace / service.name / service.version)

Telemetry emitted by every instrumented service carries a hard-coded identity
triple (no environment override, per the 2026-09-18 ops decision). Dashboards
and alerting query against it.

| Attribute | Value | Notes |
|---|---|---|
| `service.namespace` | `genie-core` (backend, document-repository) **or** `genieai` (OPEA overlay) | Two-namespace model: the GENIE.AI services you operate yourself live in `genie-core`; the OPEA-wrapped AI services live in `genieai`. |
| `service.name` | per-service — `backend` (gov-chat-backend), `document-repository` (`components/document-repository`), `agent-service`, `retrieval-service`, `genieai-dataprep` | GENIE.AI core services carry no prefix (`backend`, `document-repository`) — the `SERVICE_NAME` constant (`'backend'` at `components/gov-chat-backend/src/host/tracing.js:18`) and the Compose service name match. The OPEA-wrapped dataprep carries the `genieai-` prefix (set in `genie-ai-overlay/tracing.py` `setup_tracing("<svc>")`). Canonical reference for the exact list is [Service registry]({{< relref "/docs/reference/service-registry" >}}). |
| `service.version` | `1.0.0` | Pinned at SDK init (the project does not yet ship build-time version stamping). |

The `service.namespace` is the natural filter for cross-service queries
(everything in `genieai` participates in the RAG pipeline; `genie-core`
participates in admin/UI/ingest). Cross-link:
[`observe/dashboards.md`]({{< relref "dashboards" >}}) where the namespace
appears in the common-tag set for the pre-built dashboards.

## Config file locations

| Artifact | Path |
|---|---|
| Collector config | `configs/otel/otel-collector-config.yaml` |
| Grafana datasources | `configs/grafana/provisioning/datasources/` |
| Grafana dashboards | `configs/grafana/provisioning/dashboards/` |
| Grafana alerting | `configs/grafana/provisioning/alerting/` |
| OTel integration guide | `configs/otel/README.md` |

## Next steps

Once enabled, open Grafana → Dashboards to confirm the 9 dashboards are
present (see [Dashboards]({{< relref "dashboards" >}})), then visit
[Alerting]({{< relref "alerting" >}}) to wire a contact point and confirm the
alert chain is live.