#!/usr/bin/env python3
"""The agent tier renders the whole agentic deployment, and ONE switch drives it.

Why this exists
---------------

The chart adopted the agent tier (issue #2273): `agent.enabled` renders the
agent-service workload, its Service, its tool-catalog ConfigMap and the
backend's agentic routing rows. Nothing else in the pipeline asserts the
tier's SHAPE:

- the parity gate compares the chart against the Compose file on the
  render where the tier is ON, so it cannot see that the tier also has to
  be INVISIBLE when it is off;
- the NetworkPolicy cross-check reads the flows, not the tier's switch;
- kubeconform validates the manifests' schema, not their completeness.

So the half-activated deployment this tier exists to prevent has no gate:
a chart that renders the agent workload while the backend's routing row
still says "0" (the BFF answers with the legacy leg while the agent sits
idle) — or the reverse, a backend that routes to an agent service nobody
renders — would pass every other check in the pipeline.

This script asserts the contract on the two renders that carry it:

  base render (the tier off)  -> no agent workload, and the backend's
                                  AGENT_ENABLED row reads "0"
  agent render (the tier on)   -> the Deployment, the Service, the
                                  tool-catalog ConfigMap and its mount,
                                  and the backend's AGENT_ENABLED row
                                  reads "1" with the agent's address

Usage: scripts/ci/chart-agent-tier-check.py <tier-off-render.yaml> <tier-on-render.yaml>
"""

import sys

import yaml

AGENT_COMPONENT = "agent-service"
AGENT_SERVICE = "agent-service"
AGENT_CATALOG = "agent-tool-catalog"
CATALOG_MOUNT = "/app/config"


def load(path):
    """The rendered documents of one render."""
    with open(path) as handle:
        return [doc for doc in yaml.safe_load_all(handle) if doc]


def workloads(docs):
    """{component: Deployment} — keyed by the pod label the policies select."""
    out = {}
    for doc in docs:
        if not isinstance(doc, dict) or doc.get("kind") != "Deployment":
            continue
        labels = (
            doc.get("spec", {}).get("template", {}).get("metadata", {}).get("labels", {})
        )
        component = labels.get("genieai.io/component")
        if component:
            out[component] = doc
    return out


def services(docs):
    """{name: Service}."""
    return {
        doc["metadata"]["name"]: doc
        for doc in docs
        if isinstance(doc, dict) and doc.get("kind") == "Service"
    }


def configmaps(docs):
    """{name: ConfigMap}."""
    return {
        doc["metadata"]["name"]: doc
        for doc in docs
        if isinstance(doc, dict) and doc.get("kind") == "ConfigMap"
    }


def env_rows(deployment):
    """{name: value} for the deployment's first container."""
    containers = deployment.get("spec", {}).get("template", {}).get("spec", {}).get(
        "containers", []
    )
    if not containers:
        return {}
    rows = {}
    for row in containers[0].get("env") or []:
        if "name" in row:
            rows[row["name"]] = row.get("value")
    return rows


def backend_flag(docs):
    """The backend's AGENT_ENABLED row — the tier's routing decision."""
    backend = workloads(docs).get("backend")
    if backend is None:
        return None
    return env_rows(backend).get("AGENT_ENABLED")


def backend_agent_url(docs):
    """The backend's AGENT_SERVICE_URL row — the tier's routing address."""
    backend = workloads(docs).get("backend")
    if backend is None:
        return None
    return env_rows(backend).get("AGENT_SERVICE_URL")


def container_ports(deployment):
    """The container ports the agent workload declares."""
    containers = deployment.get("spec", {}).get("template", {}).get("spec", {}).get(
        "containers", []
    )
    ports = []
    for container in containers:
        for port in container.get("ports") or []:
            if "containerPort" in port:
                ports.append(port["containerPort"])
    return ports


def service_ports(service):
    """{port: targetPort} — the Service's published ports."""
    out = {}
    for port in service.get("spec", {}).get("ports", []):
        if "port" in port:
            out[port["port"]] = port.get("targetPort")
    return out


def check_tier_off(docs, failures):
    """The tier is off: the chart renders no agent workload at all."""
    if AGENT_COMPONENT in workloads(docs):
        failures.append(
            f"the agent tier is off, but the chart still renders an {AGENT_COMPONENT} Deployment"
        )
    if AGENT_SERVICE in services(docs):
        failures.append(
            f"the agent tier is off, but the chart still renders the {AGENT_SERVICE} Service"
        )
    if AGENT_CATALOG in configmaps(docs):
        failures.append(
            f"the agent tier is off, but the chart still renders the {AGENT_CATALOG} ConfigMap"
        )
    flag = backend_flag(docs)
    if flag != "0":
        failures.append(
            f"the agent tier is off, but the backend's AGENT_ENABLED row reads {flag!r} "
            "(it must read '0' — a backend that routes to an agent nobody renders is the "
            "half-activated deployment the flag exists to prevent)"
        )


