#!/usr/bin/env python3
"""Every rendered probe carries an explicit `timeoutSeconds`.

Why this exists
---------------
Kubernetes defaults a probe's `timeoutSeconds` to 1 second. On a loaded
node that default kills healthy workloads: measured on the shared 16-core
venue at load 18-20, Keycloak died on its liveness probe (exit 137) and
the Envoy data-plane proxies restarted in the middle of an E2E run, and
the probes had to be relaxed live to get the suite through.

The first fix swept `services.*.probes` in values.yaml — and missed two
workloads, because they do not read that block: `dataprep` and
`pii-service` are OPEA-tier templates whose probes are built in the
template. Both kept the 1 s default while every gate stayed green: the
text sweep enumerated the values keys, and no gate read the RENDER.

So this gate reads the render. It renders the chart on the surfaces that
exercise every tier the chart can ship, and refuses any readiness,
liveness or startup probe that carries no `timeoutSeconds` — naming the
resource and the probe.

The 5 seconds is the considered value everywhere no larger one exists;
an existing larger value (the agent's 10 s) is left alone — this gate
asserts presence, not a number. An ABSENT `timeoutSeconds` is the defect:
it silently inherits a 1 s default the chart never chose.

What it does NOT cover, by construction: probes inside operator-managed
CRs the chart writes but does not own the pod spec of. The
OpenTelemetryCollector CR exposes no probe configuration at all (checked
against the CRD: `spec` carries config, mode, replicas, serviceAccount,
observability, targetAllocator, affinity, securityContext — no probe
field), so `genieai-collector-collector` keeps the operator's own probes
and this gate cannot see them. Same for the Victoria* and Grafana CRs.

Usage: scripts/ci/probe-timeouts-check.py [chart-path]
       CHART=charts/genieai-umbrella scripts/ci/probe-timeouts-check.py
"""

import functools
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

import yaml

# Every kind whose pod spec the chart owns. A CronJob carries its pod
# under spec.jobTemplate.spec.template; a Pod under its own spec.
WORKLOAD_KINDS = ("Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job", "CronJob", "Pod")
PROBES = ("readinessProbe", "livenessProbe", "startupProbe")

# The GPU node host the CI renders use (charts/ci/README.md).
GPU_NODE_HOST = "https://gpu.ci-render.local:444"

# libyaml when it is there: this gate parses several chart-sized renders
# and the pure Python loader is ~18x slower on them.
LOADER = getattr(yaml, "CSafeLoader", yaml.SafeLoader)


def fixture_flags(chart_path, name):
    """The shared CI render fixture, resolved next to the chart."""
    ci_dir = os.path.join(os.path.dirname(os.path.abspath(chart_path)), "ci")
    fixture = os.path.join(ci_dir, name)
    if not os.path.isfile(fixture):
        sys.exit(f"missing render fixture: {fixture}")
    with open(fixture) as handle:
        flags = []
        for line in handle:
            line = line.strip()
            if line:
                flags.extend(line.split())
    return flags


@functools.lru_cache(maxsize=None)
def kube_version(chart_path):
    """The Kubernetes version every render targets (charts/ci/kube-version)."""
    ci_dir = os.path.join(os.path.dirname(os.path.abspath(chart_path)), "ci")
    version_file = os.path.join(ci_dir, "kube-version")
    if not os.path.isfile(version_file):
        sys.exit(f"missing kube version fixture: {version_file}")
    with open(version_file) as handle:
        return handle.read().strip()


def surfaces(chart_path):
    """(label, flags) for every surface a probe can be rendered on.

    The BASE surface alone cannot see the two workloads this gate exists
    for: `dataprep` and `pii-service` render only with the OPEA tier on.
    Each tier is therefore switched on by its own surface, in both GPU
    modes where the mode changes what renders (the in-cluster mode adds
    the model Deployments).
    """
    base = fixture_flags(chart_path, "render-base-flags")
    full = base + fixture_flags(chart_path, "render-full-flags")
    agent = fixture_flags(chart_path, "render-agent-flags")
    return [
        ("base", base),
        # The in-cluster mode IS the OPEA tier's own model tier: the model
        # Deployments it renders (vllm, tei, tei-reranker) live there, and
        # the chart REFUSES the in-cluster mode with the OPEA tier off (the
        # agent tier's endpoints would point at Services nothing creates).
        # The base surface carries the agent tier by default, so this
        # surface has to switch the OPEA tier on - the same pairing the
        # CI's own in-cluster renders use.
        (
            "base, in-cluster GPU",
            base + ["--set=opea.enabled=true", "--set=opea.gpu.mode=in-cluster"],
        ),
        ("full tier", full + [f"--set=opea.gpu.nodeHost={GPU_NODE_HOST}"]),
        (
            "full tier, in-cluster GPU",
            full + ["--set=opea.gpu.mode=in-cluster"],
        ),
        (
            "OKF pillar",
            full + [f"--set=opea.gpu.nodeHost={GPU_NODE_HOST}", "--set=okf.enabled=true"],
        ),
        (
            "agent tier",
            base
            + agent
            + [
                "--set=agent.enabled=true",
                f"--set=opea.gpu.nodeHost={GPU_NODE_HOST}",
            ],
        ),
        (
            "agent tier with web search",
            base
            + agent
            + [
                "--set=agent.enabled=true",
                "--set=agent.webSearch.enabled=true",
                f"--set=opea.gpu.nodeHost={GPU_NODE_HOST}",
            ],
        ),
        (
            "prod profile",
            full
            + [
                "--set=clusterProfile=prod",
                "--set=ingress.tls.enabled=true",
                "--set=ingress.tls.issuerName=selfsigned",
                f"--set=opea.gpu.nodeHost={GPU_NODE_HOST}",
            ],
        ),
    ]


