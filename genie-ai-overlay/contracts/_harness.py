# Copyright (c) 2024-2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""In-image contract-test harness — real `comps` vs the built image.

Contract tests run **inside the built image** against the REAL vendored
``comps`` — NOT the ``sys.modules``-mocked ``comps`` the ``tests/`` suite uses
(``tests/conftest.py``). This module is the shared harness for
``genie-ai-overlay/contracts/``.

Isolation contract
------------------
- The ``contracts/`` directory is a **sibling** of ``tests/``. ``pytest.ini``
  sets ``testpaths = tests``, so the mocked suite never collects these tests.
- The in-image invocation is explicit::

      docker run <image> pytest /contracts/test_contract_<module>_<name>.py -p no:cacheprovider

- No ``conftest.py`` here that stubs ``comps``. A test that imports this module
  and calls :func:`require_real_comps` FAILS loudly (skip-with-reason at
  collection, not silent pass) when the real vendored ``comps`` is absent — a
  test running against the mocked library proves nothing about the bump.

Exit-code contract: pass → exit 0, fail → exit 1. JUnit artifact via
``-p no:cacheprovider`` + ``--junitxml`` (wired in CI).
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

# The bundled GENIE Params dict the orchestrator must forward to the handlers.
# v1.5 re-graft: the 6 custom kwargs are packed into one ``genie_params`` dict
# at the ``schedule()`` call site (one forwarding argument instead of six).
GENIE_KWARGS = ("genie_params",)

# Reference values the wire test sends — the handler must receive EXACTLY these
# inside the ``genie_params`` dict.
WIRE_GENIE_PARAMS = {
    "retriever_parameters": {"k": 3, "fetch_k": 5},
    "reranker_parameters": {"top_n": 3},
    "full_chat_history_string": "previous turn",
    "retrieval_context": {"categoryLabels": ["Tomato"]},
    "original_language": "es",
    "user_details": {"role": "citizen", "locale": "es"},
}

# Backward-compat alias — tests that still reference the old per-kwarg dict.
WIRE_KWARGS = {"genie_params": WIRE_GENIE_PARAMS}


def unstub_mocked_modules():
    """Drop the mocked suite's MagicMock stubs whose real package is importable.

    ``tests/conftest.py`` plants the whole stub set at collection: the
    ``comps`` tree, ``langchain_*``, ``openai``, ``arango``, ``aiohttp``, ...
    When both suites run in ONE pytest process, a stub poisons this suite:
    ``from arango.request import Request`` fails with ``'arango' is not a
    package`` (#2730), and ``in_image_comps_importable()`` reads the mock's
    missing ``__file__`` as False, so every in-image test skips and a dual
    run can finish exit-0 while testing nothing real (#2966).

    ``contracts/conftest.py`` calls this from a session-autouse fixture,
    after all collection-time stubs are in place. Only a root carrying a
    MagicMock stub is touched (a root with no stub is left alone), and every
    name under it is popped before the probes; only names whose real package
    is unavailable are put back. That keeps the dev venv, where
    ``comps``/``arango``/``aiohttp`` genuinely do not exist, on its stubs and
    its skip semantics instead of dying on an ImportError the mocked suite
    used to mask.

    Returns ``{name: module}`` of what it left popped, for the caller to restore.
    """
    import importlib.util
    from unittest.mock import MagicMock

    # A MagicMock stub proves its whole top-level root is not what the mocked
    # suite wants the process to see, so every module cached under that root
    # is popped before the probes: the stubs themselves, and non-mock modules
    # the mocked conftest registered under a root path. find_spec imports the
    # real parent chain, which must never bind a stub from another root that
    # is still installed. Only names judged unavailable are restored below.
    stubbed = {name for name, mod in list(sys.modules.items()) if isinstance(mod, MagicMock)}
    roots = {name.split(".")[0] for name in stubbed}
    saved = {name: sys.modules.pop(name) for name in list(sys.modules) if name.split(".")[0] in roots}

    popped = {}
    # Deepest first: an absent parent is discovered before a shallow sibling
    # could be declared available off a restored stub.
    try:
        for name in sorted(saved, key=lambda n: n.count("."), reverse=True):
            try:
                available = importlib.util.find_spec(name) is not None
            except ModuleNotFoundError as exc:
                # A genuinely absent package keeps its stub so the suite skips
                # (dev venv). A missing DEPENDENCY of a present package is a
                # broken package, not an absent one: let it surface.
                missing = exc.name or ""
                if name != missing and not name.startswith(missing + "."):
                    raise
                available = False
            if available:
                popped[name] = saved[name]
            else:
                sys.modules[name] = saved[name]
    except BaseException:
        # A probe aborted the run: put every popped module back rather than
        # leave the process half-unstubbed.
        sys.modules.update(saved)
        raise
    return popped


