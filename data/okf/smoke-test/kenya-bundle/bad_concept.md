---
title: "Deliberately Non-Conforming Concept"
description: "Fixture that MUST produce exactly two conformance issues: MISSING_TYPE (no type) and MALFORMED_ACTOR (generated.by carries no actor scheme or id/version form)."
status: stable
tags: [fixture, conformance]
labels: [t:smoke]
generated:
  by: "unknown-compiler"
---

# Deliberately Non-Conforming Concept

This fixture exists so the smoke test can prove the conformance pipeline
end-to-end on live data: the writer must persist its issues and the metrics
aggregate must report a non-zero conformance_issue_count. It intentionally
violates two OKF rules:

1. No `type` in frontmatter (MISSING_TYPE).
2. `generated.by` carries neither an actor scheme (`:`, e.g.
   `human:alice`) nor the id/version form (`/`, e.g.
   `reference_agent/gemini-2.5-pro`) — the W2.2 vocabulary residual,
   MALFORMED_ACTOR (an advisory warning, not a blocker).

Everything else about the document is well-formed.
