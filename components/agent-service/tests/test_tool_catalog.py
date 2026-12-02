# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The tool catalog — the deployment file's rules.

The catalog is the deployment's answer to "what may a run call": a tool
it does not name is neither listed to the model nor dispatchable, a
duplicate exposed name is a startup error, and a catalogued tool a
source does not serve is a startup warning and an absent tool.

These pins are about the LOADER's verdicts, so a mutation that turns a
refusal into a pass — or a warning into silence — turns them red.
"""

import asyncio
import json
import logging
import re
from functools import partial

import pytest
from conftest import SHIPPED_CATALOG, AgentFakePort, FakeWebSearchPort, canned_search_result, canned_web_result

import assembly
from agent.registry import UnregisteredToolError, build_registry
from agent.sources import DocumentToolSource, ToolSourceContext, WebSearchToolSource
from capabilities.contract import CallerContext, OperationBudget
from tool_catalog import (
    ENV_SAFE_SERVER_NAME,
    MAX_CATALOG_ENTRIES,
    CatalogError,
    DeclaredSource,
    build_tool_source_factory,
    load_catalog,
)

CEILING = OperationBudget(timeout_ms=30000, max_results=10, max_result_bytes=262144)
SERVED = {"document": frozenset({"search_knowledge", "read_source"})}
# The caller's context the filter's pins run under — the same shape the
# suites use everywhere else (a public caller over the legacy graph).
CONTEXT = CallerContext(user_id="u-1", authorized_graph_names=("GRAPH",))


def _entry(name="search_knowledge", **overrides):
    entry = {
        "name": name,
        "source": "document",
        "server": None,
        "tool": None,
        "allow": True,
        "risk": "read",
        "requires_approval": False,
        "egress": "internal",
        "scopes": [],
    }
    entry.update(overrides)
    return entry


def _write(tmp_path, tools, version=1):
    path = tmp_path / "tool-catalog.json"
    path.write_text(json.dumps({"version": version, "tools": tools}), encoding="utf-8")
    return path


def test_the_shipped_catalog_carries_the_document_and_scheduler_reads():
    shipped = json.loads(SHIPPED_CATALOG.read_text())
    assert shipped["version"] == 1
    assert sorted(entry["name"] for entry in shipped["tools"]) == [
        "book_slot",
        "get_appointment",
        "list_slots",
        "read_source",
        "search_knowledge",
    ]
    for entry in shipped["tools"]:
        assert entry["allow"] is True
        assert entry["egress"] == "internal"
        assert entry["scopes"] == []
        # The DECLARATION values are the production fact the discharge
        # rests on: the three scheduler tools settle facts (book_slot's
        # executed write discharges the no_successful_retrieval reason),
        # the document tools declare nothing (their kind is intrinsic).
        if entry["source"] == "mcp":
            assert entry["kind"] == "fact", entry["name"]
        else:
            assert entry.get("kind") is None, entry["name"]
    for entry in shipped["tools"]:
        if entry["name"] == "book_slot":
            # The errand's write: the ONE shipped approval entry — a write
            # whose decision (the pause) gates every dispatch.
            assert entry["risk"] == "write"
            assert entry["requires_approval"] is True
            continue
        assert entry["risk"] == "read"
        assert entry["requires_approval"] is False
    for entry in shipped["tools"]:
        if entry["name"] in ("search_knowledge", "read_source"):
            assert entry["source"] == "document"
            assert entry["server"] is None
            assert entry["tool"] is None
    for entry in shipped["tools"]:
        if entry["name"] in ("list_slots", "get_appointment", "book_slot"):
            assert entry["source"] == "mcp"
            assert entry["server"] == "scheduler"
            assert entry["tool"] == entry["name"]


def test_a_duplicate_exposed_name_is_a_startup_error(tmp_path):
    path = _write(tmp_path, [_entry(name="search_knowledge"), _entry(name="search_knowledge")])
    with pytest.raises(CatalogError) as refusal:
        load_catalog(path, served_names=SERVED, ceiling=CEILING)
    assert "search_knowledge" in str(refusal.value)
    assert "twice" in str(refusal.value)


def test_an_entry_naming_an_undeclared_source_is_refused_and_the_catalog_still_loads(tmp_path, caplog):
    path = _write(tmp_path, [_entry(name="search_knowledge", source="web"), _entry(name="read_source")])
    with caplog.at_level(logging.ERROR):
        catalog = load_catalog(path, served_names=SERVED, ceiling=CEILING)
    assert "web" in caplog.text
    # The refused entry is ABSENT (the tool can never reach a run), and
    # the rest of the catalog still loads — one mis-declared entry does
    # not take the whole run surface down.
    assert catalog.entry("search_knowledge") is None
    assert catalog.entry("read_source") is not None


def test_a_catalogued_tool_the_source_does_not_serve_is_a_warning(tmp_path, caplog):
    path = _write(tmp_path, [_entry(name="search_knowledge"), _entry(name="other_tool")])
    with caplog.at_level(logging.WARNING):
        catalog = load_catalog(path, served_names=SERVED, ceiling=CEILING)
    assert "other_tool" in caplog.text
    assert "does not serve" in caplog.text
    # The entry is carried (the deployment declared it) but the source
    # never offers it, so it can never reach a run.
    assert catalog.entry("other_tool") is not None
    assert catalog.entry("other_tool").source == "document"


def test_a_catalog_above_the_entry_bound_is_refused_whole(tmp_path):
    """Every declared tool is told to the model on every call: the file
    that declares them is BOUNDED (spec §13.3), and a file above the
    bound is a startup error, not a silently larger prompt."""
    entries = [{"source": "document", "name": f"tool-{i}"} for i in range(MAX_CATALOG_ENTRIES + 1)]
    path = tmp_path / "too-many.json"
    path.write_text(json.dumps({"version": 1, "tools": entries}), encoding="utf-8")
    with pytest.raises(CatalogError):
        load_catalog(
            path,
            served_names={"document": frozenset({"tool-0"})},
            ceiling=CEILING,
        )


def test_a_required_scope_is_refused_until_the_identity_slice_lands(tmp_path, caplog):
    path = _write(tmp_path, [_entry(name="search_knowledge", scopes=["okf:tenant:repo:read"])])
    with caplog.at_level(logging.ERROR):
        catalog = load_catalog(path, served_names=SERVED, ceiling=CEILING)
    assert "scope" in caplog.text.lower()
    assert catalog.entry("search_knowledge") is None


def test_an_approved_write_entry_loads(tmp_path):
    """ADR agentic-006 §3: an entry carrying requires_approval: true
    loads ON A SOURCE THAT CARRIES THE APPROVAL FACT — the dispatcher's
    interception (before the started event) is the enforcement, so
    refusing the entry would be a lie in the other direction."""
    path = _write(
        tmp_path,
        [
            _entry(
                name="book_slot",
                source="mcp",
                server="scheduler",
                tool="book_slot",
                risk="write",
                requires_approval=True,
                kind="fact",
            )
        ],
    )
    catalog = load_catalog(
        path,
        served_names={"document": SERVED["document"], "mcp": frozenset({"book_slot"})},
        ceiling=CEILING,
        server_scoped_sources=frozenset({"mcp"}),
        approval_capable_sources=frozenset({"mcp"}),
    )
    assert catalog.entry("book_slot") is not None
    assert catalog.entry("book_slot").requires_approval is True


def test_a_write_without_approval_is_refused(tmp_path, caplog):
    """The lie rule, kept: risk: write with requires_approval: false is
    refused — a write that would run unapproved is exactly what the
    loader exists to refuse (the approval pause is the only write path)."""
    path = _write(
        tmp_path,
        [
            _entry(
                name="book_slot",
                source="mcp",
                server="scheduler",
                tool="book_slot",
                risk="write",
                requires_approval=False,
                kind="fact",
            )
        ],
    )
    with caplog.at_level(logging.ERROR, logger="tool_catalog"):
        catalog = load_catalog(
            path,
            served_names={"document": SERVED["document"], "mcp": frozenset({"book_slot"})},
            ceiling=CEILING,
            server_scoped_sources=frozenset({"mcp"}),
            approval_capable_sources=frozenset({"mcp"}),
        )
    assert catalog.entries == ()
    assert "without an approval" in caplog.text


def test_an_approval_entry_on_a_source_without_the_approval_fact_is_refused(tmp_path, caplog):
    """The approval fact is enforced PER SOURCE CAPABILITY, at the LOADER:
    requires_approval legalizes an entry only where the approval ROUTE
    exists — today the MCP source's bindings. An approval entry on the
    document source would register UNMARKED (the host's approval map
    derives from the bindings alone) and dispatch UNAPPROVED — the tool
    is refused instead, and the refusal names the source. The default
    (an empty capable set) refuses EVERY approval entry, so a caller that
    forgets the declaration cannot serve one."""
    path = _write(
        tmp_path,
        [_entry(name="read_source", risk="write", requires_approval=True)],
    )
    with caplog.at_level(logging.ERROR, logger="tool_catalog"):
        catalog = load_catalog(
            path,
            served_names=SERVED,
            ceiling=CEILING,
            approval_capable_sources=frozenset({"mcp"}),
        )
    assert catalog.entries == ()
    assert "the approval fact" in caplog.text
    assert "'document'" in caplog.text


def test_an_approval_on_a_read_is_also_routed(tmp_path):
    """requires_approval on a read is legal (a pipeline may want a read
    confirmed) — it loads on the capable source and rides the same
    registration fact."""
    path = _write(
        tmp_path,
        [
            _entry(
                name="list_slots",
                source="mcp",
                server="scheduler",
                tool="list_slots",
                risk="read",
                requires_approval=True,
                kind="fact",
            )
        ],
    )
    catalog = load_catalog(
        path,
        served_names={"document": SERVED["document"], "mcp": frozenset({"list_slots"})},
        ceiling=CEILING,
        server_scoped_sources=frozenset({"mcp"}),
        approval_capable_sources=frozenset({"mcp"}),
    )
    assert catalog.entry("list_slots") is not None


def test_an_open_web_entry_whose_source_declares_no_pii_egress_path_is_refused(tmp_path, caplog):
    """The egress guarantee is the SOURCE'S OWN DECLARATION: an open_web
    entry is carried only when the source it names declares that it
    implements the PII egress path (the query passes the pii-service or the
    call fails closed). A source that declares no such path is REFUSED —
    the tool is absent rather than served without the redaction."""
    with caplog.at_level(logging.ERROR):
        catalog = load_catalog(
            _write(tmp_path, [_entry(name="web_search", source="web", egress="open_web")]),
            served_names={"web": frozenset({"web_search"})},
            ceiling=CEILING,
        )
    assert "PII egress path" in caplog.text
    assert catalog.entry("web_search") is None


def test_a_declared_open_web_tool_is_listed_and_dispatchable(tmp_path):
    """The honouring reaches the RUN: the catalogued open_web entry on a
    source that DECLARES the PII egress path is carried, offered by the
    source's pair (the model sees the definition) and dispatchable (the
    registry carries it) — the loader's refusal was the only thing between
    the declaration and the run."""
    port = FakeWebSearchPort(canned_web_result())
    declared = (
        DeclaredSource(
            source_id=WebSearchToolSource.source_id,
            served_tool_names=WebSearchToolSource.served_tool_names,
            build=partial(WebSearchToolSource.from_bundle, lambda _context, _bearer: port),
            honours_open_web_egress=True,
        ),
    )
    catalog = load_catalog(
        _write(tmp_path, [_entry(name="web_search", source="web", egress="open_web")]),
        served_names={"web": frozenset({"web_search"})},
        ceiling=CEILING,
        egress_capable_sources=frozenset(source.source_id for source in declared if source.honours_open_web_egress),
    )
    factory = build_tool_source_factory(
        catalog=catalog,
        declared_sources=declared,
    )
    registry = build_registry(factory(_bundle()))

    assert registry.names() == ("web_search",)
    assert [definition["function"]["name"] for definition in registry.definitions()] == ["web_search"]
    result = asyncio.run(registry.dispatch("web_search", {"query": "the model query"}))
    assert result["outcome"] == "success"
    assert port.calls[0]["query"] == "the model query"


def test_a_server_scoped_entry_is_refused_while_no_mcp_source_is_deployed(tmp_path, caplog):
    path = _write(tmp_path, [_entry(name="search_knowledge", server="govstack-auth", tool="list_users", kind="fact")])
    with caplog.at_level(logging.ERROR):
        catalog = load_catalog(path, served_names=SERVED, ceiling=CEILING)
    assert "server" in caplog.text.lower()
    assert catalog.entry("search_knowledge") is None


def test_the_shipped_scheduler_reads_load_through_the_declared_mcp_source():
    """The shipped catalog's scheduler entries are server-scoped entries on
    the MCP source, and they load when the host declares that source the way
    the run surface does: the discovery's served names fed as the source's
    ``served_names`` and the source named in ``server_scoped_sources``. The
    entries ride the file with the document tools; the loader's verdict on
    them is the server-scoped acceptance, not the undeclared-source refusal.
    book_slot loads WITH its approval fact — the write whose dispatch the
    pause gates."""
    catalog = load_catalog(
        SHIPPED_CATALOG,
        served_names={
            "document": frozenset({"search_knowledge", "read_source"}),
            "mcp": frozenset({"list_slots", "get_appointment", "book_slot"}),
        },
        ceiling=CEILING,
        server_scoped_sources=frozenset({"mcp"}),
        approval_capable_sources=frozenset({"mcp"}),
    )
    for name in ("list_slots", "get_appointment"):
        entry = catalog.entry(name)
        assert entry is not None
        assert entry.source == "mcp"
        assert entry.server == "scheduler"
        assert entry.tool == name
        assert entry.requires_approval is False
    booked = catalog.entry("book_slot")
    assert booked is not None
    assert booked.source == "mcp"
    assert booked.server == "scheduler"
    assert booked.tool == "book_slot"
    assert booked.risk == "write"
    assert booked.requires_approval is True


def test_a_budget_above_the_ceiling_refuses_the_entry(tmp_path, caplog):
    """The Decision's one rule, at the budget dimension: a budget that
    would widen the ceiling refuses the ENTRY (the loud startup ERROR,
    the tool absent), NOT the catalog — the whole-file failure stays the
    duplicate's alone."""

    path = _write(
        tmp_path,
        [_entry(name="search_knowledge", budget={"timeout_ms": 60000, "max_results": 10, "max_result_bytes": 262144})],
    )
    with caplog.at_level(logging.ERROR, logger="tool_catalog"):
        catalog = load_catalog(path, served_names=SERVED, ceiling=CEILING)
    assert catalog.entries == ()  # the entry is absent
    assert "timeout_ms" in caplog.text and "never widen" in caplog.text


