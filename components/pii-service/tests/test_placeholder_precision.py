# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""#2252 + #2253 — the placeholder recognizers are CONTEXT-GATED.

#2252 (David's go, 2026-12-07): the shipped national-ID placeholders are
PLACEHOLDERS — deliberately broad regexes for formats the deployment must
confirm and override. At score 0.4 they fired on EVERY bare 8/9/10-digit
number (the crawl job id 99113095 class), which is exactly the false-positive
flood that desensitises curators (corpus/README.md, finding 2). They now sit
BELOW the default threshold (0.3) with identity context words: presidio's
LemmaContextAwareEnhancer lifts a match by 0.35 only when a context lemma
appears in the words before it, so a placeholder fires at 0.65 near identity
context and stays silent on bare numbers. ACTIVATION is unaffected: an
operator override at score >= threshold needs no context and fires bare.

#2253: ONLINE_HANDLE ships as a placeholder-tier recognizer under the same
rule — `@handle` and `username:` forms fire only near identity context; the
residual (a bare handle with no identity context) is documented as a
steward-review duty in the activation checklist.

The invariant tests pin the MECHANISM (base < threshold, context configured,
effective score crosses the threshold); the real-engine tests pin the BEHAVIOR
(fires with context, silent without) and run in CI, which installs the spaCy
model (same lane as test_real_engine_detects_person).
"""

import importlib
import importlib.util
import json
import os
from contextlib import contextmanager

import pytest
from fastapi.testclient import TestClient

import app as app_module


def test_placeholder_national_ids_are_context_gated():
    """#2252: every shipped placeholder sits BELOW the threshold with context
    words — a bare number can never fire (the crawl-job-id FP class dies).
    The 'effective score crosses the threshold' half of the invariant is
    pinned ONCE, in test_scan.py, through the canonical
    effective_recognizer_score() helper — not re-derived here."""
    for entity, patterns in app_module.NATIONAL_ID_PATTERNS.items():
        for p in patterns:
            assert p["score"] < app_module.DEFAULT_SCORE_THRESHOLD, (
                f"{entity} {p['name']} score {p['score']} >= threshold "
                f"{app_module.DEFAULT_SCORE_THRESHOLD} — fires bare; the "
                "placeholder must be context-gated"
            )
            assert p.get("context"), (
                f"{entity} {p['name']} carries no context words — a "
                "below-threshold recognizer without context is a silent no-op"
            )
            assert app_module.effective_recognizer_score(p) >= app_module.DEFAULT_SCORE_THRESHOLD, (
                f"{entity} {p['name']} cannot cross the threshold — the "
                "context gate makes it a silent false-negative"
            )


def test_placeholder_context_words_are_single_common_safe():
    """The engine matches context WHOLE-WORD against surrounding lemmas (the
    enhancer is constructed with context_matching_mode="whole_word"), so the
    old substring threats ('id' inside 'did') are gone. What still matters:
    a context word must be ONE token (a spaced entry can never equal a
    single lemma — it would silently never boost) and long enough that its
    EXACT form is not a ubiquitous lemma ('a', 'of', 'is' would boost every
    sentence)."""
    for entity, patterns in app_module.NATIONAL_ID_PATTERNS.items():
        for p in patterns:
            for word in p["context"]:
                assert " " not in word, (
                    f"{entity} {p['name']} context word {word!r} carries a "
                    "space — whole-word matching can never equal a single "
                    "lemma, so it would silently never boost"
                )
                assert len(word) >= 3, (
                    f"{entity} {p['name']} context word {word!r} is short — "
                    "as an exact lemma match it would fire on ubiquitous "
                    "short words"
                )


def test_handle_registry_is_context_gated_placeholder_tier():
    """#2253: ONLINE_HANDLE ships as a placeholder-tier registry — every
    pattern below the threshold WITH identity context words."""
    assert "ONLINE_HANDLE" in app_module.HANDLE_PATTERNS
    for p in app_module.HANDLE_PATTERNS["ONLINE_HANDLE"]:
        assert set(p.keys()) >= {"name", "regex", "score", "context"}
        assert p["score"] < app_module.DEFAULT_SCORE_THRESHOLD
        assert p.get("context")


def test_handle_registry_in_default_resolution():
    """The scan's default entity resolution must include the handle registry's
    keys (a registered recognizer whose entity never enters the request's
    entity list is a silent no-op)."""
    assert "ONLINE_HANDLE" in app_module.resolve_default_entities()


@contextmanager
def _module_with_extra_entities(monkeypatch, value):
    """Reload app under OKF_PII_EXTRA_ENTITIES, restore after (the env is
    read at import — the pattern test_config_loader.py established)."""
    monkeypatch.setenv("OKF_PII_EXTRA_ENTITIES", value)
    module = importlib.reload(app_module)
    try:
        yield module
    finally:
        monkeypatch.delenv("OKF_PII_EXTRA_ENTITIES", raising=False)
        importlib.reload(app_module)  # pristine module for the rest of the suite


def test_extra_entities_env_resolves(monkeypatch):
    """OKF_PII_EXTRA_ENTITIES: a deployment activates presidio's built-in
    jurisdiction recognizers by name; the names land in the scan's default
    entity resolution."""
    with _module_with_extra_entities(monkeypatch, "US_SSN,ES_NIF") as module:
        assert module.EXTRA_ENTITIES == ["US_SSN", "ES_NIF"]
        assert "US_SSN" in module.resolve_default_entities()
        assert "ES_NIF" in module.resolve_default_entities()


def test_extra_entities_malformed_degrades_with_alarm(monkeypatch, capfd):
    """A malformed name is dropped loudly, never silently ignored (a
    silently-ignored entity name is a false negative on the gate)."""
    with _module_with_extra_entities(monkeypatch, "US_SSN, not-a-name!") as module:
        assert module.EXTRA_ENTITIES == ["US_SSN"]
        out = capfd.readouterr().out
        assert "CRITICAL" in out
        assert "not-a-name!" in out


def test_effective_score_helper():
    """The registration-time alarm's arithmetic: +bonus only when context is
    configured."""
    assert app_module.effective_recognizer_score({"score": 0.3, "context": ["identity"]}) == pytest.approx(0.65)
    assert app_module.effective_recognizer_score({"score": 0.4}) == pytest.approx(0.4)
    assert app_module.effective_recognizer_score({"score": 0.4, "context": []}) == pytest.approx(0.4)


def test_sub_threshold_registration_alarms(capsys):
    """A pattern whose EFFECTIVE score sits below the threshold raises the
    CRITICAL alarm (the silent false-negative the shipped invariant guards,
    now covering operator overrides at registration)."""
    app_module.warn_sub_threshold_patterns(
        "XX_NATIONAL_ID", [{"name": "too-low", "regex": "\\d{4}", "score": 0.2}]
    )
    out = capsys.readouterr().out
    assert "CRITICAL" in out
    assert "XX_NATIONAL_ID" in out
    assert "too-low" in out


def test_at_threshold_registration_is_silent(capsys):
    """An override that CAN fire (score >= threshold, no context) stays quiet —
    activation is a deliberate act, not an alarm."""
    app_module.warn_sub_threshold_patterns(
        "XX_NATIONAL_ID", [{"name": "activated", "regex": "\\d{4}", "score": 0.4}]
    )
    assert "CRITICAL" not in capsys.readouterr().out


@pytest.mark.skipif(
    importlib.util.find_spec("en_core_web_md") is None,
    reason="spaCy model not installed locally — CI installs it",
)
class TestRealEngineContextGating:
    """The real engine, the real behavior. CI runs these (the model lane)."""

    @pytest.fixture(autouse=True)
    def _real_analyzer(self, monkeypatch):
        monkeypatch.setattr(app_module, "analyzer", None)  # force the real lazy load

    def _scan(self, text):
        client = TestClient(app_module.app)
        r = client.post("/v1/pii/scan", json={"texts": [{"id": "t", "text": text}]})
        assert r.status_code == 200
        return r.json()["results"][0]

    def test_bare_eight_digits_stay_silent(self):
        """THE #2252 FP case: a bare 8-digit crawl job id is not a national ID."""
        res = self._scan("Migration job 99113095 completed on schedule.")
        assert "LS_NATIONAL_ID" not in res["counts_by_type"]

    def test_identity_context_fires_the_placeholder(self):
        """With identity context the placeholder fires (recall is kept)."""
        res = self._scan("Identity number: 12345678 was verified at registration.")
        assert "LS_NATIONAL_ID" in res["counts_by_type"]

    def test_activated_override_fires_bare(self):
        """An ACTIVATED override (score above threshold, no context) fires on
        a bare number — activation is the deployment's deliberate act."""
        override = json.dumps(
            {"ZZ_NATIONAL_ID": [{"name": "zz", "regex": "\\b\\d{8}\\b", "score": 0.4}]}
        )
        old = os.environ.get("OKF_PII_NATIONAL_ID_PATTERNS")
        os.environ["OKF_PII_NATIONAL_ID_PATTERNS"] = override
        try:
            importlib.reload(app_module)
            client = TestClient(app_module.app)
            r = client.post(
                "/v1/pii/scan",
                json={"texts": [{"id": "t", "text": "Case 87654321 opened."}]},
            )
            assert r.status_code == 200
            assert "ZZ_NATIONAL_ID" in r.json()["results"][0]["counts_by_type"]
        finally:
            if old is None:
                os.environ.pop("OKF_PII_NATIONAL_ID_PATTERNS", None)
            else:
                os.environ["OKF_PII_NATIONAL_ID_PATTERNS"] = old
            importlib.reload(app_module)

    def test_bare_handle_stays_silent(self):
        """#2253: a bare @mention with no identity context does not fire."""
        res = self._scan("Thanks @jdoe99 for the field report.")
        assert "ONLINE_HANDLE" not in res["counts_by_type"]

    def test_username_context_fires_the_handle(self):
        """A handle under an identity label fires."""
        res = self._scan("username: @jdoe99 reported the outage.")
        assert "ONLINE_HANDLE" in res["counts_by_type"]

    def test_international_adjective_does_not_boost_the_placeholder(self):
        """'national' is a SUBSTRING of 'international' — with the default
        substring context matching the adjective boosted the placeholder and
        a bare number near 'international' fired again (the crawl-job-id FP
        class, resurrected through the context channel). Whole-word matching
        closes the channel without losing the real form."""
        res = self._scan(
            "The international survey collected 99113095 responses this year."
        )
        assert "LS_NATIONAL_ID" not in res["counts_by_type"]
        res = self._scan("National identity register entry 12345678 updated.")
        assert "LS_NATIONAL_ID" in res["counts_by_type"]

    def test_remember_does_not_boost_the_handle(self):
        """'member' is a substring of 'remember' — the default matching made
        'Remember @jdoe99' fire. Whole-word matching keeps it silent."""
        res = self._scan("Remember @jdoe99 when you re-run the report.")
        assert "ONLINE_HANDLE" not in res["counts_by_type"]

    def test_identity_context_before_an_address_leaks_nothing(self):
        """The altitude-review leak: 'account' is a handle context word, so
        with a substring-grammar @-pattern the fragment inside an address
        boosted over the email and redaction masked only the fragment —
        the local part rode through the authoritative gate. The lookbehind
        keeps the handle pattern off local parts entirely."""
        res = self._scan("Account owner john.smith@example.org was notified.")
        counts = res["counts_by_type"]
        assert counts.get("EMAIL_ADDRESS", 0) == 1
        assert counts.get("ONLINE_HANDLE", 0) == 0
        assert "john.smith" not in res["redacted_text"]
        assert "[PII:EMAIL_ADDRESS]" in res["redacted_text"]

    def test_email_swallows_the_handle_fragment(self):
        """The @-handle regex matches inside an email address; the email's
        higher score must supersede it (dedup keeps one hit, the email)."""
        res = self._scan("Contact support admin at john.smith@example.org today.")
        counts = res["counts_by_type"]
        assert counts.get("EMAIL_ADDRESS", 0) == 1
        assert counts.get("ONLINE_HANDLE", 0) == 0
