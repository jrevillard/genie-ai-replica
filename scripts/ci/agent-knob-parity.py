#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Gate (c) of the parity manifest — the chart render carries the knob family.

The parity manifest (tests/config-validator/parity-manifest.json) is the
written retrieval/rerank/generation knob contract between the legacy
query path and the agent service. Its static gates (compose forward
parity, agent-code defaults) run in tests/config-validator, which cannot
render; THIS is gate (c), the check that needs a render: every
non-waived row whose consumers include the agent must appear in the
rendered agent-service Deployment's env, with the manifest's default as
its rendered value (CI renders from the chart's own defaults, so a
drift between the template and the manifest is a failed pipeline, not a
note in a file). A waived knob must NOT appear — forwarding it would
green-wash exactly what the waiver declines.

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


def default_matches(rendered: str, manifest_default: str) -> bool:
    """Numeric-aware comparison: the chart renders "20", the manifest
    records "20"; "20.0" and "20" are the same default, "20" and "21"
    are not. Non-numeric defaults compare as strings."""
    try:
        return float(rendered) == float(manifest_default)
    except (TypeError, ValueError):
        return rendered == manifest_default


def agent_workloads(docs) -> list:
    """(name, env) for every rendered agent-service workload.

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
        if labels.get(AGENT_COMPONENT_LABEL) != AGENT_COMPONENT:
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
            f"no rendered workload carries the {AGENT_COMPONENT_LABEL}={AGENT_COMPONENT} label — "
            "render with the agent tier enabled (agent.enabled=true), or the gate judged nothing"
        )
    if len(matches) > 1:
        names = ", ".join(name for name, _ in matches)
        raise SystemExit(
            f"{len(matches)} rendered workloads carry the {AGENT_COMPONENT_LABEL}={AGENT_COMPONENT} "
            f"label ({names}) — the knob contract names one workload; teach this gate which one "
            "before the render grows a second"
        )
    return matches


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rendered", help="the rendered chart manifest to judge")
    parser.add_argument("--manifest", default=str(DEFAULT_MANIFEST))
    args = parser.parse_args()

    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    with open(args.rendered) as handle:
        docs = [d for d in yaml.safe_load_all(handle) if d]
    workload_name, env = agent_workloads(docs)[0]

    drifts = []
    judged = 0
    for row in manifest.get("variables", []):
        name = row.get("name")
        if not name or row.get("class"):
            continue
        consumers = row.get("consumers") or []
        if row.get("waived"):
            if name in env:
                drifts.append(
                    f"{name}: waived ({str(row.get('waiver', ''))[:70]}...) but the agent render "
                    "carries it — a waived knob must not ride the agent surface"
                )
            continue
        if "agent" not in consumers:
            continue
        judged += 1
        if name not in env:
            drifts.append(
                f"{name}: the agent's env surface reads it (manifest consumers: "
                f"{', '.join(consumers)}) but the rendered agent-service carries no such row"
            )
        elif not default_matches(str(env[name]), str(row["default"])):
            drifts.append(
                f"{name}: the render carries {env[name]!r} but the manifest default is "
                f"{row['default']!r} — the template and the manifest disagree"
            )

    if drifts:
        print(
            f"agent knob parity: {len(drifts)} drift(s) between the render and the manifest:"
        )
        for drift in drifts:
            print(f"  DRIFT {drift}")
        return 1
    waived_absent = sum(
        1
        for r in manifest.get("variables", [])
        if r.get("waived") and not r.get("class")
    )
    print(
        f"agent knob parity: {workload_name} judged, {judged} agent-read knobs rendered from "
        f"the manifest's defaults, {waived_absent} waived rows absent, clean"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
