# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The fake ArangoDB database handle behind the admission lane's tests.

It reproduces the three semantics the lane adapter's writes rely on:

- one writer at a time per document (a Python lock — the store's own
  serialization of concurrent writes to one doc);
- a conditional UPDATE answers the count of matched documents;
- an INSERT (or a write query) onto an existing ``_key`` raises an error
  carrying ``error_code == 1210`` — ArangoDB's unique-constraint code,
  the same attribute the real driver's ``ArangoServerError`` carries.

The AQL double's signature mirrors the real driver's
``(query, count, batch_size, ttl, bind_vars)`` — the same fidelity rule
``conftest.assert_module_aql_fakes_faithful`` enforces everywhere else.
"""

import threading


class UniqueConstraintError(Exception):
    """The 1210 shape: the attribute the adapter reads, not the class."""

    error_code = 1210


class FakeStoreDb:
    """The ``db`` handle shape the lane adapter consumes: ``db.aql.execute``
    plus ``db.has_collection``. Documents live in one dict keyed ``_key``."""

    def __init__(self, *, collection_exists=True, docs=None):
        self._exists = collection_exists
        self.docs = docs if docs is not None else {}
        self._lock = threading.Lock()
        # The adapter reaches the AQL surface through ``db.aql.execute``;
        # this fake carries execute() itself, so the attribute is the db.
        self.aql = self

    def has_collection(self, name):
        return self._exists

    def collection(self, name):
        return self

    def insert(self, doc):
        with self._lock:
            if doc["_key"] in self.docs:
                raise UniqueConstraintError("unique constraint violated")
            self.docs[doc["_key"]] = dict(doc)

    # The AQL double: the driver's parameter order, keyword-bound.
    def execute(self, query, count=None, batch_size=None, ttl=None, bind_vars=None):
        bind_vars = bind_vars or {}
        with self._lock:
            if "UPDATE" in query:
                doc = self.docs.get(bind_vars["key"])
                if doc is not None and (
                    doc["owner"] == bind_vars["owner"]
                    or doc["expires_at"] <= bind_vars["now"]
                ):
                    doc["owner"] = bind_vars["owner"]
                    doc["expires_at"] = bind_vars["expires"]
                    doc["claimed_at"] = bind_vars["now"]
                    return [doc["_key"]]
                return []
            if "REMOVE" in query:
                doc = self.docs.get(bind_vars["key"])
                if doc is not None and doc["owner"] == bind_vars["owner"]:
                    del self.docs[bind_vars["key"]]
                    return 1
                return 0
            raise AssertionError(f"unexpected AQL: {query[:120]}")
