# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The telemetry wiring: the single gate and the no-op safety.

The in-app OTel SDK initializes traces AND metrics behind
``ENABLE_OBSERVABILITY=1``; with the gate off, no SDK provider exists and
the instruments created before init still work (the API-level proxy) —
the counter the surface increments must never be the reason a request
fails.
"""

import contextlib

import pytest
from opentelemetry import metrics, trace
from opentelemetry.sdk.metrics import MeterProvider as SdkMeterProvider
from opentelemetry.sdk.trace import TracerProvider as SdkTracerProvider

import tracing
from tracing import get_meter, setup_tracing


@pytest.fixture
def _fresh_tracing(monkeypatch):
    """Reset the module's init guard around one test; tear down any SDK
    provider the enabled test created so nothing outlives the test. The
    shutdown budget is bounded — the exporters point at an unreachable
    endpoint, and an unbounded final flush would retry through the
    exporter's whole backoff window on every run."""
    monkeypatch.setattr(tracing, "_tracing_initialized", False)
    yield
    for get_provider in (trace.get_tracer_provider, metrics.get_meter_provider):
        shutdown = getattr(get_provider(), "shutdown", None)
        if shutdown:
            with contextlib.suppress(Exception):
                shutdown(timeout_millis=1_000)


def test_setup_tracing_disabled_stays_noop(_fresh_tracing, monkeypatch):
    monkeypatch.delenv("ENABLE_OBSERVABILITY", raising=False)
    setup_tracing()
    assert not isinstance(trace.get_tracer_provider(), SdkTracerProvider)
    assert not isinstance(metrics.get_meter_provider(), SdkMeterProvider)
    # The instruments are usable before any init — the API proxy answers.
    get_meter().create_counter("probe.disabled").add(1)


def test_setup_tracing_enabled_initializes_providers(_fresh_tracing, monkeypatch):
    monkeypatch.setenv("ENABLE_OBSERVABILITY", "1")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1")
    # The global FastAPI instrumentation is the app factory's business; the
    # test needs only the providers.
    instrument_path = "opentelemetry.instrumentation.fastapi.FastAPIInstrumentor.instrument"
    monkeypatch.setattr(instrument_path, lambda self: None)
    setup_tracing()
    assert isinstance(trace.get_tracer_provider(), SdkTracerProvider)
    assert isinstance(metrics.get_meter_provider(), SdkMeterProvider)
    get_meter().create_counter("probe.enabled").add(1, {"channel": "probe"})
