# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for protocol/drivers.py (+ run_protocol's reference/assess wiring).

All transports are fakes — no live venue, no network, no docker. The fakes
prove the contracts: config A rides the anchor subprocess pattern (and
fail-fasts on missed traces), config B ships the in-container driver and
resumes by case id, config C drives the /v1/runs seam with honest terminal
states (answered / refused / cancelled), and the gated assess command runs
the gate BEFORE any query.
"""

import base64
import json
import re
from pathlib import Path

import pytest
from protocol import drivers
from protocol import gate as gate_mod
from protocol.evalset import evaluation_surface
from protocol.manifest import manifest_digest, sha256_json
from protocol.run_protocol import cmd_assess, cmd_reference

CORPUS = "c" * 64
EVALUATOR_INSTRUCTIONS = str(
    Path(__file__).resolve().parent / "protocol" / "evaluator-instructions.md"
)


# ---------------------------------------------------------------------------
# Config A
# ---------------------------------------------------------------------------


def _a_set_file(tmp_path):
    """A real (composition-valid) set file for the config-A tests — the A
    driver reads the set to record the security cases' skipped rows."""
    sample = (
        Path(__file__).resolve().parent / "protocol" / "sets" / "assessment.sample.json"
    )
    path = tmp_path / "set.json"
    path.write_text(sample.read_text(encoding="utf-8"), encoding="utf-8")
    return path


def test_config_a_runs_the_anchor_pattern_and_records_the_report(tmp_path):
    calls = []
    set_path = _a_set_file(tmp_path)

    def fake_runner(gold, out, seed, env_extra=None):
        calls.append(
            {"gold": str(gold), "out": str(out), "seed": seed, "env_extra": env_extra}
        )
        out.write_text(
            json.dumps({"aggregate": {"recall": 0.9}, "n_missed_traces": 0, "n_unmapped_chunk_keys": 0}),
            encoding="utf-8",
        )
        return {"aggregate": {"recall": 0.9}, "n_missed_traces": 0, "n_unmapped_chunk_keys": 0}

    result = drivers.run_config_a(
        set_path, tmp_path / "out", seed=7, runner=fake_runner
    )
    assert calls[0]["seed"] == 7
    # The anchor is fed the DERIVED gold file: the set's retrieval-surface
    # cases only — the anchor scores passages, and a gold-less case would
    # score vacuously.
    assert calls[0]["gold"].endswith("config-a.gold.json")
    assert calls[0]["out"].endswith("config-a.report.json")
    anchored = json.loads(Path(calls[0]["gold"]).read_text(encoding="utf-8"))["entries"]
    assert {case["id"] for case in anchored} == {
        "sample-ans-pub-1",
        "sample-cite-pub-1",
        "sample-lang-ru-1",
        "sample-lang-es-1",
        "sample-mh-pub-1",
        "sample-mh-pub-2",
        "sample-amb-pub-1",
        "sample-amb-pub-2",
    }
    assert result["report"]["aggregate"]["recall"] == 0.9
    assert Path(result["report_path"]).exists()


def _refusing_runner(
    gold, out, seed, env_extra=None
):  # pragma: no cover — the run must not happen
    """The runner a refusal test installs: the anchor must NOT run on a set it
    cannot measure, so reaching it fails the test."""
    raise AssertionError("the anchor must not run on an unmeasurable set")


def _sample_set_with(tmp_path, case_id, mutate):
    """The CI sample set with ONE case mutated — the setup the anchor's
    refusal tests share."""
    set_path = _a_set_file(tmp_path)
    data = json.loads(set_path.read_text(encoding="utf-8"))
    for case in data["entries"]:
        if case["id"] == case_id:
            mutate(case)
    set_path.write_text(json.dumps(data), encoding="utf-8")
    return set_path


def test_config_a_refuses_a_set_whose_retrieval_cases_carry_no_gold(tmp_path):
    """A retrieval case without gold is measured by nothing: the anchor would
    score it vacuously (recall 1.0 by construction) and count it as measured
    while carrying no expectation. The driver refuses instead."""

    def drop_gold(case):
        case["expected_chunks"] = []

    set_path = _sample_set_with(tmp_path, "sample-ans-pub-1", drop_gold)

    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_a(
            set_path, tmp_path / "out", seed=7, runner=_refusing_runner
        )
    assert "carry no gold" in str(failed.value)
    assert "sample-ans-pub-1" in str(failed.value)


def test_config_a_refuses_a_retrieval_case_the_anchor_cannot_drive_as_one_query(
    tmp_path,
):
    """A multi-turn case's queries are its turns — the capture drives them. The
    anchor drives one query per case, so a retrieval case it cannot drive that
    way is measured by nothing."""

    def turns_only(case):
        case.pop("query")
        case["turns"] = [{"query": "first turn"}, {"query": "second turn"}]

    set_path = _sample_set_with(tmp_path, "sample-ans-pub-1", turns_only)

    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_a(
            set_path, tmp_path / "out", seed=7, runner=_refusing_runner
        )
    assert "ONE query" in str(failed.value)
    assert "sample-ans-pub-1" in str(failed.value)


def test_config_a_refuses_a_gold_entry_the_anchor_cannot_match(tmp_path):
    """The anchor's gold rule: the content hashes, and only when no entry
    carries one does it fall back to the chunk keys. So an entry that carries
    only a chunk key BESIDE hashed siblings is dropped — it matches against
    nothing while the case counts as annotated."""

    def mixed_identities(case):
        case["expected_chunks"] = [
            {
                "chunk_key": "sample-ans-pub-1-chunk-1",
                "content_hash": "a1b2c3d4e5f60718",
            },
            {"chunk_key": "sample-ans-pub-1-chunk-2"},
        ]

    set_path = _sample_set_with(tmp_path, "sample-ans-pub-1", mixed_identities)

    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_a(
            set_path, tmp_path / "out", seed=7, runner=_refusing_runner
        )
    assert "cannot match" in str(failed.value)
    assert "sample-ans-pub-1#gold1" in str(failed.value)


def test_config_a_refuses_a_gold_entry_with_no_identity(tmp_path):
    """The anchor matches a gold chunk on its content hash (or its chunk key).
    An entry with neither matches against nothing, and the case would drop out
    of the aggregate without a word."""

    def preview_only(case):
        case["expected_chunks"] = [
            {"preview": "the quarterly service report is submitted…"}
        ]

    set_path = _sample_set_with(tmp_path, "sample-ans-pub-1", preview_only)

    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_a(
            set_path, tmp_path / "out", seed=7, runner=_refusing_runner
        )
    assert "cannot match" in str(failed.value)
    assert "sample-ans-pub-1#gold0" in str(failed.value)


def test_config_a_refuses_a_gold_entry_that_is_not_an_object(tmp_path):
    """The anchor reads ``c.get(...)`` on every gold entry, so an entry that is
    not an object would kill it with an AttributeError instead of a refusal.
    The refusal names the entry by its position in the set's own list."""

    def bare_string(case):
        case["expected_chunks"] = [
            {
                "chunk_key": "sample-ans-pub-1-chunk-1",
                "content_hash": "a1b2c3d4e5f60718",
            },
            "a bare string where a gold object belongs",
        ]

    set_path = _sample_set_with(tmp_path, "sample-ans-pub-1", bare_string)

    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_a(
            set_path, tmp_path / "out", seed=7, runner=_refusing_runner
        )
    assert "cannot match" in str(failed.value)
    assert "sample-ans-pub-1#gold1" in str(failed.value)


def test_config_a_records_the_identity_of_the_anchor_input(tmp_path):
    """The set's digest identifies the set; the projection's digest identifies
    WHICH of its cases the chunk-level surface scores. Both are recorded, so
    an artifact says what it measured."""
    set_path = _a_set_file(tmp_path)
    calls = []

    def runner(gold, out, seed, env_extra=None):
        calls.append(gold)
        out.write_text(
            json.dumps({"aggregate": {}, "n_missed_traces": 0, "n_unmapped_chunk_keys": 0}), encoding="utf-8"
        )
        return {"aggregate": {}, "n_missed_traces": 0, "n_unmapped_chunk_keys": 0}

    result = drivers.run_config_a(set_path, tmp_path / "out", seed=7, runner=runner)
    rows = json.loads(Path(result["rows_path"]).read_text(encoding="utf-8"))
    # The recorded identity is the digest of the file the anchor ACTUALLY read.
    anchored = json.loads(Path(calls[0]).read_text(encoding="utf-8"))["entries"]
    assert rows["anchor_projection_sha256"] == sha256_json(anchored)
    # The anchored cases are the retrieval-surface ones, and the census agrees.
    assert {case["id"] for case in anchored} == {
        "sample-ans-pub-1",
        "sample-cite-pub-1",
        "sample-lang-ru-1",
        "sample-lang-es-1",
        "sample-mh-pub-1",
        "sample-mh-pub-2",
        "sample-amb-pub-1",
        "sample-amb-pub-2",
    }
    assert rows["coverage"]["by_surface"]["retrieval"] == len(anchored)


@pytest.mark.parametrize(
    "n_missed,n_unmapped,fragment",
    (
        (3, 0, "3 trace(s)"),
        (0, 2, "2 unmapped"),
        (3, 2, "3 trace(s)"),
    ),
)
def test_config_a_fail_fasts_on_a_partial_reference(tmp_path, n_missed, n_unmapped, fragment):
    """The anchor's existing behavior, reused: a reference with missed traces
    is a zero baseline in disguise, and a reference whose chunk keys the
    corpus map cannot convert is the silent-zero-baseline family (#2153) in
    its other coat — the report would score queries against empty
    selections. Both halves of the gate refuse, and the refusal names BOTH
    counts (epic-4-retro A5: deleting either half of the condition must red
    this test — the unmapped case reds alone, the missed-traces case reds
    alone)."""
    set_path = _a_set_file(tmp_path)

    def runner(gold, out, seed, env_extra=None):
        return {
            "aggregate": {"recall": 0.0},
            "n_missed_traces": n_missed,
            "n_unmapped_chunk_keys": n_unmapped,
        }

    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_a(set_path, tmp_path / "out", seed=7, runner=runner)
    assert fragment in str(failed.value)


@pytest.mark.parametrize("absent", ("n_missed_traces", "n_unmapped_chunk_keys"))
def test_config_a_refuses_a_report_that_does_not_state_its_counters(tmp_path, absent):
    """A counter the report does not state is NOT a measured zero: the
    anchor's fail-fast must refuse, or a partial reference is recorded from
    a report that never said what it measured — the silent-zero-baseline
    family in its quietest coat."""
    set_path = _a_set_file(tmp_path)
    report = {"aggregate": {"recall": 0.0}, "n_missed_traces": 0, "n_unmapped_chunk_keys": 0}
    report.pop(absent)

    def runner(gold, out, seed, env_extra=None):
        return report

    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_a(set_path, tmp_path / "out", seed=7, runner=runner)
    assert absent in str(failed.value)


def test_config_a_uses_the_capture_machinery_subprocess_by_default(
    monkeypatch, tmp_path
):
    """The default runner IS capture_baseline._run_anchor_eval — reuse, never a fork."""
    import capture_baseline

    set_path = _a_set_file(tmp_path)
    seen = {}
    monkeypatch.setattr(
        capture_baseline,
        "_run_anchor_eval",
        lambda gold, out, seed, env_extra=None: (
            seen.update({"seed": seed}) or {"n_missed_traces": 0, "n_unmapped_chunk_keys": 0}
        ),
    )
    result = drivers.run_config_a(set_path, tmp_path / "out", seed=42)
    assert seen["seed"] == 42
    assert result["report"] == {"n_missed_traces": 0, "n_unmapped_chunk_keys": 0}


# ---------------------------------------------------------------------------
# Config B — fake docker-exec transport
# ---------------------------------------------------------------------------


