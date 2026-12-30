# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Host infrastructure: the ``/v1/runs`` ingress authentication (#2369,
ADR agentic-015 Decision 2, revised 2026-12-11).

The run ingress authenticates as the CALLER'S OWN USER — the chatqna
delegation pattern — not as a service credential. The BFF forwards the
user's Keycloak token on the run body (it rides there for the tool
adapters' egress), and this module reads the SAME value: nothing new
travels the wire, and no new client, secret or grant is provisioned.

The validation shape ports the Python fleet's proven validator
(``genie-ai-overlay/chatqna/keycloak_token_validator.py`` — deleted with
the legacy-query family, #3143; the git history keeps it): the realm's
JWKS (cached, single-flight, 5-minute TTL, served from cache across an
IdP outage), the #1636 issuer SET (the mint host stamps ``iss`` — the
public and the internal host of the SAME deployment are both accepted,
nothing else), and the signature/freshness checks. A realm that ROTATED
its signing key is picked up by a forced, cooldown-bounded refetch
instead of at the next TTL boundary: a key the cached set does not carry
forces ONE cache-invalidated refetch (#2545).

The run body carries NO identity: the ingress authenticates the bearer
alone and derives the caller's identity from the validated claims — the
``iss#sub`` composite, the same form the backend stores as the user's
identity (the operator's ruling of 2026-12-08, delivered by #2502). The
context the body carries is AUTHORIZATION only: a body that names a
``user_id`` is refused as an unknown field before the ingress runs.

Audience: NOT verified, mirroring the fleet validator
(``options={"verify_aud": False}``) — the operator's ruling of
2026-12-08 keeps exactly the fleet's checks (signature, issuer set,
freshness).

Fail-closed at both ends of the trust decision: a missing, malformed,
expired or foreign-issuer bearer raises ``UserUnauthorized`` (401); a
Keycloak that cannot be reached — or whose JWKS answers with no usable
key — and that holds no cached key set raises
``IdentityProviderUnavailable`` (503 — an IdP outage is never misread as
a bad token). The same outage answers when the realm's CURRENT key set
is known-unreadable — an UNUSABLE ANSWER (the realm answered, and no key
could be read from what it answered) — and the bearer names a key the
cached set does not carry (#2528): a stale set cannot claim the realm
does not serve the key — and equally when the refetch a kid miss forces
fails (#2545): a realm that cannot answer cannot say the key is not
served.

The TRANSPORT shape is deliberately different: a realm that did not
answer AT ALL — unreachable, an HTTP error, or a body that is not JSON —
leaves its key set PRESUMED UNCHANGED, so the cached set stays current
and keeps serving. It is UNCONFIRMED though: while the failure window
holds, a kid miss is the typed outage (a realm that could not answer
cannot say the key is not served — #2545), and the honest 401 returns
once it answers again. That presumption does not survive an unusable
ANSWER: once the realm has answered with nothing usable, its current key
set is unknown, and a later transport failure does not make it known
again.

An unusable answer never re-arms the TTL (#2528): the warm set keeps
its true age, the retry waits for the short outage window (one attempt
per window, never one per request), and a realm that recovered is
picked up at the next attempt. Env is read lazily so tests and the
module import order always see the settled deployment.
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
# The parsed public keys, one per kid: built once per JWKS refresh, not per
# request (the RSA rebuild is the expensive part of a cache hit).
_jwks_parsed: dict[str, Any] = {}
_jwks_fetched_at: float = 0.0
# Whether the realm's CURRENT key set is known-unreadable: an answer the
# validator could not use (an answer that yields no usable key — an empty
# key list, keys that cannot be parsed, or a JSON body with no key list at
# all) leaves the cached set's currency unknown — the realm may have
# rotated behind it. A transport failure afterwards does NOT restore that
# knowledge (a realm that did not answer changed nothing we can see, but
# it also does not tell us the set is current). Cleared by the next
# successful commit.
_jwks_unreadable: bool = False
# The last attempt that produced no usable key set (a transport failure,
# or an unusable ANSWER on a warm cache — the COLD unusable answer does
# not arm it: the realm answered, so the next request retries at once):
# inside this short window the warm set keeps serving without a fetch and
# no cached keys mean the typed outage. The window is much shorter than
# the TTL so a recovered IdP is picked up quickly.
_JWKS_FAILURE_BACKOFF_SECONDS = 30
_jwks_failed_at: float = 0.0
_jwks_failure: str = ""
# The refetch-on-unknown-kid path (see validate_user_bearer) bypasses the TTL
# cache, so it carries its own bound: at most one FORCED refetch per this
# window. Without it, a caller sending random kids would turn every miss into
# a Keycloak GET — a fetch storm against the identity provider.
_JWKS_FORCE_REFETCH_COOLDOWN = 10.0
_jwks_forced_at: float = 0.0
# One lock per running event loop (an ``asyncio.Lock`` binds to the loop
# that created it; keying by ``id(loop)`` keeps the cold-start single-flight
# correct across tests that spawn fresh loops).
_jwks_locks: dict[int, asyncio.Lock] = {}


class UserUnauthorized(Exception):
    """The caller presented no bearer, a malformed one, or one this realm
    did not mint. The ingress answers 401."""


class IdentityProviderUnavailable(Exception):
    """Keycloak's JWKS is unreachable — or answers with no usable key — and
    no cached key set exists; or the realm's current key set is
    known-unreadable — an unusable ANSWER — and the bearer names a key
    the cached set does not carry (#2528); or the refetch a kid miss
    forces fails (the realm cannot be reached, so it cannot answer the
    miss) (#2545). The ingress answers 503 — an identity-provider outage
    is not a bad token."""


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


_issuers_memo: set[str] | None = None


def _expected_issuers() -> set[str]:
    """The issuer SET this deployment accepts (#1636): the realm runs
    without a pinned frontendUrl, so Keycloak stamps the MINT HOST into
    ``iss``. A token minted through the public host and one minted through
    the internal host are both this deployment's; a foreign issuer never
    is. Memoized: it is a process constant (``_reset_for_testing`` is the
    invalidation seam)."""
    global _issuers_memo
    if _issuers_memo is None:
        realm = _realm()
        _issuers_memo = {
            f"{_public_base()}/realms/{realm}",
            f"{_internal_base()}/realms/{realm}",
        }
    return _issuers_memo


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
    keys = payload.get("keys", []) if isinstance(payload, dict) else []
    # A proxy page or a mid-import realm can answer a non-list: it is a
    # malformed DOCUMENT, handled like an empty one (never an AttributeError
    # on every request).
    return [key for key in keys if isinstance(key, dict)] if isinstance(keys, list) else []


def _cache_is_fresh(now: float) -> bool:
    # Truthiness, the fleet validator's rule: an EMPTY set is not a warm
    # cache (a realm mid-import answered empty; the next request must retry,
    # and an outage with no keys is the typed 503, never a bad-token 401).
    return bool(_jwks_keys) and (now - _jwks_fetched_at) < _JWKS_CACHE_TTL_SECONDS


def _failure_backoff_is_active(now: float) -> bool:
    """The last attempt that produced no usable key set failed inside the
    backoff window — the arithmetic alone. Whether the failure MATTERS
    depends on the caller's cache state: the warm path keeps serving the
    cached keys and waits for the window to lapse, the cold path answers
    the typed outage, and the refetch-on-unknown-kid path uses this form
    alone (a warm set the failure left unconfirmed must not answer a kid
    miss with a 401)."""
    return bool(_jwks_failed_at) and (now - _jwks_failed_at) < _JWKS_FAILURE_BACKOFF_SECONDS


def _failure_is_recent(now: float) -> bool:
    """A recent attempt that produced no usable key set. With NO cached
    keys the answer is the typed outage without fetching: a dead IdP must
    not be fetched per request (the single flight would serialize every
    caller on the dead provider). With a WARM set the cached keys keep
    serving and the retry waits for the window to lapse — one attempt per
    window, never one per request."""
    return _failure_backoff_is_active(now)


def _warm_set_or_outage() -> list[dict[str, Any]]:
    """What a recent attempt that produced no usable key set answers: the
    warm set keeps serving (the retry waits for the window), and with no
    cached keys the typed outage — never a fetch."""
    if _jwks_keys:
        return _jwks_keys
    raise IdentityProviderUnavailable(_jwks_failure)


def _mark_unreadable_and_keep_serving(message: str) -> list[dict[str, Any]]:
    """An unusable ANSWER with a warm cache (#2528): the realm answered,
    and no key could be read from what it answered — so its CURRENT key
    set is unknown. The set is marked unreadable (a kid it does not carry
    may be the realm's new key), the outage window arms (the retry waits
    for the window, like the transport failure's), and the known-good
    keys keep serving WITHOUT re-arming the TTL: the set keeps its true
    age, so the stale-set verdict can stand and a realm that recovered
    is picked up at the next attempt.

    The message is ALSO the failure the window names: a kid miss inside
    the window is answered with it, so it must not be empty."""
    global _jwks_failed_at, _jwks_failure, _jwks_unreadable
    _jwks_failed_at = time.time()
    _jwks_failure = message
    _jwks_unreadable = True
    logger.warning("%s, keeping the cached keys", message)
    return _jwks_keys


async def _fetch_jwks(force: bool = False) -> list[dict[str, Any]]:
    """The cached JWKS set: fresh cache wins, one fetch per expiry
    boundary, and a stale cache serves an IdP outage.

    ``force=True`` is the refetch-on-unknown-kid path: it BYPASSES the TTL
    freshness check (a realm key rotation invalidates the cached set long
    before the 300 s window expires) while keeping the single-flight lock,
    and it is BOUNDED to one forced refetch per
    ``_JWKS_FORCE_REFETCH_COOLDOWN``: when any fetch — a forced one
    (including a failed attempt) or a normal-path refresh — already ran
    inside the window, the cached set answers and the kid miss stands.
    Barring a rotation INSIDE the window: the miss then stands until the
    window lapses — still bounded. An attempt the identity provider cannot
    answer raises the typed outage instead of serving a set that cannot
    support the kid-miss verdict.
    """
    global _jwks_keys, _jwks_fetched_at, _jwks_failed_at, _jwks_failure, _jwks_unreadable, _jwks_forced_at

    now = time.time()
    if not force and _cache_is_fresh(now):
        return _jwks_keys
    if not force and _failure_is_recent(now):
        return _warm_set_or_outage()

    async with _jwks_lock():
        now = time.time()
        if not force and _cache_is_fresh(now):
            return _jwks_keys
        if not force and _failure_is_recent(now):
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
                    # The fetch inside the window left no usable key set: the
                    # cached set is unconfirmed, so the kid miss is not a
                    # verdict it can support — the question went to an
                    # identity provider that could not answer it. The typed
                    # outage (#2508's rule: an outage is never read as a bad
                    # token).
                    raise IdentityProviderUnavailable(_jwks_failure)
                # The caller of the forced path (validate_user_bearer) ran
                # the normal fetch first, which either raises or leaves a
                # warm set — so the cached set here is always present.
                return _jwks_keys
            _jwks_forced_at = now
        try:
            keys = await _fetch_jwks_http()
        except Exception as exc:
            _jwks_failed_at = time.time()
            # str() may be empty (an argless exception): the backoff is keyed
            # on the timestamp, and the message always names something.
            _jwks_failure = str(exc) or type(exc).__name__
            if _jwks_keys:
                if force:
                    # The forced attempt exists to answer a kid miss, and an
                    # outage cannot answer it: serving the cached set here
                    # would refuse a bearer the realm may in fact serve —
                    # the exact misreading #2508 forbids. The warm set keeps
                    # serving the requests whose key it CARRIES (the normal
                    # path above); only the unresolvable kid miss gets here.
                    logger.warning("Forced JWKS refetch failed: %s", exc)
                    raise IdentityProviderUnavailable(_jwks_failure) from exc
                if not _jwks_unreadable:
                    # A failed attempt still counts as an attempt for the
                    # WARM set: without moving the timestamp (read AFTER
                    # the awaited attempt), an outage re-fetches on every
                    # request instead of once per TTL window.
                    _jwks_fetched_at = _jwks_failed_at
                # The realm did not answer, so its key set is presumed
                # unchanged — UNLESS an unusable answer already proved it
                # unreadable (#2528): then the set keeps its stale age, the
                # stale-set verdict stands, and the backoff bounds the
                # retries.
                logger.warning("JWKS refresh failed, using cached keys: %s", exc)
                return _jwks_keys
            logger.error("JWKS fetch failed and no cached keys: %s", exc)
            raise IdentityProviderUnavailable(_jwks_failure) from exc
        # The IdP answered: the failure window is over, whatever the answer.
        _jwks_failure = ""
        _jwks_failed_at = 0.0
        if not keys and _jwks_keys:
            # A realm mid-import can answer EMPTY: that is not a refresh
            # (the fleet validator's rule).
            return _mark_unreadable_and_keep_serving("JWKS answered empty")
        # Build the parsed map FIRST, and commit only when it parsed: a
        # document whose every key fails to parse must not freeze the old
        # (known-good) set out for a TTL — the raw/parsed pair is committed
        # together or not at all.
        parsed = {}
        for key_data in keys:
            kid = key_data.get("kid")
            if not kid:
                logger.warning("JWKS carries a key without a kid: skipped")
                continue
            try:
                parsed[kid] = jwt.algorithms.RSAAlgorithm.from_jwk(json.dumps(key_data))
            except Exception:
                logger.warning("JWKS carries a key that failed to parse: kid %s skipped", kid)
                continue
        if not parsed:
            # An answer that yields no usable key is not a refresh (the
            # empty-document rule, generalized): the raw/parsed pair is
            # committed together or not at all, so a malformed document
            # never freezes a known-good set out for a TTL beside an empty
            # parsed map.
            if _jwks_keys:
                return _mark_unreadable_and_keep_serving("JWKS answered but no usable key")
            # No cached set to fall back on: the identity source is what
            # is broken, not the caller's token. The typed outage (503),
            # never a bad-token 401. The failure window is NOT armed: the
            # realm ANSWERED, so the next request retries the fetch and
            # picks a recovered realm up at once (the empty-document
            # rule).
            message = "JWKS answered but no usable key, and no cached key set exists"
            logger.error(message)
            raise IdentityProviderUnavailable(message)
        _jwks_keys = keys
        _jwks_parsed.clear()
        _jwks_parsed.update(parsed)
        _jwks_fetched_at = time.time()
        # The realm's current key set is readable again.
        _jwks_unreadable = False
        logger.info("JWKS refreshed from %s (%d keys)", _jwks_uri(), len(keys))
        return _jwks_keys


async def validate_user_bearer(token: str | None) -> dict[str, Any]:
    """Validate the caller's own user bearer and return its claims.

    Raises ``UserUnauthorized`` for a missing, malformed, expired or
    foreign-issuer bearer, and ``IdentityProviderUnavailable`` when the
    realm's JWKS cannot be reached — or answers with no usable key — and
    the cache is empty, or when the realm's current key set is
    known-unreadable (an unusable ANSWER) and the bearer's key is not in
    the cached set (#2528), or when the refetch a kid miss forces fails
    (#2545).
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

    await _fetch_jwks()
    public_key = _jwks_parsed.get(kid)
    if public_key is None:
        # The realm may have ROTATED its signing key since the cache was
        # filled: the cached set is merely OLD, not unusable. Force ONE
        # cache-invalidated refetch before refusing (bounded — see
        # _fetch_jwks), so the rotation is picked up by that refetch
        # instead of at the next TTL boundary (#2545). A key the REFRESHED
        # set still does not carry is a genuine unknown key — UNLESS the
        # realm's current key set is known-unreadable (#2528), where a
        # stale set cannot make that claim.
        await _fetch_jwks(force=True)
        public_key = _jwks_parsed.get(kid)
        if public_key is None:
            if _jwks_unreadable:
                # The realm's CURRENT key set is known-unreadable (#2528):
                # the last answer carried no usable key, so this kid may
                # be the realm's new key — a stale set cannot claim the
                # realm does not serve it. The typed outage (503), never a
                # bad-token 401. (A successful refresh inside the forced
                # refetch above clears the flag — and then the 401 is the
                # true verdict of the set that now stands.)
                raise IdentityProviderUnavailable(
                    "the realm's key set is unreadable, and this bearer's key is not in the last usable set"
                )
            raise UserUnauthorized("bearer was signed by a key this realm does not serve")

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
    issuer = payload.get("iss")
    if not isinstance(issuer, str) or issuer not in issuers:
        # The refusal names the fact, never the deployment's issuer set:
        # a caller must not learn which hosts this deployment accepts.
        raise UserUnauthorized("bearer issuer is not this deployment's realm")
    return payload


async def require_run_caller(bearer_header: str | None) -> dict[str, Any]:
    """The run ingress's gate: the caller's own user bearer. Returns its
    claims.

    ``bearer_header`` is the Authorization header value the BFF forwards
    on the run body (``Bearer <jwt>``); the scheme is case-insensitive
    per RFC 7235, like the chatqna gate's.
    """
    if not bearer_header:
        raise UserUnauthorized("no bearer presented")
    scheme, _, token = bearer_header.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise UserUnauthorized("bearer is not a Bearer-scheme credential")
    return await validate_user_bearer(token.strip())


def _normalized_issuer(claims: dict[str, Any]) -> str:
    """The issuer the identity and the tenant are written with: the PUBLIC
    mint host of this deployment's realm.

    The validator accepts both of #1636's issuer forms (the public and the
    internal host of the SAME deployment); the accepted-issuer set is the
    ONE home of those forms, and a token stamped with any other accepted
    member is rewritten onto the canonical one. A host that merely extends
    a base's path is not a set member and passes through untouched.
    """
    issuer = claims.get("iss")
    canonical = f"{_public_base()}/realms/{_realm()}"
    if isinstance(issuer, str) and issuer != canonical and issuer in _expected_issuers():
        return canonical
    return issuer if isinstance(issuer, str) else ""


def caller_tenant_from_claims(claims: dict[str, Any]) -> str:
    """The tenant of the validated caller: the REALM that signed.

    Read on the validated bearer, never from the gateway or the body (ADR
    agentic-018 R8). The several issuer aliases of one realm are ONE
    partition, which is what the normalisation above buys: a token minted
    through the public host and one minted through the internal host are
    the same tenant.

    No tenant is ever WRITTEN here: the value lives in the derived-scope
    cache key, in memory, until the first partition consumer exists.
    """
    issuer = _normalized_issuer(claims)
    if not issuer:
        raise UserUnauthorized("bearer carries no usable issuer")
    return issuer


def caller_identity_from_claims(claims: dict[str, Any]) -> str:
    """The identity the run carries, derived ONCE at the ingress from the
    validated claims: ``iss#sub`` — the composite the backend stores as
    the user's identity. Fail-closed: a bearer without a usable subject
    is a bad token (401), never an anonymous run.

    The issuer is NORMALIZED to the public mint host: the validator
    accepts both of #1636's issuer forms (the public and the internal
    host of the SAME deployment), and the backend stores the public
    composite — an un-normalized internal form would split the user's
    memory into two compartments and refuse their own pauses."""
    issuer = _normalized_issuer(claims)
    subject = claims.get("sub")
    if not issuer or not isinstance(subject, str) or not subject.strip():
        raise UserUnauthorized("bearer carries no usable identity (iss/sub)")
    return f"{issuer}#{subject.strip()}"


def _reset_for_testing() -> None:
    """Clear the process-global cache and memo (the tests' seam)."""
    global _jwks_keys, _jwks_fetched_at, _jwks_failed_at, _jwks_failure, _issuers_memo
    global _jwks_unreadable, _jwks_forced_at
    _jwks_keys = None
    _jwks_parsed.clear()
    _jwks_fetched_at = 0.0
    _jwks_failed_at = 0.0
    _jwks_failure = ""
    _jwks_unreadable = False
    _jwks_forced_at = 0.0
    _issuers_memo = None
    _jwks_locks.clear()