def test_a_budget_below_the_ceiling_is_carried(tmp_path):
    path = _write(
        tmp_path,
        [_entry(name="search_knowledge", budget={"timeout_ms": 1000, "max_results": 3, "max_result_bytes": 1024})],
    )
    catalog = load_catalog(path, served_names=SERVED, ceiling=CEILING)
    assert catalog.entry("search_knowledge").budget.timeout_ms == 1000


def test_a_missing_file_is_a_startup_error(tmp_path):
    with pytest.raises(CatalogError) as refusal:
        load_catalog(tmp_path / "absent.json", served_names=SERVED, ceiling=CEILING)
    assert "missing" in str(refusal.value)


def test_a_broken_file_is_a_startup_error(tmp_path):
    path = tmp_path / "tool-catalog.json"
    path.write_text("{not json", encoding="utf-8")
    with pytest.raises(CatalogError) as refusal:
        load_catalog(path, served_names=SERVED, ceiling=CEILING)
    assert "JSON" in str(refusal.value)


def test_a_non_utf8_file_is_a_startup_error(tmp_path):
    """The corrupt-encoding twin of the broken-JSON pin: ``read_text`` with
    ``encoding="utf-8"`` raises ``UnicodeDecodeError`` for a file carrying
    one invalid byte, and that error joins the same honest startup refusal
    — a raw decode crash escaping the loader would bypass the run surface's
    503 mapping entirely."""
    path = tmp_path / "tool-catalog.json"
    path.write_bytes(b'{"version": 1, "tools": [\xff]}')
    with pytest.raises(CatalogError) as refusal:
        load_catalog(path, served_names=SERVED, ceiling=CEILING)
    assert "not readable JSON" in str(refusal.value)


