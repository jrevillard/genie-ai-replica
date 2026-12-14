# Copyright (C) 2025 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""
Keycloak JWT token validator for ChatQnA service.

Validates Bearer tokens forwarded by the backend using JWKS.
Provides defense-in-depth: each service validates tokens independently.
"""

import asyncio
import logging
import os
from datetime import UTC, datetime

import httpx
from jose import JWSError, jwt

logger = logging.getLogger("GENIE.AI_CHATQNA")


class JwksUnavailableError(Exception):
    """
    Keycloak JWKS endpoint is unreachable — so the realm's current key set
    is unknown. Distinct from a bad-token 401 so the route layer can
    surface IdP outages as 503 Service Unavailable rather than masking them
    as client 401s.

    Raised in two cases: the fetch failed and no cached key set exists at
    all (nothing can be served), and the FORCED refetch a kid miss needs
    failed — there the cached set EXISTS but cannot answer the question it
    was asked, because the realm it would speak for could not be reached.
    """


KEYCLOAK_URL = os.getenv("KEYCLOAK_URL", "http://keycloak:8080")
KC_REALM = os.getenv("KC_REALM", "genie")
# `or`, not a default argument: the compose file passes this var as
# ${KEYCLOAK_INTERNAL_URL:-} (empty when the deployment does not define it),
# and an EMPTY value must behave like an UNSET one — a default argument keeps
# the empty string, and the JWKS URI then has no protocol at all
# ("Request URL is missing an 'http://' or 'https://' protocol" on every
# authenticated request). dataprep's keycloak_service_account.py and
# okf-server's service-token.js already treat the empty string as unset.
KEYCLOAK_INTERNAL_URL = os.getenv("KEYCLOAK_INTERNAL_URL") or "http://keycloak:8080"


def _expected_issuers() -> list:
    """The issuer SET this deployment accepts — #1636.

    The realm runs without a pinned frontendUrl, so Keycloak stamps the MINT
    HOST into ``iss``: a token minted via the internal host carries
    ``iss=http://keycloak:8080/realms/<realm>`` while one minted via the
    public URL carries the public issuer. okf-server's service-token mints
    through whichever endpoint is reachable (since 2026-11-06 the internal
    one, now the public one by mint-first policy — see okf-server
    service-token.js), so the validator must accept BOTH hosts of the SAME
    deployment. Signature verification is unchanged; only the issuer claim
    widens, and only to the deployment's own two hosts — a foreign issuer is
    still rejected (pinned by test). Public first: it is the issuer every
    other consumer of these tokens expects.
    """
    public = f"{KEYCLOAK_URL.rstrip('/')}/realms/{KC_REALM}"
    internal = f"{KEYCLOAK_INTERNAL_URL.rstrip('/')}/realms/{KC_REALM}"
    if internal == public:
        return [public]
    return [public, internal]


# JWKS cache + single-flight lock. JWKS validation runs on every authenticated
# request, so concurrent requests at the TTL boundary must coalesce into a single
# Keycloak fetch instead of each issuing its own GET /certs request.
_jwks_keys: list | None = None
_jwks_fetched_at: float = 0.0
_JWKS_CACHE_TTL = 300  # 5 minutes
# The refetch-on-unknown-kid path (see validate_token) bypasses the TTL cache,
# so it carries its own bound: at most one FORCED refetch per this window.
# Without it, a caller sending random kids would turn every miss into a
# Keycloak GET — a fetch storm against the identity provider.
_JWKS_FORCE_REFETCH_COOLDOWN = 10.0  # seconds
_jwks_forced_at: float = 0.0
# The failure that left the realm's CURRENT key set UNCONFIRMED: the last
# fetch FAILED — or its answer was unusable — so nothing the realm would
# say about a kid can be trusted. The cached set keeps serving the requests
# whose key it DOES carry — but a kid it does NOT carry cannot be refused
# on its word: the question went to an identity provider that could not
# answer it, and an IdP outage is never a bad token (#2565). EMPTY means no
# failure stands: the last fetch attempt did not fail — an earlier failure
# a later success cleared leaves no trace — and an answer carrying no
# usable key is a different shape (#2704).
_jwks_failure: str = ""
# One lock per running event loop. ``asyncio.Lock`` binds to whichever loop
# created it; pytest-asyncio spawns a fresh loop per test, so a module-level
# lock breaks across the second test. Key by ``id(loop)`` to stay portable.
#
# The dict lookup + ``Lock()`` construction between awaits is single-threaded by
# asyncio's cooperative scheduling, so the get-or-create is race-free within one
# loop. In rare CPython builds the same address could be reused after a loop is
# GC'd; the operational impact is one extra Keycloak fetch on the next cold
# request, not a correctness bug.
_jwks_locks: dict[int, asyncio.Lock] = {}


def _jwks_lock() -> asyncio.Lock:
    """Return the single-flight lock bound to the current running event loop."""
    loop = asyncio.get_running_loop()
    lock = _jwks_locks.get(id(loop))
    if lock is None:
        lock = asyncio.Lock()
        _jwks_locks[id(loop)] = lock
    return lock


async def _fetch_jwks(force: bool = False):
    """Fetch JWKS from Keycloak with caching. Concurrent callers share one HTTP GET.

    ``force=True`` is the refetch-on-unknown-kid path: it BYPASSES the TTL
    freshness check (a realm key rotation can invalidate the cached set long
    before the 300 s window expires) while keeping the single-flight lock,
    and it is BOUNDED to one forced refetch per
    ``_JWKS_FORCE_REFETCH_COOLDOWN``: when any fetch — a forced one
    (including a failed attempt) or a normal-path refresh — already ran
    inside the window, the cached set answers (the caller's kid miss
    stands) and no GET reaches Keycloak. Bar an in-window rotation: the
    miss then stands until the window lapses, still bounded.

    The FORCED path exists to ANSWER a kid miss, so it must not answer it
    with a set the realm could not confirm: when the realm is unreachable,
    the forced fetch raises the typed outage instead of serving the cached
    set (which cannot say whether it carries the kid) — an IdP outage is
    never a bad token (#2565). The NORMAL path keeps serving the warm set
    across the outage: the requests whose key it DOES carry keep
    validating.
    """
    global _jwks_keys, _jwks_fetched_at, _jwks_forced_at, _jwks_failure

    now = datetime.now(UTC).timestamp()
    # Fast path: cached and still fresh → return without taking the lock.
    # The failure marker is untouched here: the warm set keeps serving the
    # keys it carries, and the marker is read only where a kid miss asks
    # the realm (the forced path).
    if not force and _jwks_keys and (now - _jwks_fetched_at) < _JWKS_CACHE_TTL:
        return _jwks_keys

    async with _jwks_lock():
        # Double-check under the lock: a parallel fetcher may have just refreshed it.
        now = datetime.now(UTC).timestamp()
        if not force and _jwks_keys and (now - _jwks_fetched_at) < _JWKS_CACHE_TTL:
            return _jwks_keys

        if force:
            if (now - max(_jwks_fetched_at, _jwks_forced_at)) < _JWKS_FORCE_REFETCH_COOLDOWN:
                # Any fetch of ANY kind inside the cooldown window — a
                # forced refetch (including a FAILED one: a dead identity
                # provider is not retried per request) or a normal-path
                # refresh, whose set a forced GET would just reproduce —
                # answers from the cache and the kid miss stands. Barring a
                # rotation INSIDE the window: the miss then stands until
                # the window lapses — still bounded.
                if _jwks_failure:
                    # The fetch inside the window FAILED: the realm could
                    # not be reached, so the cached set is UNCONFIRMED and
                    # cannot say whether it carries the kid this miss asks
                    # about. The typed outage (#2565), never a bad-token 401
                    # — an identity-provider outage is not a bad token.
                    raise JwksUnavailableError(_jwks_failure)
                return _jwks_keys
            _jwks_forced_at = now

        # .rstrip('/'), like _expected_issuers: a deployment setting the var
        # with a trailing slash must not double it into the JWKS path — the
        # request would 404 and every cold-cache request would 503.
        jwks_uri = f"{KEYCLOAK_INTERNAL_URL.rstrip('/')}/realms/{KC_REALM}/protocol/openid-connect/certs"
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                response = await client.get(jwks_uri)
                response.raise_for_status()
                keys = response.json().get("keys", [])
                # The realm ANSWERED: it is reachable, so the transport is
                # fine again and the failure marker is cleared — only a
                # successful FETCH clears it, never the freshness fast path
                # (which serves the cached set without asking the realm).
                # What the answer says about the KEYS is another matter: an
                # answer carrying NO key at all leaves the realm's current
                # key set unknown, and the fleet does not track that shape
                # yet (#2704) — the cached set keeps serving below, exactly
                # as before this change. (An answer whose keys are present
                # but unusable replaces the cached set and re-arms its TTL —
                # pre-existing behaviour, and #2704's business too.)
                _jwks_failure = ""
                if not keys:
                    # An empty answer is NOT a refresh: it must not replace
                    # the cached set. An empty cache never satisfies the
                    # freshness fast path (it is falsy), so caching it would
                    # turn every request into a Keycloak GET — a fetch storm
                    # the freshness fast path exists to prevent. The cached
                    # set keeps serving; a kid miss still stands.
                    logger.warning(f"JWKS refresh from {jwks_uri} carried no key; keeping the cached set")
                    return _jwks_keys
                _jwks_keys = keys
                _jwks_fetched_at = now
                logger.info(f"JWKS refreshed from {jwks_uri} ({len(_jwks_keys)} keys)")
                return _jwks_keys
        except Exception as e:
            # The realm could not be reached (or could not answer): its
            # CURRENT key set is unknown. The cached set keeps serving the
            # requests whose key it DOES carry — but it cannot answer a kid
            # miss, because the question went to an identity provider that
            # could not answer it.
            _jwks_failure = str(e) or type(e).__name__
            if force:
                # The FORCED refetch exists to ANSWER a kid miss, and an
                # unreachable realm cannot answer it: serving the cached set
                # here would refuse a bearer the realm may in fact serve —
                # the exact misreading #2508/#2565 forbids. The typed outage
                # (503 at the route layer), never a bad-token 401.
                logger.warning(f"Forced JWKS refetch failed: {e}")
                raise JwksUnavailableError(_jwks_failure) from e
            if _jwks_keys:
                logger.warning(f"JWKS refresh failed, using cached keys: {e}")
                return _jwks_keys
            logger.error(f"JWKS fetch failed and no cached keys: {e}")
            # Re-raise as a typed exception so the route layer can
            # distinguish IdP-outage (503) from invalid-token (401).
            # The previous None-return made both cases surface as the
            # same 'Token validation failed' 401, masking Keycloak
            # outages from operator dashboards.
            raise JwksUnavailableError(_jwks_failure) from e


def _find_key(keys, kid):
    """Find a matching key from JWKS by kid."""
    for key_data in keys:
        if key_data.get("kid") == kid:
            return key_data
    return None


async def validate_token(token: str) -> dict | None:
    """
    Validate a Keycloak JWT token using JWKS.

    Validates: signature, issuer, expiration.

    Args:
        token: Raw JWT string

    Returns:
        Decoded payload dict if valid, None if invalid.
    """
    if not token:
        return None

    try:
        # Decode header without verification to get kid
        header = jwt.get_unverified_header(token)
        kid = header.get("kid")
        if not kid:
            logger.warning("Token missing kid header")
            return None

        keys = await _fetch_jwks()
        if not keys:
            return None

        key_data = _find_key(keys, kid)
        if key_data is None:
            # The realm may have rotated its signing key since the cache was
            # filled: force ONE cache-invalidated refetch before refusing
            # (bounded — see _fetch_jwks). A kid the REFRESHED set still
            # does not carry is a genuine unknown kid.
            keys = await _fetch_jwks(force=True)
            key_data = _find_key(keys, kid)
        if not key_data:
            logger.warning(f"No matching JWKS key for kid: {kid}")
            return None

        # Build RSA public key from JWKS
        from jose import jwk as jose_jwk

        public_key = jose_jwk.construct(key_data)

        expected_issuers = _expected_issuers()

        payload = jwt.decode(
            token,
            public_key,
            issuer=expected_issuers,
            options={"verify_aud": False},
        )

        return payload

    except jwt.ExpiredSignatureError:
        logger.warning("Token has expired")
        return None
    except jwt.JWTClaimsError as e:
        logger.warning(f"Token claim validation failed: {e}")
        return None
    except JWSError as e:
        logger.warning(f"Token signature verification failed: {e}")
        return None
    except JwksUnavailableError:
        # Re-raise typed IdP-outage so the route layer's 503 handler
        # can distinguish Keycloak unreachable (503) from invalid
        # token (401). Bare `except Exception` here previously
        # converted it to a 401 — masking outages from operator
        # dashboards (see SPEC admin-logs CAP-5 + the parallel VL
        # `VlUnavailableError` contract).
        raise
    except Exception as e:
        logger.error(f"Token validation error: {e}")
        return None
