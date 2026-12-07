# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The ``/v1/runs`` ingress authentication (#2369, ADR agentic-015 Decision 2,
revised 2026-12-07).

The run ingress authenticates as the CALLER'S OWN USER — the chatqna
delegation pattern — not as a service credential. The BFF forwards the
user's Keycloak token on the run body (it rides there for the tool
adapters' egress), and this module reads the SAME value: nothing new
travels the wire, and no new client, secret or grant is provisioned.

The validation shape mirrors the Python fleet's proven validator
(``genie-ai-overlay/chatqna/keycloak_token_validator.py``): the realm's
JWKS (cached, single-flight, 5-minute TTL, served from cache across an
IdP outage), the #1636 issuer SET (the mint host stamps ``iss`` — the
public and the internal host of the SAME deployment are both accepted,
nothing else), and the signature/freshness checks.

On top of that shape this module adds the operator's NEW refusal (the
re-scope note of 2026-12-07): the asserted ``context.user_id`` must
identify the token's subject. The BFF stamps ``iss_sub`` —
``${tokenPayload.iss}#${tokenPayload.sub}``
(``components/gov-chat-backend/middleware/keycloak-auth-middleware.js``) —
so both that form and the bare ``sub`` are accepted; anything else is a
caller asserting somebody else's identity.

Audience: NOT verified, mirroring the fleet validator
(``options={"verify_aud": False}`` — the fleet's own test file asserts no
audience behaviour). The realm mints its user tokens without an audience
mapper, so enforcing ``aud`` would refuse every real token. The subject
binding covers what an audience check would: a token minted for another
client of the SAME realm carries a different ``sub`` and is refused.

Fail-closed at both ends of the trust decision: a missing, malformed,
expired or foreign-issuer bearer raises ``UserUnauthorized`` (401); a
Keycloak that cannot be reached with an empty cache raises
``IdentityProviderUnavailable`` (503 — an IdP outage is never misread as
a bad token). Env is read lazily so tests and the module import order
always see the settled deployment.
"""

import asyncio
import json
import logging
import os
import time
from typing import Any

import httpx
import jwt

logger = logging.getLogger(__name__)

# JWKS cache (the chatqna shape): 5 minutes, one fetch per expiry
# boundary, served stale across a fetch failure. Process-global state —
# `_reset_for_testing` clears it.
_JWKS_CACHE_TTL_SECONDS = 300
_jwks_keys: list[dict[str, Any]] | None = None
_jwks_fetched_at: float = 0.0
# One lock per running event loop (an ``asyncio.Lock`` binds to the loop
# that created it; keying by ``id(loop)`` keeps the cold-start single-flight
# correct across tests that spawn fresh loops).
_jwks_locks: dict[int, asyncio.Lock] = {}


class UserUnauthorized(Exception):
    """The caller presented no bearer, a malformed one, one this realm did
    not mint, or one whose subject does not match the asserted caller. The
    ingress answers 401."""


class IdentityProviderUnavailable(Exception):
    """Keycloak's JWKS is unreachable and no cached key set exists. The
    ingress answers 503 — an identity-provider outage is not a bad token."""


def _public_base() -> str:
    """The deployment's PUBLIC Keycloak base — the issuer the browser (and
    therefore the user's token) was minted against."""
    return (os.getenv("KEYCLOAK_URL") or "http://keycloak:8080").rstrip("/")


def _internal_base() -> str:
    """The deployment's INTERNAL Keycloak base — the container-reachable
    host the JWKS is fetched from. An EMPTY value behaves like an unset
    one (the compose file passes the variable empty when the deployment
    does not define it; a default argument would keep the empty string and
    the JWKS URI would carry no protocol at all)."""
    return (os.getenv("KEYCLOAK_INTERNAL_URL") or "http://keycloak:8080").rstrip("/")


def _realm() -> str:
    return os.getenv("KC_REALM") or "genie"


def _expected_issuers() -> list[str]:
    """The issuer SET this deployment accepts (#1636): the realm runs
    without a pinned frontendUrl, so Keycloak stamps the MINT HOST into
    ``iss``. A token minted through the public host and one minted through
    the internal host are both this deployment's; a foreign issuer never
    is. Sorted for a stable order (the set is compared, never printed)."""
    realm = _realm()
    issuers = {
        f"{_public_base()}/realms/{realm}",
        f"{_internal_base()}/realms/{realm}",
    }
    return sorted(issuers)


def _jwks_uri() -> str:
    """The realm's JWKS document. The INTERNAL host fetches (the container
    reaches it; the public host may not be routable from inside)."""
    return f"{_internal_base()}/realms/{_realm()}/protocol/openid-connect/certs"


def _jwks_lock() -> asyncio.Lock:
    """The single-flight lock bound to the current running event loop."""
    loop = asyncio.get_running_loop()
    lock = _jwks_locks.get(id(loop))
    if lock is None:
        lock = asyncio.Lock()
        _jwks_locks[id(loop)] = lock
    return lock


async def _fetch_jwks_http() -> list[dict[str, Any]]:
    """Fetch the realm's JWKS document. The network boundary — the seam the
    tests replace."""
    async with httpx.AsyncClient(timeout=10.0) as client:
        response = await client.get(_jwks_uri())
        response.raise_for_status()
        payload = response.json()
    return payload.get("keys", [])


