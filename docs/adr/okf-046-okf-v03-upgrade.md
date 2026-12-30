# ADR okf-046: OKF v0.2 → v0.3 upgrade — consumer-correctness first, 100% backward compatibility, folder model deferred

**Status**: Accepted (operator decisions 2026-12-28 — the four gates below, decided by David)
**Date**: 2026-12-28
**Decision owners**: David Forden (operator/architect) · Reviewer: Jerome Revillard (architect)
**Extends**: ADR okf-017 (Attested Computation pass-through deferral)
**Companion work plan**: `_bmad-output/planning-artifacts/workplans/okf-v03-upgrade-workplan-2026-12-16.md` (gap analysis G1–G12, waves W1–W6 with file:line anchors)

## Context

OKF published SPEC.md v0.3 (Nov 2026; canonical source
`github.com/open-knowledge-format/open-knowledge-format`, commit 9506f310). It carries two
**breaking changes** and a set of new required/optional mechanisms:

- **B1 — path resolution (§6)**: bare path fields resolve from the containing file's
  directory, `/` resolves from the bundle root; a root-retry fallback applies when the
  declared version is ≤ 0.2 or absent (§12.1).
- **B2 — trust currency (§5.3)**: `deriveTrustTier` must count only verification events
  that are *current* — both `by` and `at` present and `at >= generated.at`.
- New required mechanisms: `log.md` reserved at every level; concept = non-reserved `.md`
  with non-empty `type` (others **skipped, not rejected**); dual timestamp forms
  (date-time-with-offset OR date-only); consumers MUST accept any actor scheme (`team:`
  actor scheme defined; the spec's own `reference_agent/…` example is legal); consumer
  tolerance (unknown keys preserved, single-item ≡ list, scalar `tags` = one tag).
- New optional: `superseded_by`, bundle-root `index.md` metadata (`okf_version` quoted),
  `x-` extension keys. YAML frontmatter is YAML 1.2 core schema.

The current okf-server implementation predates v0.3: the work plan's audit (G1–G12, each
with file:line anchors) shows the two breaking changes unimplemented, a HARD actor-prefix
gate that rejects legal v0.3 content, `MISSING_TYPE` as a hard rejection where the spec
says skip, `log.md` unreserved, a date-only-only `stale_after` validator with lexical
staleness comparison, and js-yaml 3 (YAML 1.1) frontmatter.

**The governing constraint for this whole initiative is David's standing rule: no
existing OKF v0.1/v0.2 capability may be compromised or broken — 100% backward
compatibility.** Stored content keeps importing, exporting, serving and curating exactly
as today; only *new* spec-conformant input gains acceptance, and only derived, advisory
values may change — and only when their content is next written.

## Decisions

### D1 — Folder-preserving import/export is DEFERRED (work plan W4.2)

The platform ships **W4.1 only**: a path-resolution helper
(`resolvePathField(value, {containingDir, declaredVersion})`) implementing §6/§6.2 with
the §12.1 root-retry for declared ≤ 0.2 / absent. External folder-structured bundles
resolve links correctly but still import flattened, exactly as today. Consequences:

- No change to `concept_id` identity (basename-based), the `(repo_id, concept_id)`
  unique index, or the serving-graph edge keys (`safeKey('c', concept_id)` — the
  dataprep contract). The same-basename collision at intake remains acceptable.
- The basename fallback for already-stored content stays as the LAST resolution step,
  so every existing repository keeps resolving unchanged.
- The deferred full §6 directory model is its own future initiative with a per-venue
  data audit (Bali et al.); el-salvador remains off-limits without explicit order.

### D2 — Typeless `.md` files are skipped, not rejected (work plan W3.2)

`MISSING_TYPE` stays in `HARD_ERROR_CODES` for genuinely malformed frontmatter, but a
typeless non-reserved `.md` gets a new `index_status: 'skipped'` plus a warning issue:
curator-visible in conformance debt and the wizard, excluded from publish-mint blocking.
Data outcome is identical to today (a typeless file never became a concept either way) —
only the error surface softens, so v0.3 bundles carrying README/CONTRIBUTING import
cleanly. Downstream sweeps: `validation-service` BLOCKER_CODES, conformance-debt metrics,
`version-service` mint gate, `applyUpdate` rejected-protections, dashboard counts.

### D3 — `okf_version`: new repos "0.3"; existing repos stay "0.2" behind a per-repo declare action (work plan W5.1)

- New repos stamp `okf_version: "0.3"` (quoted string) in the bundle-root index.
- Existing repos keep `"0.2"`; §12.1 fallbacks keep them fully readable. No value on any
  existing repo changes without an operator action.
- A per-repo **"declare v0.3"** operator action at publish flips the declaration;
  re-export then stamps the index. Registry-level default `'0.2'` is retired in favor of
  per-repo declared values (absent = treat as ≤ 0.2 per §12.1).
- Platform-generated index builders MERGE into existing index frontmatter rather than
  overwrite (§8.1 MUST — authorial values preserved verbatim).

### D4 — Trust currency applies at derive time only (work plan W2.1 + W6.3 declined for now)

The currency filter (`by`+`at` parseable, `at >= generated.at`, instants not strings)
applies whenever a tier is derived — import or patch. Stored `trust_tier` values are
frozen until their concept is next written; **no recalc job ships in this initiative**.
Tiers are advisory signals (never access control), so a stale stored tier is inert.
Fold in the pre-existing `patchConceptMeta` staleness bug
(`concept-meta-service.js:1261-1287` recomputes trust from a blob omitting `verified`).
Operator GO may commission the W6.3 one-off recalc later, per venue.

