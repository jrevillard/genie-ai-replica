# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The ``/v1/runs`` ingress authentication (#2369, ADR agentic-015 Decision 2).

Real-crypto tests: the session RSA keypair (conftest ``service_keypair``)
signs every token, the JWKS document built from its public numbers is what
the patched round trip serves, and the validator verifies signatures through
the same pyjwt path production uses — no mock stands in for the signature
check itself. Only the JWKS *fetch* (the Keycloak round trip) is replaced
per test, which is the boundary the validator owns.
"""

import asyncio
import time

import jwt
import pytest
from conftest import broken_jwks_fetch, empty_jwks_fetch, unusable_jwks_fetch
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

import auth


def _rogue_mint(pem: str, claims: dict, *, kid: str = "test-key") -> str:
    return jwt.encode(claims, pem, algorithm="RS256", headers={"kid": kid})


def _validate(token: str) -> dict:
    return asyncio.run(auth.validate_user_bearer(token))


def _require(bearer_header: str | None) -> dict:
    return asyncio.run(auth.require_run_caller(bearer_header))


def test_a_valid_user_bearer_is_accepted(service_auth):
    claims = service_auth.claims()
    payload = _validate(service_auth.mint(claims))
    assert payload["sub"] == claims["sub"]


def test_a_missing_bearer_is_refused(service_auth):
    with pytest.raises(auth.UserUnauthorized):
        _validate("")


def test_an_expired_bearer_is_refused(service_auth):
    expired = service_auth.claims(exp=int(time.time()) - 10)
    with pytest.raises(auth.UserUnauthorized):
        _validate(service_auth.mint(expired))


def test_a_foreign_issuer_is_refused(service_auth):
    foreign = service_auth.claims(iss="https://evil.example/realms/genie")
    with pytest.raises(auth.UserUnauthorized):
        _validate(service_auth.mint(foreign))


def test_the_internal_issuer_is_accepted_beside_the_public_one(service_auth):
    """#1636: the mint host stamps iss — a token minted through the
    deployment's internal host carries the internal issuer and must be
    accepted beside the public one."""
    payload = _validate(service_auth.mint(service_auth.claims(iss=service_auth.internal_issuer())))
    assert payload["sub"] == service_auth.subject()


def test_a_foreign_issuer_refusal_does_not_enumerate_the_accepted_hosts(service_auth):
    """The refusal names the fact, never the deployment's issuer set."""
    foreign = service_auth.claims(iss="https://evil.example/realms/genie")
    with pytest.raises(auth.UserUnauthorized) as refused:
        _validate(service_auth.mint(foreign))
    message = str(refused.value)
    assert service_auth.public_issuer() not in message
    assert service_auth.internal_issuer() not in message


def test_a_signature_from_a_key_outside_the_jwks_is_refused(service_auth):
    rogue = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    rogue_pem = rogue.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    with pytest.raises(auth.UserUnauthorized):
        _validate(_rogue_mint(rogue_pem, service_auth.claims()))


def test_an_unknown_kid_is_refused(service_auth):
    with pytest.raises(auth.UserUnauthorized):
        _validate(service_auth.mint(service_auth.claims(), kid="no-such-key"))


def test_a_malformed_bearer_is_refused(service_auth):
    with pytest.raises(auth.UserUnauthorized):
        _validate("not-a-jwt")


def test_the_jwks_unreachable_with_an_empty_cache_is_an_idp_outage(service_auth, monkeypatch):
    """The typed boundary: an IdP outage must surface as 503-class, never
    read as a bad-token 401."""

    async def _broken_fetch():
        raise ConnectionError("keycloak unreachable")

    monkeypatch.setattr(auth, "_fetch_jwks_http", _broken_fetch)
    with pytest.raises(auth.IdentityProviderUnavailable):
        _validate(service_auth.mint(service_auth.claims()))


def test_the_jwks_unreachable_with_a_warm_cache_still_validates(service_auth, monkeypatch):
    """Keycloak down AFTER a successful fetch: the cached keys keep serving —
    a rotation-less outage must not take the seam down with the IdP. The
    cache is AGED first, so the stale-serving branch (not the fresh fast
    path) is what answers."""
    token = service_auth.mint(service_auth.claims())
    _validate(token)  # warms the cache
    auth._jwks_fetched_at -= auth._JWKS_CACHE_TTL_SECONDS + 1

    calls = []

    async def _broken_fetch():
        calls.append(1)
        raise ConnectionError("keycloak unreachable")

    monkeypatch.setattr(auth, "_fetch_jwks_http", _broken_fetch)
    payload = _validate(token)
    assert payload["sub"] == service_auth.subject()
    assert len(calls) == 1