def check_tier_on(docs, failures):
    """The tier is on: the whole agentic deployment is rendered."""
    agent = workloads(docs).get(AGENT_COMPONENT)
    if agent is None:
        failures.append(
            f"the agent tier is on, but the chart renders no {AGENT_COMPONENT} Deployment"
        )
    else:
        rows = env_rows(agent)
        for required in ("AGENT_ENABLED", "AGENT_TOOL_CATALOG_PATH", "AGENT_DOCREPO_URL"):
            if required not in rows:
                failures.append(
                    f"the {AGENT_COMPONENT} Deployment carries no {required} row"
                )
        if rows.get("AGENT_ENABLED") != "1":
            failures.append(
                f"the {AGENT_COMPONENT} Deployment's AGENT_ENABLED row reads "
                f"{rows.get('AGENT_ENABLED')!r}, expected '1' — the service reports the "
                "value it sees in its readiness answer"
            )
        mounts = (
            agent.get("spec", {})
            .get("template", {})
            .get("spec", {})
            .get("containers", [{}])[0]
            .get("volumeMounts", [])
        )
        if not any(
            mount.get("mountPath") == CATALOG_MOUNT and mount.get("readOnly") for mount in mounts
        ):
            failures.append(
                f"the {AGENT_COMPONENT} Deployment mounts no read-only tool catalog at "
                f"{CATALOG_MOUNT} — the run surface reads the catalog at assembly and "
                "refuses a missing file"
            )

    service = services(docs).get(AGENT_SERVICE)
    if service is None:
        failures.append(f"the agent tier is on, but the chart renders no {AGENT_SERVICE} Service")
    else:
        published = service_ports(service)
        if not published:
            failures.append(
                f"the {AGENT_SERVICE} Service publishes no port — the backend's "
                "AGENT_SERVICE_URL dials it"
            )
        else:
            # The port is read off the RENDER, not stated here: the image
            # binds it, the chart states it, and the Service, the workload
            # and the backend's URL must all name the SAME one.
            for port, target in published.items():
                if target != port:
                    failures.append(
                        f"the {AGENT_SERVICE} Service publishes {port} but targets {target} — "
                        "the backend dials the published port, the pod answers on the target"
                    )
                if agent is not None and port not in container_ports(agent):
                    failures.append(
                        f"the {AGENT_SERVICE} Service publishes {port}, but the "
                        f"{AGENT_COMPONENT} workload declares no container port {port} — "
                        "the Service points at a port the pod never opens"
                    )
                url = backend_agent_url(docs)
                if url and not url.endswith(f":{port}"):
                    failures.append(
                        f"the backend's AGENT_SERVICE_URL reads {url!r}, but the "
                        f"{AGENT_SERVICE} Service publishes {port} — the routing row and "
                        "the Service disagree on the port"
                    )

    catalog = configmaps(docs).get(AGENT_CATALOG)
    if catalog is None:
        failures.append(
            f"the agent tier is on, but the chart renders no {AGENT_CATALOG} ConfigMap"
        )
    elif "tool-catalog.json" not in (catalog.get("data") or {}):
        failures.append(
            f"the {AGENT_CATALOG} ConfigMap carries no tool-catalog.json key — the agent "
            "reads the catalog under that name"
        )

    flag = backend_flag(docs)
    if flag != "1":
        failures.append(
            f"the agent tier is on, but the backend's AGENT_ENABLED row reads {flag!r} "
            "(it must read '1' — the same switch decides the workload and the routing, "
            "so the deployment can never be half-activated)"
        )
    # The ROUTE is the other half: a backend that says the tier is on but
    # carries no AGENT_SERVICE_URL row would send every agentic run to a
    # refused hop (or nowhere). The row must be PRESENT, not merely
    # well-formed when present — that is why the port comparison below
    # guards itself with `if url and ...` and this assertion does not.
    if backend_agent_url(docs) is None:
        failures.append(
            "the agent tier is on, but the backend carries no AGENT_SERVICE_URL row "
            "(the routing half of the switch — a backend that names the tier on and "
            "routes nowhere is the half-activated deployment)"
        )


def main(argv):
    if len(argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    off_docs = load(argv[1])
    on_docs = load(argv[2])

    failures = []
    check_tier_off(off_docs, failures)
    check_tier_on(on_docs, failures)
    if failures:
        for failure in failures:
            print(f"  {failure}")
        print()
        print("the agent tier does not render as a whole, or one switch does not drive it")
        return 1
    print("the agent tier renders whole, and one switch drives it")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
