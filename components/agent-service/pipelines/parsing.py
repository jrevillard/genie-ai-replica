# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pipelines' shared step-output parse: one reader for the string-array
shape.

Two pipelines parse a step's JSON array of short strings (the plan's
queries, the errand's slot ids); the shape, the failure contract and the
bounds discipline are ONE function's — a pipeline's parse hook calls it
with its step label and its bounds. Unparseable or unusable output is a
step FAILURE (the runner's contract), never a silent fallback.
"""

import json


def parse_string_list_output(
    raw: str, *, step_label: str, item_max: int | None = None, max_items: int | None = None
) -> list[str]:
    """A step's string-array output → the bounded string list.

    The JSON parse refuses first (unparseable output raises — a step
    failure, never a silent fallback); the array must be non-empty; the
    STRING items are taken whole, stripped, and bounded per item — a bound
    applied to the raw reply would cut a well-formed array mid-string and
    manufacture the very parse failure it was meant to cap (the
    turn-bounds rule: a bound truncates, it never refuses). ``max_items``
    caps the count after the per-item bound. ``step_label`` names the step
    in every refusal, so a failure names the chain that raised it."""
    try:
        parsed = json.loads((raw or "").strip())
    except json.JSONDecodeError as failed:
        raise RuntimeError(f"the {step_label} step's output is not JSON: {failed}") from failed
    if not isinstance(parsed, list) or not parsed:
        raise RuntimeError(f"the {step_label} step's output is not a non-empty JSON array of strings")
    items = [
        item.strip()[:item_max] if item_max is not None else item.strip()
        for item in parsed
        if isinstance(item, str) and item.strip()
    ]
    if not items:
        raise RuntimeError(f"the {step_label} step's output carried no usable string")
    if max_items is not None:
        items = items[:max_items]
    return items
