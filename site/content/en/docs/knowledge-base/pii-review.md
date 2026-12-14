---
title: "PII Review"
description: "How OKF repositories are screened for personal data — the detector set mapped against the GDPR Article 4 definitions, the gate layers, and what a steward's acceptance covers."
weight: 7
---

Every OKF repository passes a personal-data screen before it can publish.

The screen exists because of one sentence. GDPR **Article 4(1)**, verbatim:

> 'personal data' means any information relating to an identified or
> identifiable natural person ('data subject'); an identifiable natural person
> is one who can be identified, directly or indirectly, in particular by
> reference to an identifier such as a name, an identification number,
> location data, an online identifier or to one or more factors specific to
> the physical, physiological, genetic, mental, economic, cultural or social
> identity of that natural person;

"Relates to" is broader than "names": a profile URL that only makes sense
together with a site's user directory, a crawl-job number that follows one
household's applications, a handle — all personal data if a person can be
picked out of them. The definition drives both the detector set below and the
steward review that covers what no regex can. A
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
| `URL` | Online identifier (Recital 30) | profile paths, user pages; added for [#2247](https://gitlab.com/international-telecommunications-union/genie-ai/-/issues/2247) |
| `PHONE_NUMBER` | Identification number | deterministic |
| `CREDIT_CARD`, `IBAN_CODE` | Identification number (financial) | deterministic |
| `DATE_TIME` | Identification data | birth dates and other dates; the scanner flags the date, the reviewer judges whether it identifies someone |
| `NRP` | Nationality / race / ethnicity | Art 9-adjacent — see [special categories](#special-categories-article-9) |
| `*_NATIONAL_ID` | National identification number | per-jurisdiction **config** (`OKF_PII_NATIONAL_ID_PATTERNS`); shipped patterns are **context-gated placeholders** a deployment validates and activates |
| `ONLINE_HANDLE` | Online identifier | pseudonymous handles — `@name` and `user:`/`username:`/`login:` forms; context-gated placeholder tier (a bare @mention in prose stays silent) [#2253](https://gitlab.com/international-telecommunications-union/genie-ai/-/issues/2253) |

Two structural properties hold no matter how the list evolves:

- **No recognizer can fall below the threshold silently.** A recognizer
  whose *effective* score cannot cross the scan threshold would never fire —
  a false-negative on the authoritative gate. The shipped placeholders are
  deliberately below it but **context-gated** (#2252): their base score plus
  presidio's context bonus crosses the threshold only under identity context,
  which keeps bare numbers (crawl job ids, statistics) out of the findings.
  The invariant is asserted by the test suite, and the sidecar alarms at
  startup on any entry that cannot cross.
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
[#2245](https://gitlab.com/international-telecommunications-union/genie-ai/-/issues/2245).

## What no regex can adjudicate

Article 4(1) also names personal data by the **factors specific to a person's
physical, physiological, genetic, mental, economic, cultural or social
identity** — a height, a diagnosis, a salary band, a congregation, an
application history. These are properties of CONTEXT, not of character
patterns: no detector set can flag them without reading the sentence. They are
deliberately the **steward review's** responsibility — the scanner flags the
detectable shapes around them (names, dates, the document's structure), and
the steward, who can read, decides. Recording that split is the coverage
policy: every Article 4(1) identifier class is either a detector in the table
above or an explicit duty of the review layer, never silently assumed.

## Pseudonymisation is not anonymisation

The panel's redaction replaces a finding with a typed placeholder
(`[PII:EMAIL_ADDRESS]`), which is **pseudonymisation** in the Article 4(5)
sense — the data can no longer be attributed to a person *without additional
information*. It is NOT anonymisation (Recital 26): the redacted concept still
relates to its subject, and the additional information — the resolution
ledger's before-values — is kept deliberately, as the accountability record,
under repository access control. Treat redacted repositories as personal data
that is protected, not as data that stopped being personal.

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
- **Jurisdiction identification numbers are config, not code**: the shipped
  `*_NATIONAL_ID` patterns cover three placeholder jurisdictions (LS, BD, GM)
  as context-gated placeholders. A deployment serving a country's corpus
  SHOULD **activate** the jurisdiction — validated format, score at or above
  the threshold, no context needed. The full procedure: the
  [activation checklist](/docs/knowledge-base/pii-national-id-activation/).
  An unconfigured jurisdiction is a coverage hole the scanner cannot warn
  about.
- **Pseudonymous handles** (screen names, @handles, user IDs in free text)
  are personal data under Article 4(1) when they pick out a person. The
  `ONLINE_HANDLE` recognizer ships as a **context-gated placeholder**
  (#2253): it fires under identity context ("username:", "member"), and a
  bare @mention in prose deliberately stays silent — flagging every mention
  was the false-positive flood that desensitises this review. The **residual**
  — a handle with no identity context around it — is a **steward-review
  duty**, the same split as everything else in this section.
- `PII_WEB_CONCURRENCY` sizes the sidecar's scan lanes; see
  [Ingestion](/docs/knowledge-base/ingestion/) for the pairing rule.
