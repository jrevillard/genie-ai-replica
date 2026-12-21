# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The document-repository connector as an HTTP contract against a REAL
document-repository.

The connector is ``DocRepoAdapter``'s metadata read (``GET /api/files/:id``):
200 is the file record (every envelope shape unwrapped), 404 is "does not
resolve", anything else is transient. This suite proves those mappings
against the deployed service's actual answers instead of a fake transport.

It SELF-SKIPS without ``AGENT_DOCREPO_TEST_URL``. The unit lane collects it and always
skips it (no URL there); the shared ``test:integration`` job runs it against its
real doc-repo container, with ``AGENT_DOCREPO_TEST_URL``/``_BEARER``/``_FILE_ID``
wired from the job's bootstrap, and its guard refuses any skipped test. The
optional knobs are each an individual skip when absent outside CI:
``AGENT_DOCREPO_TEST_BEARER`` (a caller token) and ``AGENT_DOCREPO_TEST_FILE_ID``
(an existing file id).
"""

import asyncio
import os

import pytest

from capabilities.adapters.docrepo.docrepo import DocRepoAdapter
from capabilities.contract import TransientError

URL = os.environ.get("AGENT_DOCREPO_TEST_URL")
BEARER = os.environ.get("AGENT_DOCREPO_TEST_BEARER")
FILE_ID = os.environ.get("AGENT_DOCREPO_TEST_FILE_ID")

pytestmark = pytest.mark.skipif(
    not URL, reason="AGENT_DOCREPO_TEST_URL is unset: no real document-repository to contract against"
)


def adapter():
    return DocRepoAdapter(base_url=URL)


def read(file_id, bearer):
    return asyncio.run(adapter().fetch_metadata(file_id, bearer))


def test_an_unauthenticated_read_never_returns_metadata():
    """The fail-closed shape: without a caller token the real service refuses
    with its auth answer - never a file record. The configured file is
    targeted when known so an existing record cannot leak; a 404 does not pass
    as a refusal, and a transport failure or a 5xx is not an acceptable pass:
    it would prove nothing about the mapping. ``AGENT_DOCREPO_TEST_URL`` must
    name the document-repository service itself: an edge that refuses every
    unauthenticated request would satisfy this check without proving the
    service's own authentication."""
    try:
        read(FILE_ID or "no-such-file", None)
    except TransientError as failure:
        assert "status 401" in str(failure) or "status 403" in str(failure), failure
        return
    pytest.fail("unauthenticated read was not refused (a 404 or a record is not an auth rejection)")


def test_an_unknown_file_under_a_bearer_does_not_resolve():
    if not BEARER:
        pytest.skip("AGENT_DOCREPO_TEST_BEARER is unset: the authenticated contract cannot run")
    assert read("no-such-file", BEARER) is None


def test_a_configured_file_resolves_to_its_record():
    if not BEARER or not FILE_ID:
        pytest.skip("AGENT_DOCREPO_TEST_BEARER / AGENT_DOCREPO_TEST_FILE_ID unset: no known file to resolve")
    metadata = read(FILE_ID, BEARER)
    assert isinstance(metadata, dict)
    assert metadata
