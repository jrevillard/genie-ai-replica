/**
 * src/domain/conformance/service.js — OKF conformance validation + quality
 * metrics (MR 4conf of the hexagonal carry-over, #2711).
 *
 * Carried VERBATIM from services/conformance-service.js: validateConcept is
 * PURE (no DB); persistConformanceIssues delegates to the canonical
 * okf_concepts_meta UPSERT writer (the concept-meta thunk, Story 2.9.2 G9);
 * the two metric aggregations ride the 2-op store port. Hard errors
 * (MISSING_TYPE, and MALFORMED_ACTOR's integrity case — see the W2.2 block
 * below) BLOCK ingestion; the rest are advisory WARNINGS (recorded + gated
 * at publish).
 *
 * Injected: the shared status vocabulary (the legacy services/okf-vocabulary
 * require is C1-banned in the domain), the UTC-today clock (luxon stays in
 * the composition root), the concept-meta thunk, the metrics recorder, the
 * span wrapper and the logger.
 */
'use strict';

const { assertPort } = require('../port-check');
const { PORT_MEMBERS } = require('../../ports/conformance-store');
const { parseTimestamp } = require('../timestamps');

// Story 4.8-amend (2026-08-19): structural HARD errors block ingestion (a concept
// carrying one is rejected at ingest — never chunked). The rest are advisory
// WARNINGS (recorded + gated at publish). `type` is required (MISSING_TYPE).
// W2.2 (ADR okf-046 D5, #3288, SPEC v0.3 §7): the BAD_ACTOR_PREFIX prefix
// gate is RETIRED — it rejected the spec's own `reference_agent/<model>`
// form. The actor rule now accepts any `scheme:id` (":" present) or
// `id/version` ("/" present) actor; `team:` rides scheme:id (non-human).
// MALFORMED_ACTOR is the renamed code and carries a PER-INSTANCE severity:
// severity 'error' (the HARD set below) for the integrity violations — a
// non-string or empty actor; severity 'warning' for the vocabulary residual
// (a non-empty string that is neither scheme nor id/version form). The
// publish mint gate keys on severity, not the code, so the residual never
// blocks mint; legacy persisted rows keep their stored BAD_ACTOR_PREFIX
// verdicts (the validation mapper's legacy backstop keeps them blockers).
const HARD_ERROR_CODES = new Set(['MISSING_TYPE', 'MALFORMED_ACTOR']);

// The user-facing advice tail shared by every *_NO_OFFSET warning (one
// wording, two call sites).
const NO_OFFSET_ADVICE =
  'is a date-time without an offset — invalid per OKF v0.3 §5 (it is treated as never fresh); add Z or ±hh:mm';

