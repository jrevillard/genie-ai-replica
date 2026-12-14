# Copyright (C) 2025 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""
Unit tests for keycloak_token_validator.

Strategy: pure-function paths are tested directly; the JWKS-fetch + JWT-decode
paths are tested via mocks (httpx + jose) to avoid coupling to Keycloak /
cryptographic state.
"""

from unittest.mock import AsyncMock, patch

import pytest


@pytest.fixture(autouse=True)
def _reset_jwks_module_state():
    """The validator keeps its cached key set, its forced-refetch timestamp and
    its failure marker in module globals. A test that leaves them set hands its
    outage to the next one, so every test starts from, and leaves behind, a
    clean state.

    The reset reaches THIS module object — the package one the tests exercise.
    The chat route imports the TOP-LEVEL ``keycloak_token_validator``, a
    different module object (mocked in ``conftest.py``); the route-level 503
    test injects the real exception class explicitly (#2708), so it never
    depends on this reset."""
    import chatqna.keycloak_token_validator as v

    def _reset():
        v._jwks_keys = None
        v._jwks_fetched_at = 0.0
        v._jwks_forced_at = 0.0
        v._jwks_failure = ""
        v._jwks_failed_at = 0.0
        v._jwks_unreadable = False
        # The single-flight locks are keyed by ``id(loop)``: a lock left
        # bound to a closed event loop would be handed to a later test whose
        # loop reuses that address, and awaiting it raises. Each test gets
        # its own locks.
        v._jwks_locks.clear()

    _reset()
    yield
    _reset()


def test_find_key_returns_match():
    """_find_key returns the key whose kid matches."""
    from chatqna.keycloak_token_validator import _find_key

    keys = [{"kid": "abc", "kty": "RSA"}, {"kid": "def", "kty": "RSA"}]
    assert _find_key(keys, "def") == {"kid": "def", "kty": "RSA"}
    assert _find_key(keys, "abc") == {"kid": "abc", "kty": "RSA"}


def test_find_key_returns_none_for_missing_kid():
    """_find_key returns None when no key matches."""
    from chatqna.keycloak_token_validator import _find_key

    keys = [{"kid": "abc", "kty": "RSA"}]
    assert _find_key(keys, "xyz") is None
    assert _find_key([], "abc") is None


@pytest.mark.asyncio
async def test_validate_token_empty_returns_none():
    """Empty / None tokens return None without hitting the network."""
    from chatqna.keycloak_token_validator import validate_token

    assert await validate_token("") is None
    assert await validate_token(None) is None  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_validate_token_malformed_returns_none():
    """Malformed JWT strings return None (caller jose raises JWSError)."""
    from chatqna.keycloak_token_validator import validate_token

    # No httpx mock needed — jose.get_unverified_header raises before any
    # network call when the string is not a JWT.
    with patch("chatqna.keycloak_token_validator.jwt.get_unverified_header", side_effect=Exception("not a JWT")):
        assert await validate_token("not-a-jwt") is None


@pytest.mark.asyncio
async def test_validate_token_missing_kid_returns_none():
    """A JWT without a kid header is rejected before JWKS lookup."""
    from chatqna.keycloak_token_validator import validate_token

    with patch("chatqna.keycloak_token_validator.jwt.get_unverified_header", return_value={"alg": "RS256"}):
        assert await validate_token("any-token") is None


@pytest.mark.asyncio
async def test_a_cold_cache_and_an_empty_jwks_answer_is_the_typed_outage():
    """#2704, cold-cache leg: the realm ANSWERED but carries no usable key
    (a realm mid-import, or a proxy answering a non-JWKS page) and no
    cached set exists — the identity SOURCE is what is broken, so
    validate_token raises the typed outage for the route's 503, never the
    401 'Token validation failed' that logs the user out. The real
    _fetch_jwks runs; only the transport is mocked."""
    import chatqna.keycloak_token_validator as v
    from chatqna.keycloak_token_validator import JwksUnavailableError

    async def empty_get(self, url):
        return _FakeJwksResp([])

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header", return_value={"kid": "abc", "alg": "RS256"}
        ),
        patch("httpx.AsyncClient.get", new=empty_get),
        pytest.raises(JwksUnavailableError),
    ):
        await v.validate_token("any-token")
    assert v._jwks_keys is None, "the empty answer must not cache an empty set"


@pytest.mark.asyncio
async def test_validate_token_jwks_unavailable_raises():
    """Round-5 F1: when _fetch_jwks raises JwksUnavailableError (cold cache
    + Keycloak down + first request), validate_token must propagate the
    typed error so the route layer at genieai_chatqna.py:2229 renders the
    canonical 503 envelope — NOT swallow it into a generic 401
    'Token validation failed' that masks the outage from monitoring."""
    # Import JwksUnavailableError + validate_token locally so the test
    # stays self-contained (matches the style of the other tests in this
    # file, which also import inside the test body). Ruff F811 flags
    # duplicates only when the same symbol is imported in the SAME
    # scope; importing inside the test avoids any conflict with
    # sibling tests that also import `validate_token`.
    import chatqna.keycloak_token_validator as v
    from chatqna.keycloak_token_validator import JwksUnavailableError

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header", return_value={"kid": "abc", "alg": "RS256"}
        ),
        patch(
            "chatqna.keycloak_token_validator._fetch_jwks",
            new=AsyncMock(side_effect=JwksUnavailableError("Keycloak JWKS unreachable")),
        ),
    ):
        v._jwks_keys = None
        with pytest.raises(JwksUnavailableError):
            await v.validate_token("any-token")


@pytest.mark.asyncio
async def test_validate_token_unknown_kid_returns_none():
    """A kid that doesn't match any JWKS key is rejected."""
    from chatqna.keycloak_token_validator import validate_token

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header",
            return_value={"kid": "unknown", "alg": "RS256"},
        ),
        patch(
            "chatqna.keycloak_token_validator._fetch_jwks", new=AsyncMock(return_value=[{"kid": "abc", "kty": "RSA"}])
        ),
    ):
        assert await validate_token("any-token") is None


