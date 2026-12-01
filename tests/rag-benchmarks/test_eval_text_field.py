# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The eval text-field default — the identity layer (raw, post-W1 finding).

The corpus identity must survive a re-ingest. The SERVED ``text`` column
carries the LLM-generated contextual-retrieval prefix, regenerated per
ingest — hashing it fingerprints the INGEST EVENT, not the corpus (measured
2026-12-01: a faithful re-seed of the #2162 corpus changed 7 of 11 served
texts byte-wise, moving the fingerprint). The RAW layer (``chunk_text`` —
the verbatim chunk, a deterministic function of the fixture + chunking
params) is the identity: the fingerprint collector, the anchor's key→hash
map and the gold matching all read the ONE default.

The #2153 lesson stands unchanged: the failure was MIXED identities (gold
matched on one layer, the anchor scoring on another → a silent all-zero
anchor). The single shared default makes mixing structurally impossible
across consumers, and a corpus that lacks the declared layer refuses the
run loudly instead of silently scoring zeros.
"""

import importlib
import sys
from pathlib import Path

import pytest

# The modules under test live in eval/ (the same insert drivers.py carries).
sys.path.insert(0, str(Path(__file__).resolve().parent / "eval"))


@pytest.fixture
def no_text_field_env(monkeypatch):
    monkeypatch.delenv("ARANGO_TEXT_FIELD", raising=False)


def test_run_eval_default_text_field_is_the_raw_layer(no_text_field_env):
    import run_eval

    module = importlib.reload(run_eval)
    assert module.TEXT_FIELD == "chunk_text"


def test_dump_chunks_default_text_field_is_the_raw_layer(no_text_field_env):
    import dump_chunks

    module = importlib.reload(dump_chunks)
    assert module.TEXT_FIELD == "chunk_text"


def test_match_gold_chunks_default_text_field_is_the_raw_layer(no_text_field_env, monkeypatch):
    """The gold matcher reads the same one home — its own argparse default
    must name the raw layer too, or a gold match pass could run on the served
    layer while the anchor scores on the raw one (the #2153 mixed-identity
    failure, reborn through a duplicated literal)."""
    import match_gold_chunks

    monkeypatch.setattr(sys, "argv", ["match_gold_chunks.py", "--gold-dataset", "gold.json"])
    args = match_gold_chunks.parse_args()
    assert args.chunk_text_field == "chunk_text"


def test_dump_chunks_fallback_retries_the_other_field(no_text_field_env, monkeypatch, capsys, tmp_path):
    """All-null rows under the raw-layer projection fall back to the served
    column (a corpus that predates the chunk_text write), with the warning
    naming the override."""
    import dump_chunks

    module = importlib.reload(dump_chunks)
    calls = []

    def fake_cursor(aql, bind_vars=None, **_):
        calls.append(aql)
        if "doc.text" in aql:
            return [{"key": "k1", "text": "served chunk", "labels": []}]
        return [{"key": "k1", "text": None, "labels": []}]

    monkeypatch.setattr(module, "cursor", fake_cursor)
    rows_by_call = []
    original = module._query_rows

    def spy(text_field):
        rows = original(text_field)
        rows_by_call.append(rows)
        return rows

    monkeypatch.setattr(module, "_query_rows", spy)
    module.main(out_path=str(tmp_path / "dump-probe.json"))
    assert len(calls) == 2
    assert "doc.chunk_text" in calls[0] and "doc.text" in calls[1]
    assert rows_by_call[1][0]["text"] == "served chunk"
    assert "ARANGO_TEXT_FIELD" in capsys.readouterr().err


def test_run_eval_map_refuses_a_corpus_missing_the_raw_layer(no_text_field_env, monkeypatch):
    """A chunk row without the declared identity layer must refuse the map
    build: the comprehension would silently drop the chunk, and every gold
    match against it would score zero while the run reports healthy."""
    import run_eval

    module = importlib.reload(run_eval)
    monkeypatch.setattr(
        module,
        "source_chunks",
        lambda *_a, **_k: [
            {"key": "k1", "text": "raw chunk one"},
            {"key": "k2", "text": None},  # the raw layer missing on this chunk
        ],
    )
    with pytest.raises(SystemExit) as excinfo:
        module.build_key_to_content_hash()
    message = str(excinfo.value)
    assert "chunk_text" in message
    assert "ARANGO_TEXT_FIELD" in message
