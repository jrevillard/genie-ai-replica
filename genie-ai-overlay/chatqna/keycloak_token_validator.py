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
from jose import jwk as jose_jwk

logger = logging.getLogger("GENIE.AI_CHATQNA")


class JwksUnavailableError(Exception):
    """
    Keycloak JWKS endpoint is unreachable — so the realm's current key set
    is unknown. Distinct from a bad-token 401 so the route layer can
    surface IdP outages as 503 Service Unavailable rather than masking them
    as client 401s.

    Raised wherever a kid-miss verdict or the whole validation cannot be
    answered by what the deployment holds:

    - the fetch FAILED and no cached key set exists (nothing can be
      served);
    - the fetch failed and the failure window answers a cold request
      without a fetch (``_warm_set_or_outage``);
    - the FORCED refetch a kid miss needs failed, or the window holds —
      the cached set EXISTS but cannot answer the question it was asked,
      because the realm it would speak for could not be reached (or last
      answered with nothing usable);
    - the realm ANSWERED with no usable key and no cached set exists —
      the identity source is what is broken (#2704);
    - a kid the marked-unreadable set does not carry (``validate_token``):
      the last answer carried no usable key, so a stale set cannot claim
      the realm does not serve the bearer's key (#2704).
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
# fetch FAILED — or its answer carried no usable key (#2704) — so nothing
# the realm would say about a kid can be trusted. The cached set keeps
# serving the requests whose key it DOES carry — but a kid it does NOT
# carry cannot be refused on its word: the question went to an identity
# provider that could not answer it, and an IdP outage is never a bad
# token (#2565). EMPTY means no failure stands: the last fetch attempt did
# not fail — an earlier failure a later usable commit cleared leaves no
# trace.
_jwks_failure: str = ""
# When the last attempt that produced no usable key set happened — a
# transport failure, or an unusable ANSWER (#2704). It arms the failure
# window below: the warm set keeps serving WITHOUT a refetch while the
# window holds (one attempt per window, never one per request — an outage
# that outlasts the TTL must not turn every request into a 10 s GET,
# #2705), and a kid miss inside it is the typed outage (#2565). 0.0 = no
# failure stands; a usable commit clears it.
_jwks_failed_at: float = 0.0
_JWKS_FAILURE_BACKOFF_SECONDS = 30.0
# Whether the realm's CURRENT key set is known-unreadable: an ANSWER the
# validator could not use — no key at all, or none that parses (#2704) —
# leaves the cached set's currency unknown: the realm may have rotated
# behind it. Cleared by the next usable commit; a transport failure does
# NOT restore the knowledge (a realm that did not answer changed nothing
# we can see, but it also does not tell us the set is current).
_jwks_unreadable: bool = False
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


def _failure_backoff_is_active(now: float) -> bool:
    """The last attempt that produced no usable key set failed inside the
    failure window — the arithmetic alone. Whether the failure MATTERS
    depends on the caller's cache state: the warm path keeps serving the
    cached keys and waits for the window to lapse, the cold path answers
    the typed outage, and the forced-refetch path uses this form alone (a
    warm set the failure left unconfirmed must not answer a kid miss with
    a 401)."""
    return bool(_jwks_failed_at) and (now - _jwks_failed_at) < _JWKS_FAILURE_BACKOFF_SECONDS


def _warm_set_or_outage() -> list:
    """What a failure inside the window answers: the warm set keeps serving
    (the retry waits for the window), and with no cached keys the typed
    outage — never a fetch."""
    if _jwks_keys:
        return _jwks_keys
    raise JwksUnavailableError(_jwks_failure)


def _mark_unreadable_and_keep_serving(failure: str) -> list:
    """An unusable ANSWER with a warm cache (#2704): the realm answered,
    and no key could be read from what it answered — so its CURRENT key set
    is unknown. The set is marked unreadable (a kid it does not carry may
    be the realm's new key), the failure window arms (the retry waits for
    the window, like a transport failure's), and the known-good keys keep
    serving WITHOUT re-arming the TTL: the set keeps its true age, so the
    stale-set verdict can stand and a realm that recovered is picked up at
    the next attempt.

    The failure text names WHAT was unusable and becomes the outage the
    window raises — it must be honest for a REFUSED request, so the
    helper's own log line (not the failure text) carries what the fetcher
    does with the set."""
    global _jwks_failed_at, _jwks_failure, _jwks_unreadable
    _jwks_failed_at = datetime.now(UTC).timestamp()
    _jwks_failure = failure
    _jwks_unreadable = True
    logger.warning(f"{failure}; the cached set keeps serving")
    return _jwks_keys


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
    with a set the realm could not confirm: when the last attempt left the
    key set UNCONFIRMED (a transport failure, or an unusable answer —
    #2704), the forced fetch inside the window raises the typed outage
    instead of serving the cached set (which cannot say whether it carries
    the kid) — an IdP outage is never a bad token (#2565). The NORMAL path
    keeps serving the warm set across the outage: the requests whose key it
    DOES carry keep validating.

    An ANSWER the realm gave is judged on its KEYS: an answer with no
    usable key (an empty key list, or none that parses) never commits and
    never re-arms the TTL — the known-good set is not frozen out (#2704).
    A transport failure counts as the attempt for the failure window
    (#2705): the warm set keeps its keys, the retry waits for the window.
    """
    global _jwks_keys, _jwks_fetched_at, _jwks_forced_at, _jwks_failure
    global _jwks_failed_at, _jwks_unreadable

    now = datetime.now(UTC).timestamp()
    # Fast path: cached and still fresh → return without taking the lock.
    # The failure markers are untouched here: the warm set keeps serving the
    # keys it carries, and the markers are read only where a kid miss asks
    # the realm (the forced path) or the window answers instead of a fetch.
    if not force and _jwks_keys and (now - _jwks_fetched_at) < _JWKS_CACHE_TTL:
        return _jwks_keys
    if not force and _failure_backoff_is_active(now):
        return _warm_set_or_outage()

    async with _jwks_lock():
        # Double-check under the lock: a parallel fetcher may have just refreshed it.
        now = datetime.now(UTC).timestamp()
        if not force and _jwks_keys and (now - _jwks_fetched_at) < _JWKS_CACHE_TTL:
            return _jwks_keys
        if not force and _failure_backoff_is_active(now):
            return _warm_set_or_outage()

        if force:
            if (now - max(_jwks_fetched_at, _jwks_forced_at)) < _JWKS_FORCE_REFETCH_COOLDOWN:
                # Any fetch of ANY kind inside the cooldown window — a
                # forced refetch (including a FAILED one: a dead identity
                # provider is not retried per request) or a normal-path
                # refresh, whose set a forced GET would just reproduce —
                # answers from the cache and the kid miss stands. Barring a
                # rotation INSIDE the window: the miss then stands until
                # the window lapses — still bounded.
                if _failure_backoff_is_active(now):
                    # The last attempt left no usable key set: the realm
                    # could not be reached — or answered with nothing
                    # usable — so the cached set is UNCONFIRMED and cannot
                    # say whether it carries the kid this miss asks about.
                    # The typed outage (#2565, #2704), never a bad-token
                    # 401 — an identity-provider outage is not a bad token.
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
                payload = response.json()
        except Exception as e:
            # The realm could not be reached: its CURRENT key set is
            # unknown. The cached set keeps serving the requests whose key
            # it DOES carry — but it cannot answer a kid miss, because the
            # question went to an identity provider that could not answer
            # it.
            _jwks_failed_at = datetime.now(UTC).timestamp()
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
                if not _jwks_unreadable:
                    # A failed attempt still counts as the attempt for the
                    # WARM set's freshness window (#2705): without moving
                    # the timestamp, an outage past the TTL re-fetches on
                    # every request. An UNREADABLE set keeps its true age
                    # (#2704) — arming it would read the stale set as
                    # current and turn the next kid miss into an honest
                    # 401.
                    _jwks_fetched_at = _jwks_failed_at
                logger.warning(f"JWKS refresh failed, using cached keys: {e}")
                return _jwks_keys
            logger.error(f"JWKS fetch failed and no cached keys: {e}")
            # Re-raise as a typed exception so the route layer can
            # distinguish IdP-outage (503) from invalid-token (401).
            # The previous None-return made both cases surface as the
            # same 'Token validation failed' 401, masking Keycloak
            # outages from operator dashboards.
            raise JwksUnavailableError(_jwks_failure) from e

        # The realm ANSWERED: the transport failure is over, whatever the
        # answer says about its keys — only a successful FETCH clears the
        # failure state, never the freshness fast path (which serves the
        # cached set without asking the realm).
        _jwks_failure = ""
        _jwks_failed_at = 0.0
        # A proxy page or a mid-import realm can answer a document with no
        # key list at all: it is a malformed DOCUMENT (#2704), handled like
        # an empty one — never an AttributeError on every request.
        raw_keys = payload.get("keys", []) if isinstance(payload, dict) else []
        keys = [key for key in raw_keys if isinstance(key, dict)] if isinstance(raw_keys, list) else []
        if not keys and _jwks_keys:
            # An empty answer is NOT a refresh (#2704): it must not replace
            # the cached set — an empty cache never satisfies the freshness
            # fast path (it is falsy), so caching it would turn every
            # request into a Keycloak GET — and it must not read as a
            # confirmation either: the realm's current key set is unknown,
            # so the set is marked unreadable and a kid it does not carry
            # is the typed outage.
            return _mark_unreadable_and_keep_serving("the realm answered with no key at all")
        # Parse each key now, and commit only when at least one is usable
        # (#2704): a document whose every key fails to parse must not
        # freeze the known-good set out for a TTL. The fleet stores the
        # keys raw and lets jose build them at validation time; the probe
        # answers the only question a commit must settle — is ANY of this
        # usable?
        usable_keys = []
        for key_data in keys:
            kid = key_data.get("kid")
            if not kid:
                logger.warning("JWKS carries a key without a kid: skipped")
                continue
            try:
                jose_jwk.construct(key_data)
            except Exception:
                logger.warning(f"JWKS carries a key that failed to parse: kid {kid} skipped")
                continue
            usable_keys.append(key_data)
        if not usable_keys:
            if _jwks_keys:
                return _mark_unreadable_and_keep_serving("the realm answered with keys that all fail to parse")
            # No cached set to fall back on: the identity source is what is
            # broken, not the caller's token (#2704). The typed outage (503
            # at the route layer), never a bad-token 401. The failure window
            # is NOT armed (pinned by test): the realm ANSWERED, so the next
            # request retries the fetch and picks a recovered realm up at
            # once. The cost is accepted: a realm that answers is REACHABLE,
            # so each retry is a cheap, fast-failing GET — the per-request
            # amplification the window exists to prevent (#2705) is the 10 s
            # timeout wait on a DEAD realm, not this shape.
            message = "JWKS answered but no usable key, and no cached key set exists"
            logger.error(message)
            raise JwksUnavailableError(message)
        _jwks_keys = usable_keys
        _jwks_fetched_at = now
        # A usable commit is the confirmation: the realm's current key set
        # is readable again (#2704).
        _jwks_unreadable = False
        logger.info(f"JWKS refreshed from {jwks_uri} ({len(_jwks_keys)} keys)")
        return _jwks_keys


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

        key_data = _find_key(keys, kid)
        if key_data is None:
            # The realm may have rotated its signing key since the cache was
            # filled: force ONE cache-invalidated refetch before refusing
            # (bounded — see _fetch_jwks). A kid the REFRESHED set still
            # does not carry is a genuine unknown kid.
            keys = await _fetch_jwks(force=True)
            key_data = _find_key(keys, kid)
        if not key_data:
            if _jwks_unreadable:
                # The realm's CURRENT key set is known-unreadable (#2704):
                # the last answer carried no usable key, so this kid may be
                # the realm's new key — a stale set cannot claim the realm
                # does not serve it. The typed outage (503 at the route
                # layer), never the bad-token 401 that logs the user out.
                # (A usable commit inside the forced refetch above cleared
                # the flag — and then the 401 is the true verdict of the
                # set that now stands.)
                raise JwksUnavailableError(
                    "the realm's key set is unreadable, and this bearer's key is not in the last usable set"
                )
            logger.warning(f"No matching JWKS key for kid: {kid}")
            return None

        # Build RSA public key from JWKS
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