@pytest.mark.asyncio
async def test_validate_token_expired_signature_returns_none():
    """Expired tokens return None (jose raises ExpiredSignatureError → None)."""
    from jose import jwt as jose_jwt

    from chatqna.keycloak_token_validator import validate_token

    fake_key = {"kid": "abc", "kty": "RSA"}

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header", return_value={"kid": "abc", "alg": "RS256"}
        ),
        patch("chatqna.keycloak_token_validator._fetch_jwks", new=AsyncMock(return_value=[fake_key])),
        patch("jose.jwk.construct", return_value="fake-public-key"),
        patch("chatqna.keycloak_token_validator.jwt.decode", side_effect=jose_jwt.ExpiredSignatureError("expired")),
    ):
        assert await validate_token("any-token") is None


@pytest.mark.asyncio
async def test_concurrent_fetchers_share_single_http_get(monkeypatch):
    """When N coroutines call ``_fetch_jwks`` simultaneously and the cache is cold,
    only ONE HTTP GET should reach Keycloak — the others await the lock and pick
    up the freshly-cached result. This is the single-flight guarantee."""
    import asyncio

    from chatqna import keycloak_token_validator as v

    # Cold cache.
    v._jwks_keys = None
    v._jwks_fetched_at = 0

    call_count = 0
    fake_keys = [{"kid": "abc", "kty": "RSA"}]

    class _FakeResp:
        def __init__(self, payload):
            self._payload = payload

        def raise_for_status(self):
            return None

        def json(self):
            return {"keys": self._payload}

    async def slow_get(self, url):
        nonlocal call_count
        call_count += 1
        # Yield control so the other N-1 coroutines queue up at the lock boundary.
        await asyncio.sleep(0.01)
        return _FakeResp(fake_keys)

    monkeypatch.setattr("httpx.AsyncClient.get", slow_get)
    # The commit parses each key to decide the answer is usable (#2704):
    # the synthetic key is not a real JWK, so the probe is mocked out.
    monkeypatch.setattr("jose.jwk.construct", lambda key_data: "fake-public-key")

    results = await asyncio.gather(*[v._fetch_jwks() for _ in range(20)])
    assert results.count(fake_keys) == 20
    assert call_count == 1, f"expected 1 HTTP GET under single-flight, got {call_count}"
    # Cache populated by the single winner.
    assert v._jwks_keys == fake_keys


