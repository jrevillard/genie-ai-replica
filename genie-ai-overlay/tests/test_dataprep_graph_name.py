# Copyright (c) 2024-2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Story 2.9.6 (G5, pulled forward 2026-08-16): graph_name wiring.

Pins the three load-bearing links that make per-repo graphs real:
  1. the ingest payload accepts ``graphName`` and threads it into the loader
     request (falling back to ARANGO_GRAPH_NAME when absent);
  2. the retract payload accepts ``graphName`` and the fallback default is
     UNIFIED to ``GRAPH`` (was the divergent ``genie_graph`` — retracting from
     a graph nothing was ever ingested into = silent no-op);
  3. the loader lazily creates the 4 per-repo collections on first ingest.

Conventions follow test_dataprep_tracing.py (patch.object on the module's
``loader``; conftest pre-stubs the build-time comps/loader modules).
"""

import asyncio
import base64
import sys
import types
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

# fcntl is Unix-only; stub it so the microservice imports on Windows dev boxes
# (in the container the real module is used; the flock path is not under test).
if "fcntl" not in sys.modules:
    try:
        import fcntl  # noqa: F401
    except ModuleNotFoundError:
        _fcntl = types.ModuleType("fcntl")
        _fcntl.flock = lambda *a, **kw: None
        _fcntl.LOCK_EX = 2
        _fcntl.LOCK_NB = 4
        _fcntl.LOCK_UN = 8
        sys.modules["fcntl"] = _fcntl

import dataprep.genieai_dataprep_arangodb as dp_arango  # noqa: E402
import dataprep.genieai_dataprep_microservice as micro  # noqa: E402
from dataprep.genieai_dataprep_arangodb import GenieArangoDataprep  # noqa: E402


def _b64(text: str) -> str:
    return base64.b64encode(text.encode()).decode()


@pytest.fixture()
def isolated_env(tmp_path, monkeypatch):
    """Point the microservice's filesystem globals at a temp dir."""
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir()
    monkeypatch.setattr(micro, "upload_folder", str(upload_dir))
    monkeypatch.setattr(micro, "LOCK_FILE_PATH", str(tmp_path / "test.lock"))
    monkeypatch.delenv("ARANGO_GRAPH_NAME", raising=False)
    micro.active_ingestion_tasks.clear()
    # The embed-window gate (#2844) runs at kick entry against the active
    # embedding backend's discovery route; these tests exercise graph-name
    # threading, not window discovery — satisfy the gate with a
    # known-authoritative window. (The conftest aliases the dev-tree module
    # under the deployed integrations.* identity the gate resolves through,
    # so patching dataprep.* reaches the gate.)
    monkeypatch.setattr(dp_arango, "resolve_embed_window", lambda: 512)


def _ingest_call(file_id="f-okf", graph=None, file_name="concept.md"):
    payload = micro.DocRepoIngestPayload(
        fileId=file_id,
        fileName=file_name,
        fileBase64=_b64("# concept"),
        fileType="md",
    )
    if graph is not None:
        payload = micro.DocRepoIngestPayload(
            fileId=file_id, fileName=file_name, fileBase64=_b64("# concept"), fileType="md", graphName=graph
        )
    return payload


