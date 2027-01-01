#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for the configuration parity gate (config-parity-check.py).

The gate answers ONE question per service pair: do the chart and Compose
configure the same application the same way, in BOTH directions? The
forward walk (every Compose row must exist on the chart, with the same
value) predates this twin; the reverse walk (every chart-rendered row
must have a Compose counterpart or a filed `chartOnly` reason) is what
the twin pins hardest — it exists because the forward-only gate shipped
a dead chart row green (!1856's VICTORIALOGS_URL).

The gate is a hyphenated script, so the tests drive it as the pipeline
does — a subprocess over temp render/compose/values/allowlist files —
and assert its exit code and its own words.
"""

import json
import subprocess
import sys
from pathlib import Path

import yaml

SCRIPT = Path(__file__).with_name("config-parity-check.py")

COMPONENT = "web-comp"
# The values key and the pod label agree here (the chart's one mapped
# exception is redisCache -> redis-cache, which the gate handles with its
# own VALUES_KEY_TO_COMPONENT table).
VALUES_KEY = "web-comp"
COMPOSE_NAME = "web"


def _workload(env_rows, kind="Deployment", init_rows=None):
    spec = {"containers": [{"name": "c", "env": env_rows}]}
    if init_rows is not None:
        spec["initContainers"] = [{"name": "wait", "env": init_rows}]
    return {
        "kind": kind,
        "metadata": {"name": f"genieai-umbrella-{COMPONENT}"},
        "spec": {
            "template": {
                "metadata": {"labels": {"genieai.io/component": COMPONENT}},
                "spec": spec,
            }
        },
    }


def _env_rows(rows):
    """[{name, value}] from (name, value) pairs; None renders valueFrom."""
    out = []
    for name, value in rows:
        if value is None:
            out.append(
                {
                    "name": name,
                    "valueFrom": {"secretKeyRef": {"name": "some-secret", "key": name}},
                }
            )
        else:
            out.append({"name": name, "value": value})
    return out


def _write_fixtures(
    tmp_path,
    compose_rows,
    rendered_rows,
    declared_rows=None,
    allowlist_extra=None,
    init_rows=None,
):
    """The four input files, from plain (name, value) pairs."""
    compose = {
        "services": {
            COMPOSE_NAME: {"environment": [f"{k}={v}" for k, v in compose_rows]}
        }
    }
    compose_path = tmp_path / "compose.yaml"
    compose_path.write_text(yaml.safe_dump(compose))

    values = {}
    if declared_rows:
        values = {"services": {VALUES_KEY: {"env": dict(declared_rows)}}}
    values_path = tmp_path / "values.yaml"
    values_path.write_text(yaml.safe_dump(values))

    allowlist = {"services": {VALUES_KEY: {"compose": COMPOSE_NAME, "chart": COMPONENT}}}
    allowlist["services"][VALUES_KEY].update(allowlist_extra or {})
    allowlist_path = tmp_path / "allowlist.json"
    allowlist_path.write_text(json.dumps(allowlist))

    render_path = tmp_path / "rendered.yaml"
    render_path.write_text(
        yaml.safe_dump_all(
            [
                _workload(
                    _env_rows(rendered_rows),
                    init_rows=_env_rows(init_rows) if init_rows is not None else None,
                )
            ]
        )
    )
    return compose_path, values_path, allowlist_path, render_path


def _run(tmp_path, compose_rows, rendered_rows, **kwargs):
    paths = _write_fixtures(tmp_path, compose_rows, rendered_rows, **kwargs)
    return subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            str(paths[3]),
            "--compose",
            str(paths[0]),
            "--values",
            str(paths[1]),
            "--allowlist",
            str(paths[2]),
        ],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )


# The shared baseline: both surfaces set SHARED=1 and OTHER=2, the chart
# renders both — a green run with two variables compared.
BASE_COMPOSE = [("SHARED", "1"), ("OTHER", "2")]
BASE_RENDER = [("SHARED", "1"), ("OTHER", "2")]


def test_paired_rows_compare_green(tmp_path):
    result = _run(tmp_path, BASE_COMPOSE, BASE_RENDER)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "2 variables compared" in result.stdout


def test_compose_row_absent_from_chart_is_a_gap(tmp_path):
    """The forward walk: a Compose row the chart never carries is a gap."""
    result = _run(tmp_path, BASE_COMPOSE + [("FORWARD_ONLY", "3")], BASE_RENDER)
    assert result.returncode == 1
    assert "FORWARD_ONLY" in result.stdout
    assert "absent from the chart" in result.stdout


def test_chart_only_row_without_entry_is_a_gap(tmp_path):
    """The reverse walk: a rendered row with no Compose counterpart and no
    filed chartOnly reason is a gap — the VICTORIALOGS_URL class."""
    result = _run(tmp_path, BASE_COMPOSE, BASE_RENDER + [("CHART_ONLY_ROW", "x")])
    assert result.returncode == 1
    assert "CHART_ONLY_ROW" in result.stdout
    assert "chart renders it" in result.stdout


def test_chart_only_row_filed_is_green(tmp_path):
    result = _run(
        tmp_path,
        BASE_COMPOSE,
        BASE_RENDER + [("CHART_ONLY_ROW", "x")],
        allowlist_extra={"chartOnly": {"CHART_ONLY_ROW": "the Kubernetes wiring"}},
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_chart_only_entry_with_compose_counterpart_is_stale(tmp_path):
    """A chartOnly entry for a name Compose ALSO sets is a dead suppression:
    the forward walk judges that row, so the entry only silences nothing."""
    result = _run(
        tmp_path,
        BASE_COMPOSE,
        BASE_RENDER,
        allowlist_extra={"chartOnly": {"SHARED": "no longer true"}},
    )
    assert result.returncode == 1
    assert "filed chartOnly, but Compose sets it" in result.stdout


def test_chart_only_entry_without_the_row_is_stale(tmp_path):
    """A chartOnly entry for a row the chart stopped carrying is stale —
    the removal the entry survives is the wiring-was-removed failure."""
    result = _run(
        tmp_path,
        BASE_COMPOSE,
        BASE_RENDER,
        allowlist_extra={"chartOnly": {"REMOVED_ROW": "used to be rendered"}},
    )
    assert result.returncode == 1
    assert "REMOVED_ROW" in result.stdout
    assert "no longer carries" in result.stdout


def test_chart_only_entry_satisfied_by_a_declared_row(tmp_path):
    """A row the render drops but the values file still declares is still
    carried by the chart: the operator can set it, so the entry stands."""
    result = _run(
        tmp_path,
        BASE_COMPOSE,
        BASE_RENDER,
        declared_rows=[("VALUES_ONLY_ROW", "7")],
        allowlist_extra={"chartOnly": {"VALUES_ONLY_ROW": "the Kubernetes wiring"}},
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_secret_carried_chart_only_row_is_a_gap(tmp_path):
    """A chart-only row carried from a Secret is still a chart-only row:
    unfiled it is a gap, and the message says the value is a secret."""
    result = _run(tmp_path, BASE_COMPOSE, BASE_RENDER + [("SECRET_ROW", None)])
    assert result.returncode == 1
    assert "SECRET_ROW" in result.stdout
    assert "(secret)" in result.stdout


def test_secret_carried_chart_only_row_filed_is_green(tmp_path):
    result = _run(
        tmp_path,
        BASE_COMPOSE,
        BASE_RENDER + [("SECRET_ROW", None)],
        allowlist_extra={"chartOnly": {"SECRET_ROW": "the chart's Secret delivery"}},
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_init_container_row_is_walked(tmp_path):
    """An env row on an INIT container is configuration the chart delivers
    into the pod: chart-only it is a gap, paired with Compose it is not
    (the wait-for-arango sidecar's credential rows are the live shape)."""
    orphan = _run(
        tmp_path,
        BASE_COMPOSE,
        BASE_RENDER,
        init_rows=[("INIT_ONLY_ROW", "x")],
    )
    assert orphan.returncode == 1
    assert "INIT_ONLY_ROW" in orphan.stdout
    assert "chart renders it" in orphan.stdout

    paired = _run(
        tmp_path,
        BASE_COMPOSE + [("INIT_PAIRED_ROW", "9")],
        BASE_RENDER,
        init_rows=[("INIT_PAIRED_ROW", "9")],
    )
    assert paired.returncode == 0, paired.stdout + paired.stderr
    assert "3 variables compared" in paired.stdout


def test_same_name_on_both_container_classes_records_main(tmp_path):
    """A name both container classes carry is recorded with the MAIN
    container's value — the one the application sees. The init sidecar's
    divergent spelling must not enter the judged set: with the main value
    matching Compose the run is green (and the count proves the row was
    compared, not skipped); under the init-wins order this exact fixture
    reports a GAP."""
    result = _run(
        tmp_path,
        BASE_COMPOSE + [("COLLIDE", "main-value")],
        BASE_RENDER + [("COLLIDE", "main-value")],
        init_rows=[("COLLIDE", "init-value")],
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "3 variables compared" in result.stdout


def test_unrendered_component_skips_the_reverse_walk(tmp_path):
    """A pair whose chart component rendered nothing (a tier that is off)
    is reported unjudged, not gapped row by row."""
    paths = _write_fixtures(tmp_path, BASE_COMPOSE, BASE_RENDER)
    empty_render = tmp_path / "empty.yaml"
    empty_render.write_text(yaml.safe_dump_all([]))
    result = subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            str(empty_render),
            "--compose",
            str(paths[0]),
            "--values",
            str(paths[1]),
            "--allowlist",
            str(paths[2]),
        ],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "not rendered in this chart render" in result.stdout


def test_reverse_gap_counts_as_compared(tmp_path):
    """A chart-only gap counts as compared (the mirrored 'absent from the
    chart' rule): filed, the row sits outside the count; unfiled, the gap
    the reverse walk raises is one more variable the run judged."""
    filed = _run(
        tmp_path,
        BASE_COMPOSE,
        BASE_RENDER + [("CHART_ONLY_ROW", "x")],
        allowlist_extra={"chartOnly": {"CHART_ONLY_ROW": "the Kubernetes wiring"}},
    )
    assert filed.returncode == 0, filed.stdout
    assert "2 variables compared" in filed.stdout

    unfiled = _run(
        tmp_path,
        BASE_COMPOSE,
        BASE_RENDER + [("CHART_ONLY_ROW", "x")],
        allowlist_extra={},
    )
    assert unfiled.returncode == 1
    assert "3 variables compared" in unfiled.stdout