def in_image_comps_importable() -> bool:
    """True when the REAL vendored ``comps`` is importable in this process.

    Distinguishes the built image (``comps`` vendored at ``/app/comps`` /
    ``/home/user/comps`` and on ``PYTHONPATH``) from the mocked test env (the
    ``tests/conftest.py`` stub is a ``MagicMock`` — importing it does not give
    real runtime behaviour). The marker is a real ``comps`` module whose file
    path lives under a known image mount. On import failure → False.
    """
    try:
        import comps  # noqa: F401
    except Exception:
        return False
    pkg_file = getattr(sys.modules.get("comps"), "__file__", "")
    # A MagicMock's __file__ is a mock: truthy, and `.endswith()` on it returns
    # another truthy mock. Only a real string path can prove the real package.
    if not isinstance(pkg_file, str):
        return False
    pkg_file = pkg_file or ""
    # The real vendored comps lives in the image; the mocked one has no real
    # file path pointing into the image tree. Accept the known image mounts AND
    # any path whose final package is `comps` (a future vendor move must not
    # silently turn the whole in-image suite into skips).
    return any(marker in pkg_file for marker in ("/app/comps", "/home/user/comps")) or pkg_file.endswith(
        "/comps/__init__.py"
    )


def require_real_comps():
    """Return the real ``comps`` module, or raise a clearly-reasoned SkipTest.

    Runs only in-image. Calling this in the mocked dev env raises a
    ``pytest.skip`` so the contract suite cannot be collected green against the
    mocked library — a skip here is the sensitivity guard, not a pass.
    """
    import pytest

    if not in_image_comps_importable():
        pytest.skip(
            "contract test requires the real vendored `comps` inside the built "
            "image (run: docker run <image> pytest /contracts -p no:cacheprovider)"
        )
    import comps

    return comps


# ---------------------------------------------------------------------------
# Fake HTTP layer (aiohttp + requests)
# ---------------------------------------------------------------------------


class FakeAiohttpSession:
    """aiohttp-shaped session that answers every POST with an empty JSON body.

    The wire/ingest contract tests exercise the orchestrator's forwarding path
    (kwargs reaching the handlers), not the model endpoints. A fake session
    avoids any network/GPU dependency while still exercising the real
    ``execute()`` forwarding call sites.
    """

    def __init__(self, responses: dict | None = None):
        self.responses = responses or {}
        self.calls: list[tuple[str, dict]] = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def post(self, url, *args, **kwargs):
        """Sync like real aiohttp: returns a response usable as BOTH an
        awaitable (``resp = await session.post(...)``) and an async context
        manager (``async with session.post(...) as resp``).
        """
        self.calls.append((url, kwargs))
        for pattern, spec in self.responses.items():
            if pattern in str(url):
                payload, status = spec if isinstance(spec, tuple) else (spec, 200)
                return _FakeResponse(payload, status=status)
        return _FakeResponse({})


class _FakeResponse:
    def __init__(self, payload, status: int = 200):
        self.payload = payload
        self.status = status
        self.status_code = status
        self.content = json.dumps(payload).encode()
        self.content_type = "application/json"

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def __await__(self):
        async def _self():
            return self

        return _self().__await__()

    async def json(self):
        return self.payload

    async def text(self):
        return json.dumps(self.payload)

    async def read(self):
        return self.content

    def raise_for_status(self):
        pass


class _SyncFakeResponse:
    """Sync-shaped response for the orchestrator's ``requests`` path.

    The orchestrator calls ``requests.post`` synchronously for the LLM node
    (``.json()``/``.text()`` are plain calls, not awaited), so the fake it gets
    must be sync — returning the async ``_FakeResponse`` here would hand a
    coroutine to a sync caller.
    """

    def __init__(self, payload):
        self.payload = payload
        self.status = 200
        self.status_code = 200
        self.content_type = "application/json"

    def json(self):
        return self.payload

    def text(self):
        return json.dumps(self.payload)

    def raise_for_status(self):
        pass