@pytest.mark.asyncio
async def test_expired_cache_triggers_single_refresh():
    """Once the TTL expires, a subsequent fetcher must refresh exactly once."""
    import asyncio

    from chatqna import keycloak_token_validator as v

    v._jwks_keys = [{"kid": "old", "kty": "RSA"}]
    v._jwks_fetched_at = 0.0  # ancient → expired

    new_keys = [{"kid": "new", "kty": "RSA"}]
    call_count = 0

    class _FakeResp:
        def raise_for_status(self):
            return None

        def json(self):
            return {"keys": new_keys}

    async def slow_get(self, url):
        nonlocal call_count
        call_count += 1
        await asyncio.sleep(0.01)
        return _FakeResp()

    with (
        patch("httpx.AsyncClient.get", new=slow_get),
        # The commit parses each key to decide the answer is usable (#2704):
        # the synthetic key is not a real JWK, so the probe is mocked out.
        patch("jose.jwk.construct", return_value="fake-public-key"),
    ):
        results = await asyncio.gather(*[v._fetch_jwks() for _ in range(10)])
    assert all(r == new_keys for r in results)
    assert call_count == 1


# ── #1636: the issuer SET ────────────────────────────────────────────────────
# The minting host stamps iss (this realm has no pinned frontendUrl), and
# okf-server's service-token mints via KEYCLOAK_INTERNAL_URL since that var
# was set (2026-11-06) — so serve-mode service tokens carry
# iss=http://keycloak:8080/realms/genie while the validator expected exactly
# the public-URL issuer. Every RAGAS serve-mode run aborted 401. The fix
# widens the ISSUER CLAIM ONLY to the deployment's two hosts; signature
# validation is unchanged.


def test_expected_issuers_lists_public_and_internal(monkeypatch):
    """Both deployment hosts are accepted; order: public first (the issuer the
    rest of the stack expects)."""
    from chatqna import keycloak_token_validator as v

    monkeypatch.setattr(v, "KEYCLOAK_URL", "https://192.168.18.16/auth")
    monkeypatch.setattr(v, "KEYCLOAK_INTERNAL_URL", "http://keycloak:8080")
    assert v._expected_issuers() == [
        "https://192.168.18.16/auth/realms/genie",
        "http://keycloak:8080/realms/genie",
    ]


def test_expected_issuers_dedupes_when_hosts_match(monkeypatch):
    """KEYCLOAK_INTERNAL_URL defaults to http://keycloak:8080 — when it equals
    the public URL (or public defaults to the same host), one entry, not two
    identical strings (jose would accept either, but the list must stay
    clean for logs and tests)."""
    from chatqna import keycloak_token_validator as v

    monkeypatch.setattr(v, "KEYCLOAK_URL", "http://keycloak:8080")
    monkeypatch.setattr(v, "KEYCLOAK_INTERNAL_URL", "http://keycloak:8080")
    assert v._expected_issuers() == ["http://keycloak:8080/realms/genie"]


@pytest.mark.asyncio
async def test_validate_token_accepts_internal_host_issuer(monkeypatch):
    """THE #1636 regression: a token minted via the INTERNAL host (iss =
    http://keycloak:8080/realms/genie) validates when KEYCLOAK_INTERNAL_URL is
    set, against a public KEYCLOAK_URL. Real jose round-trip — real RSA
    keypair, real signature verification, only the JWKS fetch mocked."""
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from jose import jwk as jose_jwk
    from jose import jwt as jose_jwt

    from chatqna import keycloak_token_validator as v

    monkeypatch.setattr(v, "KEYCLOAK_URL", "https://192.168.18.16/auth")
    monkeypatch.setattr(v, "KEYCLOAK_INTERNAL_URL", "http://keycloak:8080")
    monkeypatch.setattr(v, "KC_REALM", "genie")

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    jwk_dict = jose_jwk.construct(
        key.public_key().public_bytes(
            serialization.Encoding.PEM,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        ),
        algorithm="RS256",
    ).to_dict()
    jwk_dict["kid"] = "abc"

    claims = {
        "iss": "http://keycloak:8080/realms/genie",
        "sub": "service-account-okf-server",
        "exp": 9999999999,
    }
    token = jose_jwt.encode(claims, private_pem, algorithm="RS256", headers={"kid": "abc"})

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header", return_value={"kid": "abc", "alg": "RS256"}
        ),
        patch("chatqna.keycloak_token_validator._fetch_jwks", new=AsyncMock(return_value=[jwk_dict])),
    ):
        v._jwks_keys = [jwk_dict]
        payload = await v.validate_token(token)
    assert payload is not None, "internal-host issuer must validate (the #1636 401)"
    assert payload["sub"] == "service-account-okf-server"


