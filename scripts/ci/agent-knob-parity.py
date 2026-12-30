#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Gate (c) of the parity manifest — the chart render carries the knob family.

The parity manifest (tests/config-validator/parity-manifest.json) is the
written retrieval/rerank/generation knob contract between the legacy
query path and the agent service. Its static gates (compose forward
parity, agent-code defaults) run in tests/config-validator, which cannot
render; THIS is gate (c), the check that needs a render: every
non-waived row whose consumers name the agent or the retriever (19 of
the manifest's 27 named non-waived rows today) must appear in the
rendered env of the workload that READS it — the agent-service
Deployment for the three rows the agent still reads, the
retrieval-service Deployment for the sixteen-row family it owns now —
with the manifest's default as its rendered value (CI renders from the
chart's own defaults, so a drift between the template and the manifest
is a failed pipeline, not a note in a file). A waived knob must NOT
appear — forwarding it would green-wash exactly what the waiver
declines.

Usage (the chart:parity job):
    python3 scripts/ci/agent-knob-parity.py /tmp/rendered.yaml

The manifest and the chart live in the same checkout, so the manifest
the gate reads is always the one the chart was rendered against.
"""

import argparse
import json
import sys
from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_MANIFEST = REPO_ROOT / "tests/config-validator/parity-manifest.json"
AGENT_COMPONENT_LABEL = "genieai.io/component"
AGENT_COMPONENT = "agent-service"
RETRIEVAL_COMPONENT = "retrieval-service"


def default_matches(rendered: str, manifest_default: str) -> bool:
    """Numeric-aware comparison: the chart renders "20", the manifest
    records "20"; "20.0" and "20" are the same default, "20" and "21"
    are not. Non-numeric defaults compare as strings."""
    try:
        return float(rendered) == float(manifest_default)
    except (TypeError, ValueError):
        return rendered == manifest_default


def row_component(row: dict) -> str | None:
    """The workload a row is judged against.

    The agent for the rows it still reads (the two calibration rows and
    the agent's own retrieval timeout), the retrieval service for the
    family it owns now, and None for a row neither reads (not judged
    here)."""
    consumers = row.get("consumers") or []
    if "agent" in consumers:
        return AGENT_COMPONENT
    if "retriever" in consumers:
        return RETRIEVAL_COMPONENT
    return None


def judged_rows(manifest_rows: list) -> list:
    """(component, name, default, consumers) for every row the gate judges.

    The routing lives here, in the gate: this is the rule under test. The
    twin keeps its OWN copy of the rule on purpose — the independent
    expectation it judges the gate against — and asserts the two agree;
    that agreement is what pins the rule the gate actually applies."""
    out = []
    for row in manifest_rows:
        name = row.get("name")
        if not name or row.get("class") or row.get("waived"):
            continue
        component = row_component(row)
        if component is None:
            continue
        out.append((component, name, str(row["default"]), row.get("consumers") or []))
    return out


def agent_workload(docs, component: str = AGENT_COMPONENT) -> tuple:
    """(name, env) of THE rendered workload of one component.

    The agent tier is one Deployment with one container today; a second
    workload carrying the component label (a canary, a future Job) makes
    the judged surface ambiguous, and the gate refuses to guess which one
    the contract is about — naming every match instead."""
    matches = []
    for doc in docs:
        if not isinstance(doc, dict) or doc.get("kind") not in (
            "Deployment",
            "StatefulSet",
        ):
            continue
        labels = (doc.get("metadata") or {}).get("labels") or {}
        if labels.get(AGENT_COMPONENT_LABEL) != component:
            continue
        env = {}
        for container in doc["spec"]["template"]["spec"].get("containers", []):
            for row in container.get("env") or []:
                name = row.get("name")
                if name:
                    env[name] = row.get("value")
        matches.append(((doc.get("metadata") or {}).get("name") or "?", env))
    if not matches:
        raise SystemExit(
            f"no rendered workload carries the {AGENT_COMPONENT_LABEL}={component} label — "
            "the tier renders on every install (no switch turns it on), so a render without "
            "the workload is not this chart's render: check the render file and the chart "
            "it came from — the gate judged nothing"
        )
    if len(matches) > 1:
        names = ", ".join(name for name, _ in matches)
        raise SystemExit(
            f"{len(matches)} rendered workloads carry the {AGENT_COMPONENT_LABEL}={component} "
            f"label ({names}) — the knob contract names one workload; teach this gate which one "
            "before the render grows a second"
        )
    return matches[0]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rendered", help="the rendered chart manifest to judge")
    args = parser.parse_args()

    manifest = json.loads(Path(DEFAULT_MANIFEST).read_text(encoding="utf-8"))
    with open(args.rendered) as handle:
        docs = [d for d in yaml.safe_load_all(handle) if d]
    workloads = {
        AGENT_COMPONENT: agent_workload(docs, AGENT_COMPONENT),
        RETRIEVAL_COMPONENT: agent_workload(docs, RETRIEVAL_COMPONENT),
    }

    # The routing is ONE rule (row_component, reached through
    # judged_rows) — the rule the twin tests against its own independent
    # expectation. The manifest order is kept by walking the rows in
    # order and looking each one up: the drift list reads the way the
    # manifest does.
    routing = {
        name: (component, default, consumers)
        for component, name, default, consumers in judged_rows(
            manifest.get("variables", [])
        )
    }
    drifts = []
    judged = 0
    waived_absent = 0
    for row in manifest.get("variables", []):
        name = row.get("name")
        if not name or row.get("class"):
            continue
        # Only the rows READ by the deployed workloads are judged here:
        # a waived row's service-side consumers are the legacy lane's
        # shape, not a contract this gate carries.

        if row.get("waived"):
            if name in workloads[AGENT_COMPONENT][1]:
                drifts.append(
                    f"{name}: waived ({str(row.get('waiver', ''))[:70]}...) but the agent render "
                    "carries it — a waived knob must not ride the agent surface"
                )
            else:
                waived_absent += 1
            continue
        entry = routing.get(name)
        if entry is None:
            continue
        component, default, consumers = entry
        env = workloads[component][1]
        judged += 1
        if name not in env:
            drifts.append(
                f"{name}: the {component} env surface reads it (manifest consumers: "
                f"{', '.join(consumers)}) but the rendered {component} carries no such row"
            )
        elif not default_matches(str(env[name]), default):
            drifts.append(
                f"{name}: the render carries {env[name]!r} but the manifest default is "
                f"{default!r} — the template and the manifest disagree"
            )

    if drifts:
        print(
            f"agent knob parity: {len(drifts)} drift(s) between the render and the manifest:"
        )
        for drift in drifts:
            print(f"  DRIFT {drift}")
        return 1
    print(
        f"agent knob parity: {judged} read knobs rendered from the manifest's defaults "
        f"(agent + retrieval-service workloads), {waived_absent} waived rows absent from the agent, clean"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
