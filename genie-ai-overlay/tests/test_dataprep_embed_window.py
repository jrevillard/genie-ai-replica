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


@pytest.fixture(autouse=True)
def _fresh_warn_once_keys():
    # The warn-once set is process-lifetime state; tests must not observe
    # each other's warnings.
    dp_module._WINDOW_WARNED.clear()
    yield
    dp_module._WINDOW_WARNED.clear()


class _RecordingEmbeddings:
    """A stand-in for the comps/langchain embed client: records every input
    it is handed, on the sync and the async surfaces."""

    def __init__(self):
        self.docs = None
        self.query = None
        self.async_docs = None
        self.async_query = None

    def embed_documents(self, texts):
        self.docs = list(texts)
        return [[len(t)] for t in texts]

    def embed_query(self, text):
        self.query = text
        return [len(text)]

    async def aembed_documents(self, texts):
        self.async_docs = list(texts)
        return [[len(t)] for t in texts]

    async def aembed_query(self, text):
        self.async_query = text
        return [len(text)]


class TestEmbedInputCapper:
    """The non-chunk embed inputs are bounded against the discovered window
    (#2848). The chunk leg is clamped at kick, but the contextual prefix
    riding a chunk and the graph node/edge descriptions the extraction LLM
    wrote both reach the endpoint unbounded — every embed input rides through
    the ONE embeddings client, so the capper at that client is the bound:
    strings over the window ceiling are truncated before the HTTP call."""

    CEILING = (512 - dp_module.EMBED_INPUT_MARGIN) * dp_module.EMBED_CHARS_PER_TOKEN

    def test_documents_over_the_ceiling_are_truncated_head_kept(self):
        # Leg 2 shape: add_graph_documents embeds each node/edge description
        # verbatim — the extraction LLM's output is never bounded by
        # DATAPREP_CHUNK_SIZE. The capper truncates to the ceiling, keeping
        # the head (the description is content in full).
        inner = _RecordingEmbeddings()
        capper = dp_module.EmbedInputCapper(inner)
        with patch.object(dp_module, "resolve_embed_window", return_value=512):
            out = capper.embed_documents(["d" * 600, "short"])
        assert out == [[self.CEILING], [5]]
        assert inner.docs[0] == "d" * self.CEILING
        assert inner.docs[1] == "short"

    def test_query_over_the_ceiling_is_truncated(self):
        # Leg 1 shape: the contextualized text (<context>\n\n<chunk>) rides
        # embed_query/embed_documents with the prefix LEADING the string; a
        # long context plus a clamped chunk exceeds the cap the chunk clamp
        # alone cannot see.
        inner = _RecordingEmbeddings()
        capper = dp_module.EmbedInputCapper(inner)
        contextualized = ("context. " * 80) + "chunk body"
        with patch.object(dp_module, "resolve_embed_window", return_value=512):
            out = capper.embed_query(contextualized)
        assert out == [self.CEILING]
        assert inner.query == contextualized[: self.CEILING]
        assert len(inner.query) == self.CEILING

    def test_inputs_at_or_under_the_ceiling_pass_byte_identical(self):
        inner = _RecordingEmbeddings()
        capper = dp_module.EmbedInputCapper(inner)
        with patch.object(dp_module, "resolve_embed_window", return_value=512):
            capper.embed_documents(["a" * self.CEILING, "tiny"])
        assert inner.docs == ["a" * self.CEILING, "tiny"]

    def test_async_surfaces_cap_too(self):
        # langchain's async methods are first-class on the OpenAIEmbeddings
        # backend (the ROCm profile) — the capper covers them, not just the
        # sync surface the TEI path uses.
        inner = _RecordingEmbeddings()
        capper = dp_module.EmbedInputCapper(inner)
        with patch.object(dp_module, "resolve_embed_window", return_value=512):
            import asyncio

            out_docs = asyncio.run(capper.aembed_documents(["z" * 600]))
            out_query = asyncio.run(capper.aembed_query("q" * 600))
        assert out_docs == [[self.CEILING]]
        assert inner.async_docs[0] == "z" * self.CEILING
        assert out_query == [self.CEILING]
        assert inner.async_query == "q" * self.CEILING

    def test_unknown_window_passes_through_with_one_warning(self):
        # The kick gate already refused unknown windows at ingest; a mid-pass
        # discovery loss must NOT guess a cap (it would truncate good
        # content) — pass through, warn once, and the classified 422 surface
        # still catches an over-cap input.
        inner = _RecordingEmbeddings()
        capper = dp_module.EmbedInputCapper(inner)
        with patch.object(dp_module, "resolve_embed_window", return_value=None):
            out = capper.embed_documents(["x" * 100000])
            capper.embed_documents(["y" * 100000])
        assert out == [[100000]]  # passed through untruncated, both calls
        assert inner.docs[0] == "y" * 100000
        assert len([k for k in dp_module._WINDOW_WARNED if k.startswith("embed-capper|")]) == 1

    def test_operator_override_caps_when_discovery_fails(self):
        # DATAPREP_EMBED_MAX_INPUT_LENGTH wins over a failed probe (the same
        # two-tier resolution the chunk clamp reads) — the capper uses the
        # ONE resolve_embed_window, never its own probe.
        inner = _RecordingEmbeddings()
        capper = dp_module.EmbedInputCapper(inner)
        with (
            patch.object(dp_module, "DATAPREP_EMBED_MAX_INPUT_LENGTH", 512),
            patch.object(dp_module, "_probe_active_embed_window", return_value=None),
        ):
            out = capper.embed_documents(["x" * 600])
        assert out == [[self.CEILING]]