class TestIngestGraphName:
    async def test_payload_accepts_graphname_default_none(self):
        payload = micro.DocRepoIngestPayload(fileId="f1", fileName="a.md", fileBase64=_b64("# x"), fileType="md")
        assert payload.graphName is None  # absent → legacy default-graph behavior

    async def test_graphname_threaded_into_loader_request(self, isolated_env):
        captured = {}

        def _capture_request(**kwargs):
            captured.update(kwargs)
            return SimpleNamespace(**kwargs)

        with (
            patch.object(micro, "loader") as mock_loader,
            patch.object(micro, "ArangoDBDataprepRequestFromDocRepo", side_effect=_capture_request),
        ):
            mock_loader.ingest_file_with_guardrail = AsyncMock(return_value={"status": 200, "success": True})
            await micro.ingest_file_from_repo(_ingest_call(graph="OKF_99999999-9999-4999-8999-999999999999"))
        assert captured["graph_name"] == "OKF_99999999-9999-4999-8999-999999999999"
        # the background task got the SAME graph (drain writes the per-repo graph)
        task = micro.active_ingestion_tasks.get("f-okf")
        assert task is not None
        await asyncio.wait_for(task, timeout=5)
        req_arg = mock_loader.ingest_file_with_guardrail.await_args.args[0]
        assert getattr(req_arg, "graph_name", None) == "OKF_99999999-9999-4999-8999-999999999999"

    async def test_absent_graphname_falls_back_to_env_default(self, isolated_env, monkeypatch):
        captured = {}

        def _capture_request(**kwargs):
            captured.update(kwargs)
            return MagicMock()

        monkeypatch.setenv("ARANGO_GRAPH_NAME", "GRAPH")
        with (
            patch.object(micro, "loader") as mock_loader,
            patch.object(micro, "ArangoDBDataprepRequestFromDocRepo", side_effect=_capture_request),
        ):
            mock_loader.ingest_file_with_guardrail = AsyncMock(return_value={"status": 200, "success": True})
            await micro.ingest_file_from_repo(_ingest_call(file_id="f-legacy"))
        assert captured["graph_name"] == "GRAPH"

    async def test_bundleversion_threads_into_the_loader_request(self, isolated_env):
        """Story 2.9.7 (ADR-031): the minted repo version rides the payload →
        request → chunk docs (version-pinned citation)."""
        captured = {}

        def _capture_request(**kwargs):
            captured.update(kwargs)
            return SimpleNamespace(**kwargs)

        with (
            patch.object(micro, "loader") as mock_loader,
            patch.object(micro, "ArangoDBDataprepRequestFromDocRepo", side_effect=_capture_request),
        ):
            mock_loader.ingest_file_with_guardrail = AsyncMock(return_value={"status": 200, "success": True})
            payload = micro.DocRepoIngestPayload(
                fileId="f-v3",
                fileName="concept.md",
                fileBase64=_b64("# concept"),
                fileType="md",
                graphName="OKF_99999999-9999-4999-8999-999999999999",
                bundleVersion=3,
            )
            await micro.ingest_file_from_repo(payload)
        assert captured["bundle_version"] == 3
        assert captured["graph_name"] == "OKF_99999999-9999-4999-8999-999999999999"

    async def test_conceptid_threads_into_the_loader_request(self, isolated_env):
        """Story 4.8-amend: content-only chunking — the concept id rides the
        payload → request → chunk docs (citation) + the completion callback."""
        captured = {}

        def _capture_request(**kwargs):
            captured.update(kwargs)
            return SimpleNamespace(**kwargs)

        with (
            patch.object(micro, "loader") as mock_loader,
            patch.object(micro, "ArangoDBDataprepRequestFromDocRepo", side_effect=_capture_request),
        ):
            mock_loader.ingest_file_with_guardrail = AsyncMock(return_value={"status": 200, "success": True})
            payload = micro.DocRepoIngestPayload(
                fileId="index",
                fileName="index.md",
                fileBase64=_b64("# KB"),
                fileType="text/markdown",
                graphName="OKF_99999999-9999-4999-8999-999999999999",
                conceptId="index",
            )
            await micro.ingest_file_from_repo(payload)
        assert captured["concept_id"] == "index"
        assert captured["graph_name"] == "OKF_99999999-9999-4999-8999-999999999999"

    async def test_bundleversion_defaults_none_legacy(self, isolated_env):
        captured = {}

        def _capture_request(**kwargs):
            captured.update(kwargs)
            return SimpleNamespace(**kwargs)

        with (
            patch.object(micro, "loader") as mock_loader,
            patch.object(micro, "ArangoDBDataprepRequestFromDocRepo", side_effect=_capture_request),
        ):
            mock_loader.ingest_file_with_guardrail = AsyncMock(return_value={"status": 200, "success": True})
            await micro.ingest_file_from_repo(_ingest_call(file_id="f-legacy"))
        assert captured["bundle_version"] is None


class TestRetractGraphName:
    async def test_graphname_from_payload_targets_the_files_graph(self, isolated_env):
        with patch.object(micro, "loader") as mock_loader:
            mock_loader.retract_file = AsyncMock(return_value={"status": 200})
            response = await micro.retract_file(
                micro.DocRepoRetractPayload(fileId="f-okf", graphName="OKF_99999999-9999-4999-8999-999999999999")
            )
        assert response["success"] is True
        mock_loader.retract_file.assert_awaited_once_with(
            file_id="f-okf", graph_name="OKF_99999999-9999-4999-8999-999999999999"
        )

    async def test_unified_fallback_default_is_graph_not_genie_graph(self, isolated_env):
        """G5 divergence fix: retract's fallback used 'genie_graph' while ingest
        used 'GRAPH' — retracts silently hit a graph nothing lived in."""
        with patch.object(micro, "loader") as mock_loader:
            mock_loader.retract_file = AsyncMock(return_value={"status": 200})
            await micro.retract_file(micro.DocRepoRetractPayload(fileId="f-legacy"))
        mock_loader.retract_file.assert_awaited_once_with(file_id="f-legacy", graph_name="GRAPH")

    async def test_env_override_respected_when_payload_silent(self, isolated_env, monkeypatch):
        monkeypatch.setenv("ARANGO_GRAPH_NAME", "CUSTOM_GRAPH")
        with patch.object(micro, "loader") as mock_loader:
            mock_loader.retract_file = AsyncMock(return_value={"status": 200})
            await micro.retract_file(micro.DocRepoRetractPayload(fileId="f-x"))
        mock_loader.retract_file.assert_awaited_once_with(file_id="f-x", graph_name="CUSTOM_GRAPH")