def render(chart_path, flags):
    cmd = [
        "helm",
        "template",
        "test",
        chart_path,
        "-n",
        "genieai",
        "--kube-version",
        kube_version(chart_path),
    ] + list(flags)
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        sys.exit("render failed:\n" + proc.stderr[:2000])
    return [doc for doc in yaml.load_all(proc.stdout, Loader=LOADER) if doc]


def pod_spec(doc):
    """The pod spec a workload renders, whatever kind carries it."""
    spec = doc.get("spec") or {}
    if doc.get("kind") == "CronJob":
        return ((spec.get("jobTemplate") or {}).get("spec") or {}).get("template", {}).get("spec") or {}
    if doc.get("kind") == "Pod":
        return spec
    return (spec.get("template") or {}).get("spec") or {}


def probes(docs):
    """(resource, container, probe name, probe) for every rendered probe."""
    found = []
    for doc in docs:
        if not isinstance(doc, dict) or doc.get("kind") not in WORKLOAD_KINDS:
            continue
        resource = doc.get("metadata", {}).get("name", "<unnamed>")
        pod = pod_spec(doc)
        # Init containers carry probes too (a restartable sidecar), and a
        # gate that claims to refuse every rendered probe must see them.
        containers = (pod.get("containers") or []) + (pod.get("initContainers") or [])
        for container in containers:
            for name in PROBES:
                probe = container.get(name)
                if probe is not None:
                    found.append((resource, container.get("name", "<unnamed>"), name, probe))
    return found


def main():
    chart_path = (
        sys.argv[1]
        if len(sys.argv) > 1
        else os.environ.get("CHART", "charts/genieai-umbrella")
    )
    failures = []
    vacuous = []
    total = 0
    plan = surfaces(chart_path)
    # The renders are independent helm subprocesses: render them together,
    # then walk the surfaces in their declared order so the report reads
    # the same as a sequential run.
    with ThreadPoolExecutor(max_workers=min(4, len(plan))) as pool:
        rendered = list(pool.map(lambda surface: render(chart_path, surface[1]), plan))
    for (label, _flags), docs in zip(plan, rendered):
        found = probes(docs)
        if not found:
            # A surface that renders nothing gates nothing: a renamed
            # toggle, a flags typo or a workload that stopped rendering
            # would otherwise turn this gate green over an empty set.
            vacuous.append(label)
            print(
                f"FAIL: {label} — 0 probes rendered: the surface gated nothing "
                "(a tier switched off, a flags typo, or a workload that stopped rendering)"
            )
            continue
        total += len(found)
        missing = [
            (resource, container, name, probe)
            for resource, container, name, probe in found
            if "timeoutSeconds" not in probe
        ]
        if missing:
            print(f"FAIL: {label} — {len(missing)} probe(s) of {len(found)} without timeoutSeconds:")
            for resource, container, name, probe in missing:
                print(
                    f"  {resource}/{container}: {name} carries no timeoutSeconds "
                    f"— the kubelet applies its 1 s default "
                    f"(periodSeconds={probe.get('periodSeconds')}, "
                    f"failureThreshold={probe.get('failureThreshold')})"
                )
            failures.extend(missing)
        else:
            print(f"PASS: {label} — {len(found)} probes, all with an explicit timeoutSeconds")

    if vacuous:
        print(
            f"\n{len(vacuous)} surface(s) rendered no probe at all: {', '.join(vacuous)} — "
            "fix the surface before trusting this gate"
        )
    if failures:
        print(
            f"\n{len(failures)} probe(s) across the surfaces inherit the 1 s default — "
            "set timeoutSeconds explicitly (5 s where no considered value exists)"
        )
    if failures or vacuous:
        return 1
    print(f"\nevery rendered probe ({total} across the surfaces) carries an explicit timeoutSeconds")
    return 0


if __name__ == "__main__":
    sys.exit(main())