@pytest.mark.asyncio
async def test_validate_token_still_rejects_foreign_issuer(monkeypatch):
    """The widening is two hosts, not open: a FOREIGN issuer (an attacker's
    realm with its own key the validator was tricked into trusting) must still
    fail the claim check. Same real-key round-trip, foreign iss."""
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from jose import jwk as jose_jwk
    from jose import jwt as jose_jwt

    from chatqna import keycloak_token_validator as v

    monkeypatch.setattr(v, "KEYCLOAK_URL", "https://192.168.18.16/auth")
    monkeypatch.setattr(v, "KEYCLOAK_INTERNAL_URL", "http://keycloak:8080")

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    jwk_dict = jose_jwk.construct(
        key.public_key().public_bytes(
            serialization.Encoding.PEM,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        ),
        algorithm="RS256",
    ).to_dict()
    jwk_dict["kid"] = "abc"

    claims = {
        "iss": "https://evil.example.com/realms/genie",
        "sub": "attacker",
        "exp": 9999999999,
    }
    token = jose_jwt.encode(claims, private_pem, algorithm="RS256", headers={"kid": "abc"})

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header", return_value={"kid": "abc", "alg": "RS256"}
        ),
        patch("chatqna.keycloak_token_validator._fetch_jwks", new=AsyncMock(return_value=[jwk_dict])),
    ):
        v._jwks_keys = [jwk_dict]
        assert await v.validate_token(token) is None, "a foreign issuer must still be rejected"


def test_empty_internal_url_env_behaves_like_unset(monkeypatch):
    """The compose file passes KEYCLOAK_INTERNAL_URL as ${KEYCLOAK_INTERNAL_URL:-}
    — present but EMPTY on deployments that do not define it. An empty value
    must resolve to the in-network default exactly like an unset one: a
    default-argument getenv kept the empty string and the JWKS URI lost its
    protocol ("Request URL is missing an 'http://' or 'https://' protocol"
    on every authenticated request). dataprep and okf-server already treat
    the empty string as unset; this pins chatqna to the same contract."""
    import importlib

    from chatqna import keycloak_token_validator as v

    # reload() re-executes the module: snapshot the env-derived global and
    # put the module back under the ambient env before leaving. The reload
    # rebuilds the module's objects (the exception class among them); every
    # reference in the suite resolves at run time, so only the env-derived
    # global needs restoring.
    saved = v.KEYCLOAK_INTERNAL_URL
    try:
        monkeypatch.setenv("KEYCLOAK_INTERNAL_URL", "")
        importlib.reload(v)
        assert v.KEYCLOAK_INTERNAL_URL == "http://keycloak:8080"

        monkeypatch.setenv("KEYCLOAK_INTERNAL_URL", "http://keycloak-internal:8080")
        importlib.reload(v)
        assert v.KEYCLOAK_INTERNAL_URL == "http://keycloak-internal:8080"

        monkeypatch.delenv("KEYCLOAK_INTERNAL_URL", raising=False)
        importlib.reload(v)
        assert v.KEYCLOAK_INTERNAL_URL == "http://keycloak:8080"
    finally:
        monkeypatch.undo()
        importlib.reload(v)
        assert saved == v.KEYCLOAK_INTERNAL_URL


# ── #2389: refetch-on-unknown-kid (the key-rotation window) ─────────────────
# After a realm key rotation, the cached JWKS predates the new kid and every
# token 401s for up to the 300 s TTL per pod. On a kid miss the validator now
# forces ONE cache-invalidated refetch before refusing — bounded to one
# forced refetch per cooldown window, so a caller sending random kids cannot
# turn the validator into a fetch storm against the identity provider.


def _seed_fresh_cache(v, keys, fetched_age=30.0):
    """A cache inside its 300 s TTL window, fetched ``fetched_age`` seconds
    ago — old enough by default that a kid miss is allowed to force the
    refetch. The failure marker is NOT seeded here: the autouse fixture
    owns it (no failure stands at the start of a test)."""
    from datetime import UTC, datetime

    v._jwks_keys = list(keys)
    v._jwks_fetched_at = datetime.now(UTC).timestamp() - fetched_age
    v._jwks_forced_at = 0.0


class _FakeJwksResp:
    def __init__(self, keys):
        self._keys = keys

    def raise_for_status(self):
        return None

    def json(self):
        return {"keys": self._keys}


