#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The collector exporters' retry-cap gate (#3360): no exporter retries forever.

!1862 (#3354) closed the lone forever-retry outlier BY HAND on both
lanes (compose ``configs/otel/otel-collector-config.yaml`` and the
chart's collector template). Nothing pinned the value, so a future
exporter added without a cap re-opens the wedge silently - no existing
gate reads these blocks. This gate reads BOTH lanes and pins the cap:

  - every exporter block with ``retry_on_failure.enabled: true`` must
    carry ``max_elapsed_time: 300s`` (the value !1862 shipped);
  - a deliberate exception rides an explicit ALLOWLIST row below
    (today: the chart agent's ``otlphttp/gateway``, whose cap-vs-comment
    decision is #3358's) - never a silent skip;
  - a lane the gate cannot see exporters on fails loudly: a vacuous
    pass is a false pass.

WHAT IT CANNOT SEE: an exporter that supports retrying but carries NO
``retry_on_failure`` block at all gets the collector's built-in default
(enabled, uncapped) and has nothing for this gate to judge - the repo
convention is that sink exporters DECLARE the block, and this gate
holds the declared ones to it.

Usage:
    python3 scripts/ci/exporter-retry-cap-check.py <compose-collector-config.yaml> <chart-render.yaml>

Exit 0 when every judged exporter carries the pinned cap (or its
allowlist row), 1 otherwise.
"""

import sys

import yaml

# libyaml when it is there: this gate parses chart-sized renders and the
# pure Python loader is ~9x slower on them.
LOADER = getattr(yaml, "CSafeLoader", yaml.SafeLoader)

# The cap !1862 shipped on every collector exporter, on both lanes.
PIN = "300s"

# The deliberate exceptions, named exactly: (lane, owner, exporter) ->
# reason. "owner" is the OpenTelemetryCollector CR name on the chart
# lane and "-" on the compose lane. A row here is a DECISION, not a
# skip: the gate prints every row it applies.
ALLOWLIST = {
    ("chart", "genieai-agent", "otlphttp/gateway"): (
        "the agent's peer is the IN-CLUSTER collector (pod-restart scale, "
        "not hours-long sink outages) - holding beats shedding; the "
        "cap-vs-comment decision is #3358's, kept visible here so the "
        "exception stays deliberate"
    ),
}


def _retrying(exporter):
    """True when the exporter declares retrying ON (the only shape the
    gate judges - a disabled or absent block is not a retry stance)."""
    block = (exporter or {}).get("retry_on_failure")
    return isinstance(block, dict) and block.get("enabled") is True


def _cap(exporter):
    return ((exporter or {}).get("retry_on_failure") or {}).get("max_elapsed_time")


def _judge_compose(path, allowed, failures):
    with open(path) as handle:
        config = yaml.load(handle, Loader=LOADER)
    exporters = (config or {}).get("exporters")
    if not isinstance(exporters, dict):
        failures.append("FAIL compose: no exporters block - the gate judges nothing")
        return
    for name, body in exporters.items():
        key = ("compose", "-", name)
        if not _retrying(body):
            continue
        cap = _cap(body)
        if cap == PIN:
            print(f"compose {name}: max_elapsed_time {PIN}")
        elif key in ALLOWLIST:
            allowed.append(key)
        else:
            detail = "without max_elapsed_time" if cap is None else f"max_elapsed_time {cap}, expected {PIN}"
            failures.append(f"FAIL compose {name}: retry_on_failure enabled {detail}")


def _judge_chart(path, allowed, failures):
    with open(path) as handle:
        docs = [doc for doc in yaml.load_all(handle, Loader=LOADER) if doc]
    collectors = [doc for doc in docs if doc.get("kind") == "OpenTelemetryCollector"]
    if not collectors:
        failures.append("FAIL chart: no OpenTelemetryCollector in the render - the gate judges nothing")
        return
    for cr in collectors:
        name = cr.get("metadata", {}).get("name", "?")
        exporters = (cr.get("spec", {}).get("config", {}) or {}).get("exporters")
        if not isinstance(exporters, dict):
            failures.append(f"FAIL chart {name}: the collector CR carries no exporters block")
            continue
        for exporter, body in exporters.items():
            key = ("chart", name, exporter)
            if not _retrying(body):
                continue
            cap = _cap(body)
            if cap == PIN:
                print(f"chart {name} {exporter}: max_elapsed_time {PIN}")
            elif key in ALLOWLIST:
                allowed.append(key)
            else:
                detail = "without max_elapsed_time" if cap is None else f"max_elapsed_time {cap}, expected {PIN}"
                failures.append(f"FAIL chart {name} {exporter}: retry_on_failure enabled {detail}")


def main(argv):
    if len(argv) != 3:
        print("usage: exporter-retry-cap-check.py <compose-config.yaml> <chart-render.yaml>", file=sys.stderr)
        return 2
    allowed, failures = [], []
    _judge_compose(argv[1], allowed, failures)
    _judge_chart(argv[2], allowed, failures)
    for key in allowed:
        print(f"ALLOWED {'chart' if key[0] == 'chart' else 'compose'} {key[1]} {key[2]}: {ALLOWLIST[key]}")
    for line in failures:
        print(line)
    print(f"exporter-retry-cap: {len(allowed)} allowed, {len(failures)} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
