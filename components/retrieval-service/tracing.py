# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Host infrastructure: the telemetry wiring.

The in-app OTel SDK is a no-op unless ``ENABLE_OBSERVABILITY=1`` (the single
gate, the fleet's convention) — initializing it unconditionally would make
every DNS lookup of a Collector that is intentionally not deployed a boot
failure in compose mode. When enabled, the providers export OTLP/HTTP to
``OTEL_EXPORTER_OTLP_ENDPOINT`` (traces and metrics) and FastAPI is
instrumented (request spans, W3C ``traceparent`` extraction).
"""

import atexit
import contextlib
import logging
import os

logger = logging.getLogger(__name__)

SERVICE_NAME = "retrieval-service"

_tracing_initialized = False


def setup_tracing() -> None:
    """Initialize the OTel SDK once, gated on ``ENABLE_OBSERVABILITY=1``."""
    global _tracing_initialized
    if _tracing_initialized:
        return
    _tracing_initialized = True
    if os.getenv("ENABLE_OBSERVABILITY", "0") != "1":
        logger.info("Observability disabled (ENABLE_OBSERVABILITY != 1) — the OTel SDK stays a no-op")
        return
    from opentelemetry import metrics, trace
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    resource = Resource.create(
        {
            "service.namespace": "genie-core",
            "service.name": SERVICE_NAME,
            "service.version": "1.0.0",
        }
    )
    provider = TracerProvider(resource=resource)
    endpoint = os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://otel-collector:4318")
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

    exporter = OTLPSpanExporter(endpoint=f"{endpoint.rstrip('/')}/v1/traces")
    provider.add_span_processor(BatchSpanProcessor(exporter))
    trace.set_tracer_provider(provider)

    # --- Metrics (the agent-service pattern: one provider, one gate) ---
    try:
        from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
        from opentelemetry.sdk.metrics import MeterProvider
        from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader

        metric_reader = PeriodicExportingMetricReader(
            exporter=OTLPMetricExporter(endpoint=f"{endpoint.rstrip('/')}/v1/metrics"),
            export_interval_millis=15_000,
        )
        metrics.set_meter_provider(MeterProvider(resource=resource, metric_readers=[metric_reader]))
    except Exception as exc:
        # Metrics are additive observability: a failed init must never take
        # the service down (the meter stays a no-op; the spans keep flowing).
        logger.warning("Failed to initialize OTel MeterProvider — metrics disabled: %s", exc)

    from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor

    FastAPIInstrumentor().instrument()
    # The flush rides the process's normal exit (the agent-service pattern):
    # the server owns SIGTERM, finishes the requests in flight, and the
    # interpreter then flushes what the periodic metric reader still held.
    # Best-effort by contract — an exit flush must never fail the process.
    atexit.register(shutdown)
    logger.info(f"Tracing initialized — service={SERVICE_NAME}, endpoint={endpoint}")


def shutdown() -> None:
    """Flush and shut down the global providers (best-effort)."""
    from opentelemetry import metrics, trace

    for get_provider in (trace.get_tracer_provider, metrics.get_meter_provider):
        provider = get_provider()
        provider_shutdown = getattr(provider, "shutdown", None)
        if provider_shutdown:
            with contextlib.suppress(Exception):
                provider_shutdown()


def get_meter():
    """Return a meter from the global MeterProvider for custom instruments.

    Safe to call before ``setup_tracing()`` — returns a no-op meter (the
    API-level proxy defers the instruments to the real provider when it
    arrives). The scope carries the same fixed identity as the resource.
    """
    from opentelemetry import metrics

    return metrics.get_meter(SERVICE_NAME, "1.0.0")