def test_an_empty_document_is_never_a_warm_cache(service_auth, monkeypatch):
    """The fleet's truthiness rule: an EMPTY answer is not a warm cache. It
    is the typed outage (no usable key and no cached set), a recovered
    Keycloak is picked up on the NEXT request — the empty answer never
    poisons the cache for a TTL — and an outage after that recovery is
    served from the warm set, never a bad-token 401."""

    async def _empty_fetch():
        return []

    monkeypatch.setattr(auth, "_fetch_jwks_http", _empty_fetch)
    token = service_auth.mint(service_auth.claims())
    # No key matches, and no cached set exists: the identity source is
    # what is broken — the typed 503, never a bad-token 401.
    with pytest.raises(auth.IdentityProviderUnavailable):
        _validate(token)

    # Keycloak recovers: the very next request fetches the real keys.
    async def _real_fetch():
        return service_auth.keys()

    monkeypatch.setattr(auth, "_fetch_jwks_http", _real_fetch)
    assert _validate(token)["sub"] == service_auth.subject()

    # Now an outage: the keys are warm, so the cached set serves (200).
    async def _broken_fetch():
        raise ConnectionError("keycloak unreachable")

    monkeypatch.setattr(auth, "_fetch_jwks_http", _broken_fetch)
    auth._jwks_fetched_at -= auth._JWKS_CACHE_TTL_SECONDS + 1
    assert _validate(token)["sub"] == service_auth.subject()


def test_the_gate_returns_the_claims_of_a_valid_bearer(service_auth):
    claims = service_auth.claims()
    payload = _require(f"Bearer {service_auth.mint(claims)}")
    assert payload["sub"] == claims["sub"]


def test_the_gate_refuses_a_missing_bearer(service_auth):
    with pytest.raises(auth.UserUnauthorized):
        _require(None)


def test_the_gate_refuses_a_non_bearer_scheme(service_auth):
    with pytest.raises(auth.UserUnauthorized):
        _require(f"Basic {service_auth.mint(service_auth.claims())}")


def test_the_gate_accepts_the_scheme_in_any_case(service_auth):
    """RFC 7235: the scheme is case-insensitive."""
    payload = _require(f"bearer {service_auth.mint(service_auth.claims())}")
    assert payload["sub"] == service_auth.subject()


def test_a_foreign_audience_is_accepted(service_auth):
    """The operator's 2026-12-08 ruling: no audience check. The validator
    keeps the fleet's checks (signature, issuer set, freshness) with
    ``verify_aud`` disabled, so a token carrying an audience this
    deployment never serves is validated like any other."""
    claims = service_auth.claims(aud="some-other-service")
    payload = _validate(service_auth.mint(claims))
    assert payload["sub"] == service_auth.subject()
    assert payload["aud"] == "some-other-service"


def test_a_retired_kid_is_not_served_from_the_parsed_cache(service_auth, monkeypatch):
    """A refresh replaces the parsed keys: a kid the new document no longer
    carries must stop validating at once (the parsed cache follows the raw
    document, it never outlives it)."""
    import jwt
    from cryptography.hazmat.primitives.asymmetric import rsa

    token = service_auth.mint(service_auth.claims())
    _validate(token)  # warms the cache with the session key (kid test-key)

    other = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    other_jwk = jwt.algorithms.RSAAlgorithm.to_jwk(other.public_key(), as_dict=True)

    async def _without_the_session_key():
        return [{**other_jwk, "use": "sig", "alg": "RS256", "kid": "another-key"}]

    monkeypatch.setattr(auth, "_fetch_jwks_http", _without_the_session_key)
    auth._jwks_fetched_at -= auth._JWKS_CACHE_TTL_SECONDS + 1
    with pytest.raises(auth.UserUnauthorized):
        _validate(token)


def test_an_empty_answer_keeps_a_warm_cache_serving(service_auth, monkeypatch):
    """A realm mid-import can answer EMPTY: that is not a refresh. The warm
    set keeps serving the same request (never a 401 because of one empty
    answer)."""
    token = service_auth.mint(service_auth.claims())
    _validate(token)  # warms the cache
    auth._jwks_fetched_at -= auth._JWKS_CACHE_TTL_SECONDS + 1

    async def _empty_fetch():
        return []

    monkeypatch.setattr(auth, "_fetch_jwks_http", _empty_fetch)
    payload = _validate(token)
    assert payload["sub"] == service_auth.subject()


