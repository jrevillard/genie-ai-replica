# Copyright (c) 2025-2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0

"""TTL-cached model auto-detection for remote vLLM endpoints.

Provides ``get_model_id()``, ``get_max_model_len()`` and
``resolve_serving_window()`` — the vLLM ``/v1/models`` endpoint is probed
once and the values (model id, the first-listed ``max_model_len``, the
per-model window map) are served from the same in-memory cache entry for
``MODEL_DETECT_TTL`` seconds (default 60s). On cache expiry the endpoint
is re-probed; on probe failure the last known values are returned (stale
is better than broken). This lets services pick up model changes on the
GPU node without a restart.

``max_model_len`` is a vLLM extension to the OpenAI payload — strict
OpenAI-compatible providers may omit it, in which case
``get_max_model_len()`` returns None (and a warning is logged) so callers
can fall back to their configured window.

Usage::

    from core.model_cache import get_max_model_len, get_model_id, require_model_id

    model = get_model_id("https://gpu.example.com/llm")
    window = get_max_model_len("https://gpu.example.com/llm")
    model = require_model_id("https://gpu.example.com/llm")  # raises if undiscovered
"""

import logging
import math
import os
import threading
import time

import httpx

from core.env import int_env
from core.model_http_policy import PROBE_TIMEOUT_SECONDS, endpoint_auth_headers, endpoint_verify

logger = logging.getLogger(__name__)

# Default TTL in seconds. Overridable per-deployment via MODEL_DETECT_TTL env var.
MODEL_TTL_DEFAULT = 60

# How long a failed probe is remembered (seconds): bounds the retry storm when
# nothing answers the probe to one attempt per window instead of one per request.
NEGATIVE_CACHE_TTL = 60

# Sanity ceiling for a probed window (tokens). The largest real models sit two
# orders of magnitude below this; anything bigger is a broken proxy value that
# would silently disable every truncation guard.
MAX_SANE_MODEL_WINDOW_TOKENS = 10_000_000

# endpoint_url -> {"model_id": str|None, "max_model_len": int|None,
#                  "windows": dict|None (the per-model map; None on a failure stub),
#                  "ts": float|None (None on a failure stub),
#                  "last_fail_ts": float|missing (stamped on failure only)}
_cache: dict[str, dict] = {}

# The fields a failed probe is negatively cached for: the request-path and
# ingest-budget reads. model_id deliberately stays out (its consumers keep
# retrying on every call — #1127's territory).
_NEGATIVELY_CACHED_FIELDS = ("max_model_len", "windows")

# (endpoint, model, reason) triples already warned about. The per-model
# lookup runs once per ingested document: an unguarded line would ship one
# identical line per document — the volume the once-per-deployment warnings
# exist to prevent.
_WARNED_MISSING_MODEL: set[tuple[str, str, str]] = set()

# The set is mutated from several threads: dataprep resolves the window
# from a worker thread (asyncio.to_thread) once per ingested document, and
# chatqna from the request thread. Without the lock, the refresh pass
# iterating the set while another thread adds to it raises "Set changed
# size during iteration" — inside the probe path, so it would abort a
# document's client build (raw chunks) or fail a chat request.
_WARNED_MISSING_MODEL_LOCK = threading.Lock()


def _refresh_endpoint_warnings(endpoint_url: str, windows: dict) -> None:
    """Drop the guarded warnings whose gap is GONE.

    A guarded entry names a gap the endpoint had (the model unlisted, its
    name ambiguous, or its window unusable). While the gap persists the
    warning stays quiet — a bulk import must not ship the line every TTL
    window. When the model resolves to a usable window again, the gap is
    gone: the entry is dropped, so a gap that comes back warns again.
    """
    with _WARNED_MISSING_MODEL_LOCK:
        for key in [k for k in _WARNED_MISSING_MODEL if k[0] == endpoint_url]:
            _endpoint, model, _reason = key
            window_key, _lookup_reason = _resolve_window_key(windows, model)
            if window_key is not None and windows[window_key] is not None:
                _WARNED_MISSING_MODEL.discard(key)


