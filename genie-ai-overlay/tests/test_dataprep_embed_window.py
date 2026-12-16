# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Tests for the embed-window discovery, ceiling, arm-time refusal, and the
per-concept embed-failure classification (#2844).

The embed path had no equivalent of the LLM context path's served-window
discovery: chunks were sized against a static DATAPREP_CHUNK_SIZE default
(500 characters — which token-dense content measures as ~500 TOKENS) that
assumes a >=512-token embed cap after the context prefix, and TEI's own
512-token max_input_length rejected every over-limit chunk (422) — the
batch's graph insertion died, the concept retracted, and the drain settled
"serving partial" with no per-concept reason anywhere.

Five behaviors pinned here:
1. the embed window derives from the ACTIVE backend (tei → /info
   max_input_length; vllm → /v1/models max_model_len), with an operator
   override above it — never a hard-coded limit;
2. the chunk ceiling is one mechanism — embed_window_ceiling(window), which
   the gate delegates its unusable-window decision to and the ingest entry
   clamps its per-extension chunk size against (window − margin, in CHARS
   via the declared 1:1 chars-per-token ratio);
3. a kick is refused when the window is unusable (discovery failed with no
   override, or the window cannot hold a minimum chunk) — fail fast instead
   of running and retracting the corpus;
4. an embed-cap rejection classifies into (class, cap, measured) for the
   per-concept failure surface — the TEI and the vLLM shapes both;
5. a failed probe is never cached — a transient endpoint blip must not
   poison the TTL window and convert recoverable kicks into terminal
   refusals.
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


@pytest.fixture(autouse=True)
def _tei_backend(monkeypatch):
    # Default posture for these tests: the TEI backend is active (the compose
    # default). The vllm-backend tests override this explicitly.
    monkeypatch.setenv("EMBEDDING_BACKEND", "tei")
    monkeypatch.setenv("TEI_EMBEDDING_ENDPOINT", "http://tei:80")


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

    def test_a_failed_probe_is_not_cached(self):
        # A transient blip must not poison the TTL window: the very next call
        # re-probes, so a recovered endpoint answers immediately instead of
        # the kick refusals persisting for the cache lifetime.
        with patch.object(eb, "_http_get_json", side_effect=OSError("refused")):
            assert eb.get_max_input_length("http://tei-blip:80") is None
        with patch.object(eb, "_http_get_json", return_value={"max_input_length": 512}) as probe:
            assert eb.get_max_input_length("http://tei-blip:80") == 512
        assert probe.call_count == 1

    def test_digit_string_proxy_answer_is_accepted(self):
        # Proxies serialize numbers as digit strings — the shared coerce_int
        # stance (bools rejected, digit strings accepted).
        with patch.object(eb, "_http_get_json", return_value={"max_input_length": "512"}):
            assert eb.get_max_input_length("http://tei-proxy:80") == 512

    def test_a_boolean_is_never_a_cap(self):
        with patch.object(eb, "_http_get_json", return_value={"max_input_length": True}):
            assert eb.get_max_input_length("http://tei-bool:80") is None


class TestResolveEmbedWindow:
    def test_override_wins(self):
        with patch.object(dp_module, "DATAPREP_EMBED_MAX_INPUT_LENGTH", 256):
            assert dp_module.resolve_embed_window() == 256

    def test_probe_wins_when_no_override(self):
        with (
            patch.object(dp_module, "DATAPREP_EMBED_MAX_INPUT_LENGTH", 0),
            patch.object(dp_module, "get_max_input_length", return_value=512) as tei_probe,
        ):
            assert dp_module.resolve_embed_window() == 512
        assert tei_probe.call_args[0][0] == "http://tei:80"

    def test_no_answer_is_none(self):
        with (
            patch.object(dp_module, "DATAPREP_EMBED_MAX_INPUT_LENGTH", 0),
            patch.object(dp_module, "get_max_input_length", return_value=None),
        ):
            assert dp_module.resolve_embed_window() is None

    def test_vllm_backend_probes_the_pooling_endpoint_not_tei(self):
        # On EMBEDDING_BACKEND=vllm the TEI container is absent (the ROCm
        # profile) — probing TEI would refuse every kick against an endpoint
        # nobody embeds through. The vLLM window is discovered the same way
        # the LLM window is (/v1/models max_model_len).
        with (
            patch.object(dp_module, "DATAPREP_EMBED_MAX_INPUT_LENGTH", 0),
            patch.dict(
                "os.environ",
                {"EMBEDDING_BACKEND": "vllm", "EMBEDDING_VLLM_ENDPOINT": "http://vllm-emb:8000"},
            ),
            patch.object(dp_module, "get_max_model_len", return_value=4096) as vllm_probe,
            patch.object(dp_module, "get_max_input_length") as tei_probe,
        ):
            assert dp_module.resolve_embed_window() == 4096
        assert vllm_probe.call_args[0][0] == "http://vllm-emb:8000"
        tei_probe.assert_not_called()


class TestEmbedWindowCeiling:
    def test_window_below_default_is_not_clamped_up(self):
        # The ceiling is the WINDOW-derived cap: a small window yields a
        # smaller ceiling than the configured value — never larger.
        assert dp_module.embed_window_ceiling(512) == 512 - dp_module.EMBED_INPUT_MARGIN

    def test_larger_window_exceeds_configured(self):
        # On a bigger embedder the window binds nothing: the ceiling is far
        # above the shipped 500-char default (the per-extension overrides
        # keep their own values — the gate never folds the global default in).
        ceiling = (4096 - dp_module.EMBED_INPUT_MARGIN) * dp_module.EMBED_CHARS_PER_TOKEN
        assert dp_module.embed_window_ceiling(4096) == ceiling

    def test_unusable_window_answers_none(self):
        # A window that cannot hold a minimum chunk is not clampable — the
        # gate refuses the kick instead of chunking garbage.
        assert dp_module.embed_window_ceiling(dp_module.EMBED_MIN_CHUNK_TOKENS) is None

    def test_unknown_window_answers_none(self):
        assert dp_module.embed_window_ceiling(None) is None


class TestKickRefusal:
    def test_unknown_window_refuses_the_kick(self):
        # Discovery failed and no operator override: refuse instead of running
        # and retracting the corpus on a guessed window. The message names the
        # override knob and the endpoint the refusal probed.
        with (
            patch.object(dp_module, "resolve_embed_window", return_value=None),
            pytest.raises(dp_module.EmbedWindowUnusableError) as err,
        ):
            dp_module.ensure_embed_window_usable()
        assert "DATAPREP_EMBED_MAX_INPUT_LENGTH" in str(err.value)
        assert "http://tei:80" in str(err.value)

    def test_unusable_window_refuses_the_kick(self):
        with (
            patch.object(dp_module, "resolve_embed_window", return_value=64),
            pytest.raises(dp_module.EmbedWindowUnusableError),
        ):
            dp_module.ensure_embed_window_usable()

    def test_usable_window_returns_the_char_ceiling(self):
        with patch.object(dp_module, "resolve_embed_window", return_value=512):
            assert dp_module.ensure_embed_window_usable() == (
                (512 - dp_module.EMBED_INPUT_MARGIN) * dp_module.EMBED_CHARS_PER_TOKEN
            )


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

    def test_vllm_context_length_message_classifies(self):
        # The vLLM pooling backend (the ROCm profile's embedder) names the cap
        # and the requested length in its own shape.
        msg = (
            "BadRequestError: Error code: 400 - This model's maximum context length is 4096 tokens. "
            "However, you requested 5000 tokens in the input."
        )
        cls, cap, measured = dp_module.classify_embed_failure(msg)
        assert cls == "embed_input_too_long"
        assert cap == 4096
        assert measured == 5000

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