def test_a_server_name_outside_the_env_safe_charset_costs_the_entry(tmp_path, caplog):
    """The env-safe server name: the URL knob is DERIVED from the catalog's
    ``server`` field (``AGENT_MCP_SERVER_<SERVER>_URL``), and a name the
    derivation cannot express (a dash, a dot) would silently read an unset
    knob — the entry costs itself with the refusal naming the constraint."""
    path = _write(
        tmp_path, [_entry(name="list_slots", source="mcp", server="eu-scheduler", tool="list_slots", kind="fact")]
    )
    with caplog.at_level(logging.ERROR, logger="tool_catalog"):
        catalog = load_catalog(
            path,
            served_names={"document": SERVED["document"], "mcp": frozenset({"list_slots"})},
            ceiling=CEILING,
            server_scoped_sources=frozenset({"mcp"}),
        )
    assert catalog.entries == ()
    assert "eu-scheduler" in caplog.text
    assert "AGENT_MCP_SERVER_" in caplog.text


def test_every_charset_accepted_name_derives_an_env_safe_knob():
    """The round-trip the refusal guards: a name ``ENV_SAFE_SERVER_NAME``
    accepts ALWAYS derives a knob the environment can carry — upper-cased,
    still inside ``[A-Za-z0-9_]``. The cross-module property (the loader's
    regex × the assembly's derivation): loosening the regex to admit a
    dash or a dot turns this red, because the derived knob then carries
    the character no env file can export."""
    for name in ("scheduler", "EU_Scheduler", "a", "S1_x9", "sched_uler_2"):
        assert ENV_SAFE_SERVER_NAME.fullmatch(name), f"the fixture name {name!r} must stay accepted"
        # The round-trip itself: only the OUTPUT property is pinned here
        # (exportable env name) — restating the derivation's formula would
        # test the helper against itself. The literal knob string for the
        # shipped server is pinned against the deployment channels by the
        # config-validator's agent-service suite.
        knob = assembly.mcp_server_url_knob(name)
        assert re.fullmatch(r"[A-Za-z0-9_]+", knob), f"{knob!r} is not an exportable env name"