function createConformanceService(deps) {
  const { store, conceptMeta, statusValues, utcToday, utcNow, recordOp, withSpan, logger } = deps;
  assertPort(store, 'conformance-store', PORT_MEMBERS);

  function validateConcept(parsed) {
    const p = parsed || {}; // guard against null/undefined input
    const fm = p.frontmatter || {};
    const issues = [];
    // severity is derived from the code via HARD_ERROR_CODES (single source of
    // truth) — with one per-instance exception (MALFORMED_ACTOR, below).
    const push = (code, message, fieldPath, severityOverride) => {
      issues.push({
        code,
        severity: severityOverride || (HARD_ERROR_CODES.has(code) ? 'error' : 'warning'),
        message,
        field_path: fieldPath
      });
    };

    // B2: MISSING_TYPE (hard)
    if (!fm.type || !String(fm.type).trim()) {
      push('MISSING_TYPE', 'Concept is missing a non-empty "type" field', 'frontmatter.type');
    }

    // V2: INVALID_STATUS_ENUM (warning)
    if (p.status !== undefined && !statusValues.includes(p.status)) {
      push(
        'INVALID_STATUS_ENUM',
        `Status "${p.status}" is not one of: ${statusValues.join(', ')}`,
        'frontmatter.status'
      );
    }

    // V1: MALFORMED_ACTOR (ADR okf-046 D5, #3288, SPEC v0.3 §7) — the actor
    // rule over generated.by + each verified[].by. Integrity (non-string or
    // empty) is HARD; a non-empty string that carries neither an actor
    // scheme (":") nor the id/version form ("/") is the vocabulary residual
    // and only WARNS. Any other form is accepted verbatim — the spec's own
    // `reference_agent/<model>` example included. The legacy prefix
    // whitelist (agent/, agent:, human:, process:) passes through the same
    // two forms.
    const checkActor = (by, fieldPath) => {
      if (by === undefined || by === null) return; // absent = nothing to check
      if (typeof by !== 'string' || !by.trim()) {
        push(
          'MALFORMED_ACTOR',
          `Actor must be a non-empty string (got ${typeof by === 'string' ? 'an empty string' : typeof by})`,
          fieldPath
        ); // no override → HARD via HARD_ERROR_CODES
        return;
      }
      if (!by.includes(':') && !by.includes('/')) {
        push(
          'MALFORMED_ACTOR',
          `Actor "${by}" carries no scheme (":", e.g. "human:alice", "team:data") and no id/version ("/", e.g. "reference_agent/gemini-2.5-pro") — advisory only, but name the actor scheme per OKF v0.3 §7`,
          fieldPath,
          'warning'
        );
      }
    };
    // the callee's absent-guard is the ONE absence policy — the call sites
    // only guard the property access (the EMPTY actor must reach checkActor).
    if (p.generated) checkActor(p.generated.by, 'frontmatter.generated.by');
    if (Array.isArray(p.verified)) {
      p.verified.forEach((v, i) => {
        if (v) checkActor(v.by, `frontmatter.verified[${i}].by`);
      });
    }

    // V3 (ADR okf-046 W2.3, #3276): timestamp shape warnings — the ONE
    // parseTimestamp contract (SPEC v0.3 §5). A date-time WITHOUT an offset
    // is the invalid form (never fresh downstream) → *_NO_OFFSET warnings;
    // a STRING that parses to nothing warns UNPARSEABLE_*. stale_after and
    // the at-fields DELIBERATELY diverge on the edge cases — keep both
    // policies visible here: stale_after preserves its HISTORICAL reach
    // (non-string epoch numbers and '' warn UNPARSEABLE_STALE_AFTER — the
    // old always-stringify check warned on them); the at-fields stay
    // SILENT on both (legacy tolerance — generated/verified were never
    // validated before v0.3, so warning now would flood existing venues).
    // Either way the value is never fresh downstream.
    if (p.stale_after !== undefined && p.stale_after !== null) {
      const sp = parseTimestamp(p.stale_after);
      if (!sp.ok) {
        if (sp.reason === 'no-offset') {
          push(
            'STALE_AFTER_NO_OFFSET',
            `stale_after "${p.stale_after}" ${NO_OFFSET_ADVICE}`,
            'frontmatter.stale_after'
          );
        } else {
          push(
            'UNPARSEABLE_STALE_AFTER',
            `stale_after "${p.stale_after}" is not a valid YYYY-MM-DD date or offset-qualified date-time`,
            'frontmatter.stale_after'
          );
        }
      }
    }
    const checkAt = (at, codeNoOffset, codeUnparseable, fieldPath) => {
      if (at === undefined || at === null || at === '') return;
      if (typeof at !== 'string') return; // legacy non-string values: silent, never fresh downstream
      const ap = parseTimestamp(at);
      if (ap.ok) return;
      if (ap.reason === 'no-offset') {
        push(codeNoOffset, `${fieldPath.replace('frontmatter.', '')} "${at}" ${NO_OFFSET_ADVICE}`, fieldPath);
      } else {
        push(
          codeUnparseable,
          `${fieldPath.replace('frontmatter.', '')} "${at}" is not a parseable OKF timestamp`,
          fieldPath
        );
      }
    };
    if (p.generated && p.generated.at !== undefined) {
      checkAt(p.generated.at, 'GENERATED_AT_NO_OFFSET', 'UNPARSEABLE_GENERATED_AT', 'frontmatter.generated.at');
    }
    if (Array.isArray(p.verified)) {
      p.verified.forEach((v, i) => {
        if (v && v.at !== undefined)
          checkAt(v.at, 'VERIFIED_AT_NO_OFFSET', 'UNPARSEABLE_VERIFIED_AT', `frontmatter.verified[${i}].at`);
      });
    }

    // W5.3 (SPEC §5.4, ADR okf-046): superseded_by — ONE path (§6.2) to the
    // replacing concept, meaningful only with `status: deprecated`. The
    // RESOLUTION ran at ingest (the intake dir + the bundle inventory live
    // there); this pass reads its VERDICT off the parsed doc and owns the
    // vocabulary: SUPERSEDED_UNRESOLVED (external, or names no stored
    // concept) and SUPERSEDED_WITHOUT_DEPRECATED (set while status says
    // otherwise). Both warnings — §5.4 is additive, never a bundle error.
    if (
      p.frontmatter &&
      p.frontmatter.superseded_by !== undefined &&
      p.frontmatter.superseded_by !== null &&
      p.frontmatter.superseded_by !== ''
    ) {
      if (p.superseded_by_external) {
        push(
          'SUPERSEDED_UNRESOLVED',
          `superseded_by "${p.frontmatter.superseded_by}" points outside the bundle — it never names a concept here`,
          'frontmatter.superseded_by'
        );
      } else if (!p.superseded_by) {
        push(
          'SUPERSEDED_UNRESOLVED',
          `superseded_by "${p.frontmatter.superseded_by}" names no concept in this bundle`,
          'frontmatter.superseded_by'
        );
      }
      if (p.frontmatter.status !== 'deprecated') {
        push(
          'SUPERSEDED_WITHOUT_DEPRECATED',
          `superseded_by is meaningful only with "status: deprecated" (this concept is "${p.frontmatter.status || 'unstatused'}")`,
          'frontmatter.superseded_by'
        );
      }
    }

    // W5.4 (SPEC §10, ADR okf-046 + okf-017): Attested Computation stays
    // opaque pass-through — runtime/parameters/executor/attester are never
    // interpreted, the okf-017 deferral stands — but the conformance pass MAY
    // warn when the type's own required fields are absent: §10 makes
    // `runtime` REQUIRED for `type: Attested Computation`, and a run whose
    // `executor` names no `attester` cannot be shown as attested. Both are
    // advisories; the fields keep flowing verbatim either way, and every
    // other type is unscoped.
    const attested = fm.type === 'Attested Computation';
    if (attested) {
      // "Present" means a non-blank value — a blank string is no runtime, and
      // a blank executor demands no attester. Non-string non-null values count
      // present without interpretation (the pass-through stance).
      const present = (v) => (typeof v === 'string' ? v.trim() !== '' : v !== undefined && v !== null);
      if (!present(fm.runtime)) {
        push(
          'ATTESTED_MISSING_RUNTIME',
          '"Attested Computation" requires a "runtime" field (OKF v0.3 §10) — the computation cannot run attested without one',
          'frontmatter.runtime'
        );
      }
      if (present(fm.executor) && !present(fm.attester)) {
        push(
          'ATTESTED_MISSING_ATTESTER',
          'executor is set but no "attester" names it — a computation cannot be shown attested without one (OKF v0.3 §10)',
          'frontmatter.attester'
        );
      }
    }

    // V4: SOURCE_MISSING_RESOURCE (warning)
    if (Array.isArray(p.sources)) {
      p.sources.forEach((s, i) => {
        if (!s || !s.resource || !String(s.resource).trim()) {
          push(
            'SOURCE_MISSING_RESOURCE',
            `Source entry ${i} is missing a non-empty "resource" field`,
            `frontmatter.sources[${i}].resource`
          );
        }
      });
    }

    const hardErrors = issues.filter((i) => i.severity === 'error');
    return { issues, hardErrors, valid: issues.length === 0 };
  }
  async function persistConformanceIssues(repo_id, concept_id, issues) {
    return withSpan('okf.conformance.persist', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      span.setAttribute('okf.concept_id', concept_id);
      // Defensive default: an undefined issues array would be JSON-dropped by
      // real arangojs (silent no-op — the exact G9 failure class) and then crash
      // the log line below AFTER the write. (2026-08-15 review fix.)
      const safeIssues = Array.isArray(issues) ? issues : [];
      await conceptMeta().upsertConceptMeta(
        repo_id,
        { concept_id, repo_id }, // minimal — the writer creates the doc if absent and patches ONLY these fields
        { patch: { conformance_issues: safeIssues } }
      );
      logger.info('Conformance issues persisted', { repo_id, concept_id, issue_count: safeIssues.length });
      recordOp('persist', 'success');
    });
  }
  async function getRepoMetrics(repo_id) {
    return withSpan('okf.conformance.metrics', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      span.setAttribute('okf.operation', 'metrics');
      const today = utcToday();
      const now = utcNow(); // ms — the instant twin of today (W2.3: instant compare for date-time stale_after)
      // #1647 ride-along: the FILTER d.repo_id read below is index-served on
      // large repos (the W9 lazy index, reused; cached per process, non-fatal).
      // Without it this endpoint measured 0.43-4.3 s on Bali (1112 concepts).
      await conceptMeta().ensureTreeIndex(null, 'okf_concepts_meta', ['repo_id']);

      // pii_hit_count counts concepts that are SCANNED, CARRY findings, and have
      // NO resolution recorded — i.e. work a curator still has to action. It was
      // previously a hardcoded literal 0, so the metric read a healthy zero on
      // repos where every concept had findings (measured on Bali: 1113/1113
      // concepts carrying hits while the metric reported 0). `pii_state` alone
      // cannot express this: it reads 'clean' both before and after a bulk
      // accept, because accepting RESOLVES the findings rather than removing
      // them, so the discriminator has to be the presence of pii_resolutions.
      // The findings discriminator reads the OCCURRENCES array, not the
      // pii_findings OBJECT (#948 review, found live): pii-service persists
      // `pii_findings = {content_sig, occurrences, ...}` for EVERY scan — clean
      // scans included — and ArangoDB's LENGTH of an OBJECT counts its keys,
      // so LENGTH(pii_findings) was 2+ for every scanned-clean concept and the
      // metric counted scanned-clean rows as debt.
      //
      // broken_link_count was removed rather than implemented. The product has no
      // broken-link concept anywhere: validation-service's issue types are
      // conformance / orphan / near_duplicate / citation, and no route, component
      // or service read this field. A fabricated zero is worse than an absent
      // field, so the field is gone until something defines it.
      // #1648: the scan-time COLLECT AGGREGATE projection — the doc is never
      // materialized into a `docs` array (the old shape built the full row
      // list, then computed five aggregates over it: ~380 ms on Bali; the
      // same lesson getDebtByRepos below applies first-class). Same field
      // names, same discriminators — the shape is the contract.
      const result = await store.repoMetrics(repo_id, today, now);
      const metrics = (result && result[0]) || {
        concept_count: 0,
        conformance_issue_count: 0,
        stale_concept_count: 0,
        has_reserved_index: false,
        pii_hit_count: 0
      };
      recordOp('metrics', 'success');
      logger.info('Repo metrics computed', { repo_id, ...metrics });
      return metrics;
    });
  }
  async function getDebtByRepos(repoIds) {
    if (!Array.isArray(repoIds) || repoIds.length === 0) return [];
    return withSpan('okf.conformance.debt', async (span) => {
      span.setAttribute('okf.operation', 'debt-aggregation');
      span.setAttribute('okf.repo_count', repoIds.length);
      const today = utcToday();
      const now = utcNow(); // the instant twin (W2.3)
      // Index health first — same lazy ensure the tree/metrics reads use;
      // non-fatal by design (the scan still serves without the index).
      await conceptMeta().ensureTreeIndex(null, 'okf_concepts_meta', ['repo_id']);
      const rows = await store.debtByRepos(repoIds, today, now);
      recordOp('debt', 'success');
      logger.info('Conformance debt aggregated', { repos: rows.length });
      return rows || [];
    });
  }
  return {
    validateConcept,
    persistConformanceIssues,
    getRepoMetrics,
    getDebtByRepos,
    // on the INSTANCE too: composition injects the factory product (not this
    // module) into the ingest router — the typeless classification must ride
    // every injected shape (the module export serves direct callers).
    isTypelessOnlyHardError
  };
}

/**
 * W3.2 (#3288, ADR D2): the TYPELESS classification — conformance owns the
 * hard-error vocabulary, so the ingest router asks HERE whether the hard
 * errors are exactly the missing-type case (an otherwise-parseable .md that
 * skips instead of rejecting). Mechanics (persist/scan/route) stay ingest's.
 */
function isTypelessOnlyHardError(hardErrors) {
  return Array.isArray(hardErrors) && hardErrors.length === 1 && hardErrors[0].code === 'MISSING_TYPE';
}

module.exports = { HARD_ERROR_CODES, isTypelessOnlyHardError, createConformanceService };
