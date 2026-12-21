# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The telemetry wiring: the single gate and the no-op safety.

The in-app OTel SDK initializes traces AND metrics behind
``ENABLE_OBSERVABILITY=1``; with the gate off, no SDK provider exists and
the instruments created before init still work (the API-level proxy) —
the counter the surface increments must never be the reason a request
fails.
"""

import atexit

import pytest
from opentelemetry import metrics, trace
from opentelemetry.sdk.metrics import MeterProvider as SdkMeterProvider
from opentelemetry.sdk.metrics.export import MetricExportResult
from opentelemetry.sdk.trace import TracerProvider as SdkTracerProvider
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

import tracing
from tracing import get_meter, setup_tracing


class _NoopMetricExporter:
    """The metric twin of the span stub, carrying the reader's expected
    shape: the MetricExporter contract keeps the preferred-temporality and
    preferred-aggregation overrides as instance attributes (None = the SDK
    defaults) — the PeriodicExportingMetricReader reads them at
    construction. The ``**kwargs`` absorbers mirror the real exporters,
    which accept the timeout kwarg the SDK actually passes."""

    def __init__(self, *args, **kwargs):
        self._preferred_temporality = None
        self._preferred_aggregation = None

    def export(self, metrics_data, timeout_millis=None, **kwargs):
        return MetricExportResult.SUCCESS

    def shutdown(self, timeout_millis=None, **kwargs):
        return True

    def force_flush(self, timeout_millis=None, **kwargs):
        return True


@pytest.fixture
def _fresh_tracing(monkeypatch):
    """Reset the module's init guard around one test; tear down any SDK
    provider the enabled test created so nothing outlives the test. The
    providers under test carry the no-op exporters, so the shutdown is
    instant and local — there is no network flush to bound or hide, and
    no failure mode a suppress would mask: a contract drift fails the
    teardown loudly."""
    monkeypatch.setattr(tracing, "_tracing_initialized", False)
    yield
    # The enabled test registered the module's atexit flush; the loud
    # teardown below shuts the providers down itself, so the handler has
    # nothing left to flush — unregister it rather than double-shutting
    # (the SDK's once-guard would only warn at interpreter exit).
    atexit.unregister(tracing.shutdown)
    for get_provider in (trace.get_tracer_provider, metrics.get_meter_provider):
        shutdown = getattr(get_provider(), "shutdown", None)
        if shutdown:
            shutdown()


def test_setup_tracing_disabled_stays_noop(_fresh_tracing, monkeypatch):
    monkeypatch.delenv("ENABLE_OBSERVABILITY", raising=False)
    setup_tracing()
    assert not isinstance(trace.get_tracer_provider(), SdkTracerProvider)
    assert not isinstance(metrics.get_meter_provider(), SdkMeterProvider)
    # The instruments are usable before any init — the API proxy answers.
    get_meter().create_counter("probe.disabled").add(1)


def test_shutdown_is_best_effort(monkeypatch):
    """The exit flush must never fail the process: a provider that raises on
    shutdown is suppressed — the atexit handler's contract."""

    class ExplodingProvider:
        def shutdown(self):
            raise RuntimeError("exit flush must never fail the process")

    monkeypatch.setattr(trace, "get_tracer_provider", lambda: ExplodingProvider())
    monkeypatch.setattr(metrics, "get_meter_provider", lambda: ExplodingProvider())
    tracing.shutdown()  # must not raise


def test_setup_tracing_enabled_initializes_providers(_fresh_tracing, monkeypatch):
    monkeypatch.setenv("ENABLE_OBSERVABILITY", "1")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1")
    # The global FastAPI instrumentation is the app factory's business; the
    # test needs only the providers. The span exporter becomes the SDK's own
    # in-memory double (no endpoint, no retry thread); the metric exporter
    # stays a hand-rolled stub — the SDK's InMemoryMetricReader would bypass
    # the reader construction the test exercises.
    instrument_path = "opentelemetry.instrumentation.fastapi.FastAPIInstrumentor.instrument"
    span_exporter_path = "opentelemetry.exporter.otlp.proto.http.trace_exporter.OTLPSpanExporter"
    metric_exporter_path = "opentelemetry.exporter.otlp.proto.http.metric_exporter.OTLPMetricExporter"
    monkeypatch.setattr(instrument_path, lambda self: None)
    monkeypatch.setattr(span_exporter_path, lambda *args, **kwargs: InMemorySpanExporter())
    monkeypatch.setattr(metric_exporter_path, _NoopMetricExporter)
    setup_tracing()
    assert isinstance(trace.get_tracer_provider(), SdkTracerProvider)
    assert isinstance(metrics.get_meter_provider(), SdkMeterProvider)
    get_meter().create_counter("probe.enabled").add(1, {"channel": "probe"})
