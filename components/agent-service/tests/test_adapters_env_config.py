# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The model-endpoint config: the venue's own TLS and credential conventions.

The self-signed GPU gateway answers 401 without the deployment's bearer and
dies on httpx's verifying default — the venue's own knobs
(``OPEA_SSL_SKIP_VERIFY``, ``OPENAI_API_KEY``/``VLLM_API_KEY``) are the
convention every other client of that gateway reads (the
search capability's first live run exposed both)."""

import pytest

from capabilities.adapters.env_config import ArangoConfig, ModelEndpointConfig


def test_tls_verify_defaults_on_and_reads_the_venue_skip_knob():
    assert ModelEndpointConfig.load({}).tls_verify is True
    assert ModelEndpointConfig.load({"OPEA_SSL_SKIP_VERIFY": "1"}).tls_verify is False
    assert ModelEndpointConfig.load({"OPEA_SSL_SKIP_VERIFY": "0"}).tls_verify is True


def test_bearer_prefers_openai_key_then_vllm_key_then_empty():
    both = ModelEndpointConfig.load({"OPENAI_API_KEY": "a", "VLLM_API_KEY": "b"})
    assert both.bearer == "a"
    vllm_only = ModelEndpointConfig.load({"VLLM_API_KEY": "b"})
    assert vllm_only.bearer == "b"
    assert ModelEndpointConfig.load({}).bearer == ""


# ---------------------------------------------------------------------
# The two databases (ADR-017 D2)
# ---------------------------------------------------------------------


def test_the_corpus_database_defaults_to_the_credential_database():
    # One database named = the single-database posture: the corpus reads
    # and the store writes the same handle.
    config = ArangoConfig.load({"ARANGO_DB": "genie-ai"})
    assert config.database == "genie-ai"
    assert config.corpus_database == "genie-ai"


def test_the_corpus_database_is_named_on_its_own():
    # The separated posture: the credential's home (the run store) and the
    # corpus are different databases on the same server.
    config = ArangoConfig.load(
        {"ARANGO_URL": "http://arango.invalid:8529", "ARANGO_DB": "genie-agent", "CORPUS_ARANGO_DB": "genie-ai"}
    )
    assert config.database == "genie-agent"
    assert config.corpus_database == "genie-ai"
    # One server, two databases: the URL is one knob, never per database.
    assert config.url == "http://arango.invalid:8529"


# ---------------------------------------------------------------------
# The search-mode refusal (#2425)
# ---------------------------------------------------------------------


def test_the_search_mode_refusal_names_the_remedy():
    """The refusal is the only signal a compose deployment gets.

    The chart refuses the same combination at render; compose has no render
    step, so the adapter's boot error is the whole message the operator
    receives. It must name the knob, the value the lane serves, and where
    the hybrid behavior actually lives — a refusal that only says "wrong
    value" leaves the operator guessing.
    """
    with pytest.raises(ValueError) as excinfo:
        ArangoConfig.load({"RETRIEVER_ARANGO_SEARCH_MODE": "hybrid"})
    message = str(excinfo.value)
    assert "RETRIEVER_ARANGO_SEARCH_MODE" in message
    assert "vector" in message
    assert "RETRIEVER_HYBRID_RETRIEVAL_ENABLED" in message