def test_a_rotated_signing_key_is_picked_up_at_once(service_auth, monkeypatch):
    """#2545: the realm ROTATED its signing key. The cached set is merely
    OLD — not unusable — so a kid miss must force ONE cache-invalidated
    refetch instead of refusing the bearer for the rest of the 300 s TTL
    (per pod). The refresh carries the rotated key, the bearer validates,
    and the cache serves it from then on."""
    _validate(service_auth.mint(service_auth.claims()))  # warms the cache
    # Fresh, but OLD enough for a forced refetch to be allowed.
    auth._jwks_fetched_at -= auth._JWKS_FORCE_REFETCH_COOLDOWN + 1

    rotated = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    rotated_pem = rotated.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode("ascii")
    rotated_jwk = jwt.algorithms.RSAAlgorithm.to_jwk(rotated.public_key(), as_dict=True)
    rotated_token = _rogue_mint(rotated_pem, service_auth.claims(), kid="rotated-key")

    calls = []

    async def _rotated_fetch():
        calls.append(1)
        return [*service_auth.keys(), {**rotated_jwk, "use": "sig", "alg": "RS256", "kid": "rotated-key"}]

    monkeypatch.setattr(auth, "_fetch_jwks_http", _rotated_fetch)
    payload = _validate(rotated_token)
    assert payload["sub"] == service_auth.subject()
    assert len(calls) == 1, "exactly one forced refetch — the first lookup was served from the fresh cache"
    assert "rotated-key" in auth._jwks_parsed, "the cache now carries the rotated key"


def test_random_kids_cannot_storm_the_identity_provider(service_auth, monkeypatch):
    """The forced refetch is BOUNDED: a caller sending random kids causes at
    most ONE Keycloak GET per cooldown window, and every bearer is still
    refused — the forced refetch mints no acceptance."""
    _validate(service_auth.mint(service_auth.claims()))  # warms the cache
    auth._jwks_fetched_at -= auth._JWKS_FORCE_REFETCH_COOLDOWN + 1  # old enough for a forced refetch, still TTL-fresh

    calls = []

    async def _counting_fetch():
        calls.append(1)
        return service_auth.keys()

    monkeypatch.setattr(auth, "_fetch_jwks_http", _counting_fetch)
    for index in range(5):
        with pytest.raises(auth.UserUnauthorized):
            _validate(service_auth.mint(service_auth.claims(), kid=f"forged-{index}"))
    assert len(calls) == 1, "one forced refetch per cooldown window — later misses must not fetch again"


def test_a_just_fetched_set_skips_the_forced_refetch(service_auth, monkeypatch):
    """A set the normal path fetched moments ago is the realm's answer as of
    that moment: re-asking inside the window would reproduce it, so the kid
    miss refuses the bearer WITHOUT a second back-to-back GET — a rotation
    landing inside the window stands until the window lapses (the fleet's
    bound, still bounded)."""
    _validate(service_auth.mint(service_auth.claims()))  # warms the cache
    # Deterministic, not wall-clock: the warm fetch must read as INSIDE the
    # cooldown window even if the runner stalled between the two calls.
    auth._jwks_fetched_at = time.time()

    calls = []

    async def _counting_fetch():
        calls.append(1)
        return service_auth.keys()

    monkeypatch.setattr(auth, "_fetch_jwks_http", _counting_fetch)
    with pytest.raises(auth.UserUnauthorized):
        _validate(service_auth.mint(service_auth.claims(), kid="forged-key"))
    assert calls == [], "no GET reaches the identity provider inside the cooldown window"


def test_a_failed_forced_refetch_is_the_typed_outage(service_auth, monkeypatch):
    """#2508's rule holds on the forced path: a dead identity provider
    during the FORCED refetch cannot answer the kid miss, so the ingress
    answers the typed 503 — never a bad-token 401 the unconfirmed set
    cannot support — and the FAILED attempt consumes the cooldown window,
    so the dead provider is not fetched per request."""
    _validate(service_auth.mint(service_auth.claims()))  # warms the cache
    auth._jwks_fetched_at -= auth._JWKS_FORCE_REFETCH_COOLDOWN + 1  # old enough for a forced refetch, still TTL-fresh

    attempts = []

    async def _dead_fetch():
        attempts.append(1)
        raise ConnectionError("keycloak unreachable")

    monkeypatch.setattr(auth, "_fetch_jwks_http", _dead_fetch)
    for index in range(3):
        with pytest.raises(auth.IdentityProviderUnavailable):
            _validate(service_auth.mint(service_auth.claims(), kid=f"forged-{index}"))
    assert len(attempts) == 1, "one failed forced refetch per cooldown window — later misses must not retry"
    assert "test-key" in auth._jwks_parsed, "the cached set survived the failed forced refetch"

    # A bearer whose key the cached set CARRIES keeps validating across the
    # same outage — the warm set still serves the requests it can answer.
    assert _validate(service_auth.mint(service_auth.claims()))["sub"] == service_auth.subject()


