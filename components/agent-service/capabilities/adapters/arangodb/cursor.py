# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Materializing an AQL cursor without tripping the driver's count gate.

python-arango's ``Cursor`` defines ``__len__``, and that method raises
``CursorCountError`` unless the query was executed with ``count=True``.
``list(cursor)`` consults ``__len__`` as a length HINT, so the obvious
materialization fails on every query that did not ask for a count (the
real-ArangoDB integration suite caught this; the fakes returned plain
lists and never could). Iterate instead: the cursor is its own iterator
and the driver fetches the next batch on demand.
"""

from collections.abc import Iterable
from typing import Any


def materialize(cursor: Iterable[Any] | None) -> list[Any]:
    """The cursor's rows, fetched by ITERATION - never ``list(cursor)``.

    ``cursor or ()`` is the same trap one step removed: a truthiness test on
    an object without ``__bool__`` calls ``__len__`` too. ``None`` is tested
    explicitly.
    """
    if cursor is None:
        return []
    return [row for row in cursor]