def install_fake_aiohttp() -> FakeAiohttpSession:
    """Replace ``aiohttp.ClientSession`` with the fake; return a shared session.

    In-image, ``aiohttp`` is a real dependency — this swaps only the session
    factory so ``execute()``'s ``aiohttp.ClientSession()`` calls get the fake.

    The orchestrator ALSO uses synchronous ``requests.post`` for the LLM node
    (orchestrator.py ~262-322, "Still leave to sync requests.post for
    StreamingResponse"), so this installs a ``requests.post``/``get`` stub that
    returns the same fake payload — no network, no GPU.
    """
    import types

    session = FakeAiohttpSession()
    aiohttp = sys.modules.get("aiohttp")
    if aiohttp is None:
        aiohttp = types.ModuleType("aiohttp")
        sys.modules["aiohttp"] = aiohttp
    aiohttp.ClientSession = lambda *a, **k: session  # noqa: E731

    requests = sys.modules.get("requests")
    if requests is None:
        requests = types.ModuleType("requests")
        sys.modules["requests"] = requests

    def _post(url, *args, **kwargs):
        for pattern, payload in session.responses.items():
            if pattern in str(url):
                return _SyncFakeResponse(payload)
        return _SyncFakeResponse({})

    requests.post = _post
    requests.get = _post
    return session


# OVERRIDE contracts._harness.import_docarray | disposition: re-graft-to-new-API | reason: resolves vendored docarray via real-package pin (shim wired by build-patches.docarray_alias_shim); must be re-expressed when OPEA removes the vendored shim | test: contracts/test_contract_ingest.py, contracts/test_contract_e2e_pipeline.py, contracts/test_contract_nfrp_budgets.py, contracts/test_contract_orchestrator_wire.py (each exercises the shim through import_docarray)  # noqa: E501
def import_docarray(attr: str):
    """Import ``attr`` from the vendored ``comps.cores.proto.docarray``.

    The overlay used to RENAME the vendored ``docarray.py`` to ``opea_docarray.py``
    (a hack applied in the module Dockerfiles on both v1.3 and v1.5). Story 2.1
    replaced that with the ``docarray_alias_shim`` (wired via ``zz_genie_startup.pth``)
    which pins the real ``docarray`` package in ``sys.modules`` so the vendored
    module no longer self-shadows.

    This helper resolves the VENDORED module and asserts the shim's pin is in
    effect: ``import docarray`` must yield a DIFFERENT object than the vendored
    module. On a bare image without the shim the vendored module self-shadows
    (``real is mod``) or the import raises, so the red-without-shim /
    green-with-shim sensitivity of this surface is preserved. Fails loudly when
    the shim did not hold.
    """
    import pytest

    # On a bare image without the shim, the vendored stub self-shadows: the
    # top-level `import docarray` raises during the stub's partial init (its own
    # `from docarray import BaseDoc` re-enters the not-yet-initialized module).
    # Guard it so the red state fails with the documented message, not a raw
    # ImportError traceback.
    try:
        import docarray as real
    except ImportError as exc:
        pytest.fail(f"docarray shim not in effect: cannot import the real docarray package ({exc})")

    try:
        from comps.cores.proto import docarray as mod
    except ImportError:
        pytest.fail("docarray shim not in effect: comps.cores.proto.docarray is not importable")
    assert real is not mod, (
        "docarray shim not in effect: comps.cores.proto.docarray self-shadows the real docarray package (real is mod)"
    )
    return getattr(mod, attr)


# ---------------------------------------------------------------------------
# Telemetry-from-dashboards (pure — unit-testable without comps)
# ---------------------------------------------------------------------------

# The RAG waterfall dashboard's service_name label values (extracted from
# configs/grafana/provisioning/dashboards/rag-pipeline-trace-waterfall.json).
# Telemetry assertions are DERIVED from the dashboard provisioning so a
# telemetry rename cannot silently empty a dashboard.
#
# Updated to match the post-unification service.name stamps (commit
# 75fc48393 unified service.name across all OTel emission paths):
# the compose service names are now the canonical names, not the legacy
# 'genie-*' / 'genieai-*' aliases that lived only in the BFF.
EXPECTED_DASHBOARD_SERVICES = (
    "backend",
    "chatqna-xeon-backend-server",
    "dataprep-arango-service",
    "retriever-arango-service",
    "reranker",
)