def test_concurrent_unknown_kid_misses_share_one_forced_fetch(service_auth, monkeypatch):
    """The forced path keeps the single-flight promise under concurrency: N
    simultaneous unknown-kid requests coalesce into ONE forced GET, and the
    rest are refused from the cache — the cooldown check runs under the
    lock, so a rotation burst cannot fan out into one GET per miss."""
    _validate(service_auth.mint(service_auth.claims()))  # warms the cache
    auth._jwks_fetched_at -= auth._JWKS_FORCE_REFETCH_COOLDOWN + 1  # old enough for a forced refetch, still TTL-fresh

    calls = []

    async def _slow_fetch():
        calls.append(1)
        await asyncio.sleep(0.01)
        return service_auth.keys()

    monkeypatch.setattr(auth, "_fetch_jwks_http", _slow_fetch)

    async def _many():
        return await asyncio.gather(
            *(auth.validate_user_bearer(service_auth.mint(service_auth.claims(), kid=f"forged-{i}")) for i in range(5)),
            return_exceptions=True,
        )

    results = asyncio.run(_many())
    assert len(results) == 5
    assert all(isinstance(result, auth.UserUnauthorized) for result in results)
    assert len(calls) == 1, "one forced GET for the whole burst — the cooldown check runs under the lock"


def test_a_valid_bearer_never_forces_a_refetch(service_auth, monkeypatch):
    """The fast path stays fast: a bearer whose key the CACHE carries is
    served from the cache — the warm path never fetches, and never forces."""
    calls = []

    async def _counting_fetch():
        calls.append(1)
        return service_auth.keys()

    monkeypatch.setattr(auth, "_fetch_jwks_http", _counting_fetch)
    token = service_auth.mint(service_auth.claims())
    _validate(token)  # cold: one fetch
    _validate(token)  # warm: the cache answers, no fetch, no forced refetch
    assert len(calls) == 1


@pytest.mark.parametrize(
    "bad_fetch", [pytest.param(empty_jwks_fetch, id="empty"), pytest.param(unusable_jwks_fetch, id="unusable")]
)
def test_an_unusable_answer_never_rearms_the_warm_cache_ttl(service_auth, monkeypatch, bad_fetch):
    """#2528: on a WARM cache, an answer the validator cannot use (an empty
    document, or one no key can be read from) must not re-arm the TTL with
    the stale set. A re-armed timestamp reads as fresh: the bad answer pins
    the set in place for another full window, and a realm whose keys
    rotated behind it is re-polled only at the next boundary. The
    known-good keys keep serving the request they answer and the timestamp
    stays at the last GOOD fetch.

    The retry stays BOUNDED, though: the warm set keeps serving inside the
    short outage window and the realm is NOT polled once per request (the
    same rule the transport failure's path follows — an outage is not
    fetched per request, or every caller queues on the degraded IdP)."""
    calls = []

    async def _counting_fetch():
        calls.append(1)
        # Slow enough that the waiters reach the lock while this attempt
        # is in flight — the branch they land on is the one INSIDE it.
        await asyncio.sleep(0.01)
        return await bad_fetch()

    token = service_auth.mint(service_auth.claims())
    _validate(token)  # warms the cache
    auth._jwks_fetched_at -= auth._JWKS_CACHE_TTL_SECONDS + 1
    aged_at = auth._jwks_fetched_at

    monkeypatch.setattr(auth, "_fetch_jwks_http", _counting_fetch)

    # The burst: every request FAILS the freshness check (the set is stale)
    # while the outage window is still unarmed, queues on the lock, and
    # finds the window armed at the check INSIDE the lock — so no second
    # attempt is made.
    async def _burst():
        return await asyncio.gather(*(auth.validate_user_bearer(token) for _ in range(5)))

    asyncio.run(_burst())
    assert len(calls) == 1
    assert auth._jwks_fetched_at == aged_at

    # The requests inside the outage window are answered from the warm set,
    # without another attempt at the realm.
    for _ in range(4):
        assert _validate(token)["sub"] == service_auth.subject()
    assert len(calls) == 1

    # The window lapses: the next request attempts the realm again.
    auth._jwks_failed_at -= auth._JWKS_FAILURE_BACKOFF_SECONDS + 1
    assert _validate(token)["sub"] == service_auth.subject()
    assert len(calls) == 2


