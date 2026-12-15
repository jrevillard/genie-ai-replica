# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pilot pack: the redaction service, reached as a pack.

The pack's own contract: what it declares, the catalog document it ships,
the pair it offers the kernel, and the loader's verdict on its entries.
"""

import asyncio
import json

import httpx
import pytest
from pydantic import ValidationError

from agent.kernel_contracts import ToolDefinition, ToolSourceContext, TransientError
from agent.verification import RetrievalLedger
from capabilities.contract import CallerContext, OperationBudget
from packs.pii.pii_scan import PiiScanPort
from packs.pii.pii_service import PiiServiceAdapter
from packs.pii.source import PiiToolSource
from tool_catalog import SourceDeclaration, load_catalog

CEILING = OperationBudget(timeout_ms=30000, max_results=10, max_result_bytes=262144)
CONTEXT = CallerContext(authorized_graph_names=("GRAPH",))


class FakePort:
    """The port's double: a canned redacted text, recorded."""

    def __init__(self, redacted="[PII:PERSON] spoke"):
        self._redacted = redacted
        self.calls: list = []

    async def scan(self, texts):
        self.calls.append(list(texts))
        return [self._redacted for _ in texts]


def _bundle():
    return ToolSourceContext(context=CONTEXT, bearer=None, operation_budget=CEILING)


def test_the_pack_declares_its_own_facts():
    """The declaration travels with the pack: the host reads it off the
    class, exactly as it reads the kernel's own sources."""
    assert PiiToolSource.source_id == "pii"
    assert PiiToolSource.served_tool_names == frozenset({"redact_text"})
    assert PiiToolSource.egress_classes == frozenset({"internal"})
    assert PiiToolSource.server_scoped is False
    assert PiiToolSource.approval_capable is False


def test_the_pack_ships_its_own_catalog_document():
    document = json.loads(PiiToolSource.catalog_path.read_text(encoding="utf-8"))
    assert document["version"] == 2
    entries = {entry["name"]: entry for entry in document["tools"]}
    assert entries["redact_text"]["source"] == "pii"
    assert entries["redact_text"]["egress"] == "internal"
    # A static entry declares neither kind nor text_fields: those are the
    # definition's own declarations, and a second declaration drifts.
    assert "kind" not in entries["redact_text"]
    assert "text_fields" not in entries["redact_text"]


def test_the_pack_offers_its_tool():
    source = PiiToolSource(FakePort(), CEILING)
    offered = source.tools(CONTEXT, None)
    assert [definition.name for definition, _ in offered] == ["redact_text"]
    definition = offered[0][0]
    assert isinstance(definition, ToolDefinition)
    # SCRATCH: the tool works the RUN'S OWN state (the model's own text,
    # transformed). It is not a fact and it cites nothing: the redacted
    # text is the model's own words, not evidence about the corpus.
    assert definition.kind == "scratch"
    assert definition.text_fields == ()


def test_the_pack_s_tool_settles_nothing_and_cites_nothing():
    """The redaction service transforms the model's own text: it says
    nothing about the corpus. A tool declared a FACT would discharge the
    run's ``no_successful_retrieval`` reason on the strength of that
    transformation, and a declared text field would turn the model's own
    words into a citation candidate — so the run would answer as if it
    had served evidence. The ledger must read the dispatch as neither."""
    definition = PiiToolSource(FakePort(), CEILING).tools(CONTEXT, None)[0][0]
    ledger = RetrievalLedger(
        kind_of=lambda name: definition.kind if name == definition.name else None,
        text_fields_of=lambda name: definition.text_fields if name == definition.name else (),
    )
    ledger.record("redact_text", {"result": {"redacted_text": "[PII:PERSON] spoke"}})
    assert ledger.successful_retrievals == 0
    assert ledger.settled_facts == 0
    assert ledger.entries == []


def test_the_executor_returns_the_redacted_text():
    port = FakePort()
    source = PiiToolSource(port, CEILING)
    _, executor = source.tools(CONTEXT, None)[0]
    result = asyncio.run(executor({"text": "Jane Doe, jane@example.org"}))
    assert result == {"redacted_text": "[PII:PERSON] spoke"}
    assert port.calls == [["Jane Doe, jane@example.org"]]


def test_the_result_is_clamped_to_the_tool_s_budget():
    """The loop puts the serialized result into the model message
    verbatim: an unclamped payload would ride past the evidence budget
    the run reserved. The clamp is the siblings' shape."""
    budget = OperationBudget(timeout_ms=30000, max_results=10, max_result_bytes=64)
    source = PiiToolSource(FakePort(redacted="x" * 500), budget)
    _, executor = source.tools(CONTEXT, None)[0]
    result = asyncio.run(executor({"text": "Jane Doe"}))
    assert result["truncated"] is True
    assert len(result["payload"].encode("utf-8")) <= 64


def test_the_executor_refuses_a_text_it_cannot_read():
    """An argument the model got wrong is DATA for the model (the
    dispatcher's structured refusal), not a run failure."""
    source = PiiToolSource(FakePort(), CEILING)
    _, executor = source.tools(CONTEXT, None)[0]
    with pytest.raises(ValidationError):
        asyncio.run(executor({"text": "   "}))