class TestEnsureGraphCollections:
    """P0 (David, 2026-09-09, verbatim: "why the fuck are u creating
    collections... the underlying collections can be created automatically
    during the graph creation process"): the manual create_collection loop is
    GONE — the named-graph registration auto-creates its members. The ensure
    path now only (re)registers the graph definition, with a self-heal that
    re-registers when a member collection is missing (crash debris)."""

    def _bare(self, has_graph, member_exists):
        instance = GenieArangoDataprep.__new__(GenieArangoDataprep)
        db = MagicMock()
        db.has_graph.return_value = has_graph
        db.has_collection.side_effect = lambda name: member_exists
        db.views.return_value = []  # no views yet (fresh graph)
        instance.db = db
        return instance, db

    def test_registration_creates_members_via_the_graph_api(self):
        instance, db = self._bare(has_graph=False, member_exists=False)
        instance._ensure_graph_collections("OKF_repo1")
        db.create_collection.assert_not_called()  # David: never manual pre-creation
        db.create_graph.assert_called_once()
        edge_defs = db.create_graph.call_args.kwargs["edge_definitions"]
        assert {d["edge_collection"] for d in edge_defs} == {
            "OKF_repo1_HAS_SOURCE",
            "OKF_repo1_LINKS_TO",
        }

    def test_healthy_graph_is_a_noop(self):
        # No GRAPH mutation on a healthy graph. (The BM25 view ensure that
        # also runs here is tested separately — it is not a graph mutation.)
        instance, db = self._bare(has_graph=True, member_exists=True)
        instance._ensure_graph_collections("OKF_repo1")
        db.create_graph.assert_not_called()
        db.delete_graph.assert_not_called()

    def test_fresh_graph_registration_creates_the_bm25_view(self):
        # dataprep — the schema owner — creates the view with the graph.
        instance, db = self._bare(has_graph=False, member_exists=False)
        instance._ensure_graph_collections("OKF_repo1")
        db.create_arangosearch_view.assert_called_once()
        view_name, properties = db.create_arangosearch_view.call_args.args
        assert view_name == "OKF_repo1_BM25_VIEW"
        link = properties["links"]["OKF_repo1_SOURCE"]
        assert link["fields"] == {"text": {}, "chunk_labels": {}}
        assert link["analyzers"] == ["text_en"]

    def test_view_analyzer_follows_the_shared_env_knob(self):
        # The knob the retriever's BM25 queries once shared (see the parity test).
        instance, db = self._bare(has_graph=True, member_exists=True)
        with patch("dataprep.genieai_dataprep_arangodb.HYBRID_BM25_ANALYZER", "fr_analyzer"):
            instance._ensure_graph_collections("OKF_repo1")
        _, properties = db.create_arangosearch_view.call_args.args
        assert properties["links"]["OKF_repo1_SOURCE"]["analyzers"] == ["fr_analyzer"]

    def test_healthy_graph_still_ensures_the_view(self):
        # Transition: graphs that pre-date view-at-ingest have no view yet — the next
        # ingest of ANY graph (healthy included) must create it, or every
        # pre-existing repo stays dense-only forever.
        instance, db = self._bare(has_graph=True, member_exists=True)
        instance._ensure_graph_collections("OKF_repo1")
        db.create_graph.assert_not_called()
        db.create_arangosearch_view.assert_called_once()

    def test_pre_existing_view_is_not_recreated(self):
        # The view may already exist (the retriever/agent lazy-created it
        # before this slice). Creating over an existing name fails — the
        # ensure must skip it (single creator, idempotent per ingest).
        instance, db = self._bare(has_graph=True, member_exists=True)
        db.views.return_value = [{"name": "OKF_repo1_BM25_VIEW"}]
        instance._ensure_graph_collections("OKF_repo1")
        db.create_arangosearch_view.assert_not_called()

    def test_view_create_failure_never_breaks_ingestion(self):
        # Ingestion's schema-ensure contract is best-effort: a failed view
        # create leaves the BM25 channel dense-only (retriever-side,
        # observably) until the next ingest retries — never fails the ingest.
        instance, db = self._bare(has_graph=True, member_exists=True)
        db.create_arangosearch_view.side_effect = Exception("409 conflict")
        instance._ensure_graph_collections("OKF_repo1")  # must not raise

    def test_missing_member_reregisters_the_definition(self):
        # Crash debris: graph exists, a member collection is missing. The
        # DEFINITION is dropped (collections untouched) and re-registered —
        # auto-creation fills exactly the gaps. Still no manual create_collection.
        instance, db = self._bare(has_graph=True, member_exists=False)
        instance._ensure_graph_collections("OKF_repo1")
        db.delete_graph.assert_called_once()
        db.create_graph.assert_called_once()
        db.create_collection.assert_not_called()

    def test_has_collection_failure_never_raises(self):
        instance = GenieArangoDataprep.__new__(GenieArangoDataprep)
        db = MagicMock()
        db.has_collection.side_effect = Exception("arango hiccup")
        instance.db = db
        instance._ensure_graph_collections("OKF_repo1")  # must not raise

    def test_registers_the_named_graph_for_a_new_repo(self):
        """Story 4.8-amend: the retriever's `has_graph` guard requires a named
        graph; register ENTITY -(_HAS_SOURCE)-> SOURCE + ENTITY -(_LINKS_TO)-> ENTITY.
        NOTE (live-caught 2026-08-31): python-arango's create_graph entries use
        "edge_collection"/"from_vertex_collections"/"to_vertex_collections" —
        the arangojs-style "collection"/"from"/"to" keys raised KeyError
        'edge_collection' inside python-arango and the graph was NEVER
        registered. The contract below pins the python-arango shape."""
        instance, db = self._bare(has_graph=False, member_exists=False)
        instance._ensure_graph_collections("OKF_repo1")
        db.create_graph.assert_called_once()
        name = db.create_graph.call_args.args[0]
        kwargs = db.create_graph.call_args.kwargs
        assert name == "OKF_repo1"
        edge_defs = kwargs["edge_definitions"]
        has_source = next(d for d in edge_defs if d["edge_collection"] == "OKF_repo1_HAS_SOURCE")
        assert has_source["from_vertex_collections"] == ["OKF_repo1_ENTITY"] and has_source[
            "to_vertex_collections"
        ] == ["OKF_repo1_SOURCE"]
        links = next(d for d in edge_defs if d["edge_collection"] == "OKF_repo1_LINKS_TO")
        assert links["from_vertex_collections"] == ["OKF_repo1_ENTITY"] and links["to_vertex_collections"] == [
            "OKF_repo1_ENTITY"
        ]