@pytest.mark.asyncio
async def test_unknown_kid_triggers_one_cache_invalidated_refetch():
    """THE #2389 rotation-window regression: a token signed by a key the
    cached JWKS predates must trigger exactly ONE forced refetch and then
    validate against the REFRESHED keys — not 401 for up to the 300 s TTL
    per pod."""
    from chatqna import keycloak_token_validator as v

    new_keys = [{"kid": "rotated", "kty": "RSA"}]
    _seed_fresh_cache(v, [{"kid": "old", "kty": "RSA"}])

    fetches = 0

    async def fake_get(self, url):
        nonlocal fetches
        fetches += 1
        return _FakeJwksResp(new_keys)

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header",
            return_value={"kid": "rotated", "alg": "RS256"},
        ),
        patch("httpx.AsyncClient.get", new=fake_get),
        patch("jose.jwk.construct", return_value="fake-public-key"),
        patch("chatqna.keycloak_token_validator.jwt.decode", return_value={"sub": "user"}),
    ):
        payload = await v.validate_token("any-token")

    assert payload == {"sub": "user"}
    assert fetches == 1, "one forced refetch — the first lookup was served from the fresh cache"
    assert v._jwks_keys == new_keys, "the cache now carries the rotated key"


@pytest.mark.asyncio
async def test_random_kids_cannot_storm_the_idp():
    """The forced refetch is bounded: within the cooldown window further kid
    misses reuse the cached set — a caller sending random kids causes at
    most ONE Keycloak GET, and every token still fails closed (None)."""
    import chatqna.keycloak_token_validator as v

    keys = [{"kid": "abc", "kty": "RSA"}]
    _seed_fresh_cache(v, keys)

    fetches = 0

    async def fake_get(self, url):
        nonlocal fetches
        fetches += 1
        return _FakeJwksResp(keys)

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header",
            side_effect=[{"kid": f"forged-{i}", "alg": "RS256"} for i in range(5)],
        ),
        patch("httpx.AsyncClient.get", new=fake_get),
        # The commit parses each key to decide the answer is usable (#2704):
        # the synthetic key is not a real JWK, so the probe is mocked out.
        patch("jose.jwk.construct", return_value="fake-public-key"),
    ):
        for _ in range(5):
            assert await v.validate_token("forged-token") is None

    assert fetches == 1, "one forced refetch per cooldown window — later misses must not fetch again"


@pytest.mark.asyncio
async def test_forced_refetch_failure_raises_the_typed_outage():
    """#2565: the IdP failing during the FORCED refetch is an IdP OUTAGE, not
    a bad token. The forced refetch exists to ANSWER a kid miss, and an
    unreachable realm cannot answer it — the cached set cannot say whether
    it carries the kid, so the typed JwksUnavailableError is raised (503 at
    the route layer), never the 401 a kid miss would produce.

    The FAILED attempt consumes the cooldown window, so the dead IdP is not
    retried per request — and the misses that follow inside that window are
    the typed outage too, not a 401 read off an unconfirmed set."""
    import httpx

    from chatqna import keycloak_token_validator as v

    keys = [{"kid": "abc", "kty": "RSA"}]
    _seed_fresh_cache(v, keys)

    dead_realm = AsyncMock(side_effect=httpx.ConnectError("keycloak unreachable"))

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header",
            return_value={"kid": "rotated", "alg": "RS256"},
        ),
        patch("httpx.AsyncClient.get", new=dead_realm),
    ):
        for _ in range(3):
            with pytest.raises(v.JwksUnavailableError):
                await v.validate_token("any-token")
    assert dead_realm.call_count == 1, "one failed forced refetch per cooldown window — later misses must not retry"
    assert v._jwks_keys == keys, "the cached set survived the failed forced refetch"


@pytest.mark.asyncio
async def test_the_warm_set_keeps_serving_across_an_outage():
    """The other half of #2565: the outage must not cost the callers whose
    key the CACHED set DOES carry. The normal path serves the warm set
    across an unreachable realm — only the kid the set cannot speak for is
    the typed outage."""
    import httpx

    from chatqna import keycloak_token_validator as v

    keys = [{"kid": "abc", "kty": "RSA"}]
    # A cache whose TTL has LAPSED: the normal path goes to the realm, the
    # realm is unreachable, and the warm set answers anyway.
    _seed_fresh_cache(v, keys, fetched_age=v._JWKS_CACHE_TTL + 1)

    dead_realm = AsyncMock(side_effect=httpx.ConnectError("keycloak unreachable"))

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header",
            return_value={"kid": "abc", "alg": "RS256"},
        ),
        patch("httpx.AsyncClient.get", new=dead_realm),
        patch("jose.jwk.construct", return_value="fake-public-key"),
        patch("chatqna.keycloak_token_validator.jwt.decode", return_value={"sub": "user"}),
    ):
        payload = await v.validate_token("any-token")

    assert payload == {"sub": "user"}, "the warm set keeps serving the keys it carries"
    assert v._jwks_keys == keys, "the cached set survived the failed refresh"
    assert dead_realm.call_count == 1, "one GET — this request's failed refresh was not retried"


