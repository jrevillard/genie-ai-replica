---
title: "National-ID Activation"
description: "Per-deployment activation of the jurisdiction national-ID recognizers — what ships, how to validate a format, how to override, and the built-in recognizer catalog."
weight: 8
---

The PII sidecar ships **context-gated placeholders** for three jurisdictions
(Lesotho, Bangladesh, Gambia) and a built-in catalog of presidio's
jurisdiction recognizers a deployment can activate by name. This page is the
checklist for turning "placeholder" into "activated" for a specific
deployment, and for what stays a human duty either way.

## What ships, and why it fires the way it does

A shipped placeholder is a deliberately broad regex (for example, Lesotho's
`\b\d{8}\b`) at a score **below** the scan threshold with a list of
identity context words. Presidio's context enhancer lifts a match by a fixed
bonus only when a context word ("identity", "passport", "national", "nid",
"voter") appears among the words before it. The consequence:

- A bare 8-digit number — a crawl job id, a survey reference, a statistic —
  **never fires**. Before the context gate, placeholders fired on every bare
  number of the right length, which is exactly the false-positive flood that
  teaches a curator to stop reading findings.
- A number under identity context ("Identity number: 12345678") **fires** at
  the enhanced score, so placeholder recall is kept where it matters.
- A placeholder is a **coverage signal, not a validated detector**. It exists
  so a deployment that never configures anything still gets flagged numbers
  in front of a human reviewer — not so it can be trusted as the final
  authority on the country's ID format.

The same rule ships for **pseudonymous handles** (`ONLINE_HANDLE`):
`@handle` and the `user:`/`username:`/`login:` colon forms fire only
under identity context. A bare @mention in prose stays silent — credits and
citations are not findings. The **residual** — a pseudonymous handle with no
identity context around it — is not machine-detected by design and remains a
**steward-review duty** (see
[PII Review](/docs/knowledge-base/pii-review/)).

## The activation checklist (per deployment)

1. **Confirm the official format** from the issuing authority — length,
   check-digit rule, letter segments. Do not derive it from corpus examples
   alone; crawls carry other countries' documents and historical formats.
2. **Write the pattern** with the validation the format gives you (a
   check-digit recognizer beats a bare digit-count regex every time it
   exists). If presidio ships a recognizer for the jurisdiction (see the
   catalog below), prefer it over a hand-rolled regex.
3. **Validate against a sample corpus** before enabling: run the corpus
   harness with the candidate override and read the precision table.
   ```bash
   cd components/pii-service
   OKF_PII_NATIONAL_ID_PATTERNS='<candidate>' python corpus/run_corpus.py
   ```
   The harness measures precision AND recall (value-keyed, negatives
   first-class); a change that quiets the noise by hiding real IDs is a
   trade, and the report makes it visible.
4. **Activate** via the environment variable (JSON, defensive parse — a
   malformed value degrades to the built-in registry with a CRITICAL alarm,
   never a crash):
   ```bash
   # .env (compose) or group_vars (Ansible, json-quoted)
   OKF_PII_NATIONAL_ID_PATTERNS='{"SN_NATIONAL_ID": [{"name": "sn-nid", "regex": "\\b\\d{13}\\b", "score": 0.5}]}'
   ```
   An activated entry sits **at or above the default threshold** (0.35) with
   **no context needed** — it fires bare, which is what a validated format
   earns. The score is still capped under 1.0 by convention.
5. **Verify live**: scan a fixture concept carrying a real-format number and
   one carrying look-alike numbers; confirm the first flags and the second
   stays clean. Every import logs what the scan saw.
6. **Re-validate at each country change.** A deployment that adds a country
   to its corpus without adding its pattern has a coverage hole the scanner
   cannot warn about — the tracker issue is the reminder.

## The threshold invariant and the alarm

A recognizer whose **effective** score cannot cross the scan threshold can
never fire — a silent false-negative on the authoritative gate. The rules:

- A pattern **without** context words must sit **at or above** the threshold
  (0.35) to fire at all.
- A pattern **with** context words fires when its base score plus the context
  bonus (0.35) crosses the threshold — that is the shipped placeholder tier
  (base 0.3 + bonus 0.35 = 0.65).
- At analyzer construction the sidecar alarms (CRITICAL in the container log)
  on any registry entry — shipped or operator-provided — whose effective
  score sits below the threshold. The alarm names the entity, the entry and
  the arithmetic; the fix is raising the score (activation) or adding context
  words (placeholder tier).

## Activating presidio's built-in jurisdiction recognizers

Presidio ships deterministic recognizers for several jurisdictions —
`US_SSN`, `IT_VAT_CODE`, `IT_FiscalCode`-family entities, `ES_NIF`,
`SG_NRIC_FIN`, `IN_PAN`, `PL_PESEL` and others (the loaded catalog
depends on the pinned presidio release). Activate by name:

```bash
OKF_PII_EXTRA_ENTITIES="US_SSN,ES_NIF"
```

- Names are comma-separated, case-insensitive on input, normalized to upper.
- A **malformed** name is dropped with a CRITICAL alarm at startup.
- A **well-formed but unknown** name alarms at model load (the scanner will
  never emit it) — check the spelling against what the pinned presidio
  release supports.
- Activated entities join the scan's default entity set for every caller;
  okf-server sends no entity whitelist of its own, so the sidecar's list is
  the contract.

Prefer a built-in recognizer over a hand-rolled regex whenever one exists for
your jurisdiction: it carries the format's validation logic (check digits,
letter segments), not just its length.

## What stays a human duty

No regex adjudicates context: whether a number is one household's case
sequence, whether a handle picks out a person, whether a birth date sits
next to a name. The scanner flags the detectable shapes; the steward decides.
That split is the coverage policy — every Article 4(1) identifier class is
either a detector or an explicit review duty, never silently assumed.