class TestBm25AnalyzerPin:
    """The view's analyzer contract lives as ONE env name + default pair,
    pinned to dataprep's own os.getenv read. While the retriever service
    lived, dataprep linked the view with it and the retriever's BM25
    queries tokenized with it, and a drift in either module (name or
    default) made every view answer zero rows to every BM25 query — pinned
    here because the constants are plain os.getenv reads and no import can
    see them together. The retriever leg left with the retired service
    (#3143); dataprep is the contract's one remaining reader, and this pin
    keeps its name and default moving together."""

    def test_dataprep_reads_the_analyzer_env_pair(self):
        import ast
        import pathlib

        expected_default = "text_en"
        expected_env = "RETRIEVER_HYBRID_BM25_ANALYZER"
        base = pathlib.Path(__file__).resolve().parent.parent
        for rel in ("dataprep/genieai_dataprep_arangodb.py",):
            tree = ast.parse((base / rel).read_text(encoding="utf-8"))
            hits = [
                node
                for node in ast.walk(tree)
                if isinstance(node, ast.Call)
                and (
                    (isinstance(node.func, ast.Name) and node.func.id == "getenv")
                    or (isinstance(node.func, ast.Attribute) and node.func.attr == "getenv")
                )
                and node.args
                and isinstance(node.args[0], ast.Constant)
                and node.args[0].value == expected_env
            ]
            assert hits, f"{rel} no longer reads {expected_env} at all"
            for node in hits:
                default = node.args[1].value if len(node.args) > 1 and isinstance(node.args[1], ast.Constant) else None
                assert default == expected_default, (
                    f"{rel} reads {expected_env} with default {default!r} — the view must be "
                    f"linked with the analyzer the BM25 queries tokenize with; a drifted pair "
                    f"silently answers zero rows to every BM25 query"
                )
