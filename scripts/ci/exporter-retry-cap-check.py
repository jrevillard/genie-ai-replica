#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The collector exporters' retry-cap gate (#3360): no exporter retries forever.

!1862 (#3354) closed the lone forever-retry outlier BY HAND on both
lanes (compose ``configs/otel/otel-collector-config.yaml`` and the
chart's collector template). Nothing pinned the value, so a future
exporter added without a cap re-opens the wedge silently - no existing
gate reads these blocks. This gate reads BOTH lanes and pins the cap:

  - every exporter whose ``retry_on_failure`` block is not explicitly
    disabled (a PRESENT block defaults to enabled in the collector, and
    a quoted ``"true"`` is a spelling this repo has shipped elsewhere)
    must carry ``max_elapsed_time: 300s`` (the value !1862 shipped);
  - a deliberate exception rides an explicit ALLOWLIST row below
    (today: the chart agent's ``otlphttp/gateway``, whose cap-vs-comment
    decision is #3358's) - never a silent skip. A row that matches NO
    exporter on this run FAILS loudly: a stale row is either a cap to
    delete or an exception to re-point;
  - a lane the gate cannot see exporters on fails loudly: a vacuous
    pass is a false pass, and so is an unreadable input (the gate's own
    one-line FAIL, never a traceback).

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

# The spellings of "disabled" the collector's YAML would carry; anything
# else (a missing key, a bool, a quoted "true", ...) means enabled.
DISABLED = {"false", "0", "no", "off"}

# The deliberate exceptions, named exactly: (lane, owner, exporter) ->
# reason. "owner" is the OpenTelemetryCollector CR name on the chart
# lane and "-" on the compose lane. A row here is a DECISION, not a
# skip: the gate prints every row it applies, and a row that matches
# nothing on a run fails the run.
ALLOWLIST = {
    ("chart", "genieai-agent", "otlphttp/gateway"): (
        "the agent's peer is the IN-CLUSTER collector (pod-restart scale, "
        "not hours-long sink outages) - holding beats shedding; the "
        "cap-vs-comment decision is #3358's, kept visible here so the "
        "exception stays deliberate"
    ),
}


def _retrying(exporter):
    """True when the exporter's retry stance is ON: a retry_on_failure
    block that is present and not explicitly disabled (the collector's
    own default for a present block is enabled)."""
    block = (exporter or {}).get("retry_on_failure")
    if not isinstance(block, dict):
        return False
    enabled = block.get("enabled")
    if isinstance(enabled, str):
        return enabled.strip().lower() not in DISABLED
    if isinstance(enabled, int) and not isinstance(enabled, bool):
        return bool(enabled)  # confmap weak-decodes int 0 to false
    return enabled is not False


def _judge_exporter(lane, owner, name, body, allowed, failures):
    """ONE verdict for both lanes: the pinned cap, or an explicit
    allowlist row, or a failure naming lane, owner and exporter."""
    key = (lane, owner, name)
    cap = (body or {}).get("retry_on_failure", {}).get("max_elapsed_time")
    if cap == PIN:
        owner_part = f"{owner} " if owner != "-" else ""
        print(f"{lane} {owner_part}{name}: max_elapsed_time {PIN}")
    elif key in ALLOWLIST:
        allowed.append(key)
    else:
        detail = "without max_elapsed_time" if cap is None else f"max_elapsed_time {cap}, expected {PIN}"
        owner_part = f"{owner} " if owner != "-" else ""
        failures.append(f"FAIL {lane} {owner_part}{name}: retry_on_failure enabled {detail}")


def _load(path, lane, failures):
    try:
        with open(path) as handle:
            return list(yaml.load_all(handle, Loader=LOADER))
    except (OSError, UnicodeDecodeError, yaml.YAMLError) as exc:
        failures.append(f"FAIL {lane}: unreadable input ({exc})")
        return None


def _judge_compose(path, allowed, failures):
    docs = _load(path, "compose", failures)
    if docs is None:
        return
    config = docs[0] if docs else None
    exporters = (config or {}).get("exporters") if isinstance(config, dict) else None
    if not isinstance(exporters, dict):
        failures.append("FAIL compose: no exporters block - the gate judges nothing")
        return
    for name, body in exporters.items():
        if not _retrying(body):
            continue
        _judge_exporter("compose", "-", name, body, allowed, failures)


def _judge_chart(path, allowed, failures):
    docs = _load(path, "chart", failures)
    if docs is None:
        return
    collectors = [doc for doc in docs if isinstance(doc, dict) and doc.get("kind") == "OpenTelemetryCollector"]
    if not collectors:
        failures.append("FAIL chart: no OpenTelemetryCollector in the render - the gate judges nothing")
        return
    for cr in collectors:
        name = (cr.get("metadata") or {}).get("name", "?")
        spec = cr.get("spec") or {}
        config = spec.get("config") or {}
        exporters = config.get("exporters") if isinstance(config, dict) else None
        if not isinstance(exporters, dict):
            failures.append(f"FAIL chart {name}: the collector CR carries no exporters block")
            continue
        for exporter, body in exporters.items():
            if not _retrying(body):
                continue
            _judge_exporter("chart", name, exporter, body, allowed, failures)


def main(argv):
    if len(argv) != 3:
        print("usage: exporter-retry-cap-check.py <compose-config.yaml> <chart-render.yaml>", file=sys.stderr)
        return 2
    allowed, failures = [], []
    _judge_compose(argv[1], allowed, failures)
    _judge_chart(argv[2], allowed, failures)
    for key in ALLOWLIST:
        if key not in allowed:
            failures.append(f"FAIL allowlist {key[0]} {key[1]} {key[2]}: the row matched no exporter on this run - delete it or re-point it")
    for key in allowed:
        print(f"ALLOWED {'chart' if key[0] == 'chart' else 'compose'} {key[1]} {key[2]}: {ALLOWLIST[key]}")
    for line in failures:
        print(line)
    print(f"exporter-retry-cap: {len(allowed)} allowed, {len(failures)} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
