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
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

import auth


def _rogue_mint(pem: str, claims: dict) -> str:
    return jwt.encode(claims, pem, algorithm="RS256", headers={"kid": "test-key"})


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


def test_a_cached_empty_document_does_not_refetch_on_every_request(service_auth, monkeypatch):
    """A realm mid-import can serve an EMPTY key document. It is a fetched
    fact: the TTL engages, and during an outage the failed refresh is
    bounded to one per window (not one per request)."""

    async def _empty_fetch():
        return []

    monkeypatch.setattr(auth, "_fetch_jwks_http", _empty_fetch)
    with pytest.raises(auth.UserUnauthorized):
        _validate(service_auth.mint(service_auth.claims()))

    calls = []

    async def _broken_fetch():
        calls.append(1)
        raise ConnectionError("keycloak unreachable")

    monkeypatch.setattr(auth, "_fetch_jwks_http", _broken_fetch)
    auth._jwks_fetched_at -= auth._JWKS_CACHE_TTL_SECONDS + 1  # the window expires
    token = service_auth.mint(service_auth.claims())
    for _ in range(5):
        with pytest.raises(auth.UserUnauthorized):
            _validate(token)
    assert len(calls) == 1  # ONE failed refresh per window, not one per request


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
    from cryptography.hazmat.primitives import serialization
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