@pytest.mark.asyncio
async def test_a_recovered_realm_clears_the_failure_marker():
    """The failure marker must not outlive the outage: once the realm answers
    again, an unknown kid is the honest 401 again — not a permanent 503 for
    every kid miss, forever."""
    import httpx

    from chatqna import keycloak_token_validator as v

    keys = [{"kid": "abc", "kty": "RSA"}]
    _seed_fresh_cache(v, keys)

    # The realm is down for the first probe and answers for the second.
    realm = AsyncMock(side_effect=[httpx.ConnectError("keycloak unreachable"), _FakeJwksResp(keys)])

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header",
            return_value={"kid": "unknown", "alg": "RS256"},
        ),
        patch("httpx.AsyncClient.get", new=realm),
        # The commit parses each key to decide the answer is usable (#2704):
        # the synthetic key is not a real JWK, so the probe is mocked out.
        patch("jose.jwk.construct", return_value="fake-public-key"),
    ):
        # The realm is down: the forced refetch raises the typed outage.
        with pytest.raises(v.JwksUnavailableError):
            await v.validate_token("any-token")
        assert v._jwks_failure, "the failed fetch left the key set unconfirmed"

        # The realm answers again. Both windows the failed attempt armed
        # must lapse first — the forced-refetch cooldown AND the failure
        # backoff — so let them lapse by ageing the timestamps.
        v._jwks_forced_at = 0.0
        v._jwks_fetched_at -= v._JWKS_CACHE_TTL + 1.0
        v._jwks_failed_at -= v._JWKS_FAILURE_BACKOFF_SECONDS + 1.0

        assert await v.validate_token("any-token") is None, "a recovered realm answers the honest 401 again"
        assert not v._jwks_failure, "a successful fetch clears the failure marker"


@pytest.mark.asyncio
async def test_a_kid_the_warm_set_lacks_during_an_outage_is_the_typed_outage():
    """The rotation window: the realm rotated its key and went down before
    the fleet could learn the new one. The cached set cannot carry the new
    kid, and the realm cannot be asked — so the answer is the typed outage
    (503), never the 401 that logs the user out (#2565)."""
    import httpx

    from chatqna import keycloak_token_validator as v

    keys = [{"kid": "abc", "kty": "RSA"}]
    # A cache whose TTL has LAPSED: the normal path reaches for the realm,
    # the realm is unreachable, and the warm set answers with the OLD key.
    _seed_fresh_cache(v, keys, fetched_age=v._JWKS_CACHE_TTL + 1)

    dead_realm = AsyncMock(side_effect=httpx.ConnectError("keycloak unreachable"))

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header",
            return_value={"kid": "rotated", "alg": "RS256"},
        ),
        patch("httpx.AsyncClient.get", new=dead_realm),
        pytest.raises(v.JwksUnavailableError),
    ):
        await v.validate_token("any-token")

    assert dead_realm.call_count == 1, (
        "one failed refresh — the failure window answers the forced miss without a second GET"
    )


@pytest.mark.asyncio
async def test_an_empty_jwks_answer_keeps_serving_and_a_kid_miss_is_the_typed_outage():
    """#2704, warm-cache leg: the realm answered EMPTY — its current key set
    is unknown. The cached set keeps serving the keys it carries (an empty
    answer is still not a refresh), but a kid it does NOT carry cannot be
    refused on its word — it may be the realm's NEW key: the forced
    refetch's empty answer marks the set unreadable and the miss is the
    typed outage, never the 401 that logs the user out."""
    from chatqna import keycloak_token_validator as v

    keys = [{"kid": "abc", "kty": "RSA"}]
    _seed_fresh_cache(v, keys)
    seeded_age = v._jwks_fetched_at

    async def empty_get(self, url):
        return _FakeJwksResp([])

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header",
            return_value={"kid": "rotated", "alg": "RS256"},
        ),
        patch("httpx.AsyncClient.get", new=empty_get),
        pytest.raises(v.JwksUnavailableError),
    ):
        await v.validate_token("any-token")
    assert v._jwks_keys == keys, "the cached set survived the empty refresh"
    assert v._jwks_unreadable, "the empty answer left the key set unconfirmed"
    assert v._jwks_fetched_at == seeded_age, "the empty answer did not re-arm the TTL"