def _bundle(context=CONTEXT):
    return ToolSourceContext(
        context=context,
        bearer=None,
        operation_budget=CEILING,
    )


def _declared(port):
    """The suite's declaration of the document source — the host's shape.

    The declaration names NO budget map: ``build_tool_source_factory``
    hands the catalog's budgets to every declared source mechanically,
    and this site cannot forget them (the mechanical pass is the point).
    """
    return (
        DeclaredSource(
            source_id=DocumentToolSource.source_id,
            served_tool_names=DocumentToolSource.served_tool_names,
            build=partial(DocumentToolSource.from_bundle, lambda _context, _bearer: port),
        ),
    )


def _registry(catalog, port):
    factory = build_tool_source_factory(catalog=catalog, declared_sources=_declared(port))
    return build_registry(factory(_bundle()))


def test_a_tool_the_catalog_does_not_name_is_neither_listed_nor_dispatchable(tmp_path):
    catalog = load_catalog(_write(tmp_path, [_entry(name="read_source")]), served_names=SERVED, ceiling=CEILING)
    port = AgentFakePort(search_result=canned_search_result())
    registry = _registry(catalog, port)

    assert registry.names() == ("read_source",)
    assert [definition["function"]["name"] for definition in registry.definitions()] == ["read_source"]
    with pytest.raises(UnregisteredToolError):
        asyncio.run(registry.dispatch("search_knowledge", {"query": "the model query"}))