@pytest.mark.parametrize(
    "bad_fetch", [pytest.param(empty_jwks_fetch, id="empty"), pytest.param(unusable_jwks_fetch, id="unusable")]
)
def test_a_recovered_realm_is_picked_up_at_the_next_attempt(service_auth, monkeypatch, second_keypair, bad_fetch):
    """#2528: the recovery is not deferred to a TTL boundary — once the
    outage window lapses, the next request reads the realm's CURRENT
    document, and a key the stale set never carried validates.

    The pin uses a kid ONLY the recovered document carries: a validator
    that kept serving the stale set (or that never re-attempted the
    fetch) fails it, so the recovery is really measured."""
    stale_token = service_auth.mint(service_auth.claims())
    _validate(stale_token)  # warms the cache
    auth._jwks_fetched_at -= auth._JWKS_CACHE_TTL_SECONDS + 1

    monkeypatch.setattr(auth, "_fetch_jwks_http", bad_fetch)
    assert _validate(stale_token)["sub"] == service_auth.subject()

    # The realm recovers and serves a NEW key beside the old one.
    rotated_pem, rotated_jwk = second_keypair

    async def _recovered_fetch():
        return [*service_auth.keys(), {**rotated_jwk, "use": "sig", "alg": "RS256", "kid": "rotated-key"}]

    rotated_token = jwt.encode(
        service_auth.claims(),
        rotated_pem,
        algorithm="RS256",
        headers={"kid": "rotated-key"},
    )

    # The realm is still answering unusably: the key the stale set does
    # not carry is the typed outage — the realm's current key set is
    # unreadable. (The forced refetch a kid miss makes finds the same
    # unusable answer, so the verdict stands.)
    with pytest.raises(auth.IdentityProviderUnavailable):
        _validate(rotated_token)

    # The realm recovers: the next request reads its current document, and
    # the new key validates.
    monkeypatch.setattr(auth, "_fetch_jwks_http", _recovered_fetch)
    auth._jwks_failed_at -= auth._JWKS_FAILURE_BACKOFF_SECONDS + 1
    assert _validate(rotated_token)["sub"] == service_auth.subject()

    # The successful commit also CLEARS the unreadable state: the realm's
    # current key set is readable again, so a kid it does not carry is the
    # honest 401, never the stale-set outage.
    assert not auth._jwks_unreadable
    never_served = service_auth.mint(service_auth.claims(), kid="no-such-key")
    with pytest.raises(auth.UserUnauthorized):
        _validate(never_served)


def test_a_forced_refetch_that_finds_an_unusable_answer_is_the_typed_outage(service_auth, monkeypatch, second_keypair):
    """#2528 + #2545: the forced refetch a kid miss makes can ITSELF find an
    unusable answer — the realm rotated its key and is mid-import. The
    marker that refetch sets is read by the verdict that follows: the kid
    miss is the typed 503 (a stale set cannot claim the realm does not
    serve the key), never a bad-token 401.

    And the realm stays POLLED: the cached set is still fresh (the
    unusable answer does not re-arm the TTL), so the only path that asks
    the realm again is the forced one — once its cooldown lapses, a
    recovered realm is picked up instead of waiting for the 300 s TTL."""
    rotated_pem, rotated_jwk = second_keypair
    good = service_auth.mint(service_auth.claims())
    _validate(good)  # warms the cache — fresh

    async def _unusable_fetch():
        return [{"kid": "test-key", "kty": "RSA", "e": "AQAB"}]

    monkeypatch.setattr(auth, "_fetch_jwks_http", _unusable_fetch)
    rotated_token = jwt.encode(
        service_auth.claims(),
        rotated_pem,
        algorithm="RS256",
        headers={"kid": "rotated-key"},
    )

    # The kid miss forces the refetch (the cached set is old enough for the
    # forced path's cooldown — it stays FRESH: the TTL is five minutes);
    # the realm answers unusably.
    auth._jwks_fetched_at -= auth._JWKS_FORCE_REFETCH_COOLDOWN + 1
    with pytest.raises(auth.IdentityProviderUnavailable):
        _validate(rotated_token)
    assert auth._jwks_unreadable
    assert auth._cache_is_fresh(time.time()), "the unusable answer did not age the cached set"

    # The realm recovers and serves the rotated key. The forced path's
    # cooldown lapses: the next miss asks the realm again — the cached set
    # is still fresh, so no normal-path fetch would.
    async def _recovered_fetch():
        return [*service_auth.keys(), {**rotated_jwk, "use": "sig", "alg": "RS256", "kid": "rotated-key"}]

    monkeypatch.setattr(auth, "_fetch_jwks_http", _recovered_fetch)
    auth._jwks_forced_at -= auth._JWKS_FORCE_REFETCH_COOLDOWN + 1
    auth._jwks_fetched_at -= auth._JWKS_FORCE_REFETCH_COOLDOWN + 1
    assert _validate(rotated_token)["sub"] == service_auth.subject()
    assert "rotated-key" in auth._jwks_parsed


def test_a_cold_outage_names_the_failure(service_auth, monkeypatch):
    """The cold transport path's message names the failure — an argless
    exception included (the backoff is keyed on the attempt, and the typed
    outage always carries a message)."""

    async def _silent_fetch():
        raise ConnectionError()

    monkeypatch.setattr(auth, "_fetch_jwks_http", _silent_fetch)
    with pytest.raises(auth.IdentityProviderUnavailable) as unavailable:
        _validate(service_auth.mint(service_auth.claims()))
    assert "ConnectionError" in str(unavailable.value)