class TestGraphBatchSizeRead:
    """DATAPREP_GRAPH_BATCH_SIZE is read through ONE tolerant, clamped parser
    (#2813): the phase's batch split and the derived-budget arithmetic cannot
    disagree, and a hand-set garbage value (0, negative, non-numeric) cannot
    crash the ingest — it is a divisor and a range step."""

    def test_unset_runs_the_default(self, monkeypatch):
        monkeypatch.delenv("DATAPREP_GRAPH_BATCH_SIZE", raising=False)
        assert dp_module._graph_batch_size() == 10

    def test_zero_clamps_to_one(self, monkeypatch):
        monkeypatch.setenv("DATAPREP_GRAPH_BATCH_SIZE", "0")
        assert dp_module._graph_batch_size() == 1

    def test_negative_clamps_to_one(self, monkeypatch):
        monkeypatch.setenv("DATAPREP_GRAPH_BATCH_SIZE", "-3")
        assert dp_module._graph_batch_size() == 1

    def test_non_numeric_falls_back_to_the_default(self, monkeypatch):
        monkeypatch.setenv("DATAPREP_GRAPH_BATCH_SIZE", "10x")
        assert dp_module._graph_batch_size() == 10

    def test_empty_falls_back_to_the_default(self, monkeypatch):
        # compose injects unset vars as empty strings.
        monkeypatch.setenv("DATAPREP_GRAPH_BATCH_SIZE", "")
        assert dp_module._graph_batch_size() == 10

    def test_positive_value_runs_as_set(self, monkeypatch):
        monkeypatch.setenv("DATAPREP_GRAPH_BATCH_SIZE", "7")
        assert dp_module._graph_batch_size() == 7

    def test_invalid_value_warns_once_naming_the_knob(self, monkeypatch):
        monkeypatch.setenv("DATAPREP_GRAPH_BATCH_SIZE", "0")
        dp_module._graph_batch_size()
        dp_module._graph_batch_size()
        assert len([k for k in dp_module._WINDOW_WARNED if k.startswith("graph-batch-size|")]) == 1

    def test_budget_arithmetic_reads_the_same_value(self, monkeypatch):
        # The #2813 disagreement: the startup warning reported the clamped
        # value while the phase crashed on the raw one. One parser — the
        # arithmetic's batch count IS the phase's.
        monkeypatch.setenv("DATAPREP_GRAPH_BATCH_SIZE", "0")
        batch_size, batches, _waves, _worst = dp_module._graph_reference_arithmetic()
        assert batch_size == dp_module._graph_batch_size() == 1
        assert batches == dp_module._PHASE_REFERENCE_CHUNKS  # no ZeroDivisionError

    def test_budget_arithmetic_survives_a_typo(self, monkeypatch):
        monkeypatch.setenv("DATAPREP_GRAPH_BATCH_SIZE", "10x")
        batch_size, _b, _w, _worst = dp_module._graph_reference_arithmetic()
        assert batch_size == 10  # no ValueError
