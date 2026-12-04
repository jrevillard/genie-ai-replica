#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for the demo seed's token-refresh and status-fallback paths.

Two contracts, both learned the hard way on the 2026-12-04 acceptance
campaign (the seed died mid-poll on each of them):

  * a 401 on the FIRST page must RE-MINT through the KC_* self-mint path,
    not jump to the ArangoDB fallback — the fallback exists for a token
    that cannot be re-minted, and it is the weaker reader;
  * the ArangoDB fallback runs node INSIDE the backend pod, where
    `arangojs` lives in /app/node_modules while the script file sits in
    /tmp — node resolves a bare require() from the SCRIPT's directory,
    not from the working directory, so the fallback's payload must carry
    the backend's module path.

The second contract is proven EXECUTABLY here, on the PRODUCTION payload
(captured from the production code, not re-written by the test): the
payload's own bytes run against a real node process with a real module
layout, and the control — the same payload without its module path — must
fail. A test that cannot fail on the pre-fix payload proves nothing, so
the control is part of the test, not a comment.
"""

import base64
import importlib.util
import os
import shutil
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).with_name("genie-demo-seed.py")


def _load_script():
    # The module refuses to import without a token source — give it the
    # self-mint env (the mint itself only runs inside main()).
    os.environ.setdefault("KC_ADMIN_USER", "admin")
    os.environ.setdefault("KC_ADMIN_PASS", "admin")
    os.environ.setdefault("DEMO_ADMIN_PASS", "demo")
    spec = importlib.util.spec_from_file_location("genie_demo_seed", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_script = _load_script()


def _capture_payload(monkeypatch):
    """Run the production fallback with the kubectl call captured, and
    return the shell payload it would have run.

    Only the kubectl call is intercepted: every other subprocess call (the
    test's own node runs) goes to the REAL runner, or the capture would
    swallow the very executions the proof is about."""
    captured = {}
    real_run = subprocess.run

    class _Result:
        returncode = 0
        stdout = "[]"
        stderr = ""

    def fake_run(cmd, capture_output=False, text=False, **kwargs):
        if cmd and cmd[0] == "kubectl":
            captured["cmd"] = cmd
            return _Result()
        return real_run(cmd, capture_output=capture_output, text=text, **kwargs)

    monkeypatch.setattr(subprocess, "run", fake_run)
    _script.files_via_arango()
    # The payload is the shell string (the kubectl argv's last element
    # carries the `sh -c` body); select it by its content, not by position.
    return next(part for part in captured["cmd"] if "node" in part)


def test_a_401_on_the_first_page_re_mints_instead_of_falling_back(monkeypatch):
    """The self-mint path is the STRONGER reader: it goes through the API
    with a live admin token. The ArangoDB fallback is the degraded reader
    for a token that CANNOT be re-minted. A 401 on page 1 with a working
    KC_* env must therefore re-mint and retry the SAME page."""
    paths = []
    mints = []

    def fake_http(base, path, **kwargs):
        paths.append(path)
        if len(paths) == 1:
            return 401, "token expired"
        return 200, {"data": [{"file_id": "f1", "author": "genie-demo-seed"}]}

    def fake_fresh_token():
        mints.append(1)
        _script.TOKEN = "re-minted-token"
        return _script.TOKEN

    def fake_fallback():
        raise AssertionError("the arango fallback must not run while the "
                             "self-mint path is available")

    monkeypatch.setattr(_script, "TOKEN", "")
    monkeypatch.setattr(_script, "http_json", fake_http)
    monkeypatch.setattr(_script, "fresh_token", fake_fresh_token)
    monkeypatch.setattr(_script, "files_via_arango", fake_fallback)

    files = _script.list_demo_files()

    assert len(mints) == 1, "the 401 must have re-minted exactly once"
    assert paths == ["/api/files?page=1&limit=50"] * 2, \
        "the SAME page must be re-requested after the re-mint"
    assert [f["file_id"] for f in files] == ["f1"]


def test_the_fallback_payload_resolves_from_the_directory_it_enters(monkeypatch):
    """The payload's shape: it PIPES the script into node's stdin from the
    backend's /app. A stdin script resolves its requires from the WORKING
    DIRECTORY, a file script from the file's directory — so the payload
    needs ONE layout assumption, and the backend's /app stays untouched (the
    image runs as a non-root user whose /app is not writable)."""
    payload = _capture_payload(monkeypatch)
    assert "cd /app" in payload, "the payload does not enter the backend's /app"
    assert "node -" in payload, "the script is not piped into node's stdin"
    assert "NODE_PATH" not in payload, \
        "the payload names a second module path — one layout assumption is the contract"


def test_the_fallback_payload_resolves_the_module_it_names(tmp_path, monkeypatch):
    """The EFFECT of the payload, on the production bytes: the module the
    payload's directory carries is the one that gets loaded, and the pre-fix
    shape (the same script written to a FILE outside that directory) does
    NOT load it.

    The stub announces itself on load, so the assertion is about WHICH module
    was loaded (not about a wording of node's error): a machine where some
    OTHER arangojs is reachable from the script's directory cannot make this
    pass by accident."""
    node = shutil.which("node")
    if not node:
        # The CI lane installs node; a lane without it skips LOUDLY rather
        # than passing vacuously.
        pytest.skip("node is absent from this environment")

    payload = _capture_payload(monkeypatch)

    # The production layout, rebuilt locally: the module lives in the
    # backend's app/node_modules.
    app = tmp_path / "app"
    (app / "node_modules" / "arangojs").mkdir(parents=True)
    (app / "node_modules" / "arangojs" / "index.js").write_text(
        "console.log('ARANGOJS_STUB_LOADED');\n"
        "module.exports = {\n"
        "  Database: function () {\n"
        "    this.query = function () { return { then: function () { return { then: function () {} }; } }; };\n"
        "  },\n"
        "  aql: function () { return {}; },\n"
        "};\n")

    local = payload.replace("cd /app", f"cd {app}")
    served = subprocess.run(["bash", "-c", local], capture_output=True, text=True)
    assert "ARANGOJS_STUB_LOADED" in served.stdout, \
        f"the payload did not load the module of the directory it enters: {served.stderr[:300]}"
    assert "Cannot find module" not in served.stderr, served.stderr

    # The control: the PRE-FIX shape — the same production script written to
    # a FILE outside the module's directory, then run as that file.
    b64 = base64.b64encode(_script.ARANGO_NODE_JS.encode()).decode()
    script = tmp_path / "demo-files.js"
    control = f"echo {b64} | base64 -d > {script} && node {script} {_script.DEMO_MARKER}"
    broken = subprocess.run(["bash", "-c", control], capture_output=True, text=True)
    assert "ARANGOJS_STUB_LOADED" not in broken.stdout, \
        "the pre-fix shape loaded the module — the control is void"
    assert "arangojs" in broken.stderr, \
        f"the pre-fix shape failed for another reason: {broken.stderr[:300]}"