def test_a_kid_miss_on_a_known_stale_set_is_the_typed_outage(service_auth, monkeypatch):
    """#2528: the warm set served across an unusable answer is KNOWN STALE —
    the realm's current key set is unreadable, so a kid the set does not
    carry may be the realm's NEW key. 'Bearer was signed by a key this
    realm does not serve' is a claim a stale set cannot make: the kid miss
    is the typed outage (503), never a bad-token 401. A bearer whose kid
    the set DOES carry still validates — the keys held are still the
    realm's historical keys."""
    good = service_auth.mint(service_auth.claims())
    _validate(good)  # warms the cache
    auth._jwks_fetched_at -= auth._JWKS_CACHE_TTL_SECONDS + 1

    monkeypatch.setattr(auth, "_fetch_jwks_http", unusable_jwks_fetch)
    assert _validate(good)["sub"] == service_auth.subject()

    unknown_kid = service_auth.mint(service_auth.claims(), kid="no-such-key")
    with pytest.raises(auth.IdentityProviderUnavailable):
        _validate(unknown_kid)


def test_a_transport_failure_after_an_unusable_answer_keeps_the_stale_verdict(service_auth, monkeypatch):
    """#2528: the transport shape presumes the realm's key set UNCHANGED —
    but that presumption does not survive an unusable ANSWER: once the
    realm has answered with nothing usable, its current key set is
    unknown, and a realm that stops answering altogether does not make it
    known again. The set keeps its stale age (the transport failure must
    not re-arm it), the kid miss stays the typed outage, and the retries
    stay bounded."""
    good = service_auth.mint(service_auth.claims())
    _validate(good)  # warms the cache
    auth._jwks_fetched_at -= auth._JWKS_CACHE_TTL_SECONDS + 1

    # The realm answers with nothing usable.
    monkeypatch.setattr(auth, "_fetch_jwks_http", unusable_jwks_fetch)
    assert _validate(good)["sub"] == service_auth.subject()
    aged_at = auth._jwks_fetched_at

    # The window lapses and the realm now stops answering at all.
    monkeypatch.setattr(auth, "_fetch_jwks_http", broken_jwks_fetch)
    auth._jwks_failed_at -= auth._JWKS_FAILURE_BACKOFF_SECONDS + 1
    assert _validate(good)["sub"] == service_auth.subject()
    assert auth._jwks_fetched_at == aged_at

    unknown_kid = service_auth.mint(service_auth.claims(), kid="no-such-key")
    with pytest.raises(auth.IdentityProviderUnavailable):
        _validate(unknown_kid)


def test_a_transport_failure_alone_keeps_the_cached_set_current(service_auth, monkeypatch):
    """The transport shape: a realm that did not answer leaves its key set
    PRESUMED UNCHANGED, so the cached set stays CURRENT (the failed
    attempt counts as the attempt for the TTL window) — but the set it
    left is UNCONFIRMED, so a kid miss cannot be its verdict: the typed
    outage answers while the failure window holds (#2545's rule on the
    forced path). Once the realm answers again, the kid miss is the
    honest 401."""
    good = service_auth.mint(service_auth.claims())
    _validate(good)  # warms the cache
    auth._jwks_fetched_at -= auth._JWKS_CACHE_TTL_SECONDS + 1

    monkeypatch.setattr(auth, "_fetch_jwks_http", broken_jwks_fetch)
    assert _validate(good)["sub"] == service_auth.subject()
    assert auth._cache_is_fresh(time.time())

    unknown_kid = service_auth.mint(service_auth.claims(), kid="no-such-key")
    with pytest.raises(auth.IdentityProviderUnavailable):
        _validate(unknown_kid)

    # The realm answers again: the set is confirmed, and a key it does
    # not carry is the honest 401.
    async def _real_fetch():
        return service_auth.keys()

    monkeypatch.setattr(auth, "_fetch_jwks_http", _real_fetch)
    auth._jwks_failed_at -= auth._JWKS_FAILURE_BACKOFF_SECONDS + 1
    auth._jwks_fetched_at -= auth._JWKS_FORCE_REFETCH_COOLDOWN + 1
    with pytest.raises(auth.UserUnauthorized):
        _validate(unknown_kid)


def test_concurrent_cold_requests_share_one_fetch(service_auth, monkeypatch):
    """Single-flight: N concurrent cold requests coalesce into ONE Keycloak GET."""

    calls = []

    async def _slow_fetch():
        calls.append(1)
        await asyncio.sleep(0.01)
        return service_auth.keys()

    monkeypatch.setattr(auth, "_fetch_jwks_http", _slow_fetch)
    token = service_auth.mint(service_auth.claims())

    async def _many():
        return await asyncio.gather(*(auth.validate_user_bearer(token) for _ in range(5)))

    results = asyncio.run(_many())
    assert len(results) == 5
    assert len(calls) == 1


