# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pause store's adapter (ADR-017 D3) over the agent's own ArangoDB
store, reaching the ``agentPauses`` collection the deployment's migrate
tier provisions.

The pause record carries the pending call's arguments — the one PII sink
the pause state holds (ADR-018 T9) — so the stored blob is ENCRYPTED at
rest: AES-CBC + HMAC through ``cryptography.fernet``, keyed from the
deployment's ``AGENT_PAUSE_SECRET`` (the mint's own fail-closed knob; the
same value that used to sign the traveling continuation, re-scoped to the
at-rest key now the blob no longer travels). The collection's TTL index
on ``expires_at`` — ``minted_at + lifetime_s`` plus the port's bounded
grace — IS the erasure: the server retires every record past it, consumed
or not (the copy that outlives it is the tool-call audit's, slice 9).

Single-use is one conditional UPDATE keyed on the mint nonce: a doc this
nonce has not consumed yet flips ``consumed``, and the matched count IS
the answer — the racing resume that matched nothing reads ``False``. The
same conditional shape, flipped back under the same nonce
(``unconsume``), is the cancellation re-arm: a run cancelled after its
gate consumed the pause leaves the pause DECIDABLE.
Expiry is never judged here: the gate reads the record's own
``minted_at``/``lifetime_s``; the adapter only stores and erases.

Every driver call runs off the event loop (``asyncio.to_thread``, the
memory adapter's discipline), and every ``aql.execute`` passes its bind
dict by keyword (the driver's second positional parameter is ``count``).
"""

import asyncio
import logging
import time
from collections.abc import Callable

from cryptography.fernet import Fernet, InvalidToken

from agent.pause_store import (
    PauseCorrupt,
    PauseRecord,
    PauseUnavailable,
)
from capabilities.adapters.arangodb.keys import fernet_key

logger = logging.getLogger(__name__)

_COLLECTION = "agentPauses"
_TTL_FIELD = "expires_at"

# The consume: ONE conditional write whose filter carries the whole
# single-use gate — this pause, this mint nonce, not consumed yet. The
# matched count decides: the loser of a racing pair matches nothing. A
# zero-match cannot distinguish "the racing pair's winner consumed it"
# from "the TTL index erased it mid-gate" — a razor window the grace
# blurs (a wrong 409 for a few hundred ms at the very end of a pause's
# life, then the honest 404).
_CONSUME_AQL = (
    f"FOR d IN {_COLLECTION} "
    f"FILTER d._key == @pause_id AND d.nonce == @nonce AND d.consumed != true "
    f"UPDATE d WITH {{ consumed: true, consumed_at: @now }} IN {_COLLECTION} "
    f"RETURN OLD._key"
)

# The re-arm: the same conditional shape, flipped back — only the mint
# nonce's holder can make a consumed pause decidable again.
_UNCONSUME_AQL = (
    f"FOR d IN {_COLLECTION} "
    f"FILTER d._key == @pause_id AND d.nonce == @nonce AND d.consumed == true "
    f"UPDATE d WITH {{ consumed: false, consumed_at: null }} IN {_COLLECTION} "
    f"RETURN OLD._key"
)


def _key_from_secret(secret: str) -> str:
    """The Fernet key derived from the deployment's pause secret: the
    shared recipe (the arangodb package's :func:`derived_key`), domain
    EMPTY — the pause path's own material, distinct from every domain'd
    derivation another adapter makes of the same secret."""
    return fernet_key(secret)


class ArangoPauseStore:
    """The paused segments' at-rest home in the agent's store; implements
    the :class:`agent.pause_store.PauseStore` port. One instance per
    process; every replica points at the same collection, so a resume can
    land on any replica and the single-use bound is global."""

    def __init__(
        self,
        db,
        *,
        secret: str,
        now: Callable[[], float] = time.time,
    ) -> None:
        self._db = db
        self._now = now
        # An unset secret keeps the pause path dark (the orchestrator's own
        # mint and gate refuse first); the adapter refuses defensively too,
        # so a mis-wired assembly can never silently store plaintext.
        self._fernet = Fernet(_key_from_secret(secret)) if secret else None

    def require_provisioned(self) -> None:
        """Demand the collection AND its TTL index (the erasure): a
        misprovisioned store is the honest refusal, never a silent no-op.
        Same posture and same refusal text as the memory store's demand."""
        try:
            exists = self._db.has_collection(_COLLECTION)
        except Exception as failure:  # noqa: BLE001 - any driver failure is the store's absence
            raise ValueError(
                f"the agent run store is not usable ({type(failure).__name__}: {failure}): "
                "the deployment's migrate tier provisions the store (ADR-017 D2) - "
                "run the migrations for this deployment before starting the agent"
            ) from failure
        if not exists:
            raise ValueError(
                f"the agent run store has no {_COLLECTION!r} collection: "
                "the deployment's migrate tier provisions it (ADR-017 D2) - "
                "run the migrations for this deployment before starting the agent"
            )
        try:
            indexes = self._db.collection(_COLLECTION).indexes()
        except Exception as failure:  # noqa: BLE001 - any driver failure is the store's absence
            raise ValueError(
                f"the agent run store is not usable ({type(failure).__name__}: {failure}): "
                "the deployment's migrate tier provisions the store (ADR-017 D2) - "
                "run the migrations for this deployment before starting the agent"
            ) from failure
        if not any(index.get("type") == "ttl" and index.get("fields") == [_TTL_FIELD] for index in indexes):
            raise ValueError(
                f"the agent run store's {_COLLECTION!r} collection carries no ttl index on "
                f"{_TTL_FIELD!r}: the erasure of the pause records (ADR-018 T9) depends on it - "
                "the deployment's migrate tier provisions it"
            )

    def _require_key(self) -> Fernet:
        if self._fernet is None:
            raise ValueError(
                "AGENT_PAUSE_SECRET is unset: the pause record's at-rest encryption has no key - "
                "the pause path stays dark until the deployment sets the knob"
            )
        return self._fernet

    async def save(self, record: PauseRecord) -> None:
        """Insert the record with its encrypted blob; driver failures are
        the store outage (:class:`PauseUnavailable`) — the mint refuses the
        pause rather than announce one nobody can resume."""
        fernet = self._require_key()
        doc = {
            "_key": record.pause_id,
            "nonce": record.nonce,
            "blob": fernet.encrypt(record.blob.encode("utf-8")).decode("ascii"),
            "minted_at": record.minted_at,
            "lifetime_s": record.lifetime_s,
            # The TTL field verbatim: the mint computed the lifetime plus
            # the bounded grace; the adapter re-derives nothing, so the
            # erase bound and the stored record can never disagree.
            "expires_at": record.expires_at,
            "consumed": False,
            "consumed_at": None,
            # The binding is identity data (the caller's iss#sub composite):
            # the at-rest encryption covers it like the blob — the doc
            # stores no plaintext identity.
            "user_binding": fernet.encrypt(record.user_binding.encode("utf-8")).decode("ascii"),
        }
        try:
            await asyncio.to_thread(self._db.collection(_COLLECTION).insert, doc)
        except Exception as failure:  # noqa: BLE001 - classified to the outage
            raise PauseUnavailable(f"the pause store write failed: {type(failure).__name__}: {failure}") from failure

    async def load(self, pause_id: str) -> PauseRecord | None:
        """The record back, its blob decrypted — or ``None`` when no live
        record answers to the id. A blob that will not decrypt (tampered,
        foreign-keyed) is :class:`PauseCorrupt`, the invalid-payload
        refusal, never a crash."""
        fernet = self._require_key()
        try:
            doc = await asyncio.to_thread(self._db.collection(_COLLECTION).get, pause_id)
        except Exception as failure:  # noqa: BLE001 - classified to the outage
            raise PauseUnavailable(f"the pause store read failed: {type(failure).__name__}: {failure}") from failure
        if doc is None:
            return None
        # The envelope guard runs BEFORE the decrypt: a row whose fields
        # are missing or mistyped (hand-edited, half-migrated) is corrupt
        # like a tampered blob — the invalid-payload refusal, never a
        # KeyError here, an AttributeError at the decrypt's encode(), or a
        # TypeError at the gate's expiry arithmetic.
        envelope_fields = ("_key", "nonce", "user_binding", "blob", "minted_at", "lifetime_s", _TTL_FIELD)
        missing = [name for name in envelope_fields if name not in doc]
        mistyped = [
            name
            for name in ("minted_at", "lifetime_s", _TTL_FIELD)
            if isinstance(doc.get(name), bool) or not isinstance(doc.get(name), (int, float))
        ] + [name for name in ("_key", "nonce", "user_binding", "blob") if not isinstance(doc.get(name), str)]
        consumed = doc.get("consumed", False)
        if not isinstance(consumed, bool):
            # A truthy mistyped value ("no", 2) would classify a live pause
            # as consumed — the gate would answer 409 until the TTL
            # erasure. Only a real bool is the single-use fact.
            mistyped.append("consumed")
        # consumed_at is audit data at rest (the AQL flips write it); the
        # port record carries no reader for it, so it is not ferried.
        if missing or mistyped:
            raise PauseCorrupt(
                f"the stored pause {pause_id!r} has a corrupt envelope (missing: {missing}, mistyped: {mistyped})"
            )
        try:
            blob = fernet.decrypt(doc["blob"].encode("utf-8")).decode("utf-8")
            binding = fernet.decrypt(doc["user_binding"].encode("utf-8")).decode("utf-8")
        except (InvalidToken, UnicodeDecodeError) as failure:
            raise PauseCorrupt(f"the stored pause {pause_id!r} did not decrypt: {type(failure).__name__}") from failure
        return PauseRecord(
            pause_id=doc["_key"],
            blob=blob,
            nonce=doc["nonce"],
            user_binding=binding,
            minted_at=doc["minted_at"],
            lifetime_s=doc["lifetime_s"],
            expires_at=doc[_TTL_FIELD],
            consumed=consumed,
        )

    async def consume(self, pause_id: str, nonce: str) -> bool:
        """The single-use flip: one conditional write keyed by the mint
        nonce; ``True`` exactly when THIS call is the one that consumed
        it."""
        return await self._conditional_flip(
            _CONSUME_AQL, {"pause_id": pause_id, "nonce": nonce, "now": self._now()}, "consume"
        )

    async def unconsume(self, pause_id: str, nonce: str) -> bool:
        """The cancellation re-arm: the same conditional flip, reversed —
        only the mint nonce's holder can make a consumed pause decidable
        again. ``True`` exactly when this call re-armed it."""
        return await self._conditional_flip(_UNCONSUME_AQL, {"pause_id": pause_id, "nonce": nonce}, "re-arm")

    async def _conditional_flip(self, query: str, bind_vars: dict, verb: str) -> bool:
        """The caller owns the bind dict: an AQL bind parameter the query
        does not declare is an error (ERR 1552) on the real engine, so each
        query gets exactly the variables it uses."""
        try:
        try:
            rows = await asyncio.to_thread(self._db.aql.execute, query, bind_vars=bind_vars)
            # Iteration, never len: a count-less Cursor raises from __len__.
            # Inside the classifier on purpose: a page fetch can fail too,
            # and a driver answering no cursor at all (None) must not escape
            # as a bare TypeError.
            return any(True for _ in rows)
        except Exception as failure:  # noqa: BLE001 - classified to the outage
            raise PauseUnavailable(f"the pause store {verb} failed: {type(failure).__name__}: {failure}") from failure