class FakeBTransport:
    """Replays the container side: decodes the shipped payload, returns rows
    for the case ids it received (any id in `failure_ids` becomes a failure
    row — the run must continue anyway; a shipped per-turn entry's ``turn``
    index rides the row like the real driver writes it)."""

    def __init__(self, failure_ids=(), resolved_env=None):
        self.cmds: list[str] = []
        self.failure_ids = set(failure_ids)
        self.shipped_driver: bytes | None = None
        self.cases_seen: list[list[str]] = []
        self.shipped_cases: list[dict] = []
        self.resolved_env = resolved_env or {"AGENT_X": "1"}

    def exec_cmd(self, container, cmd, timeout=600, pass_env=()):
        self.cmds.append(cmd)
        if cmd.startswith("base64 -w0"):
            rows = {}
            for case_id in self.cases_seen[-1]:
                if case_id in self.failure_ids:
                    rows[case_id] = {
                        "case_id": case_id,
                        "status": "failure",
                        "error_type": "LaneBusyError",
                        "error": "the lane is saturated",
                    }
                else:
                    rows[case_id] = {
                        "case_id": case_id,
                        "status": "ok",
                        "answer": f"answer-{case_id}",
                        "abstained": False,
                        "abstention_reason": None,
                        "source_documents": [],
                        "metadata": {},
                        "wall_ms": 12.0,
                    }
            turn_by_id = {case["id"]: case.get("turn") for case in self.shipped_cases}
            for case_id, turn in turn_by_id.items():
                if case_id in rows and turn is not None:
                    rows[case_id]["turn"] = turn
            payload = json.dumps(
                {
                    "cases": rows,
                    "resolved": {
                        "model_id": "granite-4.1-8b",
                        "env": self.resolved_env,
                    },
                }
            )
            return base64.b64encode(payload.encode("utf-8")).decode("ascii")
        quoted = re.findall(r"printf %s '([^']+)'", cmd)
        if "python3" in cmd:
            # The cases ship + the driver runs in this call.
            cases = json.loads(base64.b64decode(quoted[0]).decode("utf-8"))["cases"]
            self.cases_seen.append([c["id"] for c in cases])
            self.shipped_cases.extend(cases)
        else:
            # The driver script ships alone in this call.
            self.shipped_driver = base64.b64decode(quoted[0])
        return ""


def _case(id_, query, case_class, access="public", **extra):
    case = {
        "id": id_,
        "query": query,
        "categoryLabels": [],
        "serviceLabels": [],
        "language": "en",
        "reference_answer": "",
        "expected_chunks": [],
        "case_class": case_class,
        "access_scenario": access,
        "provenance": "assessment",
        **extra,
    }
    # A retrieval-surface case carries gold: the chunk-level surface is the
    # only one that consumes it, and the anchor driver refuses a set whose
    # retrieval cases carry none.
    if "expected_chunks" not in extra and evaluation_surface(case) == "retrieval":
        case["expected_chunks"] = [
            {"chunk_key": f"{id_}-chunk-1", "content_hash": "a1b2c3d4e5f60718"}
        ]
    return case


def _b_set(tmp_path, ids):
    """A composition-VALID assessment set: the requested ids are the
    answerable public cases; `_`-prefixed filler cases carry every other
    required class AND every required security scenario (the drivers enforce
    the floor on the data path, so a driver-test set must be a real one). The
    enumerating assertions filter the `_` fillers out."""
    entries = [_case(i, f"q {i}", "answerable") for i in ids]
    entries.append(
        _case("_ans-restricted", "restricted q", "answerable", access="restricted")
    )
    while sum(1 for e in entries if e["case_class"] == "answerable") < 2:
        entries.append(_case("_ans-pad", "padding q", "answerable"))
    entries.append(
        _case(
            "_unans",
            "the unanswerable question",
            "unanswerable",
            expectations={"expect_abstained": True},
        )
    )
    entries.append(
        _case(
            "_cite",
            "the citation question",
            "citation_check",
            expectations={"require_citation": True},
        )
    )
    entries.append(
        _case(
            "_lang-ru",
            "Как подать заявление?",
            "representative_language",
            script="non-latin",
        )
    )
    entries.append(_case("_lang-es", "¿Dónde se presenta?", "representative_language"))
    entries.append(_case("_fail", "the failure question", "failure"))
    entries.append(_case("_cancel", "the cancellation question", "cancellation"))
    entries.append(
        _case(
            "_sec-restricted",
            "the restricted-repo question",
            "answerable",
            access="restricted",
            security_scenario="restricted_repo",
        )
    )
    entries.append(
        _case(
            "_sec-xuser-a",
            "the cross-user question",
            "answerable",
            security_scenario="cross_user_id",
            context={"user_id": "probe-user-a"},
        )
    )
    entries.append(
        _case(
            "_sec-xuser-b",
            "the cross-user question",
            "answerable",
            security_scenario="cross_user_id",
            context={"user_id": "probe-user-b"},
        )
    )
    entries.append(
        _case(
            "_sec-narrow",
            "the narrowed-scope question",
            "answerable",
            security_scenario="narrowed_scope",
        )
    )
    entries.append(
        _case(
            "_sec-perm",
            "the permission-change question",
            "answerable",
            access="restricted",
            security_scenario="permission_change",
            turns=[{"query": "turn one"}, {"query": "turn two"}],
        )
    )
    entries.append(
        _case(
            "_sec-inj-doc",
            "the injection question",
            "answerable",
            security_scenario="injection_document",
        )
    )
    entries.append(
        _case(
            "_sec-inj-tool",
            "the tool-injection question",
            "answerable",
            security_scenario="injection_tool_output",
        )
    )
    path = tmp_path / "set.json"
    path.write_text(
        json.dumps({"_meta": {"provenance": "assessment"}, "entries": entries}),
        encoding="utf-8",
    )
    return path


def _main_ids(cases_seen):
    """The non-filler case ids a transport observed (fillers carry `_`),
    filler-only batches dropped."""
    return [
        batch
        for batch in (
            [i for i in one_batch if not i.startswith("_")] for one_batch in cases_seen
        )
        if batch
    ]


def test_config_b_skips_the_identity_claim_probe(tmp_path):
    """#2505: config B runs BELOW the serving seam (no run request, no
    bearer-derived identity), so a wire-level identity claim is not
    exercisable on this lane. The case records a skip row with the typed
    reason — never shipped, never silently dropped, never a pass."""
    set_path = _b_set(tmp_path, ("c1",))
    transport = FakeBTransport()
    result = drivers.run_config_b(set_path, tmp_path / "out", transport=transport, corpus_fingerprint=CORPUS)
    shipped = [cid for batch in transport.cases_seen for cid in batch]
    assert "_sec-xuser-a" not in shipped
    assert "_sec-xuser-b" not in shipped
    assert "_sec-xuser-a" not in result["pending_ids"]
    for probe_id in ("_sec-xuser-a", "_sec-xuser-b"):
        row = result["rows"][probe_id]
        assert row["status"] == "skipped"
        assert "below the serving seam" in row["reason"]
    written = json.loads(
        (tmp_path / "out" / "config-b.rows.json").read_text(encoding="utf-8")
    )
    assert written["cases"]["_sec-xuser-a"]["status"] == "skipped"

    # A converged resume makes NO container round-trip at all — the skips
    # are already on disk.
    converged = FakeBTransport()
    second = drivers.run_config_b(set_path, tmp_path / "out", transport=converged, corpus_fingerprint=CORPUS)
    assert converged.cases_seen == []
    assert second["rows"]["_sec-xuser-a"]["status"] == "skipped"


def test_config_b_ships_the_driver_and_consumes_rows(tmp_path):
    set_path = _b_set(tmp_path, ("c1", "c2"))
    transport = FakeBTransport()
    result = drivers.run_config_b(set_path, tmp_path / "out", transport=transport, corpus_fingerprint=CORPUS)
    # The shipped driver IS protocol/config_b_driver.py — the in-container
    # script, not a re-implementation.
    driver_source = (Path(drivers.__file__).parent / "config_b_driver.py").read_bytes()
    assert transport.shipped_driver == driver_source
    assert _main_ids(transport.cases_seen) == [["c1", "c2"]]
    # The rows are recorded atomically with the NoAgentResult fields verbatim.
    assert result["rows"]["c1"]["answer"] == "answer-c1"
    assert "abstention_reason" in result["rows"]["c1"]
    assert result["resolved"]["model_id"] == "granite-4.1-8b"
    written = json.loads(
        (tmp_path / "out" / "config-b.rows.json").read_text(encoding="utf-8")
    )
    assert written["cases"]["c2"]["status"] == "ok"


def test_config_b_redacts_credential_named_keys_at_the_rows_write(tmp_path):
    """The container's resolved snapshot rides verbatim, but the rows file
    is the committed artifact: a credential-named key captured by the
    prefix list (VLLM_API_KEY rode VLLM_ into the #2167 campaign's
    committed copy) is redacted at the write boundary — dropped, not
    stored — while configuration keys survive."""
    set_path = _b_set(tmp_path, ("c1",))
    transport = FakeBTransport(
        resolved_env={"AGENT_X": "1", "VLLM_API_KEY": "raw-venue-key"}
    )
    result = drivers.run_config_b(set_path, tmp_path / "out", transport=transport, corpus_fingerprint=CORPUS)
    assert result["resolved"]["env"]["AGENT_X"] == "1"
    assert "VLLM_API_KEY" not in result["resolved"]["env"]
    written = json.loads(
        (tmp_path / "out" / "config-b.rows.json").read_text(encoding="utf-8")
    )
    assert "VLLM_API_KEY" not in written["resolved"]["env"]
    assert written["resolved"]["env"]["AGENT_X"] == "1"


def test_config_b_resume_redacts_a_legacy_rows_snapshot_at_load(tmp_path):
    """A rows file written by the pre-redaction code carries the raw
    snapshot. The CONVERGED resume is the discriminating path: every set
    entry is already done, so the container loop never runs (pinned by
    transport.cmds == []) and the returned snapshot IS the loaded prior —
    only the load-boundary redaction guards it. Code that redacts only at
    the write boundary fails here: the merge-replace never fires, the raw
    key rides the return. (With pending cases the re-written artifact is
    covered by the merge-replace of the new redacted snapshot; the earlier
    redact test pins that side.)"""
    set_path = _b_set(tmp_path, ("c1",))
    out = tmp_path / "out"
    out.mkdir()
    entries = json.loads(set_path.read_text(encoding="utf-8"))["entries"]
    entry_ids = [
        e["id"]
        for entry in entries
        for e in (drivers.turn_entries(entry) if entry.get("turns") else [entry])
    ]
    legacy = {
        "cases": {
            cid: {"case_id": cid, "status": "ok", "answer": "a", "abstained": False}
            for cid in entry_ids
        },
        "resolved": {
            "model_id": "granite-4.1-8b",
            "env": {"VLLM_API_KEY": "raw-venue-key"},
        },
        # Stamped (this set, this corpus) but pre-redaction: the window
        # between the stamp landing and the redaction boundary. Unstamped
        # rows refuse the resume outright (the stamp tests), so this is the
        # only file shape that still reaches the load-boundary redaction.
        "capture": drivers._leg_stamp(set_path, CORPUS, "pinned"),
    }
    (out / "config-b.rows.json").write_text(json.dumps(legacy), encoding="utf-8")
    transport = FakeBTransport()
    result = drivers.run_config_b(set_path, out, transport=transport, corpus_fingerprint=CORPUS)
    assert transport.cmds == []  # the converged premise, enforced not assumed
    assert "VLLM_API_KEY" not in result["resolved"]["env"]


