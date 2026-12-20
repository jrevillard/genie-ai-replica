# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The Python twin of ``arango.js`` — the shared scaffolding of the
real-ArangoDB integration suites written in Python (#3022).

One implementation per language, one contract: a suite waits for the server
with a bounded poll, drops a database left behind by an interrupted run with
the result checked, creates it fresh, and drops it when the run ends (see
``arango.js``'s module comment for why every half is checked). The agent
service's ``conftest.py`` consumes these functions; it must not re-implement
the lifecycle.
"""

from __future__ import annotations

import base64
import json
import time
import urllib.error
import urllib.parse
import urllib.request

WAIT_BUDGET_S = 120


def auth_header(user: str, password: str) -> dict[str, str]:
    """The HTTP Basic header for the lifecycle calls: none without a user
    (the local no-auth database)."""
    if not user:
        return {}
    token = base64.b64encode(f"{user}:{password}".encode()).decode()
    return {"Authorization": f"Basic {token}"}


def _request(
    method: str,
    url: str,
    headers: dict[str, str] | None,
    body: bytes | None = None,
    timeout_s: float = WAIT_BUDGET_S,
):
    request = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
    return urllib.request.urlopen(request, timeout=max(0.001, timeout_s))


def wait_for_server(
    url: str,
    headers: dict[str, str] | None = None,
    timeout_s: float = WAIT_BUDGET_S,
    probe: str = "/_api/version",
    server_name: str = "ArangoDB",
) -> None:
    """Bounded readiness poll of ``url + probe``; fails loudly instead of
    skipping. Each poll is bounded by the remaining budget so a stalled
    connection cannot outlive the wait."""
    base = url.rstrip("/")
    deadline = time.monotonic() + timeout_s
    last_error = "no attempt completed"
    while time.monotonic() < deadline:
        try:
            remaining = max(0.001, deadline - time.monotonic())
            with _request("GET", f"{base}{probe}", headers, timeout_s=remaining) as response:
                if 200 <= response.status < 300:
                    return
                last_error = f"HTTP {response.status}"
        except urllib.error.HTTPError as error:
            last_error = f"HTTP {error.code}"
        except Exception as error:  # noqa: BLE001 - any refusal while starting is "not serving yet"
            last_error = f"{type(error).__name__}: {error}"
        time.sleep(1)
    raise RuntimeError(f"{server_name} at {url} did not answer within {timeout_s}s: {last_error}")


def _json_body(raw: bytes, status: int) -> dict:
    text = raw.decode("utf-8", errors="replace")
    try:
        return json.loads(text)
    except ValueError as error:
        raise RuntimeError(f"HTTP {status} returned a non-JSON body: {text[:120]}") from error


def recreate_database(url: str, name: str, headers: dict[str, str] | None = None) -> None:
    """Checked stale-drop, then a fresh create. A drop is tolerated only as
    HTTP 404; a create answering an error body (or a non-JSON body) fails."""
    headers = dict(headers or {})
    base = url.rstrip("/")
    quoted = urllib.parse.quote(name, safe="")
    try:
        with _request("DELETE", f"{base}/_api/database/{quoted}", headers):
            pass
    except urllib.error.HTTPError as error:
        if error.code != 404:
            raise RuntimeError(
                f"dropping a stale {name} failed (HTTP {error.code}) - "
                f"remove it by hand on {base} and re-run this suite."
            ) from error
    except OSError as error:
        raise RuntimeError(
            f"reaching {base} to drop a stale {name} failed ({type(error).__name__}: {error}) - "
            f"remove it by hand on {base} if present and re-run this suite."
        ) from error
    created_headers = {"Content-Type": "application/json", **headers}
    try:
        with _request(
            "POST",
            f"{base}/_api/database",
            created_headers,
            body=json.dumps({"name": name}).encode(),
        ) as response:
            body = _json_body(response.read(), response.status)
    except urllib.error.HTTPError as error:
        body = _json_body(error.read(), error.code)
        if body.get("error"):
            raise RuntimeError(f"creating {name}: {json.dumps(body)}") from error
        raise
    except OSError as error:
        raise RuntimeError(f"creating {name} on {base} failed ({type(error).__name__}: {error})") from error
    if body.get("error"):
        raise RuntimeError(f"creating {name}: {json.dumps(body)}")


def drop_database(url: str, name: str, headers: dict[str, str] | None = None) -> None:
    """The after-run drop. A failed drop leaves a database behind — caught
    loudly by the next run's checked stale-drop above; a connection failure
    during teardown is swallowed for the same reason (it must not replace the
    real test failure)."""
    base = url.rstrip("/")
    quoted = urllib.parse.quote(name, safe="")
    try:
        with _request("DELETE", f"{base}/_api/database/{quoted}", headers):
            pass
    except OSError:
        pass


def database_handle(client, name: str, user: str, password: str):
    """The driver handle for ``name``: credentials only when a user was given
    (an ``arangodb:3.x`` service started with ``ARANGO_NO_AUTH=1`` ignores
    them anyway)."""
    if user:
        return client.db(name, username=user, password=password)
    return client.db(name)
