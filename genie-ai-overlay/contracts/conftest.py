# Copyright (c) 2024-2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Contract-suite fixtures — real comps from the built image, never the mock.

This conftest is DELIBERATELY the OPPOSITE of ``tests/conftest.py``: instead of
stubbing ``comps`` in ``sys.modules`` (which is what makes the mocked suite
blind to runtime comps API changes), the ``comps`` fixture here returns the REAL
vendored ``comps`` from the built image and skips the test when it is absent
(isolation — no green-on-green).
"""

import sys
from pathlib import Path

import _harness
import pytest

_CONTRACTS_DIR = Path(__file__).resolve().parent
_POPPED = {}
_BEFORE = set()


@pytest.fixture(scope="session", autouse=True)
def unstub_mocked_suite_for_this_suite():
    """Pop the mocked suite's stubs for this suite, restore after (#2730, #2966).

    The mocked suite's conftest stubs the ``comps`` tree, ``langchain_*``,
    ``openai``, ``arango`` and more as MagicMocks; in ONE pytest process a
    stub breaks the real ``from arango.request import Request`` with
    "'arango' is not a package" and makes this suite test the mocked
    ``comps`` instead of the vendored one. The un-stub cannot be
    import-time: pytest loads BOTH conftests at collection in command-line
    order, so with the mocked directory listed first the stubs land only
    after this module has run. A session-autouse fixture fires at the FIRST
    contract test's setup — after every collection-time stub is in place.

    The restore is in ``pytest_runtest_teardown`` below, not in this
    fixture's teardown: a session fixture would restore only at session end,
    so a mocked suite collected AFTER the contracts would run against the
    real packages. Verify the ordering by hand with both directories in one
    process (``pytest contracts/<one file> tests/<one file>``) and check that
    a stub popped by the contracts is a MagicMock again in the mocked test.
    One contiguous contracts block per session is supported: the stubs are
    popped once and restored at the first boundary.
    """
    global _POPPED, _BEFORE
    _BEFORE = set(sys.modules)
    _POPPED = _harness.unstub_mocked_modules()
    yield


@pytest.hookimpl(trylast=True)  # after the boundary item's own finalizers
def pytest_runtest_teardown(item, nextitem):
    """Restore the stubs as soon as the contracts subtree is done."""
    global _POPPED
    if not _POPPED:
        return
    if nextitem is None or not nextitem.path.resolve().is_relative_to(_CONTRACTS_DIR):
        # Real modules imported during the contracts run would otherwise
        # satisfy a later mocked suite's imports with real code. Drop what
        # this run added under the un-stubbed roots, then put the stubs back.
        # (A root where nothing ended importable is not swept: the mocked
        # conftest re-plants its stubs at collection anyway.)
        roots = {name.split(".")[0] for name in _POPPED}
        for name in [n for n in sys.modules if n.split(".")[0] in roots and n not in _BEFORE]:
            del sys.modules[name]
        sys.modules.update(_POPPED)
        _POPPED = {}


@pytest.fixture(scope="session")
def comps():
    """The real vendored ``comps`` module (skip in the mocked dev env)."""
    return _harness.require_real_comps()


@pytest.fixture()
def fake_http():
    """Install the fake HTTP layer; restore the real one after the test.

    The fake patches module-level ``aiohttp.ClientSession`` and
    ``requests.post``/``get`` globally — without restore it would leak into
    subsequent tests in the same pytest process (the in-image CI jobs run the
    whole suite in one process).
    """
    import aiohttp
    import requests

    orig_session = aiohttp.ClientSession
    orig_post = requests.post
    orig_get = requests.get
    session = _harness.install_fake_aiohttp()
    yield session
    aiohttp.ClientSession = orig_session
    requests.post = orig_post
    requests.get = orig_get
