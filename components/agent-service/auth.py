# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The ``/v1/runs`` ingress authentication (#2369, ADR agentic-015 Decision 2).

Agent runs are PRIVATE: the BFF speaks with ITS OWN identity — a
client_credentials bearer minted by the dedicated ``backend-agent-client``
Keycloak service client (the service-token pattern okf-server and dataprep
already use) — and this module refuses every caller that cannot present it,
BEFORE the run body is validated. The bearer riding the run body (the USER's
Keycloak token, for the tool adapters' egress) authenticates the run's
outbound legs and has no standing here.

Validation shape mirrors the proven chatqna validator
(``genie-ai-overlay/chatqna/keycloak_token_validator.py``): the realm's JWKS
(cached, single-flight, 5-minute TTL, served from cache across an IdP
outage), the #1636 issuer SET (the mint host stamps ``iss``: public and
internal hosts of the SAME deployment both accepted, nothing else), and —
the part that makes the token a SERVICE identity rather than any realm
identity — an explicit ``azp`` check against the dedicated client id
(``KC_AGENT_CLIENT_ID``, default ``backend-agent-client``).

Fail-closed at both ends of the trust decision: a missing, malformed,
expired, foreign-issuer or foreign-client bearer raises
``ServiceUnauthorized``; a Keycloak that cannot be reached with an empty
cache raises ``IdentityProviderUnavailable`` (an IdP outage is a 503-class
fact, never a bad-token 401). Env is read lazily so tests (and the module
import order) always see the settled deployment.
"""

import asyncio
import logging
import os
import time
from typing import Any

import fastapi
import httpx
import jwt

logger = logging.getLogger(__name__)

# JWKS cache (the chatqna shape): 5 minutes, single fetch per expiry
# boundary, served stale across a fetch failure. Process-global state —
# `_reset_for_testing` clears it.
_JWKS_CACHE_TTL_SECONDS = 300
_jwks_keys: list[dict[str, Any]] | None = None
_jwks_fetched_at: float = 0.0
# One lock per running event loop (an ``asyncio.Lock`` binds to the loop
# that created it; keying by ``id(loop)`` keeps the cold-start single-flight
# correct across tests that spawn fresh loops).
_jwks_locks: dict[int, asyncio.Lock] = {}


class ServiceUnauthorized(Exception):
    """The caller presented no bearer, a malformed one, or one this realm /
    client did not mint. The ingress answers 401."""


class IdentityProviderUnavailable(Exception):
    """Keycloak's JWKS is unreachable and no cached key set exists. The
    ingress answers 503 — an IdP outage is not a client error."""


def _keycloak_public_url() -> str:
    return (os.getenv("KEYCLOAK_URL") or "http://keycloak:8080").rstrip("/")


def _keycloak_internal_url() -> str:
    # `or`, not a default argument: compose passes the var as
    # ${KEYCLOAK_INTERNAL_URL:-} (empty when the deployment does not define
    # it) and an EMPTY value must behave like an UNSET one — the same trap
    # chatqna's validator documents.
    return (os.getenv("KEYCLOAK_INTERNAL_URL") or "http://keycloak:8080").rstrip("/")


def _realm() -> str:
    return os.getenv("KC_REALM") or "genie"


def expected_client_id() -> str:
    """The dedicated service client whose mints the seam accepts (``azp``)."""
    return os.getenv("KC_AGENT_CLIENT_ID") or "backend-agent-client"


def _expected_issuers() -> list[str]:
    """The issuer SET this deployment accepts (#1636): the realm runs
    without a pinned frontendUrl, so the MINT HOST lands in ``iss`` — the
    public and internal hosts of the same deployment both accepted, a
    foreign issuer never. KEYCLOAK_PUBLIC_URL (the chart's browser-facing
    alias, distinct from KEYCLOAK_URL) widens the set with its own host:
    a chart deployment can pin the minter's KEYCLOAK_URL to the internal
    host while the alias rides beside it — the alias's issuer must be
    accepted on that shape too."""
    base = f"{_keycloak_public_url()}/realms/{_realm()}"
    internal = f"{_keycloak_internal_url()}/realms/{_realm()}"
    issuers = {base, internal}
    alias = (os.getenv("KEYCLOAK_PUBLIC_URL") or "").rstrip("/")
    if alias:
        issuers.add(f"{alias}/realms/{_realm()}")
    return sorted(issuers)


def _jwks_uri() -> str:
    # The INTERNAL host fetches (container-reachable); the issuer SET is
    # what keeps the mint-host freedom. Trailing slash guarded like the
    # issuers: a double slash would 404 and every cold request would 503.
    return f"{_keycloak_internal_url()}/realms/{_realm()}/protocol/openid-connect/certs"


def _jwks_lock() -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    lock = _jwks_locks.get(id(loop))
    if lock is None:
        lock = asyncio.Lock()
        _jwks_locks[id(loop)] = lock
    return lock


async def _fetch_jwks_http() -> list[dict[str, Any]]:
    """The Keycloak round trip, alone: GET the realm's JWKS. The seam tests
    patch (the outage mapping below this line is the contract)."""
    async with httpx.AsyncClient(timeout=10.0) as client:
        response = await client.get(_jwks_uri())
        response.raise_for_status()
        return response.json().get("keys", [])


async def _fetch_jwks() -> list[dict[str, Any]]:
    """Fetch the realm JWKS with cache + single-flight. Concurrent cold
    callers share one HTTP GET; a failed refresh with a warm cache serves
    the cache (an IdP outage must not take the seam down)."""
    global _jwks_keys, _jwks_fetched_at

    now = time.time()
    # `is not None`, not truthiness: an EMPTY key document is a fetched
    # fact (a realm mid-import can serve one) and must engage the TTL like
    # any other — truthiness would re-fetch on every request and lose the
    # stale-serving across an outage.
    if _jwks_keys is not None and (now - _jwks_fetched_at) < _JWKS_CACHE_TTL_SECONDS:
        return _jwks_keys

    async with _jwks_lock():
        now = time.time()
        if _jwks_keys is not None and (now - _jwks_fetched_at) < _JWKS_CACHE_TTL_SECONDS:
            return _jwks_keys

        try:
            keys = await _fetch_jwks_http()
        except Exception as error:
            if _jwks_keys:
                logger.warning("JWKS refresh failed, serving cached keys: %s", error)
                return _jwks_keys
            logger.error("JWKS fetch failed and no cached keys: %s", error)
            raise IdentityProviderUnavailable(str(error)) from error
        _jwks_keys = keys
        _jwks_fetched_at = now
        logger.info("JWKS refreshed from %s (%d keys)", _jwks_uri(), len(keys))
        return _jwks_keys


def _bearer_from_headers(headers: Any) -> str:
    raw = headers.get("Authorization") or ""
    scheme, _, token = raw.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise ServiceUnauthorized(
            "the run surface requires a service bearer: Authorization: Bearer <token of the dedicated service client>"
        )
    return token.strip()


async def validate_service_token(token: str) -> dict[str, Any]:
    """Verify a service bearer: realm signature, deployment issuer set,
    freshness, and the dedicated-client ``azp``. Returns the decoded claims.

    Raises ``ServiceUnauthorized`` for every caller-side defect and
    ``IdentityProviderUnavailable`` when the realm's keys are unreachable
    with no cache."""
    if not token:
        raise ServiceUnauthorized("no service bearer presented")

    try:
        kid = jwt.get_unverified_header(token).get("kid")
    except jwt.DecodeError as error:
        raise ServiceUnauthorized(f"malformed bearer: {error}") from error
    if not kid:
        raise ServiceUnauthorized("bearer carries no kid header")

    keys = await _fetch_jwks()
    key_data = next((key for key in keys if key.get("kid") == kid), None)
    if key_data is None:
        raise ServiceUnauthorized(f"no JWKS key for kid: {kid}")

    try:
        public_key = jwt.PyJWK.from_dict(key_data).key
        payload = jwt.decode(
            token,
            public_key,
            algorithms=["RS256"],
            options={"verify_aud": False},
        )
    except jwt.ExpiredSignatureError as error:
        raise ServiceUnauthorized("bearer has expired") from error
    except jwt.InvalidSignatureError as error:
        raise ServiceUnauthorized("bearer signature verification failed") from error
    except jwt.PyJWTError as error:
        raise ServiceUnauthorized(f"bearer rejected: {error}") from error

    issuers = _expected_issuers()
    if payload.get("iss") not in issuers:
        raise ServiceUnauthorized(
            # The refusal names the fact, never the deployment's issuer
            # list: the caller is unauthenticated and gains nothing from
            # reading the internal hostnames back.
            f"bearer issuer {payload.get('iss')!r} is not this deployment's realm"
        )
    if payload.get("azp") != expected_client_id():
        raise ServiceUnauthorized(
            f"bearer is not a mint of the dedicated service client "
            f"(azp {payload.get('azp')!r}, expected {expected_client_id()!r})"
        )
    return payload


async def require_service_token(request: fastapi.Request) -> None:
    """The ``/v1/runs`` ingress check, called by app.RunsIngressAuth — the
    pure ASGI middleware that owns the door (a route dependency cannot
    hold it: FastAPI validates the request body BEFORE route dependencies
    on this version, so a malformed body would answer 422 ahead of the
    401 the contract requires). Raises ``ServiceUnauthorized`` /
    ``IdentityProviderUnavailable``; the middleware renders the envelopes."""
    token = _bearer_from_headers(request.headers)
    await validate_service_token(token)


def _reset_for_testing() -> None:
    global _jwks_keys, _jwks_fetched_at
    _jwks_keys = None
    _jwks_fetched_at = 0.0
    _jwks_locks.clear()