def test_a_tool_the_catalog_switches_off_is_neither_listed_nor_dispatchable(tmp_path):
    catalog = load_catalog(
        _write(tmp_path, [_entry(name="search_knowledge", allow=False), _entry(name="read_source")]),
        served_names=SERVED,
        ceiling=CEILING,
    )
    registry = _registry(catalog, AgentFakePort(search_result=canned_search_result()))

    assert registry.names() == ("read_source",)
    with pytest.raises(UnregisteredToolError):
        asyncio.run(registry.dispatch("search_knowledge", {"query": "the model query"}))


def test_a_tool_the_catalog_names_on_another_source_is_not_offered(tmp_path):
    # The catalog names ``read_source`` on the OTHER declared source, so
    # the document source's pair is not the catalogued one and must not be
    # offered (the source that serves it is not deployed yet).
    catalog = load_catalog(
        _write(
            tmp_path,
            [_entry(name="search_knowledge", source="document"), _entry(name="read_source", source="web")],
        ),
        served_names={"document": SERVED["document"], "web": frozenset()},
        ceiling=CEILING,
    )
    registry = _registry(catalog, AgentFakePort(search_result=canned_search_result()))

    assert registry.names() == ("search_knowledge",)


def test_a_catalogued_budget_is_the_one_the_executor_runs_under(tmp_path):
    """The MECHANICAL hand-off: the factory reads the catalog's per-tool
    bounds ONCE and hands them to every declared source's build itself —
    the declaration site names no budget map, and deleting the hand-off
    reds HERE (the executor silently falling back to the ceiling), never
    at some later request."""
    catalog = load_catalog(
        _write(
            tmp_path,
            [_entry(name="search_knowledge", budget={"timeout_ms": 1000, "max_results": 3, "max_result_bytes": 1024})],
        ),
        served_names=SERVED,
        ceiling=CEILING,
    )
    port = AgentFakePort(search_result=canned_search_result())
    registry = _registry(catalog, port)

    asyncio.run(registry.dispatch("search_knowledge", {"query": "the model query"}))
    [call] = port.search_calls
    assert call["budget"].timeout_ms == 1000