@pytest.mark.asyncio
async def test_a_just_refreshed_set_skips_the_forced_refetch():
    """A set the normal path fetched moments ago cannot be stale-by-rotation:
    the kid miss refuses the token WITHOUT a second back-to-back GET — the
    forced refetch would return the identical set (#2389)."""
    from chatqna import keycloak_token_validator as v

    keys = [{"kid": "abc", "kty": "RSA"}]
    _seed_fresh_cache(v, keys, fetched_age=0.0)  # fetched moments ago

    fetches = 0

    async def fake_get(self, url):
        nonlocal fetches
        fetches += 1
        return _FakeJwksResp(keys)

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header",
            return_value={"kid": "forged", "alg": "RS256"},
        ),
        patch("httpx.AsyncClient.get", new=fake_get),
    ):
        assert await v.validate_token("forged-token") is None
    assert fetches == 0, "no GET at all — the just-refreshed set answers and the miss stands"


# ── #2704: the unusable ANSWER (empty document / no usable key) ─────────────


@pytest.mark.asyncio
async def test_a_present_but_unusable_answer_never_replaces_the_cached_set():
    """#2704, third leg: an answer whose keys are PRESENT but unusable (a
    document the fleet cannot parse) must not commit: committing it would
    freeze the known-good set out for a full TTL window and refuse every
    bearer it served. The usable subset commits or nothing does, the TTL is
    not re-armed, the set is marked unreadable, and a kid miss against it
    is the typed outage. The probe is the REAL jose construct — the broken
    modulus must fail it for the test to mean anything."""
    from chatqna import keycloak_token_validator as v

    carried = [{"kid": "abc", "kty": "RSA"}]
    _seed_fresh_cache(v, carried)
    seeded_age = v._jwks_fetched_at
    broken = [{"kid": "new", "kty": "RSA", "n": "!!!not-a-modulus!!!", "e": "AQAB"}]

    async def broken_get(self, url):
        return _FakeJwksResp(broken)

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header",
            return_value={"kid": "rotated", "alg": "RS256"},
        ),
        patch("httpx.AsyncClient.get", new=broken_get),
        pytest.raises(v.JwksUnavailableError),
    ):
        await v.validate_token("any-token")
    assert v._jwks_keys == carried, "the broken document never replaced the cached set"
    assert v._jwks_unreadable, "the unusable answer left the key set unconfirmed"
    assert v._jwks_fetched_at == seeded_age, "the unusable answer did not re-arm the TTL"


@pytest.mark.asyncio
async def test_an_unusable_answer_keeps_the_set_unconfirmed_through_a_later_transport_failure():
    """#2704, the bookkeeping: an answer carrying no usable key must NOT
    read as a confirmation the way a usable commit does — after it, the
    stale set is UNCONFIRMED, and a kid miss stays the typed outage even
    once the failure window lapses. Neither the unusable answer nor a later
    transport failure made the realm's current key set known."""
    import chatqna.keycloak_token_validator as v

    keys = [{"kid": "abc", "kty": "RSA"}]
    _seed_fresh_cache(v, keys, fetched_age=v._JWKS_CACHE_TTL + 1.0)

    fetches = 0

    async def counting_empty_get(self, url):
        nonlocal fetches
        fetches += 1
        return _FakeJwksResp([])

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header",
            return_value={"kid": "unknown", "alg": "RS256"},
        ),
        patch("httpx.AsyncClient.get", new=counting_empty_get),
    ):
        with pytest.raises(v.JwksUnavailableError):
            await v.validate_token("any-token")
        # Age the failure window past its bound; the empty realm keeps
        # answering. The verdict must stay the typed outage.
        v._jwks_forced_at = 0.0
        v._jwks_failed_at -= v._JWKS_FAILURE_BACKOFF_SECONDS + 1.0
        with pytest.raises(v.JwksUnavailableError):
            await v.validate_token("any-token")
    assert v._jwks_unreadable, "no answer ever confirmed the stale set"
    assert v._jwks_keys == keys, "the cached set survived every unusable answer"


