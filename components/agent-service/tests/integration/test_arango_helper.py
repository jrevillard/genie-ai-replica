# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The shared Python ArangoDB lifecycle helper's failure contracts
(tests/integration-helpers/arango.py).

The happy path runs in the real-service `test:integration` lane; CI's
no-auth fresh container rarely exercises the diagnostic branches (a non-404
stale-drop, a create error body, a failing readiness poll, a lost teardown
connection). These pin them against a local HTTP stub.
"""

import base64
import contextlib
import importlib.util
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from repo_layout import discover_repo_root

REPO_ROOT = discover_repo_root(Path(__file__).resolve().parents[2])
HELPER_PATH = REPO_ROOT / "tests" / "integration-helpers" / "arango.py" if REPO_ROOT is not None else None
if HELPER_PATH is None or not HELPER_PATH.is_file():
    pytest.skip("the shared integration-helpers helper is absent from this checkout", allow_module_level=True)

_spec = importlib.util.spec_from_file_location("integration_helpers_arango_test", HELPER_PATH)
_helper = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_helper)


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _answer(self):
        self.server.calls.append((self.command, self.path, dict(self.headers)))
        status, body = self.server.responses.pop(0) if self.server.responses else (503, b'{"error":true}')
        if isinstance(body, str):
            body = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = _answer
    do_DELETE = _answer
    do_POST = _answer


@contextlib.contextmanager
def _server(responses):
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    server.responses = list(responses)
    server.calls = []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}", server
    finally:
        server.shutdown()
        server.server_close()


def test_auth_header_is_empty_without_a_user_and_basic_with_credentials():
    assert _helper.auth_header("", "secret") == {}
    header = _helper.auth_header("root", "secret")
    assert header == {"Authorization": f"Basic {base64.b64encode(b'root:secret').decode()}"}


def test_wait_for_server_normalizes_the_url_and_retries_not_ready():
    with _server([(503, "{}"), (200, '{"version":"3.12.14"}')]) as (url, server):
        _helper.wait_for_server(f"{url}/", _helper.auth_header("root", "pw"), timeout_s=5)
    assert [call[1] for call in server.calls] == ["/_api/version", "/_api/version"]
    assert server.calls[0][2]["Authorization"].startswith("Basic ")


def test_wait_for_server_fails_loudly_at_the_deadline():
    with _server([(503, "{}")]) as (url, _), pytest.raises(RuntimeError, match="did not answer within .*HTTP 503"):
        _helper.wait_for_server(url, timeout_s=0.05)


def test_recreate_database_drops_a_stale_database_and_quotes_the_name():
    with _server([(404, '{"error":true}'), (201, '{"error":false}')]) as (url, server):
        _helper.recreate_database(f"{url}/", "agent test/db", _helper.auth_header("u", "p"))
    assert [(method, path) for method, path, _ in server.calls] == [
        ("DELETE", "/_api/database/agent%20test%2Fdb"),
        ("POST", "/_api/database"),
    ]


def test_recreate_database_refuses_a_drop_failure_that_is_not_404():
    with _server([(500, '{"error":true}')]) as (url, _), pytest.raises(RuntimeError, match="remove it by hand"):
        _helper.recreate_database(url, "agent-integration-test")


def test_recreate_database_refuses_an_error_body_and_a_non_json_create():
    with (
        _server([(404, "{}"), (200, '{"error":true,"code":1203}')]) as (url, _),
        pytest.raises(RuntimeError, match="creating agent-integration-test"),
    ):
        _helper.recreate_database(url, "agent-integration-test")
    with _server([(404, "{}"), (200, "not json")]) as (url, _), pytest.raises(RuntimeError, match="non-JSON body"):
        _helper.recreate_database(url, "agent-integration-test")


def test_drop_database_swallows_a_teardown_connection_failure():
    assert _helper.drop_database("http://127.0.0.1:1/", "agent-integration-test") is None
