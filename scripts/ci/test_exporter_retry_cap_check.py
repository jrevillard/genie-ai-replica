#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for the exporter retry-cap gate (#3360).

The gate answers ONE question per collector exporter on BOTH lanes
(the compose collector config and the chart's rendered
OpenTelemetryCollector CRs): does a retrying exporter stop retrying at
the pinned 300s? A retrying exporter with no cap, or a cap other than
300s, FAILS unless it sits on the gate's explicit allowlist (today:
the chart agent's otlphttp/gateway — #3358). Non-retrying exporters
are not judged. A lane the gate cannot see exporters on fails loudly —
a vacuous pass is a false pass.

The gate is a hyphenated script, so the tests drive it as the pipeline
does — a subprocess over temp files — and assert its exit code and its
own words.
"""

import subprocess
import sys
from pathlib import Path

import yaml

SCRIPT = Path(__file__).with_name("exporter-retry-cap-check.py")


def _retry(cap=None, enabled=True):
    block = {"enabled": enabled, "initial_interval": "5s", "max_interval": "30s"}
    if cap is not None:
        block["max_elapsed_time"] = cap
    return block


def _exporter(retry=None):
    body = {"endpoint": "http://sink.example/insert"}
    if retry is not None:
        body["retry_on_failure"] = retry
    return body


def _compose_doc(exporters):
    return {"exporters": exporters}


def _cr_doc(name, exporters, mode="deployment"):
    return {
        "apiVersion": "opentelemetry.io/v1beta1",
        "kind": "OpenTelemetryCollector",
        "metadata": {"name": name},
        "spec": {"mode": mode, "config": {"exporters": exporters}},
    }


def _agent_cr():
    # The chart's second collector CR: the pipeline's real render always
    # carries BOTH CRs, so the gate's allowlist row matches on every
    # legitimate call.
    return _cr_doc("genieai-agent", {"otlphttp/gateway": _exporter(_retry())}, mode="daemonset")


def _run(tmp_path, compose_docs, render_docs):
    compose = tmp_path / "collector-config.yaml"
    render = tmp_path / "rendered.yaml"
    compose.write_text(yaml.safe_dump_all(compose_docs))
    render.write_text(yaml.safe_dump_all(render_docs))
    return subprocess.run(
        [sys.executable, str(SCRIPT), str(compose), str(render)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )


def test_a_capped_exporter_passes(tmp_path):
    render = [_cr_doc("genieai-collector", {"otlphttp/victorialogs": _exporter(_retry("300s"))}), _agent_cr()]
    result = _run(tmp_path, [_compose_doc({"otlp_http": _exporter(_retry("300s"))})], render)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "compose otlp_http: max_elapsed_time 300s" in result.stdout


def test_a_retrying_exporter_without_a_cap_fails(tmp_path):
    result = _run(tmp_path, [_compose_doc({"otlp_http": _exporter(_retry())})], [])
    assert result.returncode == 1
    assert "FAIL compose otlp_http" in result.stdout
    assert "without max_elapsed_time" in result.stdout


def test_a_cap_other_than_the_pinned_300s_fails(tmp_path):
    result = _run(tmp_path, [_compose_doc({"otlp_http": _exporter(_retry("60s"))})], [])
    assert result.returncode == 1
    assert "FAIL compose otlp_http" in result.stdout
    assert "60s, expected 300s" in result.stdout


def test_an_exporter_that_does_not_retry_is_not_judged(tmp_path):
    render = [_cr_doc("genieai-collector", {"otlphttp/victorialogs": _exporter(_retry("300s"))}), _agent_cr()]
    result = _run(tmp_path, [_compose_doc({"nop": _exporter()})], render)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "FAIL" not in result.stdout


def test_a_retry_block_disabled_is_not_judged(tmp_path):
    render = [_cr_doc("genieai-collector", {"otlphttp/victorialogs": _exporter(_retry("300s"))}), _agent_cr()]
    result = _run(tmp_path, [_compose_doc({"otlp_http": _exporter(_retry(None, enabled=False))})], render)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "FAIL" not in result.stdout


def test_a_retry_block_with_enabled_omitted_is_judged(tmp_path):
    # The collector's own default for a PRESENT retry_on_failure block is
    # enabled: the block is a retry stance even without the key.
    render = [_cr_doc("genieai-collector", {"otlphttp/victorialogs": _exporter(_retry("300s"))})]
    result = _run(tmp_path, [_compose_doc({"otlp_http": _exporter({"initial_interval": "5s", "max_interval": "30s"})})], render)
    assert result.returncode == 1
    assert "FAIL compose otlp_http" in result.stdout


def test_a_quoted_enabled_true_is_judged(tmp_path):
    # A quoted "true" is a spelling the repo has shipped elsewhere; the
    # gate must read it as enabled, not skip it.
    render = [_cr_doc("genieai-collector", {"otlphttp/victorialogs": _exporter(_retry("300s"))})]
    result = _run(tmp_path, [_compose_doc({"otlp_http": _exporter(_retry(None, enabled="true"))})], render)
    assert result.returncode == 1
    assert "FAIL compose otlp_http" in result.stdout


def test_a_quoted_enabled_false_is_not_judged(tmp_path):
    render = [_cr_doc("genieai-collector", {"otlphttp/victorialogs": _exporter(_retry("300s"))}), _agent_cr()]
    result = _run(tmp_path, [_compose_doc({"otlp_http": _exporter(_retry(None, enabled="false"))})], render)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "FAIL" not in result.stdout


def test_an_allowlist_row_matching_no_exporter_fails_loudly(tmp_path):
    # A stale row (the CR renamed, the exporter rekeyed) must FAIL, not
    # rot: the operator either re-points it or deletes it.
    result = _run(tmp_path, [_compose_doc({"otlp_http": _exporter(_retry("300s"))})], [])
    assert result.returncode == 1
    assert "FAIL allowlist chart genieai-agent otlphttp/gateway" in result.stdout


def test_a_collector_cr_without_an_exporters_block_fails_loudly(tmp_path):
    result = _run(
        tmp_path,
        [_compose_doc({"otlp_http": _exporter(_retry("300s"))})],
        [{"apiVersion": "opentelemetry.io/v1beta1", "kind": "OpenTelemetryCollector", "metadata": {"name": "genieai-collector"}, "spec": {"mode": "deployment", "config": {"receivers": {}}}}],
    )
    assert result.returncode == 1
    assert "FAIL chart genieai-collector: the collector CR carries no exporters block" in result.stdout


def test_an_unreadable_compose_input_fails_cleanly(tmp_path):
    # Stack noise (a traceback) is not the gate's diagnosis: an
    # unreadable input must produce the gate's own one-line FAIL.
    compose = tmp_path / "collector-config.yaml"
    compose.write_text('retry: "unclosed quote')
    render = tmp_path / "rendered.yaml"
    render.write_text("")
    result = subprocess.run(
        [sys.executable, str(SCRIPT), str(compose), str(render)],
        capture_output=True, text=True, timeout=60, check=False,
    )
    assert result.returncode == 1
    assert "FAIL compose: unreadable input" in result.stdout
    assert "Traceback" not in result.stderr


def test_the_agent_gateway_exception_is_allowed_explicitly(tmp_path):
    # The chart agent's uncapped otlphttp/gateway is the ONE live
    # exception (#3358): it must ride an explicit allowlist row, never a
    # silent skip.
    result = _run(
        tmp_path,
        [_compose_doc({"otlp_http": _exporter(_retry("300s"))})],
        [_cr_doc("genieai-agent", {"otlphttp/gateway": _exporter(_retry())}, mode="daemonset")],
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "ALLOWED chart genieai-agent otlphttp/gateway" in result.stdout
    assert "#3358" in result.stdout


def test_a_chart_exporter_without_a_cap_fails(tmp_path):
    result = _run(
        tmp_path,
        [_compose_doc({"otlp_http": _exporter(_retry("300s"))})],
        [_cr_doc("genieai-collector", {"otlphttp/unknown-sink": _exporter(_retry())})],
    )
    assert result.returncode == 1
    assert "FAIL chart genieai-collector otlphttp/unknown-sink" in result.stdout


def test_a_chart_cap_other_than_the_pinned_300s_fails(tmp_path):
    result = _run(
        tmp_path,
        [_compose_doc({"otlp_http": _exporter(_retry("300s"))})],
        [_cr_doc("genieai-collector", {"otlphttp/unknown-sink": _exporter(_retry("5m"))})],
    )
    assert result.returncode == 1
    assert "5m, expected 300s" in result.stdout


def test_both_lanes_are_judged_in_one_invocation(tmp_path):
    # The pipeline's real call shape: the compose config and the rendered
    # chart (gateway collector capped, the agent's exception allowed).
    compose = {
        "otlp_http": _exporter(_retry("300s")),
        "otlp_http/victoriatraces": _exporter(_retry("300s")),
        "prometheusremotewrite": _exporter(_retry("300s")),
        "nop": _exporter(),
    }
    result = _run(
        tmp_path,
        [_compose_doc(compose)],
        [
            _cr_doc("genieai-collector", {"otlphttp/victorialogs": _exporter(_retry("300s"))}),
            _cr_doc("genieai-agent", {"otlphttp/gateway": _exporter(_retry())}, mode="daemonset"),
        ],
    )
    assert result.returncode == 0, result.stdout + result.stderr
    for line in (
        "compose otlp_http: max_elapsed_time 300s",
        "compose otlp_http/victoriatraces: max_elapsed_time 300s",
        "compose prometheusremotewrite: max_elapsed_time 300s",
        "chart genieai-collector otlphttp/victorialogs: max_elapsed_time 300s",
        "ALLOWED chart genieai-agent otlphttp/gateway",
    ):
        assert line in result.stdout, line


def test_a_vacuous_compose_lane_fails_loudly(tmp_path):
    # A compose file without an exporters block judges nothing: the gate
    # must refuse the vacuous pass, not read it as OK.
    result = _run(tmp_path, [{"receivers": {"otlp": {}}}], [])
    assert result.returncode == 1
    assert "no exporters block" in result.stdout


def test_a_render_without_a_collector_fails_loudly(tmp_path):
    # The render is expected to carry the collector CRs (the pipeline's
    # full render always does); a render without one judges nothing and
    # must fail loudly rather than pass vacuously.
    result = _run(tmp_path, [_compose_doc({"otlp_http": _exporter(_retry("300s"))})], [{"kind": "Service"}])
    assert result.returncode == 1
    assert "no OpenTelemetryCollector" in result.stdout


def test_an_int_enabled_zero_is_not_judged(tmp_path):
    # The collector's confmap weak-decodes an int 0 to false: the gate
    # must read the same stance, not demand a cap on a non-retrying
    # exporter.
    render = [_cr_doc("genieai-collector", {"otlphttp/victorialogs": _exporter(_retry("300s"))}), _agent_cr()]
    result = _run(tmp_path, [_compose_doc({"otlp_http": _exporter(_retry(None, enabled=0))})], render)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "FAIL" not in result.stdout


def test_a_binary_input_fails_cleanly(tmp_path):
    # UnicodeDecodeError is a ValueError: without it in the guard a
    # binary input crashes with a traceback instead of the one-line FAIL.
    compose = tmp_path / "collector-config.yaml"
    compose.write_bytes(b"\x00\xff\xfe binary \x80")
    render = tmp_path / "rendered.yaml"
    render.write_text("")
    result = subprocess.run(
        [sys.executable, str(SCRIPT), str(compose), str(render)],
        capture_output=True, text=True, timeout=60, check=False,
    )
    assert result.returncode == 1
    assert "FAIL compose: unreadable input" in result.stdout
    assert "Traceback" not in result.stderr