def test_a_warm_cache_never_takes_the_lock(service_auth, monkeypatch):
    """The fast path: a fresh cache answers without the lock (a lock-taking
    fast path would serialize every authenticated request)."""
    token = service_auth.mint(service_auth.claims())
    _validate(token)  # warms the cache

    async def _no_lock():
        raise AssertionError("the warm fast path must not take the lock")

    monkeypatch.setattr(auth, "_jwks_lock", _no_lock)
    payload = _validate(token)
    assert payload["sub"] == service_auth.subject()


def test_an_issuer_that_merely_extends_the_real_one_is_refused(service_auth):
    """The issuer check is EXACT membership, not a prefix match."""
    near_miss = service_auth.claims(iss=service_auth.public_issuer() + "-evil")
    with pytest.raises(auth.UserUnauthorized):
        _validate(service_auth.mint(near_miss))


def test_any_fetch_exception_is_an_idp_outage(service_auth, monkeypatch):
    """The outage catch is broad by design: every transport failure class
    (httpx timeouts included) maps to the typed 503, never an escape."""

    class ConnectTimeout(Exception):
        pass

    async def _timeout_fetch():
        raise ConnectTimeout("connect timeout")

    monkeypatch.setattr(auth, "_fetch_jwks_http", _timeout_fetch)
    with pytest.raises(auth.IdentityProviderUnavailable):
        _validate(service_auth.mint(service_auth.claims()))


def test_a_refresh_whose_keys_all_fail_to_parse_keeps_the_warm_set(service_auth, monkeypatch):
    """A malformed document is not a refresh either: the raw/parsed pair is
    committed together or not at all, so the known-good key keeps serving
    instead of being frozen out beside an empty parsed map for a TTL."""
    token = service_auth.mint(service_auth.claims())
    _validate(token)  # warms the cache with the session key (kid test-key)
    auth._jwks_fetched_at -= auth._JWKS_CACHE_TTL_SECONDS + 1

    monkeypatch.setattr(auth, "_fetch_jwks_http", unusable_jwks_fetch)
    payload = _validate(token)
    assert payload["sub"] == service_auth.subject()
    assert "test-key" in auth._jwks_parsed


def test_a_cold_cache_and_a_document_no_key_can_be_read_from_is_an_idp_outage(service_auth, monkeypatch):
    """The same document on a COLD cache: there is no known-good set to keep
    serving, so the identity source is what is broken — the typed 503,
    never a bad-token 401 (#2508). The unusable answer is not committed
    either: the raw/parsed pair rides together, so the recovery is picked
    up at the next request instead of freezing the 401 out for a TTL."""

    monkeypatch.setattr(auth, "_fetch_jwks_http", unusable_jwks_fetch)
    token = service_auth.mint(service_auth.claims())
    with pytest.raises(auth.IdentityProviderUnavailable):
        _validate(token)

    async def _real_fetch():
        return service_auth.keys()

    monkeypatch.setattr(auth, "_fetch_jwks_http", _real_fetch)
    assert _validate(token)["sub"] == service_auth.subject()


def test_a_cold_outage_is_not_retried_per_request(service_auth, monkeypatch):
    """A dead IdP with no cached keys: ONE fetch per backoff window, every
    request in it answers the typed 503 (single-flight would otherwise
    serialize every caller on the dead provider), and a recovered IdP is
    picked up once the window lapses."""
    calls = []

    async def _broken_fetch():
        calls.append(1)
        raise ConnectionError("keycloak unreachable")

    monkeypatch.setattr(auth, "_fetch_jwks_http", _broken_fetch)
    token = service_auth.mint(service_auth.claims())
    for _ in range(3):
        with pytest.raises(auth.IdentityProviderUnavailable):
            _validate(token)
    assert len(calls) == 1

    # The window lapses: the next request tries the IdP again.
    auth._jwks_failed_at -= auth._JWKS_FAILURE_BACKOFF_SECONDS + 1
    with pytest.raises(auth.IdentityProviderUnavailable):
        _validate(token)
    assert len(calls) == 2

    # And a recovered IdP is picked up on the next attempt.
    async def _real_fetch():
        return service_auth.keys()

    auth._jwks_failed_at -= auth._JWKS_FAILURE_BACKOFF_SECONDS + 1
    monkeypatch.setattr(auth, "_fetch_jwks_http", _real_fetch)
    assert _validate(token)["sub"] == service_auth.subject()


