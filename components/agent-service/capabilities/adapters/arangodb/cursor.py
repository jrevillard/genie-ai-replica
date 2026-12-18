# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Executing and materializing an AQL cursor without tripping the driver's
count gate - and without blocking the event loop.

python-arango's ``Cursor`` defines ``__len__``, and that method raises
``CursorCountError`` unless the query was executed with ``count=True``.
``list(cursor)`` consults ``__len__`` as a length HINT (and so does a
truthiness test), so the obvious materialization fails on every query that
did not ask for a count (the real-ArangoDB integration suite caught this;
the fakes returned plain lists and never could). Iterate instead: the
cursor is its own iterator and the driver fetches the next batch on demand.

That fetch is BLOCKING HTTP past the first batch, so the iteration belongs
in a worker thread: :func:`fetch_all` is the shared execute-and-materialize
for the read paths that consume a cursor. The lane and the memory write keep
a direct execute: the lane's claim renews under a settle event that must fire
when its write returns (and its release ignores the result), and the memory
write executes statements whose result it ignores.
"""

import asyncio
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


async def fetch_all(aql, query: str, *, bind_vars: dict | None = None) -> list[Any]:
    """Execute ``query`` and materialize its rows OFF the event loop.

    ``aql`` is the database handle's AQL executor. The bind dict is passed by
    KEYWORD: the driver's second positional parameter is ``count``.
    """
    return await asyncio.to_thread(lambda: materialize(aql.execute(query, bind_vars=bind_vars or {})))
