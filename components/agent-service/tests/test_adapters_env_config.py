# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The model-endpoint config: the venue's own TLS and credential conventions.

The self-signed GPU gateway answers 401 without the deployment's bearer and
dies on httpx's verifying default — the venue's own knobs
(``MODEL_SSL_SKIP_VERIFY``, ``OPENAI_API_KEY``/``VLLM_API_KEY``) are the
convention every other client of that gateway reads (the
search capability's first live run exposed both)."""

from capabilities.adapters.env.env_config import ModelEndpointConfig


def test_tls_verify_defaults_on_and_reads_the_venue_skip_knob():
    assert ModelEndpointConfig.load({}).tls_verify is True
    assert ModelEndpointConfig.load({"MODEL_SSL_SKIP_VERIFY": "1"}).tls_verify is False
    assert ModelEndpointConfig.load({"MODEL_SSL_SKIP_VERIFY": "0"}).tls_verify is True
    assert ModelEndpointConfig.load({"OPEA_SSL_SKIP_VERIFY": "1"}).tls_verify is False
    assert ModelEndpointConfig.load({"MODEL_SSL_SKIP_VERIFY": "", "OPEA_SSL_SKIP_VERIFY": "1"}).tls_verify is False
    assert ModelEndpointConfig.load({"MODEL_SSL_SKIP_VERIFY": "0", "OPEA_SSL_SKIP_VERIFY": "1"}).tls_verify is True
