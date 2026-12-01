---
title: "PII Review"
description: "How OKF repositories are screened for personal data — the detector set mapped against the GDPR Article 4 definitions, the gate layers, and what a steward's acceptance covers."
weight: 7
---

Every OKF repository passes a personal-data screen before it can publish. A
**PII sidecar** (Presidio + spaCy, air-gapped, no runtime egress) scans every
concept's frontmatter and body; flagged occurrences surface in the OKF Studio's
**PII panel**, categorized and located; and the publish gate refuses a version
whose concepts still carry unreviewed findings. This page documents what the
scanner looks for, how the GDPR definitions map onto it, and what a curator's
acceptance decision covers.

## What the scanner detects

The sidecar's default entity set, mapped to the GDPR **Article 4(1)**
definition — *"personal data" means any information relating to an identified
or identifiable natural person*:

| Detected entity | Article 4 category | Notes |
|---|---|---|
| `PERSON` | Name | spaCy NER, context-based |
| `LOCATION` | Location data | spaCy NER |
| `EMAIL_ADDRESS` | Online identifier | deterministic |
| `IP_ADDRESS` | Online identifier (Recital 30; CJEU *Breyer*) | deterministic |
| `URL` | Online identifier (Recital 30) | profile paths, user pages; added for [#2247](https://opensource.unicc.org/un/itu/genie-ai/-/issues/2247) |
| `PHONE_NUMBER` | Identification number | deterministic |
| `CREDIT_CARD`, `IBAN_CODE` | Identification number (financial) | deterministic |
| `DATE_TIME` | Identification data | birth dates and other dates; the scanner flags the date, the reviewer judges whether it identifies someone |
| `NRP` | Nationality / race / ethnicity | Art 9-adjacent — see [special categories](#special-categories-article-9) |
| `*_NATIONAL_ID` | National identification number | per-jurisdiction **config** (`OKF_PII_NATIONAL_ID_PATTERNS`); shipped patterns are conservative placeholders a deployment validates |

Two structural properties hold no matter how the list evolves:

- **Scores below the threshold never fire silently.** Every shipped
  recognizer's score is at or above the scan threshold — a recognizer that
  fell below it would false-negative the authoritative gate, and the test
  suite asserts this invariant.
- **The entity set is the sidecar's contract, not the caller's.** okf-server
  sends text, never an entity whitelist, so a deployment cannot accidentally
  narrow what is screened by configuring the wrong client flag.

## The gate layers

Detection is the first of three layers; the GDPR obligations are met by the
combination, not by the regex alone:

1. **Scanner** — every concept is scanned on save, on import, and again at
   publish; findings persist as spans (values are never stored at rest).
2. **Studio review** — the PII panel shows each finding with its context and
   an action per occurrence: redact, replace, remove, or accept.
3. **Publish gate** — a version with unreviewed `hit` concepts refuses to
   publish. A scanner *error* (sidecar unreachable) always blocks — a gate
   that silently passes on failure is a compliance hole.

## What an acceptance covers

Per-occurrence **Accept** suppresses exactly the value it names
(where, type, text) — that reviewed value stays accepted across later edits.

The **whole-concept "Accept all"** (also the repo bulk accept) is
**content-pinned**: it suppresses every finding of the content the steward
reviewed, and *only* that content. The moment a concept's content changes —
a later edit that adds new personal data, for instance — the acceptance voids
itself and the next scan re-flags the concept for review. An acceptance
recorded before this pinning existed suppresses nothing and must be re-made
once; this is deliberate (the same rule that made the legacy
repo-wide marker inert): a record that cannot prove what it reviewed must not
mask findings forever. See issue
[#2245](https://opensource.unicc.org/un/itu/genie-ai/-/issues/2245).

## Special categories (Article 9)

Health, biometric and genetic data, religion, political opinions, and sexual
orientation are **contextual** — no regex can adjudicate whether a phrase
carries them. They are the **steward review's** responsibility: the scanner
flags the detectable shapes (`PERSON`, `DATE_TIME`, `NRP`), and the
steward — who can read the sentence — decides. The publish gate's audit trail
records who accepted what, which is the accountability record Article 5(2)
asks for.

## Operating notes

- Re-scan a single concept from its PII panel; re-scan the whole repository
  from the panel header (or the wizard's Validate step).
- Every scan error carries `pii_scan_error` on the concept — the admin
  ingestion log and the panel both surface why a scan failed.
- `PII_WEB_CONCURRENCY` sizes the sidecar's scan lanes; see
  [Ingestion](/docs/knowledge-base/ingestion/) for the pairing rule.