@pytest.mark.asyncio
async def test_a_cold_unusable_answer_retries_the_next_request_at_once():
    """The cold unusable answer deliberately arms NO failure window: the
    realm ANSWERED, so the next request retries at once and picks a
    recovered realm up without waiting a window out. The accepted cost —
    one cheap GET per request against a realm that is REACHABLE but broken
    — is pinned here so a later change cannot silently silence the retry
    (the amplification #2705 prevents is the 10 s timeout wait on a DEAD
    realm, a different leg)."""
    import chatqna.keycloak_token_validator as v

    fetches = 0

    async def counting_empty_get(self, url):
        nonlocal fetches
        fetches += 1
        return _FakeJwksResp([])

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header",
            return_value={"kid": "abc", "alg": "RS256"},
        ),
        patch("httpx.AsyncClient.get", new=counting_empty_get),
    ):
        with pytest.raises(v.JwksUnavailableError):
            await v.validate_token("t")
        with pytest.raises(v.JwksUnavailableError):
            await v.validate_token("t")
    assert fetches == 2, "each request retries at once — the window stays unarmed for an answering realm"


# ── #2705: the failure window (one attempt per window, never one per request) ─


@pytest.mark.asyncio
async def test_a_failed_refresh_counts_as_the_attempt_for_the_warm_window():
    """#2705: a failed refresh arms the cached set's freshness — one GET per
    window during an outage that outlasts the cache, never one per request.
    The warm set keeps serving the keys it carries, and a kid it does not
    carry is the typed outage read off the failure window, not a fresh GET."""
    import httpx

    from chatqna import keycloak_token_validator as v

    keys = [{"kid": "abc", "kty": "RSA"}]
    _seed_fresh_cache(v, keys, fetched_age=v._JWKS_CACHE_TTL + 1.0)

    dead_realm = AsyncMock(side_effect=httpx.ConnectError("keycloak unreachable"))

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header",
            side_effect=[
                {"kid": "abc", "alg": "RS256"},
                {"kid": "abc", "alg": "RS256"},
                {"kid": "rotated", "alg": "RS256"},
            ],
        ),
        patch("httpx.AsyncClient.get", new=dead_realm),
        patch("jose.jwk.construct", return_value="fake-public-key"),
        patch("chatqna.keycloak_token_validator.jwt.decode", return_value={"sub": "user"}),
    ):
        assert await v.validate_token("t") == {"sub": "user"}
        assert await v.validate_token("t") == {"sub": "user"}, (
            "the second request is served inside the window without a refetch"
        )
        with pytest.raises(v.JwksUnavailableError):
            await v.validate_token("t")
    assert dead_realm.call_count == 1, "one GET for the whole window — not one per request"


@pytest.mark.asyncio
async def test_a_cold_failure_answers_the_typed_outage_without_refetching():
    """#2705, cold cache: a failed fetch with no cached set arms the failure
    window — the next request answers the typed outage WITHOUT a GET (the
    single-flight lock would otherwise serialize every caller onto the dead
    provider)."""
    import httpx

    from chatqna import keycloak_token_validator as v

    dead_realm = AsyncMock(side_effect=httpx.ConnectError("keycloak unreachable"))

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header",
            return_value={"kid": "abc", "alg": "RS256"},
        ),
        patch("httpx.AsyncClient.get", new=dead_realm),
    ):
        with pytest.raises(v.JwksUnavailableError):
            await v.validate_token("t")
        with pytest.raises(v.JwksUnavailableError):
            await v.validate_token("t")
    assert dead_realm.call_count == 1, "the second outage answer reuses the failure window — no second GET"


@pytest.mark.asyncio
async def test_a_transport_failure_keeps_an_unreadable_set_at_its_true_age():
    """#2704+#2705 together: once an ANSWER marked the set unreadable, its
    TRUE age is the stale-set verdict's anchor — a later transport failure
    must not arm the freshness window on it (that would read the stale set
    as current and turn the next kid miss into an honest 401)."""
    import httpx

    from chatqna import keycloak_token_validator as v

    carried = [{"kid": "abc", "kty": "RSA"}]
    _seed_fresh_cache(v, carried, fetched_age=v._JWKS_CACHE_TTL + 1.0)
    seeded_age = v._jwks_fetched_at
    broken = [{"kid": "new", "kty": "RSA", "n": "!!!not-a-modulus!!!", "e": "AQAB"}]

    realm = AsyncMock(side_effect=[_FakeJwksResp(broken), httpx.ConnectError("keycloak unreachable")])

    with (
        patch(
            "chatqna.keycloak_token_validator.jwt.get_unverified_header",
            return_value={"kid": "rotated", "alg": "RS256"},
        ),
        patch("httpx.AsyncClient.get", new=realm),
        pytest.raises(v.JwksUnavailableError),
    ):
        await v.validate_token("t")
    assert v._jwks_keys == carried, "the broken answer never replaced the cached set"
    assert v._jwks_unreadable
    assert v._jwks_fetched_at == seeded_age, "the transport failure did not arm the unreadable set"
