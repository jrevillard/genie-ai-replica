# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The okf-server batched identity client: the CAP-1 identity join's adapter.

The endpoint is the batched cross-repo identity-resolution surface
(``POST /api/okf/concepts/resolve-repos``, #2412): body ``{pairs:
[{graph_name, concept_id}]}`` -> ``{results: [...]}`` order-aligned, capped
at 500 pairs per request — a larger set is sliced client-side. The
credential is the DEPLOYMENT service credential (a client-credentials
service account scoped to the whole serving set), minted once and reused
until 60 s before expiry — never a caller token, never user-issuable
(ADR agentic-017 D12).

The token cache is the adapter's own (per-instance): one mint per process
lifetime in practice, since the join fires per chunk batch.
"""

import logging
import time

import httpx

from retrieval_service.config import IDENTITY_BATCH_MAX_PAIRS
from retrieval_service.ports import ResolvedIdentity

logger = logging.getLogger(__name__)

# Each leg is bounded at 2s — inside the retrieval request's own budget, the
# same discipline the legacy retriever's join carried (a cold token mint +
# one batch must not blow a leg's deadline on its own).
_LEG_TIMEOUT_SECONDS = 2.0


class OkfIdentityAdapter:
    """Resolves ``(graph_name, concept_id)`` pairs to repositories through
    okf-server, with the deployment service credential."""

    def __init__(
        self,
        url: str,
        client_id: str,
        client_secret: str,
        token_url: str,
        transport: httpx.AsyncBaseTransport | None = None,
    ):
        self._url = url
        self._client_id = client_id
        self._client_secret = client_secret
        self._token_url = token_url
        self._transport = transport
        self._token: str | None = None
        self._token_expires_at = 0.0

    async def _mint_token(self) -> str:
        async with httpx.AsyncClient(timeout=httpx.Timeout(_LEG_TIMEOUT_SECONDS), transport=self._transport) as client:
            response = await client.post(
                self._token_url,
                data={
                    "grant_type": "client_credentials",
                    "client_id": self._client_id,
                    "client_secret": self._client_secret,
                },
            )
        response.raise_for_status()
        fresh = response.json()
        self._token = fresh["access_token"]
        self._token_expires_at = time.time() + max(30.0, float(fresh.get("expires_in", 300)) - 60.0)
        return self._token

    async def _service_token(self) -> str:
        """The deployment service credential's token, reused until 60 s
        before expiry."""
        now = time.time()
        if self._token and now < self._token_expires_at:
            return self._token
        return await self._mint_token()

    async def _post_batch(self, token: str, pairs: list[dict]) -> dict:
        async with httpx.AsyncClient(timeout=httpx.Timeout(_LEG_TIMEOUT_SECONDS), transport=self._transport) as client:
            response = await client.post(
                self._url,
                json={"pairs": pairs},
                headers={"Authorization": f"Bearer {token}"},
            )
        response.raise_for_status()
        return response.json()

    async def resolve(self, graph_name: str, concept_ids: list[str]) -> dict[str, ResolvedIdentity]:
        """(graph_name, concept_id) pairs -> identities.

        Unique pairs are deduped per concept: the endpoint's per-row gate
        stack runs once per unique concept, and the response maps back onto
        EVERY caller of the same file id. Unresolved rows contribute nothing
        (per-row fence — an unreadable repo contributes no rows and no
        distinguishable signal). Endpoint failures RAISE: the caller catches
        and leaves the chunks unattributed — the graceful-degradation
        contract, the leg never breaks.
        """
        seen: list[dict] = []
        seen_set: set[str] = set()
        for fid in concept_ids:
            if fid and fid not in seen_set:
                seen_set.add(fid)
                seen.append({"graph_name": graph_name, "concept_id": fid})
        if not seen:
            return {}
        token = await self._service_token()
        by_concept: dict[str, ResolvedIdentity] = {}
        for start in range(0, len(seen), IDENTITY_BATCH_MAX_PAIRS):
            body = await self._post_batch(token, seen[start : start + IDENTITY_BATCH_MAX_PAIRS])
            for row in body.get("results", []):
                if row.get("resolved"):
                    by_concept[row["concept_id"]] = ResolvedIdentity(
                        concept_id=row["concept_id"],
                        repo_id=row["repo_id"],
                        bundle_version=row.get("bundle_version"),
                    )
        return by_concept