async def _fetch_jwks() -> list[dict[str, Any]]:
    """The cached JWKS set: fresh cache wins, one fetch per expiry
    boundary, and a stale cache serves an IdP outage."""
    global _jwks_keys, _jwks_fetched_at

    now = time.time()
    if _jwks_keys is not None and (now - _jwks_fetched_at) < _JWKS_CACHE_TTL_SECONDS:
        return _jwks_keys

    async with _jwks_lock():
        now = time.time()
        if _jwks_keys is not None and (now - _jwks_fetched_at) < _JWKS_CACHE_TTL_SECONDS:
            return _jwks_keys
        try:
            keys = await _fetch_jwks_http()
        except Exception as exc:
            if _jwks_keys is not None:
                logger.warning("JWKS refresh failed, using cached keys: %s", exc)
                return _jwks_keys
            logger.error("JWKS fetch failed and no cached keys: %s", exc)
            raise IdentityProviderUnavailable(str(exc)) from exc
        _jwks_keys = keys
        _jwks_fetched_at = now
        logger.info("JWKS refreshed from %s (%d keys)", _jwks_uri(), len(keys))
        return _jwks_keys


def _key_for_kid(keys: list[dict[str, Any]], kid: str | None) -> dict[str, Any] | None:
    if not kid:
        return None
    for key in keys:
        if key.get("kid") == kid:
            return key
    return None


def subject_of(claims: dict[str, Any]) -> str:
    """The token's subject — the identity the caller proves."""
    subject = claims.get("sub")
    return subject if isinstance(subject, str) else ""


def subject_matches(asserted_user_id: str | None, claims: dict[str, Any]) -> bool:
    """Does the asserted caller identify the token's subject?

    Two accepted forms, one identity: the bare ``sub`` (a direct caller
    asserting the subject) and the issuer-prefixed ``${iss}#${sub}`` the
    BFF stamps (``iss_sub`` — the shape ``context.user_id`` carries on
    every run the product sends). Anything else is a caller asserting
    somebody else's identity and is refused.
    """
    if not asserted_user_id:
        return False
    subject = subject_of(claims)
    if not subject:
        return False
    if asserted_user_id == subject:
        return True
    issuer = claims.get("iss")
    if isinstance(issuer, str) and issuer:
        return asserted_user_id == f"{issuer}#{subject}"
    return False


async def validate_user_bearer(token: str | None) -> dict[str, Any]:
    """Validate the caller's own user bearer and return its claims.

    Raises ``UserUnauthorized`` for a missing, malformed, expired or
    foreign-issuer bearer, and ``IdentityProviderUnavailable`` when the
    realm's JWKS cannot be reached with an empty cache.
    """
    if not token:
        raise UserUnauthorized("no bearer presented")

    try:
        header = jwt.get_unverified_header(token)
    except Exception as exc:
        raise UserUnauthorized("bearer is not a JWT") from exc
    kid = header.get("kid")
    if not kid:
        raise UserUnauthorized("bearer carries no kid header")

    keys = await _fetch_jwks()
    key_data = _key_for_kid(keys, kid)
    if key_data is None:
        raise UserUnauthorized("bearer was signed by a key this realm does not serve")

    try:
        public_key = jwt.algorithms.RSAAlgorithm.from_jwk(json.dumps(key_data))
    except Exception as exc:
        raise UserUnauthorized("bearer key material is unusable") from exc

    try:
        payload = jwt.decode(
            token,
            public_key,
            algorithms=["RS256"],
            options={"verify_aud": False},
        )
    except jwt.ExpiredSignatureError as exc:
        raise UserUnauthorized("bearer has expired") from exc
    except jwt.PyJWTError as exc:
        raise UserUnauthorized("bearer failed validation") from exc

    issuers = _expected_issuers()
    if payload.get("iss") not in issuers:
        # The refusal names the fact, never the deployment's issuer set:
        # a caller must not learn which hosts this deployment accepts.
        raise UserUnauthorized("bearer issuer is not this deployment's realm")
    if not subject_of(payload):
        raise UserUnauthorized("bearer carries no subject")
    return payload


async def require_run_caller(bearer_header: str | None, asserted_user_id: str | None) -> str:
    """The run ingress's gate: the caller's own user bearer, and the
    asserted caller must be that bearer's subject. Returns the subject.

    ``bearer_header`` is the Authorization header value the BFF forwards
    on the run body (``Bearer <jwt>``); the scheme is case-insensitive
    per RFC 7235, like the chatqna gate's.
    """
    if not bearer_header:
        raise UserUnauthorized("no bearer presented")
    scheme, _, token = bearer_header.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise UserUnauthorized("bearer is not a Bearer-scheme credential")
    return await _require_subject(token.strip(), asserted_user_id)


async def _require_subject(token: str, asserted_user_id: str | None) -> str:
    claims = await validate_user_bearer(token)
    if not subject_matches(asserted_user_id, claims):
        raise UserUnauthorized("the asserted caller is not this bearer's subject")
    return subject_of(claims)


def _reset_for_testing() -> None:
    """Clear the process-global JWKS cache (the tests' seam)."""
    global _jwks_keys, _jwks_fetched_at
    _jwks_keys = None
    _jwks_fetched_at = 0.0