def test_an_argless_outage_still_backs_off_and_names_itself(service_auth, monkeypatch):
    """``str(exc)`` can be empty (a bare ConnectionError): the backoff is keyed
    on the attempt's timestamp, and the typed outage always carries a message."""
    calls = []

    async def _silent_fetch():
        calls.append(1)
        raise ConnectionError()

    monkeypatch.setattr(auth, "_fetch_jwks_http", _silent_fetch)
    token = service_auth.mint(service_auth.claims())
    for _ in range(3):
        with pytest.raises(auth.IdentityProviderUnavailable) as unavailable:
            _validate(token)
    assert len(calls) == 1
    assert "ConnectionError" in str(unavailable.value)


def test_a_non_string_iss_claim_is_refused_cleanly(service_auth):
    """A realm-signed token whose ``iss`` is not a string (a JSON list, say)
    is a clean 401, never a TypeError 500. The token is HAND-BUILT: PyJWT
    refuses to mint a non-string iss, which is exactly why the production
    path can still meet one and why this pin builds it by hand."""
    import base64
    import json

    import jwt
    from cryptography.hazmat.primitives.asymmetric import rsa

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True)

    async def _serve():
        return [{**jwk, "use": "sig", "alg": "RS256", "kid": "hand-key"}]

    import asyncio

    auth._jwks_keys = None
    auth._jwks_parsed.clear()
    auth._jwks_fetched_at = 0.0
    original_fetch = auth._fetch_jwks_http
    auth._fetch_jwks_http = _serve
    try:

        def _segment(value: dict) -> str:
            raw = json.dumps(value).encode()
            return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")

        header = _segment({"alg": "RS256", "kid": "hand-key", "typ": "JWT"})
        payload = _segment({"iss": [service_auth.public_issuer()], "sub": service_auth.subject(), "exp": 9999999999})
        signing_input = f"{header}.{payload}".encode("ascii")
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import padding

        signature = key.sign(signing_input, padding.PKCS1v15(), hashes.SHA256())
        token = f"{header}.{payload}." + base64.urlsafe_b64encode(signature).rstrip(b"=").decode("ascii")

        with pytest.raises(auth.UserUnauthorized):
            asyncio.run(auth.validate_user_bearer(token))
    finally:
        auth._fetch_jwks_http = original_fetch
        auth._jwks_keys = None
        auth._jwks_parsed.clear()
        auth._jwks_fetched_at = 0.0


def test_the_derived_identity_normalizes_the_internal_issuer(service_auth):
    """#2502: the derived identity is the composite the BACKEND stores,
    which pins the PUBLIC mint host. A bearer minted through the internal
    host (#1636's second issuer form — the same deployment, the same
    human) would otherwise compose a second compartment: the user's
    memories would split, and a pause bound to the public composite would
    refuse the same user's internal-issuer bearer."""
    claims = service_auth.claims(iss=service_auth.internal_issuer())
    assert auth.caller_identity_from_claims(claims) == service_auth.identity()


def test_the_derived_identity_strips_the_subject(service_auth):
    """A subject with surrounding whitespace composes from the STRIPPED
    value — the check and the composition agree on what the usable
    subject is, and no compartment name ever carries padding."""
    claims = service_auth.claims(sub=f"  {service_auth.subject()}  ")
    assert auth.caller_identity_from_claims(claims) == service_auth.identity()


def test_the_derived_identity_leaves_a_path_extension_issuer_untouched(service_auth):
    """The normalization rewrites EXACTLY the accepted internal issuer form,
    never a prefix of it: an issuer that EXTENDS the internal base's path
    is not that form and composes unmangled. Pin for the exact-form anchor
    — the prefix anchor it replaced mangled this shape (the f=1 review's
    near-miss)."""
    issuer = f"{service_auth.internal_issuer()}/auth"
    claims = service_auth.claims(iss=issuer)
    assert auth.caller_identity_from_claims(claims) == f"{issuer}#{service_auth.subject()}"


def test_the_derived_identity_is_idempotent_when_the_bases_are_equal(service_auth, monkeypatch):
    """A deployment whose public and internal bases are the same host (the
    chart's shape) composes the same composite — at equal bases the issuer
    IS the canonical member, so the rewrite guard short-circuits before
    firing and the identity holds however the guard is anchored. This
    pin's RED is a DOUBLING OF THE CANONICAL COMPOSITION (the public form
    built doubled): the composite would carry the path twice. Deleting the
    rewrite branch leaves this pin green (nothing it guards is reachable
    at equal bases); a doubling of the rewrite TARGET turns the
    normalizes pin red, and the prefix-mangling shape is the extension
    pin's catch."""
    monkeypatch.setenv("KEYCLOAK_URL", "http://keycloak:8080")
    monkeypatch.setenv("KEYCLOAK_INTERNAL_URL", "http://keycloak:8080")
    claims = service_auth.claims(iss="http://keycloak:8080/realms/genie")
    assert auth.caller_identity_from_claims(claims) == f"http://keycloak:8080/realms/genie#{service_auth.subject()}"