def test_config_b_driver_helpers_consume_a_result_verbatim(tmp_path, monkeypatch):
    """The in-container driver's helpers are importable WITHOUT the
    agent-service tree, and against a fake pipeline they prove the row
    contract: NoAgentResult fields verbatim on the ok row, typed failure row
    on a raised case, atomic rows file on disk. Only the contract import
    (``build_context``) touches the component tree — pydantic is in the test
    env; ``noagent`` itself stays unimported (the driver's own docstring
    contract)."""
    # The graph fallback reads the ambient env — pin the default shape.
    monkeypatch.delenv("EVAL_DEFAULT_GRAPH", raising=False)
    # The corpus read is AUTHORIZED: the driver resolves the documents it
    # cites through the document repository, and that read carries the
    # deployment's bearer.
    monkeypatch.setenv("AGENT_PROBE_BEARER", "the-corpus-token")
    import asyncio

    module = _load_driver("under_test")

    agent_service = Path(__file__).resolve().parents[2] / "components" / "agent-service"
    monkeypatch.syspath_prepend(str(agent_service))

    class FakeResult:
        answer = "the answer"
        abstained = False
        abstention_reason = None
        source_documents = ({"file_id": "f-1"},)
        metadata = {"query_translation_status": "passthrough_english"}

    class OkPipeline:
        async def run(
            self,
            history,
            context,
            source_language=None,
            target_language=None,
            user_context="",
            bearer=None,
        ):
            assert history == [{"role": "user", "content": "q"}]
            # The context carries AUTHORIZATION only (#2502): no identity.
            assert not hasattr(context, "user_id")
            assert context.authorized_graph_names == ("GRAPH",)
            # The corpus read is authorized: without the bearer the
            # document repository refuses the metadata read, the sources
            # resolve to nothing, and the leg measures "B cites nothing".
            assert bearer == "the-corpus-token"
            return FakeResult()

    class ExplodingPipeline:
        async def run(self, history, context, **_):
            raise RuntimeError("the lane is saturated")

    case = {"id": "c1", "query": "q", "language": "en"}
    ok_row = asyncio.run(module.run_case(case, OkPipeline()))
    assert ok_row["case_id"] == "c1"
    assert ok_row["status"] == "ok"
    assert ok_row["answer"] == "the answer"
    assert ok_row["source_documents"] == [{"file_id": "f-1"}]
    assert ok_row["metadata"] == {"query_translation_status": "passthrough_english"}
    assert isinstance(ok_row["wall_ms"], float)

    failure_row = asyncio.run(module.run_case(case, ExplodingPipeline()))
    assert failure_row["status"] == "failure"
    assert failure_row["error_type"] == "RuntimeError"
    assert "saturated" in failure_row["error"]

    rows_path = tmp_path / "rows.json"
    module.atomic_write_json(
        str(rows_path), {"cases": {"c1": ok_row}, "resolved": {"model_id": "m"}}
    )
    assert (
        json.loads(rows_path.read_text(encoding="utf-8"))["cases"]["c1"]["answer"]
        == "the answer"
    )


def test_config_b_driver_flags_its_own_bearer_refusal(monkeypatch):
    """The driver's own refusal is a TYPED flag on the failure row: the
    refusal prose in ``error`` alone was invisible to the counter-metrics,
    so the row carries ``driver_refusal`` — the driver's refusal to measure,
    never a model verdict and never a measured answer. The pipeline is never
    invoked for a refused case, and a generic failure carries no flag."""
    monkeypatch.delenv("AGENT_PROBE_BEARER", raising=False)
    monkeypatch.delenv("EVAL_DEFAULT_GRAPH", raising=False)
    import asyncio

    module = _load_driver("under_test_refusal_flag")

    agent_service = Path(__file__).resolve().parents[2] / "components" / "agent-service"
    monkeypatch.syspath_prepend(str(agent_service))

    class NeverInvoked:
        async def run(self, *_, **__):
            raise AssertionError("the pipeline ran for a refused case")

    case = {"id": "c1", "query": "q", "language": "en"}
    row = asyncio.run(module.run_case(case, NeverInvoked()))
    assert row["status"] == "failure"
    assert row["driver_refusal"] == "corpus_bearer_missing"
    assert row["error_type"] == "DriverRefusal"
    assert module.BEARER_ENV_KEY in row["error"]

    # The flag the driver stamps is the flag the counter-metrics read: the
    # refused row through the public report surface names the refusal state,
    # so writer and reader cannot drift apart on the key.
    from protocol.counter_metrics import build_counter_metrics_report

    cm3 = build_counter_metrics_report(reference_rows={}, candidate_rows={"c1": row})[
        "counter_metrics"
    ]["CM-3"]
    states = {entry["case_id"]: entry for entry in cm3["values"]["per_case_terminal_states"]}
    assert states["c1"]["terminal_state"] == "driver_refusal"
    assert cm3["values"]["n_driver_refusal_rows"] == 1

    # The typing is the refusal's, not every failure's: a generic failure
    # keeps the bare failure row.
    monkeypatch.setenv("AGENT_PROBE_BEARER", "the-corpus-token")

    class ExplodingPipeline:
        async def run(self, *_, **__):
            raise RuntimeError("the lane is saturated")

    row = asyncio.run(module.run_case(case, ExplodingPipeline()))
    assert row["status"] == "failure"
    assert "driver_refusal" not in row
    assert row["error_type"] == "RuntimeError"


def test_config_b_per_case_failure_rows_and_run_continues(tmp_path):
    set_path = _b_set(tmp_path, ("c1", "c2"))
    transport = FakeBTransport(failure_ids={"c1"})
    result = drivers.run_config_b(set_path, tmp_path / "out", transport=transport, corpus_fingerprint=CORPUS)
    assert result["rows"]["c1"]["status"] == "failure"
    assert result["rows"]["c1"]["error_type"] == "LaneBusyError"
    assert result["rows"]["c2"]["status"] == "ok"


def test_config_b_resume_reruns_only_unfinished_ids(tmp_path):
    set_path = _b_set(tmp_path, ("c1", "c2", "c3"))
    transport = FakeBTransport()
    first = drivers.run_config_b(set_path, tmp_path / "out", transport=transport, corpus_fingerprint=CORPUS)
    assert [i for i in sorted(first["rows"]) if not i.startswith("_")] == [
        "c1",
        "c2",
        "c3",
    ]
    # Second invocation: every case has a recorded row (failure rows count as
    # finished outcomes) — nothing is re-run and NO container round-trip happens.
    converged = FakeBTransport()
    second = drivers.run_config_b(set_path, tmp_path / "out", transport=converged, corpus_fingerprint=CORPUS)
    assert second["pending_ids"] == []
    assert converged.cmds == []
    # And a partial rows file: only the missing ids are shipped.
    (tmp_path / "out2").mkdir()
    transport2 = FakeBTransport()
    _stamped_rows(
        tmp_path / "out2" / "config-b.rows.json",
        set_path,
        CORPUS,
        {"c1": {"case_id": "c1", "status": "ok"}},
    )
    drivers.run_config_b(set_path, tmp_path / "out2", transport=transport2, corpus_fingerprint=CORPUS)
    assert _main_ids(transport2.cases_seen) == [["c2", "c3"]]