### D5 — Actor gate softens to spec tolerance, malformed stays hard (work plan W2.2)

The `BAD_ACTOR_PREFIX` HARD gate currently rejects any actor outside
`['agent/','agent:','human:','process:']` — including the spec's own
`reference_agent/gemini-2.5-pro` — at ingest AND publish mint. Replaced by: hard error
ONLY for non-string/empty actors (integrity); any `scheme:id` (`:` present) or
`id+version` (`/` present) form accepted; `team:` recognized as non-human; the residual
vocabulary concern becomes a warning (`MALFORMED_ACTOR`, renamed code, wizard blocker
list updated). Actor strings remain verbatim data end-to-end (no shell/HTML sink today —
verified against `docs/security/producer-threat-model.md` in-wave; the threat model's
assumption was prefix strictness as authoring guardrail, which the warning preserves).

### D6 — The backward-compatibility invariant (load-bearing)

Every wave ships with a legacy-fixture regression proving v0.1/v0.2 behavior: same
concepts imported, same exports, same link resolution (basename fallback last), same
serving graph, same curator surfaces. §12.1 fallbacks are gated on the declared version
(≤ 0.2 or absent) so a declared 0.3 bundle gets strict §6 semantics without disturbing
legacy rows. Any wave whose verify cannot show a clean legacy pass does not merge.

### D7 — Hexagonal alignment (the how)

This initiative lands THROUGH the okf-hexagonal program's discipline, not beside it:

- Parsing/timestamp/path/trust logic lives as **domain functions** (`src/domain/…`)
  with adapters at the edges — no new cross-layer violations; the work plan's touched
  files (`parser-service.js`, `conformance-service.js`, `concept-meta-service.js`,
  `ingest-service.js`) are import-domain surfaces, and each wave's slice follows the
  PORT_MEMBERS single-home rule and the seven review rules from !1600
  (code-words-vs-codes, absence both ways, shared absence helpers, no no-op defaults,
  domain purity, direct adapter suites, PORT_MEMBERS single-home).
- Where a wave touches a file mid-migration, the change lands in whatever layer owns
  the logic at that time and moves with the hex slices — never re-cementing logic into
  the legacy service layer.
- Architecture gate (`__tests__/architecture.test.js`) runs explicitly on every slice.

## Risks and recorded caveats

1. **js-yaml 3→4 (YAML 1.1 → 1.2 core) is the riskiest single change** (W5.2): unquoted
   `yes/no/on/off` flip bool→string; implicit dates vanish; string `"yes"` that parsed
   as `true` stays a string and truthiness branches change. Mitigation: a read-only
   corpus audit script before merge, fixture round-trips (`parse(stringify(x)) ≡ x`),
   dump quoting for number/boolean-looking scalars, deploy-local-build + real
   import/export before merge (standing rule).
2. **Staleness metrics (W2.3) must land before any venue receives v0.3-form documents**:
   `conformance-service.js:213,270` compare strings lexically — date-time values would
   silently miscount debt.
3. **`verified` has no production writer** (input-only today). ADR records: do not start
   emitting `generated` without building a re-verification flow, or the platform would
   systematically downgrade its own content's tiers under the new currency rule.
4. **Wikilinks stay** (deliberate superset, `parser-service.js:117-125`); exported
   bundles carry them as body text strict consumers ignore. Documented, not changed.
5. **Normative source is GitHub SPEC.md only**; openknowledgeformat.com tooling is
   non-normative and may lag (it documents v0.2 scope).
6. **Spec-version pin**: the implementation targets SPEC.md at the v0.3 line
   (9506f310, plus post-v0.3 errata through f097ae8e 2026-11-18), fetched and re-read at
   the start of each wave that touches a spec clause.

## Wave plan (sequenced; every wave = code+tests, coverage non-decreasing, deploy-local-build before merge)

**MR mechanics (operator ruling, 2026-12-28):** this MR (!1793, branch
`docs/okf-046-v03-upgrade`) is the initiative's **integration MR** — it carries this ADR and
the work plan AND accumulates all development. Every slice gets its own branch **cut from
this branch** with its own MR **targeting this branch**; slice MRs merge into here
(squash per convention), and this MR merges to `main` only when its slices are done — the
docs never merge alone (no doc-only MRs, standing rule).

| Wave | Scope | Size | Status |
|---|---|---|---|
| W1 | This ADR; spec pin; decisions recorded (D1–D7) | S | **landed** |
| W2 | Consumer correctness: trust currency (D4), actor tolerance (D5), dual timestamps, scalar-tags assert | M | **landed** |
| W3 | `log.md` reservation; typeless `.md` skip+warn (D2) | M | **landed** |
| W4 | §6 path resolution + §12.1 fallback (D1, resolution only) | M | **landed** |
| W5 | Bundle-root index metadata + declare action (D3); YAML 1.2 migration; `superseded_by`; attested-computation MAY warning | M+L | **landed** |
| W6 | Site docs, CHANGELOG, env-hygiene (chart:parity if any knob), optional recalc (declined for now, D4) | S | **landed** |

Dependency spine: W2.3's timestamp helper precedes W2.1's instant comparison; W4.1's
resolver feeds W5.3 `superseded_by`; W5.2 YAML migration lands before or with W5.1's
index emission; W2/W3 proceed in parallel with W4.
