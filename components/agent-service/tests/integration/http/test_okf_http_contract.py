# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The OKF tool connector as an HTTP contract against a REAL okf-server.

The connector is ``OkfAdapter``'s serving read
(``GET /api/okf/repos/:repo_id/concepts/:concept_id``): 200 is the card,
404/403 is "does not resolve", anything else is transient. This suite proves
those mappings against the deployed service's actual answers instead of a
fake transport.

It SELF-SKIPS without ``AGENT_OKF_TEST_URL`` (a developer without a stack is
not a failure). The unit lane collects it and always skips it (no URL there). The
shared ``test:integration`` job explicitly excludes this file (#3022): it serves
no okf-server HTTP surface, and standing one up (schema, realm scopes, a seeded
repo/concept) is out of scope for that lane. The exclusion is documented in
``.gitlab-ci.yml`` and the lane refuses any skipped test, so this suite never
self-skips silently inside CI; it runs where a real okf-server stack is provided
(a developer's or the venue's). Optional knobs, each an individual skip when
absent: ``AGENT_OKF_TEST_BEARER`` (a caller token), ``AGENT_OKF_TEST_CONCEPT``
(``<repo_id>/<concept_id>`` that exists).
"""

import asyncio
import os

import pytest

from capabilities.adapters.okf.okf import OkfAdapter
from capabilities.contract import TransientError

URL = os.environ.get("AGENT_OKF_TEST_URL")
BEARER = os.environ.get("AGENT_OKF_TEST_BEARER")
CONCEPT = os.environ.get("AGENT_OKF_TEST_CONCEPT")

pytestmark = pytest.mark.skipif(not URL, reason="AGENT_OKF_TEST_URL is unset: no real okf-server to contract against")


def adapter():
    return OkfAdapter(base_url=URL)


def read(repo_id, concept_id, bearer):
    return asyncio.run(adapter().fetch_concept(repo_id, concept_id, bearer))


def test_an_unauthenticated_read_never_returns_content():
    """The fail-closed shape: without a caller token the real service refuses
    (401 transient) or hides (403/404 -> None) - never a card. A transport
    failure or a 5xx is NOT an acceptable pass: it would prove nothing about
    the auth mapping."""
    try:
        concept = read("no-such-repo", "no-such-concept", None)
    except TransientError as failure:
        assert "status 401" in str(failure), failure
        return
    assert concept is None


def test_an_unknown_concept_under_a_bearer_does_not_resolve():
    if not BEARER:
        pytest.skip("AGENT_OKF_TEST_BEARER is unset: the authenticated contract cannot run")
    assert read("no-such-repo", "no-such-concept", BEARER) is None


def test_a_configured_concept_resolves_to_a_card():
    if not BEARER or not CONCEPT:
        pytest.skip("AGENT_OKF_TEST_BEARER / AGENT_OKF_TEST_CONCEPT unset: no known concept to resolve")
    repo_id, concept_id = CONCEPT.split("/", 1)
    card = read(repo_id, concept_id, BEARER)
    assert isinstance(card, dict)
    assert card
