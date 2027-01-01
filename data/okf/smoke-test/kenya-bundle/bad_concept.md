---
title: "Deliberately Non-Conforming Concept"
description: "Fixture that must produce exactly two conformance issues: the missing-type error and the actor-scheme advisory."
status: stable
tags: [fixture, conformance]
labels: [t:smoke]
generated:
  by: "unknown-compiler"
---

# Deliberately Non-Conforming Concept

This fixture exists so the smoke test can prove the conformance pipeline
end-to-end on live data: the writer must persist its issues and the metrics
aggregate must report a non-zero conformance issue count. It intentionally
violates two OKF rules:

1. No `type` in frontmatter (the missing-type error — under the W3 skip
   routing this file is a SKIP, not a reject).
2. The `by` actor field carries neither an actor scheme (`:`, e.g.
   `human:curator`) nor the id/version form (`/`, e.g.
   `build_agent/version-9`) — the actor-scheme advisory, a warning and
   not a blocker.

Everything else about the document is well-formed.