# Span operation names the overlay emits (from code, matched against the
# dashboard's service_name labels + the dataprep span taxonomy).
EXPECTED_SPAN_NAMES = (
    "chatqna.orchestrate",
    "chatqna.reranker_selection",
    "retriever.hybrid_search",
    "reranker.rerank",
    "reranker.tei_invoke",
    "dataprep.ingest",
    "dataprep.chunking",
)


def extract_dashboard_services(dashboards_dir: str | os.PathLike) -> set[str]:
    """Parse Grafana dashboard JSON for ``service_name`` label values.

    Scans every ``*.json`` under ``dashboards_dir`` for PromQL/VictoriaMetrics
    expressions containing ``service_name=~"...|..."`` / ``service_name="..."``,
    plus the ``allValue`` field of any templating variable that drives a
    ``service_name=~$var`` matcher (the rag-pipeline waterfall keeps its full
    canonical service list in the ``pipeline`` variable — without expanding it,
    only the few dashboards that inline ``service_name=~"..."`` patterns
    would be caught).
    Returns the set of service names the dashboards actually reference.
    Used by the telemetry contract test to derive its assertion source — a
    hardcoded list that happens to match today's dashboards would not catch a
    silent telemetry rename.
    """
    services: set[str] = set()
    import re

    # Grafana dashboard JSON escapes the embedded quotes in PromQL expressions
    # as `\"`. Normalize them so `service_name=~"a|b"` / `service_name="a"`
    # both match regardless of JSON-escaping.
    pattern = re.compile(r'service_name=~?"([^"]+)"')
    allvalue_pattern = re.compile(r'"allValue"\s*:\s*"([^"]+)"')
    for path in sorted(Path(dashboards_dir).glob("*.json")):
        try:
            text = path.read_text(encoding="utf-8").replace('\\"', '"')
        except OSError:
            continue
        # Inline regex patterns in PromQL expressions
        for m in pattern.finditer(text):
            raw = m.group(1)
            if "|" in raw:
                services.update(s.strip() for s in raw.split("|") if s.strip())
            else:
                services.add(raw.strip())
        # Templating variable defaults bound to a `service_name=~$var` matcher
        # — these define the canonical service set when the dashboard defers
        # the choice to the user via a Grafana variable.
        for m in allvalue_pattern.finditer(text):
            raw = m.group(1)
            if raw.startswith("$"):
                continue  # `$__all` etc. — not a service name
            if "|" in raw:
                services.update(s.strip() for s in raw.split("|") if s.strip())
            else:
                services.add(raw.strip())
    # Drop template variables (e.g. `service_name=~"$service"`) and regex
    # alternatives (e.g. `genieai-(chatqna|retriever)`) — only plain service
    # names are contract values.
    return {s for s in services if s and re.fullmatch(r"[A-Za-z0-9_.-]+", s)}


# ---------------------------------------------------------------------------
# Budgets (coarse performance budgets)
# ---------------------------------------------------------------------------

# Coarse budgets for the contract layer. These are WALL-CLOCK budgets on
# HTTP-mocked runs (no GPU, no live services), so they bound pipeline overhead
# (serialization, orchestrator hops, telemetry) — NOT model latency. The values
# are intentionally loose; a 10× regression fails the gate, a 2× does not.
# Recorded here so the budget test asserts against a single source.
NFRP_BUDGETS = {
    # One orchestrator wire-through (schedule → execute → align_inputs →
    # align_outputs) with all endpoints HTTP-mocked: seconds.
    "wire_latency_seconds": 5.0,
    # One-doc ingest smoke (chunk + label with model endpoints HTTP-mocked):
    # seconds. Real model inference is excluded — this bounds the pipeline.
    "ingest_wall_clock_seconds": 30.0,
}


def budget(label: str) -> float:
    """Return the coarse budget for ``label`` (seconds)."""
    if label not in NFRP_BUDGETS:
        raise KeyError(f"unknown NFR-P budget: {label}")
    return NFRP_BUDGETS[label]
