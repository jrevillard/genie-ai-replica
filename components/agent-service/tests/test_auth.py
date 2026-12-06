# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The ``/v1/runs`` service-token validator (#2369, ADR agentic-015).

Real-crypto tests: the session RSA keypair (conftest ``service_keypair``)
signs every token, the JWKS document built from its public numbers is what
the patched round trip serves, and the validator verifies signatures
through the same pyjwt path production uses — no mock stands in for the
signature check itself. Only the JWKS *fetch* (the Keycloak round trip) is
replaced per test, which is the boundary the validator owns.
"""

import asyncio
import time

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

import auth


def _claims(harness, **overrides) -> dict:
    now = int(time.time())
    claims = {
        "iss": harness.public_issuer(),
        "azp": harness.client_id(),
        "exp": now + 60,
        "iat": now,
    }
    claims.update(overrides)
    return claims


def _rogue_mint(pem: str, claims: dict) -> str:
    return jwt.encode(claims, pem, algorithm="RS256", headers={"kid": "test-key"})


def _validate(token: str) -> dict:
    return asyncio.run(auth.validate_service_token(token))


def test_valid_service_token_decodes_and_carries_the_client(service_auth):
    payload = _validate(service_auth.mint(_claims(service_auth)))
    assert payload["azp"] == service_auth.client_id()


def test_missing_token_is_refused(service_auth):
    with pytest.raises(auth.ServiceUnauthorized):
        _validate("")


def test_expired_token_is_refused(service_auth):
    expired = _claims(service_auth, exp=int(time.time()) - 10)
    with pytest.raises(auth.ServiceUnauthorized):
        _validate(service_auth.mint(expired))


def test_foreign_client_is_refused(service_auth):
    foreign = _claims(service_auth, azp="not-the-bff-client")
    with pytest.raises(auth.ServiceUnauthorized) as refused:
        _validate(service_auth.mint(foreign))
    assert "azp" in str(refused.value)


def test_token_without_azp_is_refused(service_auth):
    claims = _claims(service_auth)
    del claims["azp"]
    with pytest.raises(auth.ServiceUnauthorized):
        _validate(service_auth.mint(claims))


def test_foreign_issuer_is_refused(service_auth):
    foreign = _claims(service_auth, iss="https://evil.example/realms/genie")
    with pytest.raises(auth.ServiceUnauthorized):
        _validate(service_auth.mint(foreign))


def test_public_url_widens_the_issuer_set(service_auth, monkeypatch):
    """A chart deployment can pin the minter's KEYCLOAK_URL to the internal
    host while carrying the PUBLIC alias beside it — the issuer set accepts
    both hosts of the SAME deployment and nothing else."""
    monkeypatch.setenv("KEYCLOAK_PUBLIC_URL", "https://genie.example/auth")
    public = _claims(service_auth, iss="https://genie.example/auth/realms/genie")
    payload = _validate(service_auth.mint(public))
    assert payload["azp"] == service_auth.client_id()
    foreign = _claims(service_auth, iss="https://other.example/auth/realms/genie")
    with pytest.raises(auth.ServiceUnauthorized):
        _validate(service_auth.mint(foreign))


def test_internal_issuer_is_accepted(service_auth):
    """#1636: the mint host stamps iss — a token minted through the
    deployment's internal host carries the internal issuer and must be
    accepted beside the public one."""
    internal = _claims(service_auth, iss=service_auth.internal_issuer())
    payload = _validate(service_auth.mint(internal))
    assert payload["azp"] == service_auth.client_id()


def test_signature_from_a_key_outside_the_jwks_is_refused(service_auth):
    rogue = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    rogue_pem = rogue.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    with pytest.raises(auth.ServiceUnauthorized):
        _validate(_rogue_mint(rogue_pem, _claims(service_auth)))


def test_unknown_kid_is_refused(service_auth):
    with pytest.raises(auth.ServiceUnauthorized):
        _validate(service_auth.mint(_claims(service_auth), kid="no-such-key"))


def test_malformed_token_is_refused(service_auth):
    with pytest.raises(auth.ServiceUnauthorized):
        _validate("not-a-jwt")


def test_jwks_unreachable_with_empty_cache_is_an_idp_outage(service_auth, monkeypatch):
    """The typed boundary: an IdP outage must surface as 503-class, never
    read as a bad-token 401."""

    async def _broken_fetch():
        raise ConnectionError("keycloak unreachable")

    monkeypatch.setattr(auth, "_fetch_jwks_http", _broken_fetch)
    with pytest.raises(auth.IdentityProviderUnavailable):
        _validate(service_auth.mint(_claims(service_auth)))


def test_an_empty_jwks_document_engages_the_cache(service_auth, monkeypatch):
    """A realm mid-import can serve an EMPTY key document: it is a fetched
    fact — the TTL engages (no per-request refetch) and an outage serves
    the empty cache instead of raising."""

    calls = []

    async def _counting_fetch():
        calls.append(1)
        return []

    monkeypatch.setattr(auth, "_fetch_jwks_http", _counting_fetch)
    with pytest.raises(auth.ServiceUnauthorized):  # no key matches the kid
        _validate(service_auth.mint(_claims(service_auth)))
    assert len(calls) == 1

    async def _broken_fetch():
        raise ConnectionError("keycloak unreachable")

    monkeypatch.setattr(auth, "_fetch_jwks_http", _broken_fetch)
    with pytest.raises(auth.ServiceUnauthorized):  # served FROM CACHE (the outage branch never ran)
        _validate(service_auth.mint(_claims(service_auth)))
    assert len(calls) == 1


def test_jwks_unreachable_with_warm_cache_still_validates(service_auth, monkeypatch):
    """Keycloak down AFTER a successful fetch: the cached keys keep serving —
    a rotation-less outage must not take the seam down with the IdP."""
    token = service_auth.mint(_claims(service_auth))
    _validate(token)  # warms the cache

    async def _broken_fetch():
        raise ConnectionError("keycloak unreachable")

    monkeypatch.setattr(auth, "_fetch_jwks_http", _broken_fetch)
    payload = _validate(token)
    assert payload["azp"] == service_auth.client_id()


def test_dependency_reads_the_bearer_header(service_auth):
    class _Request:
        headers = {"Authorization": f"Bearer {service_auth.mint(_claims(service_auth))}"}

    asyncio.run(auth.require_service_token(_Request()))


def test_dependency_refuses_a_missing_header(service_auth):
    class _Request:
        headers = {}

    with pytest.raises(auth.ServiceUnauthorized):
        asyncio.run(auth.require_service_token(_Request()))


def test_dependency_refuses_a_non_bearer_scheme(service_auth):
    class _Request:
        headers = {"Authorization": "Basic dXNlcjpwYXNz"}

    with pytest.raises(auth.ServiceUnauthorized):
        asyncio.run(auth.require_service_token(_Request()))