# ---------------------------------------------------------------------
# The declared kind: a DISCOVERED tool's kind is the deployment's
# declaration, and an entry that declares none is refused
# ---------------------------------------------------------------------


def test_a_server_scoped_entry_without_a_kind_is_refused(tmp_path, caplog):
    """A discovered tool's kind is the deployment's declaration: only the
    deployment knows what an MCP tool MEANS. An entry that declares none
    is refused — the tool is absent rather than served with a kind
    nobody said (the classifier would read the absence as "not a fact",
    which is the safe side, but a deployment that cannot say what its own
    tool means has not declared its catalog)."""
    path = _write(
        tmp_path,
        [_entry(name="list_slots", source="mcp", server="scheduler", tool="list_slots")],
    )
    with caplog.at_level(logging.ERROR, logger="tool_catalog"):
        catalog = load_catalog(
            path,
            served_names={"document": SERVED["document"], "mcp": frozenset({"list_slots"})},
            ceiling=CEILING,
            server_scoped_sources=frozenset({"mcp"}),
            approval_capable_sources=frozenset({"mcp"}),
        )
    assert catalog.entries == ()
    assert "kind" in caplog.text


def test_a_server_scoped_entry_declares_its_kind(tmp_path):
    path = _write(
        tmp_path,
        [_entry(name="list_slots", source="mcp", server="scheduler", tool="list_slots", kind="fact")],
    )
    catalog = load_catalog(
        path,
        served_names={"document": SERVED["document"], "mcp": frozenset({"list_slots"})},
        ceiling=CEILING,
        server_scoped_sources=frozenset({"mcp"}),
        approval_capable_sources=frozenset({"mcp"}),
    )
    assert catalog.entries[0].kind == "fact"


