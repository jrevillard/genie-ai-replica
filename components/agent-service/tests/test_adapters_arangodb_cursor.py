# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The AQL cursor materialization: iterate, never take the length hint.

python-arango's Cursor defines ``__len__`` that raises unless the query was
executed with ``count=True`` - and both ``list(cursor)`` and ``cursor or ()``
consult it. The double below is the mutation gate: any reintroduction of
either spelling goes red here instead of only on a real engine.
"""

from capabilities.adapters.arangodb.cursor import materialize


class CountGatedCursor:
    """A cursor whose length hint is the driver's count gate."""

    def __init__(self, rows):
        self._rows = iter(rows)

    def __iter__(self):
        return self

    def __next__(self):
        return next(self._rows)

    def __len__(self):
        raise AssertionError("the length hint was consulted (count not enabled)")


def test_rows_are_materialized_by_iteration():
    assert materialize(CountGatedCursor([{"rank": 0}, {"rank": 1}])) == [{"rank": 0}, {"rank": 1}]


def test_an_absent_cursor_is_no_rows():
    assert materialize(None) == []