def _warn_missing_model(endpoint_url: str, model: str, reason: str, candidates: list[str] | None = None) -> None:
    """Log a per-model discovery gap once per gap.

    The latch key is (endpoint, model, reason) and it spans the gap's
    lifetime: a gap that persists stays quiet across payload rebuilds,
    and one that closes (the model resolves to a usable window again)
    and comes back warns again — see ``_refresh_endpoint_warnings``.
    """

    key = (endpoint_url, model, reason)
    with _WARNED_MISSING_MODEL_LOCK:
        if key in _WARNED_MISSING_MODEL:
            return
        _WARNED_MISSING_MODEL.add(key)
    if reason == "unlisted":
        logger.warning(
            "model_cache: %s/v1/models does not list %r — no per-model window "
            "(callers fall back to the first-listed window or their override)",
            endpoint_url,
            model,
        )
    elif reason == "ambiguous":
        logger.warning(
            "model_cache: %s/v1/models lists %r under several ids (%s) — no per-model window "
            "(callers fall back to the first-listed window or their override)",
            endpoint_url,
            model,
            ", ".join(candidates or []),
        )
    elif reason == "unusable":
        logger.warning(
            "model_cache: %s/v1/models lists %r but its max_model_len cannot "
            "serve as a window — no per-model window (callers fall back to the "
            "first-listed window or their override)",
            endpoint_url,
            model,
        )
    else:
        # An unknown reason is reported as itself: a future reason must not
        # inherit another one's text.
        logger.warning(
            "model_cache: %s/v1/models — no per-model window for %r (%s)",
            endpoint_url,
            model,
            reason,
        )


def _alias_candidates(windows: dict, model: str) -> list[str]:
    """The ids whose base name is *model* (the alias matches, if any)."""
    if "/" in model:
        return []
    return sorted(mid for mid in windows if mid.rpartition("/")[2] == model)


def _resolve_window_key(windows: dict, model: str) -> tuple[str | None, str]:
    """The key naming *model* in the windows map, and why it resolved.

    The exact id first. Then the alias a deployment's naming produces: it
    names a model without its namespace ("granite-4.1-8b") while the
    payload lists it namespaced ("ibm-granite/granite-4.1-8b"). A
    namespaced request matches only its exact id (two namespaces are two
    models — the repo's mismatch guard compares NAMES by base name when
    either side lacks a namespace, so it tolerates a namespaced request
    against a bare payload id where this lookup does not; the difference
    changes no served window, the fallback landing on that same
    first-listed entry), and an un-namespaced request fitting several ids
    is ambiguous: no key, no guess.
    """
    if model in windows:
        return model, "exact"
    if "/" in model:
        return None, "unlisted"
    candidates = _alias_candidates(windows, model)
    if len(candidates) == 1:
        return candidates[0], "alias"
    if len(candidates) > 1:
        return None, "ambiguous"
    return None, "unlisted"


def _resolve_ttl(ttl_seconds: int | None) -> int:
    """Return the effective TTL: explicit arg > env var > default."""
    if ttl_seconds is not None:
        return ttl_seconds
    return int_env("MODEL_DETECT_TTL", MODEL_TTL_DEFAULT)


def _probe(endpoint_url: str) -> dict | None:
    """Probe the vLLM ``/v1/models`` endpoint. Return the first model entry or None.

    The entry carries every field the endpoint exposes (``id``, and for vLLM
    servers ``max_model_len``) so a single HTTP call feeds all accessors. The
    returned entry additionally carries a ``_windows`` key — a COMPUTED map of
    ``{model id: coerced max_model_len}`` over every entry the payload lists
    (not endpoint-provided; the underscore marks it overlay-added). It feeds
    the per-model window lookup (``get_max_model_len(endpoint, model=...)``)
    from the same HTTP call.
    """
    headers = endpoint_auth_headers()
    # Explicit verify so the probe is correct regardless of the global
    # genie_ssl_patch.py state (installed via the zz_genie_startup.pth hook).
    verify = endpoint_verify()
    try:
        resp = httpx.get(
            f"{endpoint_url}/v1/models",
            headers=headers,
            timeout=PROBE_TIMEOUT_SECONDS,
            verify=verify,
        )
        resp.raise_for_status()
        models = resp.json()
        if models.get("data"):
            windows = {
                entry["id"]: _coerce_max_model_len(entry.get("max_model_len"))
                for entry in models["data"]
                if isinstance(entry, dict) and entry.get("id")
            }
            entry = models["data"][0]
            if isinstance(entry, dict):
                entry["_windows"] = windows
                return entry
            return {"id": entry, "_windows": windows}
        logger.warning("model_cache: no models returned by %s/v1/models", endpoint_url)
    except Exception as e:  # noqa: BLE001 — broad catch is intentional: any probe failure is non-fatal
        logger.warning("model_cache: probe failed for %s: %s", endpoint_url, e)
    return None


