# Copyright (c) 2025-2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0

"""Tolerant environment-variable parsing for service knobs read at import.

``int_env`` is the one tolerant int parser for the overlay's int-with-default
env knobs (chatqna's ``MAX_MODEL_LEN_TEXTGEN`` / ``MEGA_SERVICE_PORT`` /
``MULTI_TURN_*``, dataprep's ``DATAPREP_CONTEXTUAL_DOC_BUDGET`` family) —
previously a private ``_env_int`` copy per service (#1203).

The tolerance is deliberate and its reason lives here so the call sites do
not have to restate it: these knobs are read at module import, and compose
injects the semantic knobs SET TO EMPTY STRING by default — a strict
``int(os.getenv(...))`` crash-loops the container at startup (#1091).

What the parser does NOT decide is the accepted range: a negative or zero
value is a VALID int whose meaning belongs to the call site (dataprep's
``DATAPREP_CONTEXTUAL_DOC_BUDGET`` contract is ``<0 disables``; the window
overrides read ``0`` as "unset"). Range enforcement stays with the caller's
sanitizer — see ``core.model_http_policy`` for the strict, budget-typed
parsers (``positive_float_env`` / ``non_negative_int_env``) whose range IS
part of the parse.
"""

import os


def int_env(name: str, default: int) -> int:
    """Parse an int env var tolerantly: unset OR set-to-empty (compose's
    default injection for the semantic knobs) or non-numeric values all fall
    back to the default instead of crash-looping the service at import.

    Zero and negative values pass through untouched — they are valid ints
    whose meaning (override sentinel, disable marker) is the call site's
    decision, never the parser's.
    """
    try:
        return int(os.getenv(name) or default)
    except ValueError:
        return default