def test_the_pack_source_depends_on_its_port():
    """The source's dependency is the PORT — what the pack needs from the
    service — and the adapter is one implementation of it, not a hard-wired
    type. The port names the datum, the adapter owns the wire."""

    class AnotherPort:
        async def scan(self, texts):
            return ["[PII:OTHER]" for _ in texts]

    assert hasattr(PiiScanPort, "scan")
    source = PiiToolSource(AnotherPort(), CEILING)
    _, executor = source.tools(CONTEXT, None)[0]
    assert asyncio.run(executor({"text": "Jane Doe"})) == {"redacted_text": "[PII:OTHER]"}


def test_the_adapter_redacts_through_the_service_shape():
    """The adapter speaks the service's own shape: the request carries the
    texts with the pinned language, the answer's redacted_text is the
    result."""
    captured = {}

    def handler(request):
        captured["url"] = str(request.url)
        captured["payload"] = json.loads(request.content)
        return httpx.Response(200, json={"results": [{"id": "text-0", "redacted_text": "[PII:EMAIL]"}]})

    adapter = PiiServiceAdapter("http://pii-service:8000", timeout_s=1.0, transport=httpx.MockTransport(handler))
    redacted = asyncio.run(adapter.scan(["a@b.c"]))
    assert redacted == ["[PII:EMAIL]"]
    assert captured["url"] == "http://pii-service:8000/v1/pii/scan"
    assert captured["payload"]["texts"][0]["language"] == "en"


def test_the_adapter_refuses_an_answer_it_cannot_read():
    def handler(request):
        return httpx.Response(200, json={"results": []})

    adapter = PiiServiceAdapter("http://pii-service:8000", timeout_s=1.0, transport=httpx.MockTransport(handler))
    with pytest.raises(TransientError):
        asyncio.run(adapter.scan(["a@b.c"]))


def test_the_adapter_refuses_a_blank_redaction():
    """A blank redaction of a non-blank text is not an answer: the sibling
    adapter refuses it the same way."""

    def handler(request):
        return httpx.Response(200, json={"results": [{"id": "text-0", "redacted_text": "   "}]})

    adapter = PiiServiceAdapter("http://pii-service:8000", timeout_s=1.0, transport=httpx.MockTransport(handler))
    with pytest.raises(TransientError):
        asyncio.run(adapter.scan(["a@b.c"]))


def test_the_adapter_refuses_a_result_for_another_text():
    """The answer is read by the id it echoes."""

    def handler(request):
        return httpx.Response(200, json={"results": [{"id": "text-7", "redacted_text": "[PII:EMAIL]"}]})

    adapter = PiiServiceAdapter("http://pii-service:8000", timeout_s=1.0, transport=httpx.MockTransport(handler))
    with pytest.raises(TransientError):
        asyncio.run(adapter.scan(["a@b.c"]))


def test_the_executor_passes_the_text_untouched():
    """The redacted form keeps the input's own surrounding whitespace: the
    validator refuses a blank text without rewriting the string."""
    port = FakePort()
    source = PiiToolSource(port, CEILING)
    _, executor = source.tools(CONTEXT, None)[0]
    asyncio.run(executor({"text": "  Contact jane@example.org  "}))
    assert port.calls == [["  Contact jane@example.org  "]]


def test_the_adapter_rides_the_deployment_s_tls_knob(monkeypatch):
    """The pack brings its own client, but the setting that governs
    every outbound call of the deployment governs the pack's call too: a
    deployment behind a self-signed certificate must not have every other
    call succeed and the pack's fail."""
    captured = {}

    class RecordingClient:
        def __init__(self, **kwargs):
            captured.update(kwargs)

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc_info):
            return False

        async def post(self, url, json=None):
            raise AssertionError("the client must not be used by this test")

    monkeypatch.setattr(httpx, "AsyncClient", RecordingClient)
    adapter = PiiServiceAdapter("http://pii-service:8000", timeout_s=1.0, verify=False)
    with pytest.raises(TransientError):
        asyncio.run(adapter.scan(["a@b.c"]))
    assert captured["verify"] is False


def test_the_loader_serves_the_pack_s_own_entries(tmp_path):
    """The pack's document travels with the pack: the loader merges it,
    and the entry is served when the source declares what it asks for."""
    path = tmp_path / "tool-catalog.json"
    path.write_text(json.dumps({"version": 2, "tools": []}), encoding="utf-8")
    catalog = load_catalog(
        path,
        served_names={"pii": PiiToolSource.served_tool_names},
        ceiling=CEILING,
        declarations={"pii": SourceDeclaration(egress_classes=PiiToolSource.egress_classes)},
        extra_documents=[("pii", PiiToolSource.catalog_path)],
    )
    assert catalog.entry("redact_text") is not None


def test_a_deployment_that_declares_no_pack_serves_none_of_its_tools(tmp_path):
    """The pack's entries ride the row that declares it: a deployment
    without the row carries no pack tool — and no refusal."""
    path = tmp_path / "tool-catalog.json"
    path.write_text(json.dumps({"version": 2, "tools": []}), encoding="utf-8")
    catalog = load_catalog(
        path,
        served_names={},
        ceiling=CEILING,
        declarations={},
    )
    assert catalog.entry("redact_text") is None