def coerce_int(value) -> int | None:
    """Coerce a JSON scalar to ``int``: bools rejected, digit strings accepted.

    Shared stance for every numeric field read out of a model-server payload
    (context windows, tokenize counts): proxies serialize numbers as digit
    strings, and a boolean is never a count. Returns None for anything else —
    callers decide whether None means fallback (window getters) or a loud
    error (payload-building sites).
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        # 12.0 is a serialization of 12; 12.5 is garbage.
        return int(value) if math.isfinite(value) and int(value) == value else None
    if isinstance(value, str):
        try:
            return int(value.strip())
        except ValueError:
            return None
    return None


def _coerce_max_model_len(value) -> int | None:
    """Coerce a probed ``max_model_len`` to a usable int, or None.

    Some proxies serialize the field as a JSON string (possibly with exotic
    digit characters) or as a JSON float; others report -1 or 0 as an
    "unknown" sentinel. Anything that cannot serve as a context window
    (non-positive, non-finite, non-integral, absurdly large, garbage) is
    dropped so a bad payload never poisons the cache entry — an absurdly
    large window would silently disable the truncation guard.
    """
    coerced = coerce_int(value)
    if coerced is not None and 0 < coerced <= MAX_SANE_MODEL_WINDOW_TOKENS:
        return coerced
    return None


def _cached_field(endpoint_url: str, ttl_seconds: int | None, field: str):
    """Return one field of the endpoint's model entry, cached for the TTL.

    On cache hit (within TTL): return the cached value without probing.
    On cache expiry: re-probe once and refresh every cached field from the
    same payload. On probe failure: serve the stale cached value if one
    exists (stale > broken), else None. For the window fields (``max_model_len``
    and the per-model ``windows`` map — the fields the chat request path and
    the ingest budget wait on) a failed probe is additionally remembered for
    NEGATIVE_CACHE_TTL seconds so an unreachable endpoint costs one probe per
    window instead of one per request; ``model_id`` consumers (dataprep and
    retriever labeling) keep retrying on every call.
    """
    if not endpoint_url:
        return None

    now = time.monotonic()
    ttl = _resolve_ttl(ttl_seconds)
    entry = _cache.get(endpoint_url)

    if entry and entry["ts"] is not None and (now - entry["ts"]) < ttl:
        return entry[field]

    # Recently failed probe on the request-path field: within the negative-
    # cache window, answer from the cached entry (stale values when some
    # exist, None otherwise) without re-probing.
    last_fail_ts = entry.get("last_fail_ts") if entry else None
    if field in _NEGATIVELY_CACHED_FIELDS and last_fail_ts is not None and (now - last_fail_ts) < NEGATIVE_CACHE_TTL:
        return entry[field]

    # Cache miss or expired — re-probe.
    probed = _probe(endpoint_url)
    if probed is not None and probed.get("id") is not None:
        _cache[endpoint_url] = {
            "model_id": probed.get("id"),
            "max_model_len": _coerce_max_model_len(probed.get("max_model_len")),
            "windows": probed.get("_windows") or {},
            "ts": now,
        }
        # The payload was rebuilt: the gaps it had are re-evaluated, so a
        # guarded warning whose gap is GONE is dropped (a gap that comes
        # back warns again).
        _refresh_endpoint_warnings(endpoint_url, _cache[endpoint_url]["windows"])
        value = _cache[endpoint_url][field]
        if field == "max_model_len" and value is None:
            # The caller will fall back to its configured window — make the
            # discovery gap visible instead of silently keeping a stale guess.
            logger.warning(
                "model_cache: %s/v1/models does not expose max_model_len "
                "(strict OpenAI-compatible provider?); callers must fall back "
                "to their configured context window",
                endpoint_url,
            )
        return value

    # Invalid (no id) or failed probe. Remember the failure briefly for the
    # request-path field, then serve whatever the entry holds (stale values
    # when some exist, None otherwise).
    if probed is not None:
        logger.warning("model_cache: %s/v1/models returned an entry with no model id", endpoint_url)
    if entry:
        if field in _NEGATIVELY_CACHED_FIELDS:
            entry["last_fail_ts"] = now
        if probed is None:
            logger.info("model_cache: probe failed for %s, serving stale cached value", endpoint_url)
        return entry[field]

    if field in _NEGATIVELY_CACHED_FIELDS:
        # ts stays None: a failure stub must never satisfy the success-TTL
        # hit branch (that would let model-id consumers ride the stub for a
        # full TTL instead of retrying), only last_fail_ts governs here.
        _cache[endpoint_url] = {
            "model_id": None,
            "max_model_len": None,
            "windows": None,
            "ts": None,
            "last_fail_ts": now,
        }
    return None


def get_model_id(endpoint_url: str, ttl_seconds: int | None = None) -> str | None:
    """Return the model ID served at ``endpoint_url``, cached for the TTL.

    On cache hit (within TTL): return cached value without probing.
    On cache expiry: re-probe. If probe succeeds, update cache and return.
    On probe failure: return the stale cached value if one exists, else None.

    Args:
        endpoint_url: Base URL of the vLLM server (e.g. ``https://host:port/llm``).
        ttl_seconds: Optional explicit TTL override. Defaults to env
            ``MODEL_DETECT_TTL`` or 60s.

    Returns:
        Model ID string, or None if never successfully detected.
    """
    return _cached_field(endpoint_url, ttl_seconds, "model_id")


def get_max_model_len(endpoint_url: str, ttl_seconds: int | None = None, model: str | None = None) -> int | None:
    """Return the served context window (``max_model_len``), cached like ``get_model_id``.

    ``max_model_len`` is a vLLM extension to the OpenAI ``/v1/models`` payload —
    strict OpenAI-compatible providers may omit it, in which case this returns
    None (callers fall back to their configured value).

    Shares the probe and cache entry with ``get_model_id``: one HTTP call
    serves both values.

    With *model* set, the window of THAT model is returned instead of the
    payload's first entry (a multi-model endpoint lists several): the map is
    read from the same cache entry, so the per-model lookup costs no extra
    HTTP call. A model the payload does not list answers None with a warning;
    a listed model whose value cannot serve as a window answers None with its
    own warning — no knowledge either way, never the first model's window.

    Returns:
        Context window in tokens, or None when the endpoint does not expose
        the field or was never successfully probed (and, with *model*, when
        that model is not usable in the payload).
    """
    if model is None:
        return _cached_field(endpoint_url, ttl_seconds, "max_model_len")
    return _model_window(endpoint_url, ttl_seconds, model)[0]


def _model_window(endpoint_url: str, ttl_seconds: int | None, model: str) -> tuple[int | None, str]:
    """The named model's window and WHY the lookup did or did not answer.

    ``reason`` is "exact" or "alias" when the window was found, and the
    reason it was not otherwise: "unlisted" (the payload does not carry
    the name), "ambiguous" (the name fits several ids — no coin flip),
    "unusable" (the entry's window cannot serve as a window), "unknown"
    (nothing is known about the endpoint — the probe failed or the payload
    carried no usable entry).
    """
    windows = _cached_field(endpoint_url, ttl_seconds, "windows")
    if not windows:
        # Nothing is known about this endpoint: the probe failed, or the
        # payload carried no usable entry. NOT "the payload does not list
        # this model" — the name may be perfectly right.
        return None, "unknown"
    key, reason = _resolve_window_key(windows, model)
    if key is None:
        _warn_missing_model(endpoint_url, model, reason, _alias_candidates(windows, model))
        return None, reason
    window_value = windows[key]
    if window_value is None:
        _warn_missing_model(endpoint_url, model, "unusable")
        return None, "unusable"
    return window_value, reason


def resolve_serving_window(
    endpoint_url: str,
    *,
    override: int = 0,
    fallback: int = 0,
    model: str | None = None,
) -> tuple[int, bool, str]:
    """The serving model's context window, in the shared three-tier rule
    (#1202): the deployer's override wins, then discovery — the named model's
    own window when one is named, the payload's first entry otherwise — then
    the caller's fallback.

    Returns ``(window, authoritative, source)``. ``authoritative`` is False
    only for the fallback tier: a GUESS, not knowledge of the served window.
    ``source`` names the tier that answered — ``"override"``, ``"named"``
    (the named model's OWN entry), ``"first-listed"`` (the payload's first
    entry, reached either with no model named or because the named model is
    unlisted / has an unusable value), ``"ambiguous"`` (the named model's
    name fits several ids — the first-listed entry's window served, and
    the consumer must say so), ``"fallback"`` (nothing answered at all) —
    so a consumer that must
    warn "this window may not be your model's" keys on the fact, not on a
    value comparison. The source does not distinguish the two gaps that
    fall back to the first-listed entry (unlisted, unusable): both mean
    the same thing to the consumer — the window served is not the named
    model's own — and each names its own remedy in core.model_cache's
    warning. A third gap, "unknown" (nothing is known about the endpoint:
    the probe failed), cannot reach "first-listed" — the first-listed
    window is unknown too — so it lands in the "fallback" tier. The no-answer POSTURE is the caller's,
    parameterized by the ``fallback`` value plus the flags — dataprep fails
    closed (the smallest supported profile) and refuses to cap an operator's
    budget against a non-authoritative answer; chatqna falls back to the
    project-standard Granite window and ignores both flags. The knob-specific
    warnings (override vs served mismatch, the fail-closed remedy) name each
    consumer's own env vars and stay at the call sites.

    Args:
        endpoint_url: Base URL of the vLLM server; empty = no discovery.
        override: The deployer's explicit window; ``<= 0`` means unset and
            discovery answers — both sentinel spellings (``0`` = "not set", a
            negative = the caller's disable marker). There is no tier that
            skips discovery.
        fallback: The value returned when nothing answers.
        model: The model the consumer's requests actually name; its own
            window is preferred over the first-listed entry when the
            payload lists it.
    """
    if override > 0:
        return override, True, "override"
    ambiguous = False
    if model:
        named, reason = _model_window(endpoint_url, None, model)
        if named:
            return named, True, "named"
        ambiguous = reason == "ambiguous"
    discovered = get_max_model_len(endpoint_url)
    if discovered:
        return discovered, True, ("ambiguous" if ambiguous else "first-listed")
    return fallback, False, "fallback"


class TokenCountError(ValueError):
    """A /tokenize response violated the counting contract (malformed shape,
    non-integer, negative or absurd count). Subclasses ValueError so callers
    of the counting helper keep a single failure family; the chat request
    path maps it to the same fail-closed 503 as transport failures."""


class ModelDiscoveryError(RuntimeError):
    """No model id could be discovered for an endpoint.

    Raised by :func:`require_model_id` for callers whose requests must
    carry the name the endpoint actually serves.
    """


def require_model_id(endpoint_url: str) -> str:
    """Return the model ID served at ``endpoint_url`` or raise ModelDiscoveryError.

    The loud twin of :func:`get_model_id`: vLLM validates the model name on
    ``/tokenize`` and the OpenAI endpoints and answers 404 for unknown names,
    so a payload that must identify the served model (tokenize, direct
    chat/completions) has no usable fallback — a hardcoded name is correct
    only by coincidence with whatever the deployment serves. A stale cached
    id from a previous successful probe still counts as an answer.
    """
    detected = get_model_id(endpoint_url)
    if not detected:
        raise ModelDiscoveryError(
            f"no model id discovered at {endpoint_url}/v1/models — the endpoint "
            "must answer the model-id probe before requests carrying a model "
            "name can be built"
        )
    return detected


def discover_model_id(endpoint_url: str) -> str | None:
    """Soft precedence read: the ``VLLM_MODEL_ID`` env if set, else the id
    discovered at ``endpoint_url`` — None when neither answers.

    For consumers that treat an unknown id as information (telemetry), not
    as a reason to abort. Payload-building consumers use
    :func:`resolve_model_id`, which raises instead.
    """
    return os.getenv("VLLM_MODEL_ID", "") or get_model_id(endpoint_url)


def resolve_model_id(endpoint_url: str) -> str:
    """Model id for ``endpoint_url``: the explicit ``VLLM_MODEL_ID`` env wins
    as the deployer override; otherwise the discovered id, loud on no answer.

    The single home of that precedence: payload-building consumers call this
    instead of hand-rolling the env check — chatqna's generation/condense/
    tokenize payloads, the retriever summarizer, and dataprep's labelling
    and graph clients all honor the same escape hatch.
    """
    env_model = os.getenv("VLLM_MODEL_ID", "")
    if env_model:
        return env_model
    if not endpoint_url:
        raise ModelDiscoveryError(
            "no vLLM endpoint configured and VLLM_MODEL_ID is unset — "
            "set VLLM_ENDPOINT (or VLLM_LLM_ENDPOINT) or VLLM_MODEL_ID"
        )
    return require_model_id(endpoint_url)


def clear_cache() -> None:
    """Clear the entire cache. Primarily for testing.

    The once-guarded discovery warnings are cleared with it: the cache is
    cleared so a probe can answer again, and a fresh answer deserves a
    fresh warning.
    """
    _cache.clear()
    with _WARNED_MISSING_MODEL_LOCK:
        _WARNED_MISSING_MODEL.clear()
