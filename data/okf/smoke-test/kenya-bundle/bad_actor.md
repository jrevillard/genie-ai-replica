---
title: "Deliberately Bad Actor Concept"
description: "W3 fixture: typed concept with an empty actor — the actor-integrity error is what still rejects at ingest under the skip routing."
status: stable
type: service
tags: [fixture, conformance]
labels: [t:smoke]
generated:
  by: ""
---

# Deliberately Bad Actor Concept

This fixture is well-typed — its only defect is the empty `by` actor
field, which is an integrity violation (a non-string or empty actor), and
that integrity error is what still rejects at ingest: a typeless file
skips, but an actor-integrity error does not.