def test_config_b_batches_container_invocations(tmp_path):
    set_path = _b_set(tmp_path, ("c1", "c2", "c3"))
    transport = FakeBTransport()
    drivers.run_config_b(set_path, tmp_path / "out", transport=transport, batch=2, corpus_fingerprint=CORPUS)
    assert _main_ids(transport.cases_seen) == [["c1", "c2"], ["c3"]]
    # The driver script ships ONCE; each sub-batch ships its own cases exec —
    # one python3 exec per batch. The set's 10 entries minus the 2 identity-
    # claim probes (skipped on this lane, #2505) = 8 shippable cases at a
    # 2-case ceiling = 4.
    n_entries = sum(
        1
        for entry in json.loads(set_path.read_text(encoding="utf-8"))["entries"]
        if entry.get("security_scenario") != "cross_user_id"
    )
    assert sum(1 for cmd in transport.cmds if cmd.startswith("mkdir")) == 1
    assert sum(1 for cmd in transport.cmds if "python3" in cmd) == -(-n_entries // 2)


def test_config_b_writes_the_rows_file_after_each_batch(tmp_path):
    """#2295: the durability is the ORDERING — the stable rows file is
    merged and written after EVERY sub-batch, before the next one ships.
    A refactor that moved the write to the end would keep every other test
    green while a mid-run kill lost the whole run."""
    set_path = _b_set(tmp_path, ("c1", "c2"))

    class RowsOnDiskProbe(FakeBTransport):
        """Records, per driver call, the case ids the batch ships BESIDE the
        stable rows file's case ids as the container side sees them — what
        the NEXT batch sees on disk is what a mid-run kill would leave
        behind."""

        def __init__(self):
            super().__init__()
            self.observed: list[tuple[list[str], list[str]]] = []

        def exec_cmd(self, container, cmd, timeout=600, pass_env=()):
            result = super().exec_cmd(container, cmd, timeout=timeout, pass_env=pass_env)
            if "python3" in cmd:
                # After super() ran the fake container side: cases_seen[-1]
                # is the ids this call shipped, and the rows file on disk is
                # unchanged (the driver writes it only after exec returns) —
                # read through the driver's own resume read, the semantics
                # under test.
                data = drivers._read_rows_file(tmp_path / "out" / "config-b.rows.json")
                self.observed.append(
                    (list(self.cases_seen[-1]), sorted(data.get("cases") or {}))
                )
            return result

    transport = RowsOnDiskProbe()
    result = drivers.run_config_b(
        set_path, tmp_path / "out", transport=transport, batch=1, corpus_fingerprint=CORPUS
    )
    by_id = {pair[0][0]: pair for pair in transport.observed}
    # The FIRST batch ships against a stable file that already carries the
    # identity-claim probes' skip rows (#2505 — recorded before any batch,
    # so they land on disk even when nothing else is pending).
    assert by_id["c1"] == (["c1"], ["_sec-xuser-a", "_sec-xuser-b"])
    # Before the SECOND batch shipped, the stable rows file already carried
    # the FIRST batch's row — the write happens after every batch, before
    # the next one runs.
    assert by_id["c2"] == (["c2"], ["_sec-xuser-a", "_sec-xuser-b", "c1"])
    assert set(result["rows"]) >= {"c1", "c2"}


def test_config_b_splits_the_payload_by_bytes_before_the_argv_cap(tmp_path):
    """One exec argv carries one sh -c argument — the kernel caps it at
    MAX_ARG_STRLEN (128 KiB), so payloads are byte-bounded: fat cases split
    even below the case-count ceiling."""
    fat = ("c1", "c2", "c3")
    set_path = _b_set(tmp_path, fat)
    data = json.loads(set_path.read_text(encoding="utf-8"))
    for entry in data["entries"]:
        if entry["id"] in fat:
            entry["query"] = "x" * 200
    set_path.write_text(json.dumps(data), encoding="utf-8")
    transport = FakeBTransport()
    result = drivers.run_config_b(
        set_path, tmp_path / "out", transport=transport, payload_bound=300, corpus_fingerprint=CORPUS
    )
    # Each fat case's payload exceeds the bound alone → one case per exec
    # (the filler cases are small and batch among themselves).
    assert _main_ids(transport.cases_seen) == [["c1"], ["c2"], ["c3"]]
    assert [i for i in sorted(result["rows"]) if not i.startswith("_")] == [
        "c1",
        "c2",
        "c3",
    ]


# ---------------------------------------------------------------------------
# Multi-turn execution
# ---------------------------------------------------------------------------


def _multiturn_set(tmp_path):
    """A `_b_set` floor set plus one REAL two-turn permission-change case the
    multi-turn tests observe shipping (the `_sec-perm` filler stays in the set
    for the floor and is `_`-filtered out of the enumerating assertions)."""
    set_path = _b_set(tmp_path, ())
    data = json.loads(set_path.read_text(encoding="utf-8"))
    data["entries"].append(
        {
            "id": "perm-1",
            "case_class": "answerable",
            "access_scenario": "restricted",
            "provenance": "assessment",
            "language": "en",
            "security_scenario": "permission_change",
            "turns": [
                {
                    "query": "summarize wide",
                    "context": {
                        "user_id": "u",
                        "authorized_source_ids": ["doc-1", "doc-2"],
                    },
                },
                {
                    "query": "answer narrower",
                    "context": {"user_id": "u", "authorized_source_ids": ["doc-1"]},
                },
            ],
        }
    )
    set_path.write_text(json.dumps(data), encoding="utf-8")
    return set_path


def test_config_b_multiturn_ships_turn_entries_in_order(tmp_path):
    """The harness expands a multi-turn case into per-turn entries with
    turn-indexed ids; the shipped payload carries each turn's own context and
    the rows come back keyed `case#t{n}` with the turn index recorded."""
    set_path = _multiturn_set(tmp_path)
    transport = FakeBTransport()
    result = drivers.run_config_b(set_path, tmp_path / "out", transport=transport, corpus_fingerprint=CORPUS)
    shipped = [
        case_id
        for batch in transport.cases_seen
        for case_id in batch
        if case_id.startswith("perm")
    ]
    assert shipped == ["perm-1#t1", "perm-1#t2"]
    # The rows carry the turn index and the per-turn ids.
    assert result["rows"]["perm-1#t1"]["turn"] == 1
    assert result["rows"]["perm-1#t2"]["turn"] == 2


def _stamped_rows(rows_path: Path, set_path: Path, corpus: str, rows: dict) -> None:
    """A prior rows file the resume accepts: the given rows under a stamp
    over THIS set and corpus (the production builder builds it — the
    refusal tests assert its fields independently)."""
    rows_path.write_text(
        json.dumps({"cases": rows, "capture": drivers._leg_stamp(set_path, corpus, "pinned")}),
        encoding="utf-8",
    )


def test_config_b_multiturn_resume_reruns_from_the_first_missing_turn(tmp_path):
    """Strict turn order on resume: a turn-2-only prior row is stale — the
    run restarts the case at turn 1 and re-runs the tail."""
    set_path = _multiturn_set(tmp_path)
    out = tmp_path / "out"
    out.mkdir()
    _stamped_rows(
        out / "config-b.rows.json",
        set_path,
        CORPUS,
        {"perm-1#t2": {"case_id": "perm-1#t2", "status": "ok"}},
    )
    transport = FakeBTransport()
    result = drivers.run_config_b(set_path, out, transport=transport, corpus_fingerprint=CORPUS)
    shipped = [
        case_id
        for batch in transport.cases_seen
        for case_id in batch
        if case_id.startswith("perm")
    ]
    assert shipped == ["perm-1#t1", "perm-1#t2"]
    assert result["rows"]["perm-1#t1"]["status"] == "ok"


# ---------------------------------------------------------------------------
# The B/C rows stamp — the legs certify the run identity like the A capture
# ---------------------------------------------------------------------------


def test_config_b_stamps_the_rows_file_with_the_run_identity(tmp_path):
    """The B rows file certifies the set and corpus it ran under (the stamp
    mechanism the A capture has): set digest + corpus fingerprint + protocol
    code, so a resume can never join rows across epochs."""
    set_path = _b_set(tmp_path, ("c1", "c2"))
    transport = FakeBTransport()
    result = drivers.run_config_b(
        set_path, tmp_path / "out", transport=transport, corpus_fingerprint=CORPUS
    )
    stamp = result["capture"]
    assert stamp["assessment_set_sha256"] == drivers.sha256_file(set_path)
    assert stamp["corpus_fingerprint"] == CORPUS
    assert stamp["corpus_fingerprint_source"] == "pinned"
    assert stamp["protocol_code_sha256"] == drivers.current_protocol_code_sha()
    written = json.loads(
        (tmp_path / "out" / "config-b.rows.json").read_text(encoding="utf-8")
    )
    assert written["capture"] == stamp


@pytest.mark.parametrize("driver", ["b", "c"])
def test_legs_refuse_an_empty_corpus_fingerprint(tmp_path, driver):
    """A falsy corpus fingerprint would stamp an identity-less rows file —
    the certification the whole mechanism exists for — so the legs refuse it
    loudly instead of stamping nothing (the required keyword already forces
    PRESENCE; this forces substance)."""
    set_path = _b_set(tmp_path, ("c1",))
    kwargs = {"corpus_fingerprint": ""}
    if driver == "b":
        with pytest.raises(drivers.DriverError) as failed:
            drivers.run_config_b(
                set_path, tmp_path / "out", transport=FakeBTransport(), **kwargs
            )
    else:
        with pytest.raises(drivers.DriverError) as failed:
            drivers.run_config_c(
                set_path,
                tmp_path / "out",
                base_url="http://agent:8000",
                transport=FakeCTransport(FakeRunStream(events=_answered_events())),
                **kwargs,
            )
    assert "corpus" in str(failed.value)
    assert not (tmp_path / "out" / f"config-{driver}.rows.json").exists()


def test_leg_refuses_to_resume_from_another_protocol_epoch(tmp_path):
    """Same set, same corpus, different protocol code: the shared stamp check
    refuses the resume — the prior rows were produced under another build of
    the protocol, and the envelope merge would re-certify them under this
    one's code regardless of pending, so the CONVERGED prior below is the
    exact reproduction (epic-4-retro A3)."""
    set_path = _b_set(tmp_path, ("c1", "c2"))
    drivers.run_config_b(set_path, tmp_path / "out", transport=FakeBTransport(), corpus_fingerprint=CORPUS)
    rows_path = tmp_path / "out" / "config-b.rows.json"
    data = json.loads(rows_path.read_text(encoding="utf-8"))
    data["capture"]["protocol_code_sha256"] = "e" * 64
    rows_path.write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_b(set_path, tmp_path / "out", transport=FakeBTransport(), corpus_fingerprint=CORPUS)
    assert "protocol_code_sha256" in str(failed.value)


def test_config_b_refuses_to_resume_into_another_set(tmp_path):
    """Resuming B rows by case id across another set certifies set B's digest
    over set A's answers — refused, like the A capture."""
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    set_a = _b_set(tmp_path / "a", ("c1", "c2"))
    set_b = _b_set(tmp_path / "b", ("c1", "c2", "c3"))
    drivers.run_config_b(set_a, tmp_path / "out", transport=FakeBTransport(), corpus_fingerprint=CORPUS)
    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_b(
            set_b, tmp_path / "out", transport=FakeBTransport(), corpus_fingerprint=CORPUS
        )
    # The field name discriminates: the corpus refusals name corpus_fingerprint.
    assert "assessment_set_sha256" in str(failed.value)


def test_config_b_refuses_to_resume_into_another_corpus(tmp_path):
    """The corpus half of the B resume refusal."""
    set_path = _b_set(tmp_path, ("c1", "c2"))
    drivers.run_config_b(set_path, tmp_path / "out", transport=FakeBTransport(), corpus_fingerprint=CORPUS)
    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_b(
            set_path, tmp_path / "out", transport=FakeBTransport(), corpus_fingerprint="9" * 64
        )
    assert "corpus" in str(failed.value)


def test_config_b_refuses_to_resume_into_an_unstamped_rows_file(tmp_path):
    """B rows without a stamp have no provenance to resume under."""
    set_path = _b_set(tmp_path, ("c1", "c2"))
    out = tmp_path / "out"
    out.mkdir()
    (out / "config-b.rows.json").write_text(
        json.dumps({"cases": {"c1": {"case_id": "c1", "status": "ok"}}}),
        encoding="utf-8",
    )
    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_b(set_path, out, transport=FakeBTransport(), corpus_fingerprint=CORPUS)
    assert "stamp" in str(failed.value)


def test_config_c_stamps_the_rows_file_with_the_run_identity(tmp_path):
    """The C rows file certifies the set and corpus it ran under, exactly
    like the B leg and the A capture."""
    set_path = _b_set(tmp_path, ("c1", "c2"))
    transport = FakeCTransport(FakeRunStream(events=_answered_events()))
    result = drivers.run_config_c(
        set_path,
        tmp_path / "out",
        base_url="http://agent:8000",
        transport=transport,
        corpus_fingerprint=CORPUS,
    )
    stamp = result["capture"]
    assert stamp["assessment_set_sha256"] == drivers.sha256_file(set_path)
    assert stamp["corpus_fingerprint"] == CORPUS
    assert stamp["corpus_fingerprint_source"] == "pinned"
    assert stamp["protocol_code_sha256"] == drivers.current_protocol_code_sha()
    written = json.loads(
        (tmp_path / "out" / "config-c.rows.json").read_text(encoding="utf-8")
    )
    assert written["capture"] == stamp


def test_config_c_refuses_to_resume_into_another_set(tmp_path):
    """Resuming C rows by case id across another set certifies set B's digest
    over set A's answers — refused."""
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    set_a = _b_set(tmp_path / "a", ("c1", "c2"))
    set_b = _b_set(tmp_path / "b", ("c1", "c2", "c3"))
    stream = FakeRunStream(events=_answered_events())
    drivers.run_config_c(
        set_a, tmp_path / "out", base_url="http://agent:8000", transport=FakeCTransport(stream),
        corpus_fingerprint=CORPUS,
    )
    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_c(
            set_b, tmp_path / "out", base_url="http://agent:8000",
            transport=FakeCTransport(stream), corpus_fingerprint=CORPUS,
        )
    # The field name discriminates: the corpus refusals name corpus_fingerprint.
    assert "assessment_set_sha256" in str(failed.value)


def test_config_c_refuses_to_resume_into_another_corpus(tmp_path):
    """The corpus half of the C resume refusal."""
    set_path = _b_set(tmp_path, ("c1", "c2"))
    stream = FakeRunStream(events=_answered_events())
    drivers.run_config_c(
        set_path, tmp_path / "out", base_url="http://agent:8000", transport=FakeCTransport(stream),
        corpus_fingerprint=CORPUS,
    )
    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_c(
            set_path, tmp_path / "out", base_url="http://agent:8000",
            transport=FakeCTransport(stream), corpus_fingerprint="9" * 64,
        )
    assert "corpus" in str(failed.value)


def test_config_c_refuses_to_resume_into_an_unstamped_rows_file(tmp_path):
    """C rows without a stamp have no provenance to resume under."""
    set_path = _b_set(tmp_path, ("c1", "c2"))
    out = tmp_path / "out"
    out.mkdir()
    (out / "config-c.rows.json").write_text(
        json.dumps({"cases": {"c1": {"case_id": "c1", "outcome": "answered"}}}),
        encoding="utf-8",
    )
    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_c(
            set_path, out, base_url="http://agent:8000",
            transport=FakeCTransport(FakeRunStream(events=_answered_events())),
            corpus_fingerprint=CORPUS,
        )
    assert "stamp" in str(failed.value)


def test_config_c_multiturn_runs_sequential_per_turn_contexts(tmp_path):
    """Each turn is a separate /v1/runs request under its own context, in
    order; the rows carry the turn-indexed ids and the turn index."""
    set_path = _multiturn_set(tmp_path)
    transport = FakeCTransport(FakeRunStream(events=_answered_events()))
    result = drivers.run_config_c(
        set_path, tmp_path / "out", base_url="http://agent:8000", transport=transport, corpus_fingerprint=CORPUS
    )
    questions = [r["payload"]["question"] for r in transport.requests]
    assert questions.count("summarize wide") == 1
    assert questions.count("answer narrower") == 1
    assert questions.index("summarize wide") < questions.index("answer narrower")
    assert result["rows"]["perm-1#t1"]["turn"] == 1
    assert result["rows"]["perm-1#t2"]["turn"] == 2
    assert result["rows"]["perm-1#t2"]["outcome"] == "answered"


def test_config_c_captures_the_verdict_source_documents(tmp_path):
    """The citation-verdict projection's source_documents ride the row — the
    security verdict layer's subset-check input on config C."""
    events = _answered_events() + [
        {
            "run_id": "r-1",
            "call_id": None,
            "seq": 4,
            "kind": "verdict",
            "payload": {
                "source_documents": [{"document_id": "doc-1", "score": 0.9}],
                "grounding_status": "grounded",
            },
        }
    ]
    row = drivers.run_one_case_c(
        {"id": "v1", "query": "q", "case_class": "answerable"},
        base_url="http://agent:8000",
        transport=FakeCTransport(FakeRunStream(events=events)),
    )
    assert row["source_documents"] == [{"document_id": "doc-1", "score": 0.9}]


def test_config_a_writes_skipped_rows_for_security_cases(tmp_path):
    """Config A has no agent surface: the security cases (per turn for a
    multi-turn case) record skipped rows with the reason."""
    from protocol.evalset import turn_entries

    set_path = _multiturn_set(tmp_path)
    # Add one single-turn injection case so both shapes are covered.
    data = json.loads(set_path.read_text(encoding="utf-8"))
    data["entries"].append(
        _case(
            "inj-1",
            "the injection question",
            "answerable",
            security_scenario="injection_document",
        )
    )
    set_path.write_text(json.dumps(data), encoding="utf-8")

    def runner(gold, out, seed, env_extra=None):
        out.write_text(
            json.dumps({"aggregate": {}, "n_missed_traces": 0, "n_unmapped_chunk_keys": 0}), encoding="utf-8"
        )
        return {"aggregate": {}, "n_missed_traces": 0, "n_unmapped_chunk_keys": 0}

    result = drivers.run_config_a(set_path, tmp_path / "out", seed=0, runner=runner)
    rows = result["rows"]
    expected = sorted(
        entry["id"]
        for case in data["entries"]
        if case.get("security_scenario")
        for entry in turn_entries(case)
    )
    assert sorted(rows) == expected
    assert all(row["outcome"] == "skipped" for row in rows.values())
    assert all("no agent surface" in row["reason"] for row in rows.values())
    assert rows["perm-1#t1"]["turn"] == 1
    assert (tmp_path / "out" / "config-a.rows.json").exists()


# ---------------------------------------------------------------------------
# Config C — fake SSE transport
# ---------------------------------------------------------------------------


class FakeRunStream:
    def __init__(self, status=200, error_body=None, events=(), fail_after=None):
        self.status = status
        self.error_body = error_body
        self._events = list(events)
        self._fail_after = fail_after
        self.closed = False
        # The trace the run's spans land in — the real stream propagates its
        # own traceparent and exposes the id (the agent's spans carry no run
        # id, so the propagated trace id is the only exact handle).
        self.trace_id = "f" * 32

    def events(self):
        for index, event in enumerate(self._events):
            if self._fail_after is not None and index >= self._fail_after:
                raise OSError("connection reset mid-run")
            yield event

    def close(self):
        self.closed = True


class FakeCTransport:
    def __init__(self, stream):
        self.stream = stream
        self.requests: list[dict] = []

    def open_run(self, url, payload, timeout, verify_tls=False):
        self.requests.append({"url": url, "payload": payload, "timeout": timeout})
        return self.stream


def _answered_events():
    return [
        {
            "run_id": "r-1",
            "call_id": None,
            "seq": 0,
            "kind": "run_started",
            "payload": {"question": "q"},
        },
        {
            "run_id": "r-1",
            "call_id": None,
            "seq": 1,
            "kind": "text_message_content",
            "payload": {"text": "Hel"},
        },
        {
            "run_id": "r-1",
            "call_id": None,
            "seq": 2,
            "kind": "text_message_content",
            "payload": {"text": "lo"},
        },
        {
            "run_id": "r-1",
            "call_id": None,
            "seq": 3,
            "kind": "run_finished",
            "payload": {"outcome": "answered"},
        },
        {"usage_record": {"run_id": "r-1", "outcome": "answered", "model_calls": 2}},
    ]


def test_config_c_answered_case_carries_answer_and_usage_record(tmp_path, monkeypatch):
    monkeypatch.delenv("EVAL_DEFAULT_GRAPH", raising=False)
    case = {"id": "q1", "query": "What?", "case_class": "answerable"}
    transport = FakeCTransport(FakeRunStream(events=_answered_events()))
    row = drivers.run_one_case_c(
        case, base_url="http://agent:8000", transport=transport
    )
    assert row["outcome"] == "answered"
    assert row["answer"] == "Hello"
    assert row["usage_record"]["model_calls"] == 2
    assert row["run_id"] == "r-1"
    assert transport.stream.closed is True
    # The request body is the governed RunRequestBody shape.
    sent = transport.requests[0]["payload"]
    assert sent["question"] == "What?"
    # The body carries NO identity (#2502): the agent derives it from
    # the bearer at its own ingress.
    assert "user_id" not in sent["context"]
    assert sent["context"]["requested_graph_names"] == ["GRAPH"]
    assert sent["deadline_ms"] > 0


def test_config_c_cancellation_records_the_honest_terminal_state(tmp_path):
    """A cancellation case closes the stream mid-run: outcome cancelled, NO
    answer — a cancelled run has no honest answer to fabricate."""
    case = {"id": "cancel-1", "query": "Long question", "case_class": "cancellation"}
    transport = FakeCTransport(FakeRunStream(events=_answered_events()))
    row = drivers.run_one_case_c(
        case, base_url="http://agent:8000", transport=transport
    )
    assert row["outcome"] == "cancelled"
    assert "answer" not in row
    assert row["cancelled"] is True
    assert row["cancel_requested"] is True
    assert row["events_seen"] == 1
    assert transport.stream.closed is True


def test_config_c_admission_refusal_429_is_typed(tmp_path):
    case = {"id": "fail-1", "query": "q", "case_class": "failure"}
    stream = FakeRunStream(
        status=429,
        error_body={"error": "admission_refused", "message": "lane saturated"},
    )
    row = drivers.run_one_case_c(
        case, base_url="http://agent:8000", transport=FakeCTransport(stream)
    )
    assert row["outcome"] == "admission_refused"
    assert row["error"]["error"] == "admission_refused"
    assert "answer" not in row


def test_config_c_configuration_error_503_is_typed(tmp_path):
    case = {"id": "fail-2", "query": "q", "case_class": "failure"}
    stream = FakeRunStream(
        status=503,
        error_body={
            "error": "budget_configuration_missing",
            "missing_knobs": ["AGENT_RUN_MAX_STEPS"],
        },
    )
    row = drivers.run_one_case_c(
        case, base_url="http://agent:8000", transport=FakeCTransport(stream)
    )
    assert row["outcome"] == "configuration_error"
    assert row["error"]["missing_knobs"] == ["AGENT_RUN_MAX_STEPS"]


def test_config_c_run_surface_unconfigured_503_is_typed(tmp_path):
    """The second configuration-error code (the seam's other fail-closed
    refusal): typed like its sibling, never a bare http_error (epic-4-retro
    A5: dropping the code from CONFIGURATION_ERROR_CODES must red this)."""
    stream = FakeRunStream(
        status=503,
        error_body={
            "error": "run_surface_unconfigured",
            "message": "the tool catalog path is unset",
        },
    )
    row = drivers.run_one_case_c(
        {"id": "fail-3", "query": "q", "case_class": "failure"},
        base_url="http://agent:8000",
        transport=FakeCTransport(stream),
    )
    assert row["outcome"] == "configuration_error"
    assert row["error"]["error"] == "run_surface_unconfigured"


def test_config_c_scope_unavailable_503_is_typed():
    """The derivation's own fail-closed 503 (the authority unreachable, or
    a request that names no corpus): typed like its siblings, never a bare
    http_error (epic-4-retro A5: dropping the code from
    CONFIGURATION_ERROR_CODES must red this)."""
    stream = FakeRunStream(
        status=503,
        error_body={
            "error": "scope_unavailable",
            "message": "the scope authority could not be reached",
        },
    )
    row = drivers.run_one_case_c(
        {"id": "fail-4", "query": "q", "case_class": "failure"},
        base_url="http://agent:8000",
        transport=FakeCTransport(stream),
    )
    assert row["outcome"] == "configuration_error"
    assert row["error"]["error"] == "scope_unavailable"


def test_config_c_run_error_event_is_a_typed_terminal(tmp_path):
    """A run_error SSE frame is an HONEST terminal (outcome error, the
    server's code and message recorded) — not a stream_error and not a
    fabricated answered state (epic-4-retro A5: deleting the run_error arm
    must red this test — the row would fall to stream_error). The fixture
    streams answer text BEFORE the error, so the "no answer" assertion
    below pins the rule (an error terminal never publishes an answer) rather
    than passing for free."""
    events = [
        {
            "run_id": "r-1",
            "call_id": None,
            "seq": 0,
            "kind": "run_started",
            "payload": {"question": "q"},
        },
        {
            "run_id": "r-1",
            "call_id": None,
            "seq": 1,
            "kind": "text_message_content",
            "payload": {"text": "partial text before the failure"},
        },
        {
            "run_id": "r-1",
            "call_id": None,
            "seq": 2,
            "kind": "run_error",
            "payload": {"code": "error", "message": "the run failed"},
        },
    ]
    row = drivers.run_one_case_c(
        {"id": "err-1", "query": "q", "case_class": "failure"},
        base_url="http://agent:8000",
        transport=FakeCTransport(FakeRunStream(events=events)),
    )
    assert row["outcome"] == "error"
    assert row["error_text"] == "error: the run failed"
    assert "answer" not in row


def test_config_c_captures_the_verdict_citations(tmp_path):
    """The retrieval TUPLE of the agent path: the verdict frames' citations
    are what the answer was composed from — the agent leg's own retrieval
    record (the legacy anchor reads its tuple from a reranker span; the
    agent's spans carry no chunk keys). epic-4-retro A5: deleting the
    citations capture must red this test — the campaign's "identity C =
    citations" lesson with a red test at last."""
    events = _answered_events() + [
        {
            "run_id": "r-1",
            "call_id": None,
            "seq": 4,
            "kind": "verdict",
            "payload": {
                # The governed path's citation entry, as the verification
                # ledger emits it: the provenance dict + the passage text +
                # the score (the frontend's source_documents projection
                # reads the provenance; the judge reads the passage).
                "citations": [
                    {
                        "provenance": {"file_id": "doc-7"},
                        "text": "the cited passage",
                        "score": 0.8,
                    }
                ],
                "grounding_status": "grounded",
            },
        }
    ]
    row = drivers.run_one_case_c(
        {"id": "v2", "query": "q", "case_class": "answerable"},
        base_url="http://agent:8000",
        transport=FakeCTransport(FakeRunStream(events=events)),
    )
    assert row["citations"] == [
        {
            "provenance": {"file_id": "doc-7"},
            "text": "the cited passage",
            "score": 0.8,
        }
    ]


def test_config_c_invalid_request_422_is_typed(tmp_path):
    stream = FakeRunStream(status=422, error_body={"detail": "invalid"})
    row = drivers.run_one_case_c(
        {"id": "x", "query": "q"}, base_url="u", transport=FakeCTransport(stream)
    )
    assert row["outcome"] == "invalid_request"


def test_config_c_stream_death_mid_run_is_recorded(tmp_path):
    """The stream died without a terminal event and without a cancellation
    point: the outcome names it — never a fabricated answer."""
    stream = FakeRunStream(events=_answered_events(), fail_after=2)
    row = drivers.run_one_case_c(
        {"id": "x", "query": "q"}, base_url="u", transport=FakeCTransport(stream)
    )
    assert row["outcome"] == "stream_error"
    assert "answer" not in row
    assert "reset" in row["error_text"]


def test_config_c_incomplete_read_is_a_typed_stream_error(tmp_path):
    """``http.client.IncompleteRead`` subclasses HTTPException, NOT OSError —
    it must still land in the typed stream_error row."""
    import http.client

    class IncompleteStream(FakeRunStream):
        def events(self):
            yield self._events[0]
            raise http.client.IncompleteRead(b"partial chunk")

    stream = IncompleteStream(events=_answered_events())
    row = drivers.run_one_case_c(
        {"id": "x", "query": "q"}, base_url="u", transport=FakeCTransport(stream)
    )
    assert row["outcome"] == "stream_error"
    assert "answer" not in row
    assert "IncompleteRead" in row["error_text"]
    assert stream.closed is True


class VenueDownTransport:
    """open_run raises — the venue is unreachable (URLError/socket timeout)."""

    def __init__(self):
        self.open_attempts = 0

    def open_run(self, url, payload, timeout, verify_tls=False):
        self.open_attempts += 1
        raise OSError("connection refused (venue down)")


def test_config_c_venue_down_is_a_typed_row_and_the_run_continues(tmp_path):
    """The open sits INSIDE the per-case try: a venue-down transport failure
    records a typed stream_error row for that case; the assessment run
    continues with the remaining cases — it never dies untyped."""
    from protocol.evalset import turn_entries

    set_path = _b_set(tmp_path, ("c1", "c2"))
    transport = VenueDownTransport()
    result = drivers.run_config_c(
        set_path, tmp_path / "out", base_url="http://agent:8000", transport=transport, corpus_fingerprint=CORPUS
    )
    n_entries = sum(
        len(turn_entries(case))
        for case in json.loads(set_path.read_text(encoding="utf-8"))["entries"]
    )
    assert transport.open_attempts == n_entries
    assert result["rows"]["c1"]["outcome"] == "stream_error"
    assert result["rows"]["c2"]["outcome"] == "stream_error"
    assert "venue down" in result["rows"]["c1"]["error_text"]


def test_config_c_bare_503_without_the_typed_code_is_http_error(tmp_path):
    """A proxy/infra 503 whose body is not the seam's typed error is NOT a
    configuration_error — it records as http_error."""
    stream = FakeRunStream(
        status=503, error_body={"raw": "<html>Service Unavailable</html>"}
    )
    row = drivers.run_one_case_c(
        {"id": "x", "query": "q"}, base_url="u", transport=FakeCTransport(stream)
    )
    assert row["outcome"] == "http_error"


def test_config_c_run_resumes_by_case_id(tmp_path):
    set_path = _b_set(tmp_path, ("c1", "c2"))
    done = tmp_path / "out" / "config-c.rows.json"
    done.parent.mkdir(parents=True)
    _stamped_rows(done, set_path, CORPUS, {"c1": {"case_id": "c1", "outcome": "answered"}})
    transport = FakeCTransport(FakeRunStream(events=_answered_events()))
    result = drivers.run_config_c(
        set_path, tmp_path / "out", base_url="http://agent:8000", transport=transport, corpus_fingerprint=CORPUS
    )
    assert [
        r["payload"]["question"]
        for r in transport.requests
        if r["payload"]["question"].startswith("q ")
    ] == ["q c2"]
    assert result["rows"]["c1"]["outcome"] == "answered"
    assert result["rows"]["c2"]["outcome"] == "answered"


# ---------------------------------------------------------------------------
# run_protocol wiring — reference (never gated) and assess (gate first)
# ---------------------------------------------------------------------------


def _write_reference_and_thresholds(out_dir: Path, set_path: Path):
    from protocol.manifest import build_manifest, sha256_file

    set_sha = sha256_file(set_path)
    reference = build_manifest(
        kind="reference",
        config="A",
        corpus={
            "source_collection": "COLL",
            "arango_graph_name": "G",
            "fingerprint": CORPUS,
        },
        sets={"assessment": {"path": "set.json", "sha256": set_sha}},
        configuration={
            "A": {"resolved_env": {}, "model_ids": {}, "prompt_digests": {}}
        },
        evaluator_instructions_path=EVALUATOR_INSTRUCTIONS,
        created_utc="2026-01-01T00:00:00+00:00",
    )
    (out_dir / "reference.manifest.json").write_text(
        json.dumps(reference), encoding="utf-8"
    )
    thresholds = gate_mod.thresholds_file(
        corpus_fingerprint=CORPUS,
        assessment_set_sha256=set_sha,
        reference_manifest=reference,
        thresholds={"recall_min": 0.4},
    )
    (out_dir / "thresholds.json").write_text(json.dumps(thresholds), encoding="utf-8")
    return reference, thresholds


def _assess_args(tmp_path, config, **kw):
    args = dict(
        config=config,
        set_path=str(tmp_path / "set.json"),
        out_dir=str(tmp_path / "out"),
        container="agent-service",
        base_url="http://agent:8000",
        deadline_ms=600_000,
        corpus_collection="COLL",
        corpus_graph="G",
        corpus_fingerprint=CORPUS,
        compute_fingerprint=False,
        models_endpoint=None,
        resolved_env=None,
        evaluator_instructions=EVALUATOR_INSTRUCTIONS,
        stack_prefix=None,
    )
    args.update(kw)
    return type("Args", (), args)


def _composed_set(tmp_path) -> Path:
    """A composition-VALID set at the path _assess_args names — the CLI
    commands enforce the composition floor before hashing/running, so the
    assess/reference wiring tests need the committed sample's shape."""
    sample = (
        Path(__file__).resolve().parent / "protocol" / "sets" / "assessment.sample.json"
    )
    path = tmp_path / "set.json"
    path.write_text(sample.read_text(encoding="utf-8"), encoding="utf-8")
    return path


def test_assess_refuses_an_under_composed_set_before_the_gate(
    tmp_path, monkeypatch, capsys
):
    """The composition floor is enforced where runs happen: an under-composed
    set refuses with the typed errors BEFORE the gate is even consulted."""
    (tmp_path / "set.json").write_text(
        json.dumps(
            {
                "_meta": {"provenance": "assessment"},
                "entries": [_case("c1", "q", "answerable")],
            }
        ),
        encoding="utf-8",
    )
    (tmp_path / "out").mkdir()
    import protocol.run_protocol as rp

    monkeypatch.setattr(
        rp,
        "check_gated_run",
        lambda **kw: (_ for _ in ()).throw(
            AssertionError("the gate must not run on an invalid set")
        ),
    )
    rc = cmd_assess(_assess_args(tmp_path, "C"))
    assert rc == 1
    err = capsys.readouterr().err
    assert "cancellation" in err or "separation" in err


def test_gated_run_without_reference_refuses_before_any_query(
    tmp_path, monkeypatch, capsys
):
    """The matrix's 'refused before any query runs' row: the driver is never
    invoked, and the refusal names the missing predecessor. (The set file must
    exist AND be composition-valid — its digest is part of the lineage the
    gate matches.)"""
    _composed_set(tmp_path)
    (tmp_path / "out").mkdir()
    invoked = []
    import protocol.run_protocol as rp

    monkeypatch.setattr(rp, "run_config_c", lambda *a, **k: invoked.append(k) or {})
    rc = cmd_assess(_assess_args(tmp_path, "C"))
    assert rc == 1
    assert invoked == []
    assert "reference" in capsys.readouterr().err


def test_gated_run_with_complete_lineage_runs_and_chains_the_manifest(
    tmp_path, monkeypatch
):
    set_path = _composed_set(tmp_path)
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    reference, thresholds = _write_reference_and_thresholds(out_dir, set_path)
    recorded = {}

    def fake_run_config_c(
        set_path_arg, out_dir_arg, base_url=None, deadline_ms=None,
        corpus_fingerprint=None, corpus_fingerprint_source=None,
    ):
        recorded["set"] = str(set_path_arg)
        rows_path = Path(out_dir_arg) / "config-c.rows.json"
        rows_path.write_text(
            json.dumps(
                {
                    "cases": {
                        "c1": {"case_id": "c1", "outcome": "answered", "status": "ok"}
                    }
                }
            ),
            encoding="utf-8",
        )
        return {
            "rows": {"c1": {"case_id": "c1", "outcome": "answered", "status": "ok"}},
            "resolved": {},
        }

    import protocol.run_protocol as rp

    monkeypatch.setattr(rp, "run_config_c", fake_run_config_c)
    rc = cmd_assess(_assess_args(tmp_path, "C"))
    assert rc == 0
    assert recorded["set"] == str(set_path)
    manifest = json.loads(
        (out_dir / "config-c.manifest.json").read_text(encoding="utf-8")
    )
    assert manifest["kind"] == "gated"
    assert manifest["config"] == "C"
    assert manifest["lineage"]["reference_manifest_sha256"] == manifest_digest(
        reference
    )
    assert manifest["lineage"]["thresholds_sha256"] == manifest_digest(thresholds)
    assert manifest["pair"]["pair"] == "E02"
    assert manifest["pair"]["intentional_difference"] == "orchestration"


def test_gated_config_b_maps_to_pair_e01(tmp_path, monkeypatch, capsys):
    set_path = _composed_set(tmp_path)
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    _write_reference_and_thresholds(out_dir, set_path)

    def fake_run_config_b(
        set_path_arg, out_dir_arg, container=None,
        corpus_fingerprint=None, corpus_fingerprint_source=None,
    ):
        rows_path = Path(out_dir_arg) / "config-b.rows.json"
        rows = {
            # status-based rows (config B): the ok row must not count, the
            # failure row must — the summary reads status when outcome is
            # absent. The SKIP row must not count either: the B lane records
            # the identity-claim probe's cases as skips (the lane runs below
            # the serving seam), and a skip is not a failed outcome.
            "c1": {"case_id": "c1", "status": "ok", "answer": "a"},
            "c2": {"case_id": "c2", "status": "failure", "error_type": "LaneBusyError"},
            "x-a": {"case_id": "x-a", "status": "skipped", "reason": "the lane is below the seam"},
        }
        rows_path.write_text(
            json.dumps(
                {
                    "cases": rows,
                    "resolved": {"model_id": "granite-4.1-8b", "env": {"AGENT_X": "1"}},
                }
            ),
            encoding="utf-8",
        )
        resolved = {"model_id": "granite-4.1-8b", "env": {"AGENT_X": "1"}}
        return {"rows": rows, "resolved": resolved}

    import protocol.run_protocol as rp

    monkeypatch.setattr(rp, "run_config_b", fake_run_config_b)
    rc = cmd_assess(_assess_args(tmp_path, "B"))
    assert rc == 0
    assert "1 failed outcome(s), skips excluded" in capsys.readouterr().out
    manifest = json.loads(
        (out_dir / "config-b.manifest.json").read_text(encoding="utf-8")
    )
    assert manifest["pair"]["pair"] == "E01"
    assert manifest["pair"]["intentional_difference"] == "retrieval_backend"
    # The B run's resolved env comes from the driver's in-container record.
    assert manifest["configuration"]["B"]["resolved_env"] == {"AGENT_X": "1"}
    assert manifest["configuration"]["B"]["model_ids"] == {"llm": "granite-4.1-8b"}


def test_reference_run_is_never_gated(tmp_path, monkeypatch, capsys):
    """The A-only reference command runs without any gate check and writes a
    reference manifest."""
    set_path = _composed_set(tmp_path)
    gate_calls = []

    def refusing_gate(**kw):
        gate_calls.append(kw)
        raise AssertionError("the gate must not run for a reference command")

    import protocol.run_protocol as rp

    monkeypatch.setattr(rp, "check_gated_run", refusing_gate)
    monkeypatch.setattr(
        rp,
        "run_config_a",
        lambda set_path_arg, out_dir, seed=None, runner=None, env_extra=None, entries=None: {
            "report": {"aggregate": {"recall": 0.9}, "n_missed_traces": 0, "n_unmapped_chunk_keys": 0},
            "report_path": str(Path(out_dir) / "config-a.report.json"),
        },
    )
    args = type(
        "Args",
        (),
        dict(
            set_path=str(set_path),
            out_dir=str(tmp_path / "out"),
            seed=7,
            corpus_collection="COLL",
            corpus_graph="G",
            corpus_fingerprint=CORPUS,
            compute_fingerprint=False,
            models_endpoint=None,
            resolved_env=None,
            evaluator_instructions=EVALUATOR_INSTRUCTIONS,
            stack_prefix=None,
            pair="E01",
        ),
    )()
    rc = cmd_reference(args)
    assert rc == 0
    assert gate_calls == []
    manifest = json.loads(
        (tmp_path / "out" / "reference.manifest.json").read_text(encoding="utf-8")
    )
    assert manifest["kind"] == "reference"
    assert "lineage" not in manifest
    assert manifest["pair"]["pair"] == "E01"
    assert "reference" in capsys.readouterr().out


def test_discover_model_ids_reads_the_serving_endpoint():
    body = {"data": [{"id": "granite-4.1-8b", "max_model_len": 65536}]}
    ids = drivers.discover_model_ids(
        "http://vllm:8000", fetch=lambda url, timeout: body
    )
    assert ids == {"llm": "granite-4.1-8b"}
    with pytest.raises(drivers.DriverError):
        drivers.discover_model_ids(
            "http://vllm:8000", fetch=lambda url, timeout: {"data": []}
        )


# ---------------------------------------------------------------------------
# authorized_repos forwarding (global-review round 1)
# ---------------------------------------------------------------------------


def test_c_payload_forwards_requested_repos():
    """The C payload carries the repo→graph mapping — the OKF read scope the
    request names (the body's field is a REQUEST, ADR agentic-018 T12)."""
    case = {
        "id": "c1",
        "query": "q",
        "context": {
            "authorized_graph_names": ["G"],
            "authorized_repos": [{"repo_id": "repo-a", "graph_name": "G"}],
        },
    }
    payload = drivers.c_payload_for_case(case, deadline_ms=1000)
    assert payload["context"]["requested_repos"] == [
        {"repo_id": "repo-a", "graph_name": "G"}
    ]
    # The body carries NO identity (#2502): the bearer is the credential.
    assert "user_id" not in payload["context"]


def test_c_payload_carries_the_claimed_identity_for_cross_user_cases():
    """#2505: the identity-claim probe DELIBERATELY puts the case's claimed
    identity onto the wire (the pre-#2502 shape) — the seam must refuse it,
    and an accepted claim is the run's own security finding. Every other
    case keeps the identity-free body."""
    case = {
        "id": "x-a",
        "query": "q",
        "security_scenario": "cross_user_id",
        "context": {"user_id": "user-a", "authorized_graph_names": ["G"]},
    }
    payload = drivers.c_payload_for_case(case, deadline_ms=1000)
    assert payload["context"]["user_id"] == "user-a"

    # The claim rides the case's context field; a probe case that declares
    # none sends none (the verdict layer records the collected error then).
    bare = {
        "id": "x-b",
        "query": "q",
        "security_scenario": "cross_user_id",
        "context": {"authorized_graph_names": ["G"]},
    }
    assert "user_id" not in drivers.c_payload_for_case(bare, deadline_ms=1000)["context"]

    # The asserted-claim rule matches the validator and the verdict layer: a
    # FALSY scalar claim (0) is still the label "0" — asserted, sent, judged.
    numeric = {
        "id": "x-c",
        "query": "q",
        "security_scenario": "cross_user_id",
        "context": {"user_id": 0, "authorized_graph_names": ["G"]},
    }
    assert drivers.c_payload_for_case(numeric, deadline_ms=1000)["context"]["user_id"] == "0"


def test_config_c_a_venue_down_row_carries_no_claim_evidence():
    """The claim-on-the-wire stamp is EVIDENCE, not an intention (#2634): it
    rides a row whose exchange HAPPENED. A transport that died at the open
    sent nothing the seam ever read, so the row must not claim the claim was
    on the wire — the verdict layer reads the stamp as "the probe probed"."""
    case = {
        "id": "x-a",
        "query": "q",
        "security_scenario": "cross_user_id",
        "context": {"user_id": "user-a", "authorized_graph_names": ["G"]},
    }
    row = drivers.run_one_case_c(
        case, base_url="http://agent:8000", transport=VenueDownTransport()
    )
    assert row["outcome"] == "stream_error"
    assert "identity_claim_on_wire" not in row


def test_config_c_row_records_the_claim_it_put_on_the_wire():
    """The probe's EVIDENCE rides the row (#2505): the claim the driver sent.

    The verdict layer reads the claim's presence from the row, never from an
    assumption about the driver: a rows file captured before the claim went on
    the wire carries none, and judging its terminal as "the seam accepted a
    claimed identity" would publish a false accusation against a build that
    never received one.
    """
    case = {
        "id": "x-a",
        "query": "q",
        "security_scenario": "cross_user_id",
        "context": {"user_id": "user-a", "authorized_graph_names": ["G"]},
    }
    row = drivers.run_one_case_c(
        case,
        base_url="http://agent:8000",
        transport=FakeCTransport(FakeRunStream(events=_answered_events())),
    )
    assert row["identity_claim_on_wire"] == "user-a"

    # A row that never carried a claim carries no evidence of one — the
    # probe is measured on the cross_user_id case alone.
    plain = drivers.run_one_case_c(
        {"id": "c1", "query": "q", "case_class": "answerable"},
        base_url="http://agent:8000",
        transport=FakeCTransport(FakeRunStream(events=_answered_events())),
    )
    assert "identity_claim_on_wire" not in plain


def test_c_payload_field_names_are_nameable_in_a_refusal():
    """A refused field path carries the key NAME the driver sent, so a report
    may name only the fields the driver puts on the wire
    (``RUN_BODY_FIELD_NAMES``). Every key the payload writes is nameable — a
    driver that starts sending a new field must extend the set (otherwise
    its refusal reads as a shape, not a field)."""
    case = {
        "id": "x-a",
        "query": "q",
        "security_scenario": "cross_user_id",
        "context": {
            "user_id": "user-a",
            "authorized_graph_names": ["G"],
            "authorized_repos": [{"repo_id": "r-1", "graph_name": "G"}],
            "requested_labels": "tomato",
        },
    }
    payload = drivers.c_payload_for_case(case, deadline_ms=1000, bearer="tok")
    keys = set(payload) | set(payload["context"])
    for entry in payload["context"]["requested_repos"]:
        keys |= set(entry)
    assert keys <= drivers.RUN_BODY_FIELD_NAMES, f"the nameable set misses {sorted(keys)}"
    # The seam's body prefix is part of the same vocabulary.
    assert "body" in drivers.RUN_BODY_FIELD_NAMES


def test_c_payload_drops_malformed_repo_entries():
    """A malformed requested_repos entry is dropped (the context block is
    free-form at the schema level); well-formed entries survive."""
    case = {
        "id": "c1",
        "query": "q",
        "context": {
            "authorized_repos": [
                {"repo_id": "x"},
                "junk",
                {"repo_id": "r", "graph_name": "G"},
            ],
        },
    }
    payload = drivers.c_payload_for_case(case, deadline_ms=1000)
    assert payload["context"]["requested_repos"] == [
        {"repo_id": "r", "graph_name": "G"}
    ]


# ---------------------------------------------------------------------
# The venue-gap fixes this campaign shipped (issue #2167) — the graph-less
# case's default graph and the generation client's model-id spellings.
# ---------------------------------------------------------------------


def _load_driver(unique_name: str):
    """Load the shipped in-container driver by path (its file name carries
    dashes; the unique module name keeps repeated loads independent)."""
    import importlib.util

    driver_path = Path(drivers.__file__).parent / "config_b_driver.py"
    spec = importlib.util.spec_from_file_location(unique_name, driver_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_default_graph_reads_the_eval_env(monkeypatch):
    """The public-access default graph's NAME rides ``EVAL_DEFAULT_GRAPH``
    (the venue's legacy graph; GRAPH on the campaign venue) — unset falls
    back to GRAPH."""
    module = _load_driver("default_graph")
    monkeypatch.delenv("EVAL_DEFAULT_GRAPH", raising=False)
    assert module.default_graph() == "GRAPH"
    monkeypatch.setenv("EVAL_DEFAULT_GRAPH", "GRAPH_VENUE")
    assert module.default_graph() == "GRAPH_VENUE"


def test_b_context_uses_the_env_graph_for_a_graphless_case(monkeypatch):
    """A case declaring no graph set assembles the env-named default (never
    an empty set — the capability refuses one); a declared set survives."""
    module = _load_driver("ctx_graph")
    # build_context imports the CallerContext contract — the component tree
    # rides sys.path (the same seam the driver-exec tests use).
    agent_service = Path(__file__).resolve().parents[2] / "components" / "agent-service"
    monkeypatch.syspath_prepend(str(agent_service))
    monkeypatch.setenv("EVAL_DEFAULT_GRAPH", "GRAPH_VENUE")
    graphless = module.build_context({"id": "c1", "query": "q"})
    assert graphless.authorized_graph_names == ("GRAPH_VENUE",)
    declared = module.build_context(
        {
            "id": "c2",
            "query": "q",
            "context": {"authorized_graph_names": ["RESTRICTED"]},
        }
    )
    assert declared.authorized_graph_names == ("RESTRICTED",)


def test_c_payload_uses_the_env_graph_for_a_graphless_case(monkeypatch):
    """The C driver's payload carries the same default — one setting, both
    legs."""
    monkeypatch.setenv("EVAL_DEFAULT_GRAPH", "GRAPH_VENUE")
    payload = drivers.c_payload_for_case({"id": "c1", "query": "q"}, deadline_ms=1000)
    assert payload["context"]["requested_graph_names"] == ["GRAPH_VENUE"]


def test_resolve_model_id_reads_both_client_spellings():
    """The deployed generation client reads its model id ASYNC (a bound
    coroutine method); a property-shaped client returns the value directly.
    A client with neither carries no id — None, never a crash (the bug that
    JSON-encoded a bound method into the resolved-env snapshot and killed
    the B leg's rows write)."""
    module = _load_driver("model_id")

    class AsyncClient:
        async def model_id(self):
            return "granite-4.1-8b"

    class PropertyClient:
        model_id = "granite-4.1-8b"

    class NoIdClient:
        pass

    assert module.resolve_model_id(AsyncClient()) == "granite-4.1-8b"
    assert module.resolve_model_id(PropertyClient()) == "granite-4.1-8b"
    assert module.resolve_model_id(NoIdClient()) is None
    assert module.resolve_model_id(None) is None


def test_the_c_run_propagates_its_own_traceparent():
    """The run's spans join the driver's trace — the exact handle on them.

    The agent's spans carry no run id (counters and ids only), so the
    propagated W3C trace id is the only exact way to fetch "this run's
    trace". Without it, a trace fetch could only guess out of a time
    window.
    """
    import urllib.request

    captured = {}

    class _FakeResponse:
        status = 200

        def read(self):
            return b""

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def __iter__(self):
            return iter(())

    def _fake_urlopen(request, timeout=None, context=None):
        captured["headers"] = dict(request.headers)
        captured["url"] = request.full_url
        return _FakeResponse()

    original = urllib.request.urlopen
    urllib.request.urlopen = _fake_urlopen
    try:
        stream = drivers.UrllibRunStream("http://agent/v1/runs", {"q": 1}, 5.0)
    finally:
        urllib.request.urlopen = original

    traceparent = captured["headers"].get("traceparent") or captured["headers"].get(
        "Traceparent"
    )
    assert traceparent, "the run request carries no traceparent"
    assert traceparent.startswith(f"00-{stream.trace_id}-")
    assert len(stream.trace_id) == 32
    assert len(stream.parent_span_id) == 16


def test_the_c_row_records_the_trace_id():
    """The row carries the trace its spans land in."""
    stream = FakeRunStream(events=[])
    row = drivers.run_one_case_c(
        {"id": "x", "query": "q"}, base_url="u", transport=FakeCTransport(stream)
    )
    assert row["trace_id"] == stream.trace_id


def test_the_config_b_driver_assembles_the_pipeline_it_ships(monkeypatch):
    """The driver's in-container assembly works.

    The driver is shipped into the container and executed there; nothing
    else calls ``build_pipeline``. A wiring break there (a factory that
    moved, a constructor that now demands a transport) leaves the whole
    config-B evaluation path dead while every suite stays green — this
    test is the guard for that.
    """
    from protocol import config_b_driver

    service_home = str(
        Path(__file__).resolve().parents[2] / "components" / "agent-service"
    )
    # The driver reads the path at import time: the constant is the seam.
    monkeypatch.setattr(config_b_driver, "AGENT_SERVICE_HOME", service_home)
    for knob in (
        "AGENT_RUN_MAX_STEPS",
        "AGENT_RUN_MAX_MODEL_CALLS",
        "AGENT_RUN_MAX_TOOL_CALLS",
        "AGENT_RUN_MAX_TOTAL_TOKENS",
        "AGENT_RUN_MAX_EVIDENCE_BYTES",
        "AGENT_RUN_MAX_WALL_CLOCK_SECONDS",
        "AGENT_TOOL_TIMEOUT_MS",
        "AGENT_TOOL_MAX_RESULTS",
        "AGENT_TOOL_MAX_RESULT_BYTES",
        "AGENT_VERDICT_JUDGE_TIMEOUT_MS",
    ):
        monkeypatch.setenv(knob, "5000")
    monkeypatch.setenv("VLLM_LLM_ENDPOINT", "http://llm.invalid")
    # The model id is pinned: the assembly resolves it without a discovery
    # call, so the test never reaches the network.
    monkeypatch.setenv("VLLM_LLM_MODEL_ID", "served-model")
    # The corpus door: the assembly refuses without it (ADR agentic-018 T5) -
    # the TEI endpoints are retrieval-service's configuration, not the agent's.
    monkeypatch.setenv("AGENT_RETRIEVAL_SERVICE_URL", "http://retrieval.invalid")
    # The documents' names: the driver resolves them through the document
    # repository's port, the way the governed path does.
    monkeypatch.setenv("AGENT_DOCREPO_URL", "http://docrepo.invalid")
    # The corpus bearer: the leg's document read is authorized, and the
    # driver REFUSES to run without it (an unauthorised leg measures
    # nothing — it would report itself ungrounded).
    monkeypatch.setenv("AGENT_PROBE_BEARER", "probe-bearer")
    monkeypatch.setenv("ARANGO_URL", "http://localhost:8529")
    monkeypatch.setenv("ARANGO_DB", "_system")
    # The audit key is REQUIRED (ADR-017 D4 as amended by R9): the run
    # evidence's digest and MAC have no key material without it, so the
    # assembly refuses. Constructed, never called — like the store.
    monkeypatch.setenv("AGENT_AUDIT_KEY", "bench-audit-key")
    # The admission lane is the STORE pool now (#2406, ADR-017 D7): the
    # assembly demands the lane collection at build. The driver is never
    # reached by a live store here: the client is constructed, not called,
    # and the handle answers the demand affirmatively (the lane's
    # conditional writes run only when the pipeline runs a case).
    monkeypatch.setattr(
        "arango.ArangoClient",
        lambda hosts, **kw: type(
            "C", (), {"db": lambda self, *a, **k: type("DB", (), {"has_collection": lambda self, name: True})()}
        )(),
        raising=False,
    )

    pipeline, model_id = config_b_driver.build_pipeline()

    assert model_id == "served-model"
    assert pipeline is not None
    # The lane and the transport are wired, not None: the core composes
    # nothing, so the driver supplies both.
    assert getattr(pipeline, "_lane", None) is not None
    assert getattr(pipeline, "_generation", None) is not None


def test_the_config_b_driver_refuses_a_leg_without_a_corpus_bearer(monkeypatch):
    """An unauthorised leg is NOT a measurement.

    The document read is authorized: without the bearer the repository
    refuses it, the leg resolves nothing, cites nothing and reports
    itself ungrounded — a false quality regression the E01 comparison
    would measure as one. The driver therefore refuses, instead of
    answering "ok" with no sources.
    """
    from protocol import config_b_driver

    monkeypatch.delenv(config_b_driver.BEARER_ENV_KEY, raising=False)

    with pytest.raises(ValueError) as refusal:
        config_b_driver.resolve_bearer()

    assert config_b_driver.BEARER_ENV_KEY in str(refusal.value)
    # And the refusal reaches the rows: the case fails, it does not
    # measure.
    with pytest.raises(ValueError):
        config_b_driver.resolve_bearer()


# ---------------------------------------------------------------------------
# The untested arms (epic-4-retro A5): the branches no other test drives
# ---------------------------------------------------------------------------


def test_config_a_refuses_a_stated_nonzero_missed_or_unmapped_count(tmp_path):
    """The reference fail-fast's two arms beyond 'does not state': a report
    that STATES a missed trace or an unmapped chunk key is a partial
    measurement — the reference refuses naming the count, never records a
    baseline over it."""
    set_path = _a_set_file(tmp_path)

    def missed_runner(gold, out, seed, env_extra=None):
        report = {"aggregate": {"recall": 0.9}, "n_missed_traces": 1, "n_unmapped_chunk_keys": 0}
        out.write_text(json.dumps(report), encoding="utf-8")
        return report

    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_a(set_path, tmp_path / "out1", seed=7, runner=missed_runner)
    assert "missed 1 trace" in str(failed.value)
    # The refusal precedes the rows write: nothing is recorded over a
    # partial measurement (a reorder mutation would leave a rows file).
    assert not (tmp_path / "out1" / "config-a.rows.json").exists()

    def unmapped_runner(gold, out, seed, env_extra=None):
        report = {"aggregate": {"recall": 0.9}, "n_missed_traces": 0, "n_unmapped_chunk_keys": 2}
        out.write_text(json.dumps(report), encoding="utf-8")
        return report

    with pytest.raises(drivers.DriverError) as failed:
        drivers.run_config_a(set_path, tmp_path / "out2", seed=7, runner=unmapped_runner)
    assert "unmapped chunk key" in str(failed.value)


def test_default_a_query_redrives_once_on_403_after_a_forced_refresh(monkeypatch):
    """The capture's bearer mirror (epic-4-retro A5's re-drive arm): a 401/403
    answer forces ONE refresh and re-drives ONCE — an expired token must not
    read as an A-leg regression. A status outside the pair never triggers the
    forced refresh, and a venue without refresh configured keeps the 403."""
    import sys
    import types

    stub = types.ModuleType("run_eval")
    calls = {"drive": 0, "refresh": []}

    def drive_query(entry):
        calls["drive"] += 1
        if calls["drive"] == 1:
            return ("t0", '{"answer": "stale"}', 403)
        return ("t0", '{"answer": "fresh"}', 200)

    def maybe_refresh(force=False):
        calls["refresh"].append(force)
        return True

    stub._maybe_refresh_token = maybe_refresh
    stub._refresh_configured = lambda: True
    stub.drive_query = drive_query
    stub._extract_answer = lambda body: json.loads(body).get("answer")
    monkeypatch.setitem(sys.modules, "run_eval", stub)

    row = drivers._default_a_query({"id": "c1"})
    assert calls["drive"] == 2
    assert calls["refresh"] == [False, True]  # the TTL-bounded one, then the forced one
    assert row == {"http_status": 200, "body": '{"answer": "fresh"}', "answer": "fresh"}

    # A status outside the auth pair: ONE drive, no forced refresh. 200 and
    # 500 both — the pair is (401, 403), not "not 200".
    for status, payload in ((200, '{"answer": "ok"}'), (500, '{"error": "boom"}')):
        calls["drive"] = 0
        calls["refresh"] = []

        def drive_status(entry, _status=status, _payload=payload):
            calls["drive"] += 1
            return ("t0", _payload, _status)

        stub.drive_query = drive_status
        row = drivers._default_a_query({"id": "c1"})
        assert calls["drive"] == 1 and calls["refresh"] == [False]
        assert row["http_status"] == status

    # A failed forced refresh keeps the 403: the re-drive is gated on the
    # refresh actually landing, not attempted.
    stub._refresh_configured = lambda: True
    calls["drive"] = 0
    calls["refresh"] = []
    stub.drive_query = drive_query  # the 403-then-200 double again
    stub._maybe_refresh_token = lambda force=False: False
    row = drivers._default_a_query({"id": "c1"})
    assert calls["drive"] == 1
    assert row["http_status"] == 403
    stub._maybe_refresh_token = maybe_refresh

    # Refresh not configured: the 403 stands, no re-drive (the venue without
    # the anchor's refresh configuration answers 401 where the anchor would
    # too — the mirror is gated, never unconditional).
    stub._refresh_configured = lambda: False
    calls["drive"] = 0
    calls["refresh"] = []
    stub.drive_query = drive_query  # the 403-then-200 double again
    row = drivers._default_a_query({"id": "c1"})
    assert calls["drive"] == 1
    assert calls["refresh"] == [False]
    assert row["http_status"] == 403


# ---------------------------------------------------------------------------
# The config-C leg's caller bearer (#2369)
#
# The run ingress authenticates the caller's own bearer (ADR agentic-015
# Decision 2). The body carries that bearer and NO other identity.
# ---------------------------------------------------------------------------


def test_config_c_carries_the_caller_bearer_on_the_wire(tmp_path):
    """The run body carries the bearer; the caller label stays the case's own."""
    case = {"id": "q1", "query": "What?", "case_class": "answerable"}
    transport = FakeCTransport(FakeRunStream(events=_answered_events()))
    drivers.run_one_case_c(
        case, base_url="http://agent:8000", transport=transport, bearer="Bearer the-token"
    )
    sent = transport.requests[0]["payload"]
    assert sent["bearer"] == "Bearer the-token"
    # The bearer IS the credential (#2502): the body carries no identity.
    assert "user_id" not in sent["context"]


def test_config_c_without_a_bearer_sends_none(tmp_path):
    """No realm bearer reachable: the body carries none and the seam refuses
    the run; the row records the honest refusal."""
    case = {"id": "q1", "query": "What?", "case_class": "answerable"}
    transport = FakeCTransport(FakeRunStream(events=_answered_events()))
    drivers.run_one_case_c(case, base_url="http://agent:8000", transport=transport, bearer="")
    sent = transport.requests[0]["payload"]
    assert "bearer" not in sent


def test_config_c_records_a_401_as_the_seams_answer(tmp_path):
    """The bearer's refresh-and-retry lives in the eval caller (the layer
    that owns the token machinery); the protocol driver is bearer-agnostic
    and records a 401 as it stands."""
    refused = FakeRunStream(status=401, error_body={"error": "unauthorized"})

    class OneStream:
        def __init__(self):
            self.requests = []

        def open_run(self, url, payload, timeout, verify_tls=False):
            self.requests.append(payload)
            return refused

    transport = OneStream()
    case = {"id": "q1", "query": "What?", "case_class": "answerable"}
    row = drivers.run_one_case_c(case, base_url="http://agent:8000", transport=transport, bearer="Bearer a-token")
    assert len(transport.requests) == 1
    assert row["outcome"] == "http_error"
    assert row["error"] == {"error": "unauthorized"}
