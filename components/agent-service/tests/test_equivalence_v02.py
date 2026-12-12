# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The behavioral-equivalence suite: the recorded fixtures vs the implementation.

DATA-DRIVEN: every assertion reads its expectation from
``docs/baselines/v02-opea-query-path-contract.fixtures.json``. The port's
CORPUS-reading behaviors moved behind retrieval-service (ADR agentic-018
T5), and their equivalence cases went with the adapters - the service's
own suite pins them against the same record
(``components/retrieval-service/tests/test_parity_legacy_retriever.py``).
This suite keeps the fixture structure integrity, the deviation table and
the PREPARATION behaviors, which stay with the agent.
"""

import asyncio
import json
from pathlib import Path

import pytest
from conftest import BASELINES_FIXTURES, PreparationFakeTransport, peer_missing, preparation_model_entry

from capabilities.contract import QueryPreparationStatus
from preparation import PreparationConfig, QueryPreparer
from preparation.registry import LanguageRegistry
from preparation.translation import TranslationClient

FIXTURES = BASELINES_FIXTURES

# The recorded contract IS this suite's subject: a checkout without the
# baselines file skips whole (#2309).
pytestmark = pytest.mark.skipif(
    peer_missing(FIXTURES),
    reason="the baselines fixtures are absent from this checkout (component-only layout)",
)

# The module body derives its constants from the recorded values; a
# checkout without the file derives nothing (the skip above keeps every
# test from running on empty placeholders).
if FIXTURES is not None:
    FIXTURE_DATA = json.loads(FIXTURES.read_text())
    EXPECTATIONS = FIXTURE_DATA["expectations"]
    BEHAVIORS = EXPECTATIONS["behaviors"]
    PREPARATION = EXPECTATIONS["preparation"]
    MEASURED = FIXTURE_DATA["measured"]
else:
    FIXTURE_DATA = EXPECTATIONS = BEHAVIORS = PREPARATION = MEASURED = {}

# The recorded behavior catalog — the exact 14 blocks the record defines.
RECORDED_BEHAVIORS = (
    "dense_retrieval",
    "bm25_lexical_leg",
    "rrf_fusion",
    "label_filter",
    "defense_in_depth_post_filter",
    "file_id_enrichment",
    "cap1_identity_join",
    "provenance_attach",
    "graph_traversal",
    "fanout",
    "routing",
    "query_instruction",
    "reranking_evidence_selection",
    "reranker_down",
)

# The behaviors the port deliberately does NOT implement, pinned as
# recorded deviations. THE TABLE IS THE CONTRACT: each entry names the
# recorded behavior, the recorded scope line that stands, and what the port
# does instead — so a review reads the deviation from the table alone.
DEVIATIONS = {
    "graph_traversal": (
        "The deployed traversal stage rewrites each surviving chunk's text "
        "with the RELATED INFORMATION neighbourhood. The port implements NO "
        "traversal: the recorded scope line stands, the chunk text "
        "reaches the reranker and the prompt verbatim, and no GRAPH_LINKS_TO "
        "query ever executes."
    ),
    "fanout": (
        "The deployed multi-graph fan-out (the encoded carrier, per-graph "
        "legs with timeouts and candidate caps, second-level cross-graph "
        "RRF) is not implemented. The port iterates the TRUSTED CALLER "
        "CONTEXT's authorized graphs serially and reranks the union once — "
        "the carrier machinery has no authorized-graph semantics and stays "
        "unported."
    ),
    "routing": (
        "The deployed graph-routing gate (head selection, forbidden tags, "
        "chunk competition, degraded fallback to the full carrier) is not "
        "implemented. Graph selection is the caller context's authorized "
        "set; no routing probe runs."
    ),
    "provenance_attach": (
        "Two layers deviate. The deployed ``_attach_provenance`` decorates "
        "each result dict with graph_name/repo_id/concept_id envelope "
        "fields; the port carries identity in the CONTRACT's provenance "
        "types (LegacyFileProvenance without a marker; OkfConceptProvenance "
        "with the okf-concept marker) — the envelope fields are not "
        "replicated, and graph attribution rides the leg's own scope. And "
        "the deployed retriever serves a chunk with no derivable file_id "
        "unattributed while chatqna drops it later, at citation assembly; "
        "the port drops it EARLIER, at the capability's hit minting: the "
        "executor and the no-agent citation mapping both read the same "
        "hits, so an unresolvable identity cannot surface anywhere. The "
        "early drop costs the chunk its TEXT as well as its citation — "
        "the port's answer loses that evidence, where the deployed answer "
        "keeps it — and a selection of unresolvable candidates abstains "
        "with ``no_resolvable_candidates``, where the deployed path answers "
        "over the degraded evidence."
    ),
}


def behavior(name: str) -> dict:
    return BEHAVIORS[name]


def recorded_env(source: str = "retriever") -> dict:
    """The deployed env of one container, as the venue carried it."""
    return dict(MEASURED["deployed_env"][source])


def chatqna_knobs(block: str) -> dict:
    return behavior(block).get("deployed_knobs", {}).get("chatqna", {})


# ---------------------------------------------------------------------
# The fake seams (the established shapes)
# ---------------------------------------------------------------------


# ---------------------------------------------------------------------
# Fixture structure integrity — a missing/renamed/emptied block fails loudly
# ---------------------------------------------------------------------


def test_every_recorded_behavior_block_is_present_and_populated():
    """The 14 recorded blocks exist under their recorded names, each with a
    title, a non-empty expected_output and code references."""
    assert tuple(sorted(BEHAVIORS.keys())) == tuple(sorted(RECORDED_BEHAVIORS))
    for name in RECORDED_BEHAVIORS:
        block = BEHAVIORS[name]
        assert block.get("title"), name
        expected = block.get("expected_output")
        assert isinstance(expected, dict) and expected, f"{name}: the expected_output block is missing or empty"
        assert block.get("code"), f"{name}: the code references are missing"


def test_preparation_block_is_present_and_populated():
    assert PREPARATION.get("order"), "the preparation order is missing"
    assert set(PREPARATION["status_values"]) == {
        "translated",
        "passthrough_english",
        "passthrough_unknown_language",
        "fallback_timeout",
        "fallback_error",
    }
    assert len(PREPARATION["failure_classes"]) == 3
    assert {c["class"] for c in PREPARATION["failure_classes"]} == {
        "translator_unavailable",
        "oversized_input",
        "translation_returning_blank",
    }
    # The recorded per-class flags: only oversized_input abstains (422), the
    # other two degrade and still answer 200. A fixture edit that flips a
    # flag or a status must redden here, not silently diverge from the
    # behavior test_preparation_prepare.py pins.
    assert {c["class"]: (c["http_status"], c["abstains"]) for c in PREPARATION["failure_classes"]} == {
        "translator_unavailable": (200, False),
        "oversized_input": (422, True),
        "translation_returning_blank": (200, False),
    }
    assert PREPARATION["measured_budget"]["translation_char_budget"] == 11520
    assert PREPARATION["locales_source"] == "measured.preparation.locales"
    assert MEASURED["preparation"]["locales"], "the recorded locale samples are missing"


def test_the_deviation_table_names_recorded_behaviors_only():
    """Every pinned deviation is a REAL recorded behavior, and the ported
    surface is not in the table (a deviation that silently disappears means
    someone implemented the behavior without recording the decision)."""
    assert set(DEVIATIONS) <= set(RECORDED_BEHAVIORS)
    for name, text in DEVIATIONS.items():
        assert len(text) > 40, f"{name}: the deviation entry carries no recorded decision"


def test_the_provenance_deviation_states_what_the_early_drop_costs():
    """The port drops the unresolvable chunk earlier than the deployed
    path. The drop costs the answer the chunk's TEXT, and a selection of
    unresolvable candidates abstains where the deployed path answers. The
    table names both consequences — a reader must not have to infer them
    from the code."""
    text = DEVIATIONS["provenance_attach"]
    assert "TEXT" in text
    assert "no_resolvable_candidates" in text


# ---------------------------------------------------------------------
# Per-behavior assertions — the recorded expectations vs the implementation
# ---------------------------------------------------------------------


def _preparer():
    """A QueryPreparer wired to the RECORDED translation knobs, over the
    fake transport (window 8192 - the venue's measured translation window)."""
    env = dict(recorded_env("chatqna"))
    env["VLLM_TRANSLATION_ENDPOINT"] = MEASURED["deployed_env"]["chatqna"]["VLLM_TRANSLATION_ENDPOINT"]
    config = PreparationConfig.load(env)
    registry = LanguageRegistry(config.registry_path)
    transport = PreparationFakeTransport(
        {
            f"{config.translation_endpoint}/v1/models": preparation_model_entry(
                max_model_len=MEASURED["preparation"]["translation_window"], model_id=env["VLLM_TRANSLATION_MODEL_ID"]
            ),
            f"{config.translation_endpoint}/tokenize": (200, {"count": 40}),
            f"{config.translation_endpoint}/v1/chat/completions": (
                200,
                {
                    "choices": [
                        {
                            "message": {"content": "USER: How does the city of Geneva manage public transport?"},
                            "finish_reason": "stop",
                        }
                    ]
                },
            ),
        }
    )
    return QueryPreparer(config, registry, TranslationClient(config, registry, transport=transport))


def test_preparation_status_vocabulary_is_the_recorded_one():
    """The five recorded statuses are exactly the contract's enum."""
    recorded = set(PREPARATION["status_values"])
    assert recorded == {status.value for status in QueryPreparationStatus}


def test_preparation_order_detects_and_translates_to_english(seeded_langdetect):
    """The recorded order on a recorded locale: the French sample detects FR,
    translates to English, status translated — and the QUERY is the last
    USER segment of the TRANSLATED history. The detector is seeded for
    determinism (the sibling preparation suites' rule; production stays
    unseeded)."""
    locale = next(l for l in MEASURED["preparation"]["locales"] if l["locale"] == "fr")
    pytest.importorskip("langdetect")
    result = asyncio.run(_preparer().prepare([{"role": "user", "content": locale["sample"]}]))
    assert result.status is QueryPreparationStatus.TRANSLATED
    assert result.language == locale["history_language"]
    assert result.query is not None


def test_preparation_derived_char_budget_matches_the_measured_budget():
    """measured_budget.derivation: (window − 512) // 2 × 3 = 11520 on the
    venue's 8192-token window; MAX_TRANSLATION_CHARS unset → the 2000 code
    constant is only the fallback."""
    from preparation.bounds import derived_char_budget

    derivation = PREPARATION["measured_budget"]["derivation"]
    assert "(8192 - 512) // 2 * 3" in derivation
    assert "TRANSLATION_PROMPT_OVERHEAD_TOKENS" in derivation
    assert "TRANSLATION_CHARS_PER_TOKEN" in derivation
    config = PreparationConfig.load(dict(recorded_env("chatqna")))
    assert config.max_translation_chars == 2000  # the fallback
    assert derived_char_budget(8192, config) == 11520


# ---------------------------------------------------------------------
# The deviation table — the four non-ported behaviors, pinned as ABSENT
# ---------------------------------------------------------------------


def test_the_modules_aql_doubles_track_the_real_driver_signature():
    """Every ``execute`` double in this module carrying ``bind_vars`` must
    take it in the real driver's position — a double that takes it second
    would mask a positional bind-dict regression (see conftest helper)."""
    from conftest import assert_module_aql_fakes_faithful

    assert_module_aql_fakes_faithful(Path(__file__))
