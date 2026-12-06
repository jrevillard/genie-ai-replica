# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The ``/v1/runs`` service-token validator (#2369, ADR agentic-015).

Real-crypto tests: an RSA keypair signs every token, the JWKS document is
built from the matching public numbers, and the validator verifies
signatures through the same pyjwt path production uses — no mock stands in
for the signature check itself. Only the JWKS *fetch* (the Keycloak round
trip) is replaced per test, which is the boundary the validator owns.
"""

import asyncio
import base64
import time

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

import auth

PUBLIC_BASE = "http://kc-public.test"
INTERNAL_BASE = "http://kc-internal.test"
REALM = "genie"
CLIENT_ID = "backend-agent-client"

PUBLIC_ISSUER = f"{PUBLIC_BASE}/realms/{REALM}"
INTERNAL_ISSUER = f"{INTERNAL_BASE}/realms/{REALM}"


def _keypair():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


_PRIVATE_KEY = _keypair()
_PRIVATE_PEM = _PRIVATE_KEY.private_bytes(
    serialization.Encoding.PEM,
    serialization.PrivateFormat.PKCS8,
    serialization.NoEncryption(),
)
_PUBLIC_NUMBERS = _PRIVATE_KEY.public_key().public_numbers()


def _b64u(value: int) -> str:
    raw = value.to_bytes((value.bit_length() + 7) // 8, "big")
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _jwks() -> dict:
    return {
        "keys": [
            {
                "kty": "RSA",
                "use": "sig",
                "alg": "RS256",
                "kid": "test-key",
                "n": _b64u(_PUBLIC_NUMBERS.n),
                "e": _b64u(_PUBLIC_NUMBERS.e),
            }
        ]
    }


def _sign(claims: dict, *, kid: str = "test-key", key_pem: bytes = _PRIVATE_PEM) -> str:
    return jwt.encode(claims, key_pem, algorithm="RS256", headers={"kid": kid})


def _claims(**overrides) -> dict:
    now = int(time.time())
    claims = {
        "iss": PUBLIC_ISSUER,
        "azp": CLIENT_ID,
        "exp": now + 60,
        "iat": now,
    }
    claims.update(overrides)
    return claims


@pytest.fixture(autouse=True)
def _clean_validator(monkeypatch):
    """Fresh cache and settled env for every test: the validator reads its
    env lazily, so the per-test setenv is what it sees; the JWKS cache is
    process-global state the tests must not share."""
    monkeypatch.setenv("KEYCLOAK_URL", PUBLIC_BASE)
    monkeypatch.setenv("KEYCLOAK_INTERNAL_URL", INTERNAL_BASE)
    monkeypatch.setenv("KC_REALM", REALM)
    monkeypatch.setenv("KC_AGENT_CLIENT_ID", CLIENT_ID)
    auth._reset_for_testing()
    yield
    auth._reset_for_testing()


def _serve_jwks(monkeypatch, jwks: dict | None = None):
    """Replace the Keycloak round trip (the cache boundary stays real)."""
    served = jwks if jwks is not None else _jwks()

    async def _fetch_http():
        return served["keys"]

    monkeypatch.setattr(auth, "_fetch_jwks_http", _fetch_http)


def _validate(token: str) -> dict:
    return asyncio.run(auth.validate_service_token(token))


def test_valid_service_token_decodes_and_carries_the_client(monkeypatch):
    _serve_jwks(monkeypatch)
    payload = _validate(_sign(_claims()))
    assert payload["azp"] == CLIENT_ID


def test_missing_token_is_refused():
    with pytest.raises(auth.ServiceUnauthorized):
        _validate("")


def test_expired_token_is_refused(monkeypatch):
    _serve_jwks(monkeypatch)
    expired = _claims(exp=int(time.time()) - 10)
    with pytest.raises(auth.ServiceUnauthorized):
        _validate(_sign(expired))


def test_foreign_client_is_refused(monkeypatch):
    _serve_jwks(monkeypatch)
    foreign = _claims(azp="not-the-bff-client")
    with pytest.raises(auth.ServiceUnauthorized) as refused:
        _validate(_sign(foreign))
    assert "azp" in str(refused.value)


def test_token_without_azp_is_refused(monkeypatch):
    _serve_jwks(monkeypatch)
    claims = _claims()
    del claims["azp"]
    with pytest.raises(auth.ServiceUnauthorized):
        _validate(_sign(claims))


def test_foreign_issuer_is_refused(monkeypatch):
    _serve_jwks(monkeypatch)
    foreign = _claims(iss="https://evil.example/realms/genie")
    with pytest.raises(auth.ServiceUnauthorized):
        _validate(_sign(foreign))


def test_internal_issuer_is_accepted(monkeypatch):
    """#1636: the mint host stamps iss — a token minted through the
    deployment's internal host carries the internal issuer and must be
    accepted beside the public one."""
    _serve_jwks(monkeypatch)
    internal = _claims(iss=INTERNAL_ISSUER)
    payload = _validate(_sign(internal))
    assert payload["azp"] == CLIENT_ID


def test_signature_from_a_key_outside_the_jwks_is_refused(monkeypatch):
    _serve_jwks(monkeypatch)
    rogue = _keypair()
    rogue_pem = rogue.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    with pytest.raises(auth.ServiceUnauthorized):
        _validate(_sign(_claims(), key_pem=rogue_pem))


def test_unknown_kid_is_refused(monkeypatch):
    _serve_jwks(monkeypatch)
    with pytest.raises(auth.ServiceUnauthorized):
        _validate(_sign(_claims(), kid="no-such-key"))


def test_malformed_token_is_refused(monkeypatch):
    _serve_jwks(monkeypatch)
    with pytest.raises(auth.ServiceUnauthorized):
        _validate("not-a-jwt")


def test_jwks_unreachable_with_empty_cache_is_an_idp_outage(monkeypatch):
    """The typed boundary: an IdP outage must surface as 503-class, never
    read as a bad-token 401."""

    async def _broken_fetch():
        raise ConnectionError("keycloak unreachable")

    monkeypatch.setattr(auth, "_fetch_jwks_http", _broken_fetch)
    with pytest.raises(auth.IdentityProviderUnavailable):
        _validate(_sign(_claims()))


def test_jwks_unreachable_with_warm_cache_still_validates(monkeypatch):
    """Keycloak down AFTER a successful fetch: the cached keys keep serving —
    a rotation-less outage must not take the seam down with the IdP."""
    _serve_jwks(monkeypatch)
    token = _sign(_claims())
    _validate(token)  # warms the cache

    async def _broken_fetch():
        raise ConnectionError("keycloak unreachable")

    monkeypatch.setattr(auth, "_fetch_jwks_http", _broken_fetch)  # IdP gone; cache must absorb it
    payload = _validate(token)
    assert payload["azp"] == CLIENT_ID


def test_dependency_reads_the_bearer_header(monkeypatch):
    _serve_jwks(monkeypatch)

    class _Request:
        headers = {"Authorization": f"Bearer {_sign(_claims())}"}

    asyncio.run(auth.require_service_token(_Request()))


def test_dependency_refuses_a_missing_header(monkeypatch):
    _serve_jwks(monkeypatch)

    class _Request:
        headers = {}

    with pytest.raises(auth.ServiceUnauthorized):
        asyncio.run(auth.require_service_token(_Request()))


def test_dependency_refuses_a_non_bearer_scheme(monkeypatch):
    _serve_jwks(monkeypatch)

    class _Request:
        headers = {"Authorization": "Basic dXNlcjpwYXNz"}

    with pytest.raises(auth.ServiceUnauthorized):
        asyncio.run(auth.require_service_token(_Request()))
