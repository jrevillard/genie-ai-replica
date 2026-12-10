# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The agent service surface: liveness, readiness and the activation flag."""

import sys

from fastapi.testclient import TestClient

import app as app_module


def test_a_corrupt_encoding_catalog_takes_the_honest_error_path(tmp_path):
    """A catalog file that is not UTF-8 costs the read, not the process:
    ``_raw_catalog_tools`` answers the same "no tools" shape a missing file
    answers (the lifespan then serves with no discovered server) — a
    ``UnicodeDecodeError`` escaping past the catch would crash the startup
    pass instead of taking the designed error path."""
    path = tmp_path / "tool-catalog.json"
    path.write_bytes(b'{"version": 1, "tools": [\xff]}')

    tools = app_module._raw_catalog_tools({"AGENT_TOOL_CATALOG_PATH": str(path)})

    assert tools == ()


def test_health_reports_ok():
    with TestClient(app_module.app) as client:
        response = client.get("/health")

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_ready_reports_the_service_can_serve():
    with TestClient(app_module.app) as client:
        response = client.get("/ready")

    assert response.status_code == 200
    assert response.json()["status"] == "ready"


def test_ready_reflects_the_activation_flag(monkeypatch):
    """One contract, both states: the readiness answer reports the flag.

    The flag is read per request, not at import time - so the same app
    instance answers "parked" and "live" depending on the environment.
    """
    monkeypatch.setenv("AGENT_ENABLED", "1")
    with TestClient(app_module.app) as client:
        live = client.get("/ready").json()

    monkeypatch.setenv("AGENT_ENABLED", "0")
    with TestClient(app_module.app) as client:
        parked = client.get("/ready").json()

    assert live["agent_enabled"] is True
    assert parked["agent_enabled"] is False


def test_ready_refuses_a_deployment_that_names_no_runtime(monkeypatch):
    """The refusal lands at STARTUP: a deployment that names no runtime
    never reports itself ready. The chart's readiness probe calls /ready,
    so the pod stays unready — a deployment that served the base loop
    because nobody named a runtime is exactly the defect the required knob
    removes.
    """
    monkeypatch.delenv("AGENT_RUNTIME_ID", raising=False)
    with TestClient(app_module.app) as client:
        response = client.get("/ready")

    assert response.status_code == 503
    assert response.json()["error"] == "runtime_unresolved"
    assert "AGENT_RUNTIME_ID" in response.json()["message"]


def test_ready_refuses_a_runtime_this_image_cannot_carry(monkeypatch):
    """The runtime the deployment names must be one this image can serve:
    a base image asked for the pydantic-ai runtime refuses at startup,
    naming the package it does not carry — the same refusal the selection
    makes, moved to the gate every probe reads.
    """
    monkeypatch.setenv("AGENT_RUNTIME_ID", "pydantic-ai")
    monkeypatch.setitem(sys.modules, "pydantic_ai", None)
    with TestClient(app_module.app) as client:
        response = client.get("/ready")

    assert response.status_code == 503
    assert response.json()["error"] == "runtime_unresolved"
    assert "pydantic_ai" in response.json()["message"]


def test_the_route_surface_is_pinned():
    """Pinning the route list keeps any later route from landing
    silently - a new route must arrive with its own pinned behavior."""
    with TestClient(app_module.app) as client:
        paths = client.get("/openapi.json").json()["paths"]

    assert sorted(paths) == ["/health", "/ready", "/v1/runs"]
    # The run surface is POSTed to (the BFF joins this path to its
    # configured base) - the path alone would not say that.
    assert "post" in paths["/v1/runs"]