def test_a_static_entry_declares_no_kind_of_its_own(tmp_path):
    """A static tool's kind is intrinsic to its source — the definition
    constant declares it. The catalog does not restate it: a second
    declaration is a copy that can drift."""
    path = _write(tmp_path, [_entry(name="search_knowledge")])
    catalog = load_catalog(
        path,
        served_names={"document": SERVED["document"]},
        ceiling=CEILING,
        server_scoped_sources=frozenset(),
        approval_capable_sources=frozenset(),
    )
    assert catalog.entries[0].kind is None


def test_a_static_entry_that_declares_a_kind_is_refused(tmp_path, caplog):
    """The mirror of the discovered-tool rule: a STATIC tool's kind is its
    definition's declaration — the catalog does not restate it (a second
    declaration is a copy that can drift, and an unhonoured declaration
    would be a lie the deployment believes)."""
    path = _write(tmp_path, [_entry(name="search_knowledge", kind="fact")])
    with caplog.at_level(logging.ERROR, logger="tool_catalog"):
        catalog = load_catalog(
            path,
            served_names={"document": SERVED["document"]},
            ceiling=CEILING,
            server_scoped_sources=frozenset(),
            approval_capable_sources=frozenset(),
        )
    assert catalog.entries == ()
    assert "kind" in caplog.text


# ---------------------------------------------------------------------
# The refusals key on the entry's OWN SHAPE (#2290)
# ---------------------------------------------------------------------


def test_an_entry_that_names_a_tool_without_its_server_is_refused(tmp_path, caplog):
    """#2290: an entry that declares the tool but not the server is
    malformed — keyed on ``entry.server`` alone it escaped the kind
    refusals: with a kind it was told it was a static tool (it is not),
    and without one it fell through and silently disappeared at the
    binding pass (which needs BOTH halves). The refusal names the shape
    it lacks."""
    path = _write(
        tmp_path,
        [_entry(name="list_slots", source="mcp", tool="list_slots", kind="fact")],
    )
    with caplog.at_level(logging.ERROR, logger="tool_catalog"):
        catalog = load_catalog(
            path,
            served_names={"document": SERVED["document"], "mcp": frozenset({"list_slots"})},
            ceiling=CEILING,
            server_scoped_sources=frozenset({"mcp"}),
            approval_capable_sources=frozenset({"mcp"}),
        )
    assert catalog.entries == ()
    assert "server" in caplog.text and "tool" in caplog.text


def test_an_entry_that_names_a_server_without_its_tool_is_refused(tmp_path, caplog):
    """The mirrored half: the entry names the server but not the tool —
    the same malformed pair, refused the same way."""
    path = _write(
        tmp_path,
        [_entry(name="list_slots", source="mcp", server="scheduler")],
    )
    with caplog.at_level(logging.ERROR, logger="tool_catalog"):
        catalog = load_catalog(
            path,
            served_names={"document": SERVED["document"], "mcp": frozenset({"list_slots"})},
            ceiling=CEILING,
            server_scoped_sources=frozenset({"mcp"}),
            approval_capable_sources=frozenset({"mcp"}),
        )
    assert catalog.entries == ()
    assert "server" in caplog.text and "tool" in caplog.text
