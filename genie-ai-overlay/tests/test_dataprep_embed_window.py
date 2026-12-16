# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Tests for the embed-window discovery, clamp, arm-time refusal, and the
per-concept embed-failure classification (#2844).

The embed path had no equivalent of the LLM context path's served-window
discovery: chunks were sized against a static DATAPREP_CHUNK_SIZE default
(500 tokens) that assumes a >=512-token embed cap after the context prefix,
and TEI's own 512-token max_input_length rejected every over-limit chunk
(422) — the batch's graph insertion died, the concept retracted, and the
drain settled "serving partial" with no per-concept reason anywhere.

Four behaviors pinned here:
1. the embed window derives from the backend (TEI /info probe), with an
   operator override above it — never a hard-coded limit;
2. chunk sizes are CLAMPED ceilings against the derived window (chunk +
   prefix must fit cap - margin);
3. a kick is refused when the window is unusable (discovery failed with no
   override, or the window cannot hold a minimum chunk) — fail fast instead
   of running and retracting the corpus;
4. an embed 422 classifies into (class, cap, measured) for the per-concept
   failure surface.
"""

from unittest.mock import patch

import pytest

import dataprep.genieai_dataprep_arangodb as dp_module
from core import embedding_backend as eb


@pytest.fixture(autouse=True)
def _fresh_probe_cache():
    # The /info probe is TTL-cached per endpoint; tests must not observe each
    # other's cached answers.
    eb._MAX_INPUT_CACHE.clear()
    yield
    eb._MAX_INPUT_CACHE.clear()


class TestTeiMaxInputProbe:
    def test_parses_info_route(self):
        # TEI answers GET /info with max_input_length among the fields.
        with patch.object(eb, "_http_get_json", return_value={"max_input_length": 512}) as probe:
            assert eb.get_max_input_length("http://tei:80") == 512
        assert probe.call_args[0][0] == "http://tei:80/info"

    def test_missing_field_answers_none(self):
        with patch.object(eb, "_http_get_json", return_value={"max_batch_size": 32}):
            assert eb.get_max_input_length("http://tei:80") is None

    def test_connection_failure_answers_none(self):
        with patch.object(eb, "_http_get_json", side_effect=OSError("refused")):
            assert eb.get_max_input_length("http://tei:80") is None

    def test_result_is_ttl_cached(self):
        with patch.object(eb, "_http_get_json", return_value={"max_input_length": 512}) as probe:
            assert eb.get_max_input_length("http://tei-cache:80") == 512
            assert eb.get_max_input_length("http://tei-cache:80") == 512
        assert probe.call_count == 1


class TestResolveEmbedWindow:
    def test_override_wins_and_is_authoritative(self):
        with patch.object(dp_module, "DATAPREP_EMBED_MAX_INPUT_LENGTH", 256):
            assert dp_module.resolve_embed_window("http://tei:80") == (256, True)

    def test_probe_wins_when_no_override(self):
        with (
            patch.dict("os.environ", {"DATAPREP_EMBED_MAX_INPUT_LENGTH": ""}),
            patch.object(dp_module, "get_max_input_length", return_value=512),
        ):
            assert dp_module.resolve_embed_window("http://tei:80") == (512, True)

    def test_no_answer_is_not_authoritative(self):
        with (
            patch.dict("os.environ", {"DATAPREP_EMBED_MAX_INPUT_LENGTH": ""}),
            patch.object(dp_module, "get_max_input_length", return_value=None),
        ):
            assert dp_module.resolve_embed_window("http://tei:80") == (None, False)


class TestClampChunkSize:
    def test_configured_below_cap_passes_through(self):
        assert dp_module.clamp_chunk_size(400, 512) == 400

    def test_configured_above_cap_is_clamped_by_the_margin(self):
        # 500-token chunks + the context prefix measured 516 > 512 — the cap
        # minus the margin is the ceiling, never the configured pin.
        assert dp_module.clamp_chunk_size(500, 512) == 512 - dp_module.EMBED_INPUT_MARGIN

    def test_docx_and_xlsx_clamp_the_same_way(self):
        assert dp_module.clamp_chunk_size(1000, 512) == 512 - dp_module.EMBED_INPUT_MARGIN
        assert dp_module.clamp_chunk_size(1500, 512) == 512 - dp_module.EMBED_INPUT_MARGIN

    def test_unusable_window_answers_none(self):
        # A window that cannot hold a minimum chunk is not clampable — the
        # caller refuses the kick instead of chunking garbage.
        assert dp_module.clamp_chunk_size(500, dp_module.EMBED_MIN_CHUNK_TOKENS) is None

    def test_unknown_window_answers_none(self):
        assert dp_module.clamp_chunk_size(500, None) is None


class TestKickRefusal:
    def test_non_authoritative_window_refuses_the_kick(self):
        # Discovery failed and no operator override: refuse instead of running
        # and retracting the corpus on a guessed window.
        with (
            patch.object(dp_module, "resolve_embed_window", return_value=(None, False)),
            pytest.raises(dp_module.EmbedWindowUnusableError) as err,
        ):
            dp_module.ensure_embed_window_usable("http://tei:80")
        assert "DATAPREP_EMBED_MAX_INPUT_LENGTH" in str(err.value)

    def test_unusable_window_refuses_the_kick(self):
        with (
            patch.object(dp_module, "resolve_embed_window", return_value=(64, True)),
            pytest.raises(dp_module.EmbedWindowUnusableError),
        ):
            dp_module.ensure_embed_window_usable("http://tei:80")

    def test_usable_window_passes(self):
        with patch.object(dp_module, "resolve_embed_window", return_value=(512, True)):
            assert dp_module.ensure_embed_window_usable("http://tei:80") == 512 - dp_module.EMBED_INPUT_MARGIN


class TestEmbedFailureClassification:
    def test_tei_422_message_classifies(self):
        msg = (
            "HfHubHTTPError: 422 Client Error: Unprocessable Entity for url: .../embed\n"
            "Input validation error: `inputs` must have less than 512 tokens. Given: 516"
        )
        cls, cap, measured = dp_module.classify_embed_failure(msg)
        assert cls == "embed_input_too_long"
        assert cap == 512
        assert measured == 516

    def test_unrelated_failure_answers_none(self):
        assert dp_module.classify_embed_failure("connection reset by peer") == (None, None, None)

    def test_the_empty_graph_refusal_names_the_class_and_the_numbers(self):
        # The per-concept surface: the refusal message the meta row carries
        # must name the class, the cap and the measured length — not just the
        # raw 422 text.
        msg = "Input validation error: `inputs` must have less than 512 tokens. Given: 516"
        rendered = dp_module.render_embed_failure(msg)
        assert "embed_input_too_long" in rendered
        assert "512" in rendered and "516" in rendered
