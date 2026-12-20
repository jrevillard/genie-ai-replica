/**
 * src/domain/pii/service.js — the PII domain (MR 4pi of the hexagonal
 * carry-over, #2711).
 *
 * Carried VERBATIM from services/pii-service.js: the orchestrator-facing
 * API (ADR-okf-021 write-path step 4d). scanConcept calls the Presidio
 * sidecar (fail-closed), UPSERTs pii_state onto the concept rows, and
 * owns the publish gate (assertPiiClean, D22/ADR-okf-030), the FR-3
 * ingest version record, and the FR-28 document-reference shape.
 * NFR-P2: raw PII NEVER persisted or logged — only type/count summaries.
 *
 * The injected boundaries: the pii-store port (collection names live in
 * the adapter), the Presidio client, the ack-currency service, the audit
 * writer, the concept-meta thunk (the MR 4o shim), the bulk-job registry
 * instance, the doc-repo fetch thunks (config + service-token stay in the
 * composition root), the crypto hash + uuid constructors, the metrics
 * recorder, the env object (knobs read AT CALL time — the suite sets them
 * per-test) and the span wrapper + logger.
 */
'use strict';

const { assertPort } = require('../port-check');
const { PORT_MEMBERS } = require('../../ports/pii-store');

/** Recursively flatten frontmatter values (strings/numbers/arrays/objects)
 * into scan text, so PII nested inside objects/arrays is NOT silently missed
 * (code-review fix: previously only top-level scalars were scanned). */
function flattenFrontmatter(value, depth = 0, out = []) {
  if (depth > 6) return out; // guard against pathological nesting
  if (value === null || value === undefined) return out;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    out.push(String(value));
  } else if (Array.isArray(value)) {
    value.forEach((v) => flattenFrontmatter(v, depth + 1, out));
  } else if (typeof value === 'object') {
    Object.values(value).forEach((v) => flattenFrontmatter(v, depth + 1, out));
  }
  return out;
}
const SCAN_ERROR_MESSAGE_CAP = 200;

/** One-line, length-capped, control-char-free form of a failure string. */
function sanitizeScanErrorText(value) {
  const s = String(value === null || value === undefined ? '' : value)
    .replace(/\s+/g, ' ')
    .trim();
  return s ? s.slice(0, SCAN_ERROR_MESSAGE_CAP) : null;
}

/**
 * The persisted `pii_scan_error` value for a fail-closed scan: what failed
 * (class), why (message), and when. `null` on a successful scan CLEARS a stale
 * reason — a recovered concept must never keep advertising an old failure.
 * @param {string|Error} errOrClass  the sidecar error class, or a thrown Error
 * @param {string} [detail]          an optional more specific message
 */
function buildScanError(errOrClass, detail) {
  const raw = errOrClass instanceof Error ? errOrClass : null;
  const errorClass = sanitizeScanErrorText(raw ? raw.code || raw.name : errOrClass) || 'UNKNOWN';
  const message =
    sanitizeScanErrorText(detail) ||
    sanitizeScanErrorText(raw ? raw.message : null) ||
    `PII scan failed (${errorClass})`;
  return { error_class: errorClass, message, at: new Date().toISOString() };
}
const RESOLUTION_CAP = 200; // per concept — the oldest entries roll off
const BEFORE_CAP = 500; // max stored excerpt length per resolution
function countByType(occurrences) {
  return (occurrences || []).reduce((m, o) => {
    m[o.type] = (m[o.type] || 0) + 1;
    return m;
  }, {});
}
/** Durable whole-concept acceptance marker (David 2026-10-13: Accept All should
 *  bulk accept everything the same way the individual accepts work).
 *  ONE record per concept, not one per finding: the concept that motivated this
 *  stores 8,273 findings and RESOLUTION_CAP is 200, so a per-finding ledger
 *  would slice away 8,073 AND fail to suppress the rest.
 *  Deliberately a NEW name, not legacy accept_repo: existing accept_repo records
 *  stay INERT so this cannot retroactively mask findings a curator accepted under
 *  the old broken semantics. They must re-accept. */
const ACCEPT_ALL_FINDINGS = 'accept_all_findings';
// #2516 — why a voided whole-concept accept stopped suppressing (the row's
// accept_void): 'legacy' — the entry predates #2245 content pinning (no
// accepted_sig); 'edited' — a pinned entry whose signature no longer
// matches the content. Named constants, not bare literals: four sites
// compare these (the assignment, the two tally filters) and a typo there
// would silently zero legacy_voided — the exact dead-branch failure the
// SUPPRESSING_ACCEPT_ACTIONS comment below documents.
const ACCEPT_VOID_LEGACY = 'legacy';
const ACCEPT_VOID_EDITED = 'edited';

/** Which ledger actions SUPPRESS an outstanding finding.
 *
 *  'accept' — the per-item accept: suppresses exactly the (where, type, text)
 *             triple it names.
 *  ACCEPT_ALL_FINDINGS — suppresses every current finding on the concept.
 *  'accept_repo' is DELIBERATELY ABSENT. It is inert by design (see above), so
 *  a legacy record cannot retroactively mask findings.
 *
 *  WHY THIS SET EXISTS (adversarial review 2026-10-13): both call sites used to
 *  pre-filter with `r.action === 'accept'` and hand THAT list to
 *  subtractAccepted — so ACCEPT_ALL_FINDINGS was discarded before line 399
 *  could ever test for it, and the whole-concept branch was unreachable dead
 *  code. Two independent verifiers found this. The test that appeared to cover
 *  it passed only because it called subtractAccepted directly, bypassing the
 *  very filter that breaks it. */
const SUPPRESSING_ACCEPT_ACTIONS = new Set(['accept', ACCEPT_ALL_FINDINGS]);

function isSuppressingAccept(resolution) {
  return !!resolution && SUPPRESSING_ACCEPT_ACTIONS.has(resolution.action);
}
// #2516 — ONE owner of the #2245 void predicate: a whole-concept accept
// suppresses iff pinned AND matching (subtractAccepted above); it VOIDED
// iff the entry is unpinned (legacy) or its pin no longer matches
// (edited). The ledger is append-ordered newest-last, so the operative
// void is the LAST matching entry — on the migration path (pre-pin
// accept, re-accept WITH pin, later edit) that is the stale pin, i.e.
// the steward's latest intent, which still counts toward the guard's
// clamp. Change the #2245 rule HERE and in subtractAccepted — they are
// two views of one rule and must move together.
function operativeVoidedWildcard(accepted, currentSig) {
  let last = null;
  for (const a of accepted || []) {
    if (a && a.action === ACCEPT_ALL_FINDINGS && (!a.accepted_sig || a.accepted_sig !== currentSig)) last = a;
  }
  return last;
}
function subtractAccepted(occurrences, accepted, currentSig) {
  if (!accepted || accepted.length === 0) return occurrences || [];
  // Whole-concept acceptance covers EVERY finding of the content the curator
  // REVIEWED — and only that content (#2245, live case 2026-12-01: an
  // accept-all written 03:12 suppressed a personal-data finding ADDED the
  // next day; the gate stayed blind to unreviewed PII). The entry therefore
  // pins accepted_sig (the findings signature at acceptance) and suppresses
  // only while the scanned content still carries that signature. A LEGACY
  // entry (written before accepted_sig existed) suppresses nothing — the
  // same precedent as the deliberately inert accept_repo: re-accept, one
  // click, and the new entry pins. The ledger record stays either way, so
  // the panel keeps rendering accepted items GREEN; per-item value pins in
  // the same ledger still apply below.
  if (accepted.some((a) => a && a.action === ACCEPT_ALL_FINDINGS && a.accepted_sig && a.accepted_sig === currentSig)) {
    return [];
  }
  const keys = new Set(accepted.map((a) => [a.where, a.type, a.before].join('\u0000')));
  return (occurrences || []).filter((o) => !keys.has([o.where, o.type, o.excerpt && o.excerpt.hit].join('\u0000')));
}
function piiError(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}
/** Locate the span a remediation selection refers to against the STORED
 * content — NO scanner call (David, 2026-09-09: "why two full scans?"). The
 * panel already carries the exact flagged text from its last scan; exact
 * offsets are validated first, then a UNIQUE text match absorbs edits made
 * before the span. Ambiguous or missing → null (caller returns 409). The
 * occurrence TYPE rides the selection (the panel's scan supplied it). */
function locateSpan(fm, bodyText, selection) {
  const sel = selection || {};
  const hit = String(sel.hit || '');
  if (!hit) return null;
  const where = sel.where === 'frontmatter' ? 'frontmatter' : 'body';
  const text = where === 'body' ? bodyText : flattenFrontmatter(fm).join('\n');
  let start = -1;
  if (Number.isInteger(sel.start) && Number.isInteger(sel.end) && text.slice(sel.start, sel.end) === hit) {
    start = sel.start; // offsets still exact — the common case
  } else {
    const first = text.indexOf(hit);
    if (first >= 0 && text.indexOf(hit, first + 1) < 0) start = first; // unambiguous text match
  }
  if (start < 0) return null;
  return { where, type: sel.type || 'UNKNOWN', start, end: start + hit.length };
}
/** Frontmatter segments in flattenFrontmatter's exact join order, each with
 * its [start, end) range in the flattened scan text and the path to the value.
 * (Frontmatter occurrences cannot be spliced on the flattened string — the
 * edit is applied to the owning value, preserving document structure.) */
function fmSegments(value) {
  const segs = [];
  let off = 0;
  (function walk(v, path, depth) {
    if (depth > 6 || v === null || v === undefined) return;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      const text = String(v);
      segs.push({ start: off, end: off + text.length, path, text });
      off += text.length + 1; // the '\n' join between flattened values
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, path.concat(i), depth + 1));
    } else if (typeof v === 'object') {
      Object.keys(v).forEach((k) => walk(v[k], path.concat(k), depth + 1));
    }
  })(value, [], 0);
  return segs;
}

/** Structural clone of `root` with the value at `path` replaced. */
function setAtPath(root, path, value) {
  if (path.length === 0) return value;
  const out = Array.isArray(root) ? root.slice() : { ...root };
  const key = path[0];
  out[key] = setAtPath(out[key], path.slice(1), value);
  return out;
}

/** Apply a frontmatter occurrence splice; null when the occurrence maps to no
 * single value (segment changed shape since the scan → caller returns 409). */
function spliceFrontmatter(frontmatter, occ, replacement, hit) {
  const seg = fmSegments(frontmatter).find((s) => occ.start >= s.start && occ.end <= s.end);
  if (!seg) return null;
  const local = occ.start - seg.start;
  if (seg.text.slice(local, local + (occ.end - occ.start)) !== hit) return null;
  const nextValue = seg.text.slice(0, local) + replacement + seg.text.slice(local + (occ.end - occ.start));
  return setAtPath(frontmatter, seg.path, nextValue);
}
function newResolutionId() {
  return 'pr_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}
const FILE_ACTION_ENUM = ['redact', 'remove', 'accept'];
const REPO_BULK_ACTION_ENUM = FILE_ACTION_ENUM;
const REDACTED_BODY =
  '# REDACTED\n\n' +
  'The entire content of this file was redacted during PII review: it consisted ' +
  'predominantly of flagged personal data. See the repository audit log and the ' +
  'version modification record for what was removed.';
const SCANNABLE_FILE_TYPES = ['text/markdown', 'text/plain', 'text/html', 'text/x-markdown'];
const CONCEPT_RETRY_ATTEMPTS = 3; // 1 initial + 3 retries = 4 scanConcept calls
/**
 * Stable document reference for a concept's source file (FR-28) — reuses the
 * doc-repo's EXISTING view/download endpoints (no new doc-repo surface).
 * @param {string} file_id
 */
function getDocumentReference(file_id) {
  if (!file_id) return null;
  return {
    file_id,
    view_url: `/api/files/${file_id}/view`,
    download_url: `/api/files/${file_id}/download`
  };
}
function createPiiService(deps) {
  const {
    store,
    createHash,
    randomUUID,
    recordOp,
    piiClient,
    ackCurrency,
    auditService,
    conceptMeta,
    bulkPiiJobs,
    authedAxiosGet,
    docRepoUrl,
    withSpan,
    logger,
    env,
    runLease
  } = deps;
  assertPort(store, 'pii-store', PORT_MEMBERS);

  // #2482 — the cross-replica lease vocabulary (injected: the domain imports
  // no package, and the lease's rules live in the host layer).
  const LEASE_HEARTBEAT_MS = runLease.leaseHeartbeatMs();
  const LEASE_FRESH_MS = runLease.leaseFreshMs();

  // the scan key + content signature ride the injected crypto
  function findingsSignature(fmText, body) {
    return createHash('sha1')
      .update(fmText + ' ' + String(body || ''))
      .digest('hex');
  }
  async function listResolutions(repo_id, concept_id) {
    const doc = await store.findConceptRow(repo_id, concept_id);
    return Array.isArray(doc && doc.pii_resolutions) ? doc.pii_resolutions : [];
  }
  async function appendResolution(docKey, existing, resolution) {
    // Accepts a single resolution OR an array (whole-file accept batch).
    const added = Array.isArray(resolution) ? resolution : [resolution];
    const resolutions = [...(Array.isArray(existing) ? existing : []), ...added].slice(-RESOLUTION_CAP);
    await store.updateConceptRow(docKey, { pii_resolutions: resolutions });
    return resolutions;
  }
  async function upsertPiiState(repo_id, concept_id, patch) {
    return store.upsertConceptRow(repo_id, concept_id, patch);
  }
  // the env knobs read AT CALL time (the test suite sets them per-test)
  const conceptRetryPauseMs = () => Number(env.PII_CONCEPT_RETRY_PAUSE_MS) || 8000;
  const hitRatioClamp = () => {
    const v = Number(env.PII_SCAN_HIT_RATIO_CLAMP);
    return Number.isFinite(v) && v > 0 ? v : 0.5;
  };
  const clampMinScanned = () => {
    const v = Number(env.PII_SCAN_CLAMP_MIN_SCANNED);
    return Number.isFinite(v) && v > 0 ? v : 20;
  };
  // the detached bulk-job registry is INJECTED (process state)

  async function scanConcept(repo_id, concept_id, frontmatter = {}, body = '') {
    return withSpan('okf.pii.scan', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      span.setAttribute('okf.concept_id', concept_id);
      // ONE scan implementation (region-split, editor-aligned offsets) serves
      // both the state writer and the occurrence inspector.
      let insp;
      try {
        insp = await inspectConcept(repo_id, concept_id, frontmatter, body);
      } catch (err) {
        // inspectConcept is fail-CLOSED by contract (pii-client never throws for
        // a transport failure — it returns state:'error'), but anything that DOES
        // escape it must land as 'error' WITH a reason rather than propagate to
        // the caller, which would record 'error' with no pii_state write at all
        // (ingest-service's catch) — leaving the row on 'unknown', which the
        // publish gate does NOT block. The Error is carried whole (not just its
        // code) so buildScanError can persist both class and message.
        insp = { state: 'error', error: err, occurrences: [] };
      }
      let result;
      if (insp.state === 'error') {
        // FAIL-CLOSED: transport failure → pii_state='error' (blocks publish).
        const failure = buildScanError(insp.error);
        result = { repo_id, concept_id, pii_state: 'error', pii_hits_summary: null, pii_scan_error: failure };
        await upsertPiiState(repo_id, concept_id, {
          pii_state: 'error',
          pii_hits_summary: null,
          pii_scanned_at: failure.at,
          pii_scan_error: failure,
          accept_void: null // no stale void reason survives a fresh verdict
        });
        recordOp('scan', 'error');
        logger.warn('PII scan errored (fail-closed)', {
          repo_id,
          concept_id,
          error: failure.error_class,
          pii_scan_error: failure.message
        });
      } else {
        // PII REMEDIATION (David, 2026-09-09): per-item Accept decisions
        // suppress their occurrence — redact/replace/remove change the text so
        // the re-scan drops them naturally; only 'accept' needs the subtraction.
        const accepted = (await listResolutions(repo_id, concept_id)).filter(isSuppressingAccept);
        const currentSig = findingsSignature(flattenFrontmatter(frontmatter).join('\n'), body);
        const unresolved = subtractAccepted(insp.occurrences, accepted, currentSig);
        // #2516 — accept_void: WHY a whole-concept accept did not apply on a
        // hit row ('legacy' | 'edited'), non-null ONLY there — a clean row
        // has nothing to explain. One derivation; the tally, the guard and
        // the durable meta row all consume it (see the tally guard for the
        // full story). #2245 visibility: the void is the curator's signal to
        // review again, and the log says so once, naming the true cause.
        const voidedWildcard = operativeVoidedWildcard(accepted, currentSig);
        const acceptVoid =
          voidedWildcard && unresolved.length > 0
            ? voidedWildcard.accepted_sig
              ? ACCEPT_VOID_EDITED
              : ACCEPT_VOID_LEGACY
            : null;
        if (acceptVoid) {
          logger.info(
            acceptVoid === ACCEPT_VOID_LEGACY
              ? 'PII whole-concept accept voided — the entry predates content pinning (#2245) and suppresses nothing'
              : 'PII whole-concept accept voided — content changed since acceptance',
            {
              repo_id,
              concept_id,
              accepted_at: voidedWildcard.at || null,
              void_reason: acceptVoid,
              outstanding: unresolved.length
            }
          );
        }
        const summary = countByType(unresolved);
        const state = unresolved.length > 0 ? 'hit' : 'clean';
        const at = new Date().toISOString();
        result = {
          repo_id,
          concept_id,
          pii_state: state,
          pii_hits_summary: summary,
          occurrences: unresolved,
          ...(acceptVoid ? { accept_void: acceptVoid } : {})
        };
        await upsertPiiState(repo_id, concept_id, {
          pii_state: state,
          pii_hits_summary: summary, // unresolved counts only — NFR-P2
          pii_scanned_at: at,
          // CLEAR a stale reason: this scan reached a verdict, so any reason left
          // by an earlier failure is now misleading.
          pii_scan_error: null,
          // DURABLE (the steward's panel reads the row) — cleared by the same
          // rule as pii_scan_error: a verdict that is not a void-explained
          // hit never carries a stale reason forward.
          accept_void: acceptVoid
        });
        recordOp('scan', state);
      }
      span.setAttribute('okf.pii_state', result.pii_state);
      return result;
    });
  }
  async function inspectConcept(repo_id, concept_id, frontmatter = {}, body = '', opts = {}) {
    return withSpan('okf.pii.inspect', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      span.setAttribute('okf.concept_id', concept_id);
      const fmText = flattenFrontmatter(frontmatter).join('\n');
      const bodyText = String(body || '');
      const texts = { frontmatter: fmText, body: bodyText };
      // FINDINGS CACHE HIT: spans persisted from a previous scan of THIS
      // content — re-slice excerpts from our own text (microseconds) and
      // re-apply Accept suppressions recorded since. No sidecar call at all.
      if (!opts.rescan) {
        try {
          const meta = await store.findConceptRow(repo_id, concept_id);
          const f = meta && meta.pii_findings;
          if (f && f.content_sig === findingsSignature(fmText, bodyText) && Array.isArray(f.occurrences)) {
            const withExcerpts = f.occurrences.map((o) => {
              const text = texts[o.where] !== undefined ? texts[o.where] : '';
              return {
                ...o,
                excerpt: {
                  before: text.slice(Math.max(0, o.start - 48), o.start),
                  hit: text.slice(o.start, o.end),
                  after: text.slice(o.end, o.end + 48)
                }
              };
            });
            const accepted = (await listResolutions(repo_id, concept_id)).filter(isSuppressingAccept);
            const unresolved = subtractAccepted(withExcerpts, accepted, f.content_sig);
            recordOp('inspect', 'cache');
            span.setAttribute('okf.pii_cached', true);
            return {
              state: 'ok',
              occurrences: unresolved,
              counts_by_type: f.counts_by_type || countByType(unresolved)
            };
          }
        } catch {
          /* cache read failure must never block a scan — fall through to live */
        }
      }
      const out = await piiClient.scan([
        { id: 'frontmatter', text: fmText },
        { id: 'body', text: bodyText }
      ]);
      if (out.state === 'error') {
        recordOp('inspect', 'error');
        return { state: 'error', error: out.error, occurrences: [] };
      }
      const occurrences = [];
      for (const r of out.results) {
        // Slice OUR OWN scanned text — the live Presidio sidecar does NOT echo
        // the request text back (r.text is undefined in production), which
        // emptied every excerpt in the panel (David, 2026-09-09 issue 1+4).
        // r.text remains the fallback for sidecars that do echo it.
        const text = texts[r.id] !== undefined ? texts[r.id] : String(r.text || '');
        for (const h of r.hits || []) {
          occurrences.push({
            where: r.id,
            type: h.type,
            start: h.start,
            end: h.end,
            score: h.score,
            // EXCERPT (server-computed, exact against the scanned region): the
            // editor renders this directly — no client-side text reconstruction.
            excerpt: {
              before: text.slice(Math.max(0, h.start - 48), h.start),
              hit: text.slice(h.start, h.end),
              after: text.slice(h.end, h.end + 48)
            }
          });
        }
      }
      occurrences.sort((a, b) => (a.where === b.where ? a.start - b.start : a.where < b.where ? -1 : 1));
      recordOp('inspect', occurrences.length > 0 ? 'hit' : 'clean');
      const counts_by_type = occurrences.reduce((m, o) => {
        m[o.type] = (m[o.type] || 0) + 1;
        return m;
      }, {});
      // PERSIST THE FINDINGS (spans only — no values at rest, NFR-P2). Any
      // content edit changes the signature and the next inspect re-scans.
      try {
        await upsertPiiState(repo_id, concept_id, {
          pii_findings: {
            content_sig: findingsSignature(fmText, bodyText),
            occurrences: occurrences.map((o) => ({
              where: o.where,
              type: o.type,
              start: o.start,
              end: o.end,
              score: o.score
            })),
            counts_by_type,
            scanned_at: new Date().toISOString()
          }
        });
      } catch {
        /* persistence failure degrades to scan-every-time — never blocks */
      }
      return { state: 'ok', occurrences, counts_by_type };
    });
  }
  /** Shared tail of every remediation action: audit, re-scan (Presidio feedback
   * + acceptance-aware gate math), and return the fresh panel payload. The
   * ledger was already persisted by the caller (appendResolution). */
  async function finishRemediation(repo_id, concept_id, resolutions, updated, auditEntry) {
    const resolution = resolutions[resolutions.length - 1];
    await auditService
      .writeAudit({
        action: auditEntry.action,
        actor: auditEntry.actor,
        actor_name: auditEntry.actor_name,
        repo_id,
        concept_id,
        description: auditEntry.description
      })
      .catch(() => {});
    recordOp('remediate', auditEntry.action);
    const pii = await scanConcept(repo_id, concept_id, updated.frontmatter, updated.body);
    const unresolved = pii.occurrences || []; // scanConcept already subtracted accepts
    logger.info('PII remediation applied', {
      repo_id,
      concept_id,
      action: resolution.action,
      pii_state: pii.pii_state,
      actor: auditEntry.actor
    });
    return {
      ok: true,
      pii_state: pii.pii_state,
      counts_by_type: countByType(unresolved),
      occurrences: unresolved,
      resolutions,
      frontmatter: updated.frontmatter,
      body: updated.body,
      // #2527 — the fresh verdict recomputed the durable void reason; the
      // panel reads it instead of re-deriving the clearing rule client-side.
      ...(pii.accept_void ? { accept_void: pii.accept_void } : {})
    };
  }
  async function deriveStateAfterResolution(repo_id, concept_id, doc, resolution, suppressCount) {
    const prevSummary = doc.pii_hits_summary && typeof doc.pii_hits_summary === 'object' ? doc.pii_hits_summary : {};
    const nextSummary = { ...prevSummary };
    const remaining = Math.max(0, (nextSummary[resolution.type] || 0) - Math.max(1, Number(suppressCount) || 1));
    if (remaining > 0) nextSummary[resolution.type] = remaining;
    else delete nextSummary[resolution.type];
    const piiState = Object.keys(nextSummary).length > 0 ? 'hit' : 'clean';
    await upsertPiiState(repo_id, concept_id, {
      pii_state: piiState,
      pii_hits_summary: nextSummary,
      pii_scanned_at: new Date().toISOString(),
      pii_scan_error: null, // no longer an error state — a stale reason would mislead
      accept_void: null // no stale void reason survives a fresh verdict
    });
    recordOp('remediate', resolution.action);
    return { pii_state: piiState, counts_by_type: nextSummary };
  }
  async function remediatePii(repo_id, concept_id, selection, actor) {
    return withSpan('okf.pii.remediate', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      span.setAttribute('okf.concept_id', concept_id);
      const action = selection && selection.action;
      if (!['redact', 'replace', 'remove'].includes(action)) {
        throw piiError('VALIDATION_ERROR', "action must be one of 'redact'|'replace'|'remove'", 400);
      }
      let replacement;
      if (action === 'replace') {
        replacement = String(
          selection.replacement === undefined || selection.replacement === null ? '' : selection.replacement
        );
        if (!replacement.trim()) {
          throw piiError('VALIDATION_ERROR', 'replacement text is required for the replace action', 400);
        }
        if (replacement.length > BEFORE_CAP) {
          throw piiError('VALIDATION_ERROR', 'replacement text exceeds ' + BEFORE_CAP + ' characters', 400);
        }
      }
      const after = action === 'redact' ? 'REDACTED' : action === 'remove' ? '' : replacement;
      const doc = await store.findConceptRow(repo_id, concept_id);
      if (!doc) {
        throw piiError('CONCEPT_NOT_FOUND', `Concept '${concept_id}' not found in repo '${repo_id}'`, 404);
      }
      const fm = doc.frontmatter || {};
      const bodyText = String(doc.body || '');
      // ONE-SCAN PATH (David, 2026-09-09): the span is validated against the
      // STORED content — the scanner is NOT called just to re-derive what the
      // panel already shows. finishRemediation's post-action re-scan is the
      // single Presidio call (state refresh + feedback loop).
      const occ = locateSpan(fm, bodyText, selection);
      if (!occ) {
        throw piiError(
          'PII_OCCURRENCE_STALE',
          'The flagged text changed since the last scan — re-scan and try again',
          409
        );
      }
      const before = selection.hit || '';
      let updated;
      if (occ.where === 'body') {
        updated = await conceptMeta().patchConceptFields(repo_id, concept_id, {
          body: bodyText.slice(0, occ.start) + after + bodyText.slice(occ.end)
        });
      } else {
        const nextFm = spliceFrontmatter(fm, occ, after, before);
        if (!nextFm) {
          throw piiError(
            'PII_OCCURRENCE_STALE',
            'The frontmatter changed since the last scan — re-scan and try again',
            409
          );
        }
        updated = await conceptMeta().patchConceptFields(repo_id, concept_id, { frontmatterPatch: nextFm });
      }
      const resolutions = await appendResolution(doc._key, doc.pii_resolutions, {
        id: newResolutionId(),
        action,
        type: occ.type,
        where: occ.where,
        before: String(before).slice(0, BEFORE_CAP),
        after: String(after).slice(0, BEFORE_CAP),
        at: new Date().toISOString(),
        actor: (actor && actor.sub) || 'system'
      });
      // REPLACE introduces NEW text the scanner must judge — one Presidio call
      // (post-action refresh). REDACT/REMOVE only destroy a validated span:
      // zero scans — the unresolved state derives arithmetically (David).
      if (action === 'replace') {
        return finishRemediation(repo_id, concept_id, resolutions, updated, {
          action: 'concept.pii_remediate',
          actor: (actor && actor.sub) || 'system',
          actor_name: (actor && actor.name) || null,
          description:
            `PII ${action} on concept "${concept_id}" (${occ.type}, ${occ.where}) — ` +
            `before "${String(before).slice(0, 60)}" → after "${String(after).slice(0, 60)}"`
        });
      }
      const state = await deriveStateAfterResolution(
        repo_id,
        concept_id,
        doc,
        resolutions[resolutions.length - 1],
        selection.suppressCount
      );
      await auditService
        .writeAudit({
          action: 'concept.pii_remediate',
          actor: (actor && actor.sub) || 'system',
          actor_name: (actor && actor.name) || null,
          repo_id,
          concept_id,
          description:
            `PII ${action} on concept "${concept_id}" (${occ.type}, ${occ.where}) — ` +
            `before "${String(before).slice(0, 60)}" → after "${String(after).slice(0, 60)}"`
        })
        .catch(() => {});
      return {
        ok: true,
        pii_state: state.pii_state,
        counts_by_type: state.counts_by_type,
        resolutions,
        frontmatter: updated.frontmatter,
        body: updated.body,
        accept_void: null // the fresh verdict CLEARED the durable void reason; the panel reads this
      };
    });
  }
  async function acceptPii(repo_id, concept_id, selection, actor) {
    return withSpan('okf.pii.accept', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      span.setAttribute('okf.concept_id', concept_id);
      const doc = await store.findConceptRow(repo_id, concept_id);
      if (!doc) {
        throw piiError('CONCEPT_NOT_FOUND', `Concept '${concept_id}' not found in repo '${repo_id}'`, 404);
      }
      const fm = doc.frontmatter || {};
      const bodyText = String(doc.body || '');
      const occ = locateSpan(fm, bodyText, selection);
      if (!occ) {
        throw piiError(
          'PII_OCCURRENCE_STALE',
          'The flagged text changed since the last scan — re-scan and try again',
          409
        );
      }
      const before = selection.hit || '';
      const resolutions = await appendResolution(doc._key, doc.pii_resolutions, {
        id: newResolutionId(),
        action: 'accept',
        type: occ.type,
        where: occ.where,
        before: String(before).slice(0, BEFORE_CAP),
        after: null,
        at: new Date().toISOString(),
        actor: (actor && actor.sub) || 'system'
      });
      // Derive the new unresolved state from the STORED summary (NFR-P2: counts
      // only). suppressCount = how many identical occurrences the acceptance
      // suppresses (the panel counts them; 1 when unspecified).
      const suppressCount = Math.max(1, Number(selection && selection.suppressCount) || 1);
      const prevSummary = doc.pii_hits_summary && typeof doc.pii_hits_summary === 'object' ? doc.pii_hits_summary : {};
      const nextSummary = { ...prevSummary };
      const remaining = Math.max(0, (nextSummary[occ.type] || 0) - suppressCount);
      if (remaining > 0) nextSummary[occ.type] = remaining;
      else delete nextSummary[occ.type];
      const piiState = Object.keys(nextSummary).length > 0 ? 'hit' : 'clean';
      await upsertPiiState(repo_id, concept_id, {
        pii_state: piiState,
        pii_hits_summary: nextSummary,
        pii_scanned_at: new Date().toISOString(),
        pii_scan_error: null, // no longer an error state — a stale reason would mislead
        accept_void: null // no stale void reason survives a fresh verdict
      });
      recordOp('remediate', 'concept.pii_accept');
      logger.info('PII acceptance recorded (scan-free)', {
        repo_id,
        concept_id,
        type: occ.type,
        where: occ.where,
        pii_state: piiState,
        actor: (actor && actor.sub) || 'system'
      });
      await auditService
        .writeAudit({
          action: 'concept.pii_accept',
          actor: (actor && actor.sub) || 'system',
          actor_name: (actor && actor.name) || null,
          repo_id,
          concept_id,
          description:
            `PII accepted on concept "${concept_id}" (${occ.type}, ${occ.where}) — ` +
            `"${String(before).slice(0, 80)}" reviewed and kept; the publish gate no longer counts it`
        })
        .catch(() => {});
      // CONVERGENCE (#2431): this accept may have resolved the repo's last
      // flagged row — stamp the repo-level ack when it did (audited there).
      // ADDITIVE by contract: a failure here leaves the ack unstamped (the
      // stale-currency rule keeps blocking — the safe direction) and must
      // never fail the accept, whose own writes have already landed.
      await maybeStampRepoPiiAck(repo_id, actor, 'the per-occurrence accept').catch((e) =>
        logger.warn('PII repo ack convergence failed (non-fatal)', { repo_id, error: e.message })
      );
      return {
        ok: true,
        pii_state: piiState,
        counts_by_type: nextSummary,
        suppressed: { where: occ.where, type: occ.type, hit: before },
        resolutions,
        frontmatter: fm,
        body: bodyText,
        accept_void: null // the per-item accept CLEARED the void; the panel reads this
      };
    });
  }
  async function fileActionPii(repo_id, concept_id, payload, actor) {
    return withSpan('okf.pii.fileAction', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      span.setAttribute('okf.concept_id', concept_id);
      const action = payload && payload.action;
      if (!FILE_ACTION_ENUM.includes(action)) {
        throw piiError('VALIDATION_ERROR', "action must be one of 'redact'|'remove'|'accept'", 400);
      }
      const occurrences = Array.isArray(payload.occurrences) ? payload.occurrences : [];
      const doc = await store.findConceptRow(repo_id, concept_id);
      if (!doc) {
        throw piiError('CONCEPT_NOT_FOUND', `Concept '${concept_id}' not found in repo '${repo_id}'`, 404);
      }
      const fm = doc.frontmatter || {};
      const oldBody = String(doc.body || '');
      const bodyHits = occurrences.filter((o) => (o ? o.where : '') === 'body');
      const fmHits = occurrences.filter((o) => (o ? o.where : '') === 'frontmatter');
      let newBody;
      let resolution;
      if (action === 'redact') {
        newBody = REDACTED_BODY;
        resolution = {
          id: newResolutionId(),
          action: 'redact_file',
          type: null,
          where: 'body',
          before: null,
          after: 'REDACTED (whole file)',
          hits_summary: countByType(bodyHits.map((o) => ({ type: o.type }))),
          at: new Date().toISOString(),
          actor: (actor && actor.sub) || 'system'
        };
      } else if (action === 'remove') {
        newBody = '';
        resolution = {
          id: newResolutionId(),
          action: 'remove_file',
          type: null,
          where: 'body',
          before: null,
          after: 'removed (whole file)',
          hits_summary: countByType(bodyHits.map((o) => ({ type: o.type }))),
          at: new Date().toISOString(),
          actor: (actor && actor.sub) || 'system'
        };
      }
      // ACCEPT: one acceptance per occurrence (bounded) — per-text suppression
      // keeps future scans consistent; identical texts collapse naturally.
      if (action === 'accept') {
        const accepted = [];
        for (const o of occurrences) {
          if (!o || !o.hit) continue;
          const where = o.where === 'frontmatter' ? 'frontmatter' : 'body';
          const region = where === 'body' ? oldBody : flattenFrontmatter(fm).join('\n');
          if (!region.includes(String(o.hit))) continue; // stale item — skip
          accepted.push({
            id: newResolutionId(),
            action: 'accept',
            type: o.type || 'UNKNOWN',
            where,
            before: String(o.hit).slice(0, BEFORE_CAP),
            after: null,
            at: new Date().toISOString(),
            actor: (actor && actor.sub) || 'system'
          });
        }
        if (accepted.length === 0) {
          throw piiError(
            'PII_OCCURRENCE_STALE',
            'No flagged text in the request still exists — re-scan and try again',
            409
          );
        }
        const resolutions = await appendResolution(doc._key, doc.pii_resolutions, accepted);
        // counts suppressed per type → remaining from the stored summary
        const summary = {};
        for (const a of accepted) summary[a.type] = (summary[a.type] || 0) + 1;
        const remaining = {};
        for (const [t, n] of Object.entries(doc.pii_hits_summary || {})) {
          const left = Math.max(0, n - (summary[t] || 0));
          if (left > 0) remaining[t] = left;
        }
        const piiState = Object.keys(remaining).length > 0 ? 'hit' : 'clean';
        await upsertPiiState(repo_id, concept_id, {
          pii_state: piiState,
          pii_hits_summary: remaining,
          pii_scanned_at: new Date().toISOString(),
          pii_scan_error: null, // no longer an error state — a stale reason would mislead
          accept_void: null // no stale void reason survives a fresh verdict
        });
        recordOp('remediate', 'concept.pii_accept_file');
        await auditService
          .writeAudit({
            action: 'concept.pii_accept_file',
            actor: (actor && actor.sub) || 'system',
            actor_name: (actor && actor.name) || null,
            repo_id,
            concept_id,
            description:
              `PII WHOLE-FILE accept on concept "${concept_id}" — ` +
              `${accepted.length} occurrence(s) reviewed and kept`
          })
          .catch(() => {});
        // CONVERGENCE (#2431): the whole-file accept may have resolved the
        // repo's last flagged row — stamp the repo-level ack (additive-safe).
        await maybeStampRepoPiiAck(repo_id, actor, 'the whole-file accept').catch((e) =>
          logger.warn('PII repo ack convergence failed (non-fatal)', { repo_id, error: e.message })
        );
        return {
          ok: true,
          pii_state: piiState,
          counts_by_type: remaining,
          occurrences: [],
          resolutions,
          frontmatter: fm,
          body: oldBody,
          accept_void: null // the whole-file accept CLEARED the void; the panel reads this
        };
      }
      // redact / remove: persist the body change — the destroyed body takes
      // every body hit with it; frontmatter hits survive and keep it flagged.
      const updated = await conceptMeta().patchConceptFields(repo_id, concept_id, { body: newBody });
      const resolutions = await appendResolution(doc._key, doc.pii_resolutions, resolution);
      const remaining = {};
      for (const o of fmHits) {
        const t = o.type || 'UNKNOWN';
        remaining[t] = (remaining[t] || 0) + 1;
      }
      const piiState = Object.keys(remaining).length > 0 ? 'hit' : 'clean';
      await upsertPiiState(repo_id, concept_id, {
        pii_state: piiState,
        pii_hits_summary: remaining,
        pii_scanned_at: new Date().toISOString(),
        pii_scan_error: null, // no longer an error state — a stale reason would mislead
        accept_void: null // no stale void reason survives a fresh verdict
      });
      recordOp('remediate', 'concept.pii_file_action');
      await auditService
        .writeAudit({
          action: 'concept.pii_file_action',
          actor: (actor && actor.sub) || 'system',
          actor_name: (actor && actor.name) || null,
          repo_id,
          concept_id,
          description:
            `PII whole-file ${action} on concept "${concept_id}" — body ` +
            (action === 'redact' ? 'redacted' : 'removed') +
            ` (${bodyHits.length} body occurrence(s) destroyed; ${Object.keys(remaining).length} frontmatter type(s) remain)`
        })
        .catch(() => {});
      return {
        ok: true,
        pii_state: piiState,
        counts_by_type: remaining,
        occurrences: [],
        resolutions,
        frontmatter: updated.frontmatter,
        body: updated.body,
        accept_void: null // the whole-file action CLEARED the void; the panel reads this
      };
    });
  }
  async function repoBulkAction(repo_id, payload, actor, opts = {}) {
    return withSpan('okf.pii.repoBulk', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      const action = payload && payload.action;
      if (!REPO_BULK_ACTION_ENUM.includes(action)) {
        throw piiError('VALIDATION_ERROR', "action must be one of 'redact'|'remove'|'accept'", 400);
      }
      const repo = await store.getRepoDoc(repo_id);
      if (!repo || repo.deleted_at) {
        throw Object.assign(new Error('Repository ' + repo_id + ' not found'), { code: 'REPO_NOT_FOUND', status: 404 });
      }
      const flagged = await store.listFlaggedConcepts(repo_id);
      const by = (actor && actor.sub) || 'system';
      const now = new Date().toISOString();
      let affected = 0;
      // UX-4 (#1514): the detached bulk job reports processed-of-total; the
      // total is known the moment the flagged set is read. A synchronous
      // caller passes no onProgress and pays nothing.
      if (typeof opts.onProgress === 'function') opts.onProgress({ total: flagged.length, processed: 0 });
      for (const doc of flagged) {
        const prevSummary =
          doc.pii_hits_summary && typeof doc.pii_hits_summary === 'object' ? doc.pii_hits_summary : {};
        if (action === 'accept') {
          // Text stays; the decision suppresses every outstanding hit — DURABLY.
          // Writes the whole-concept marker rather than one resolution per finding
          // (see ACCEPT_ALL_FINDINGS: 8,273 findings on one concept here, against a
          // 200-per-concept cap). The ledger entry stays either way, so the panel
          // still renders the accepted items GREEN.
          await appendResolution(doc._key, doc.pii_resolutions, {
            id: newResolutionId(),
            action: ACCEPT_ALL_FINDINGS,
            type: null,
            where: null,
            before: null,
            after: 'accepted (all findings on this concept)',
            // #2245: pin WHAT was accepted — the findings signature of this
            // concept's content right now. The suppression survives rescans of
            // UNCHANGED content and voids itself the moment the content moves
            // (a later scan re-flags everything; the curator reviews again).
            accepted_sig: findingsSignature(
              flattenFrontmatter(doc.frontmatter || {}).join('\n'),
              String(doc.body || '')
            ),
            hits_summary: prevSummary,
            at: now,
            actor: by
          });
        } else {
          // redact / remove: destroy the body (frontmatter identity stays so
          // navigation and the RAG labeler keep working). Scan-free ledger:
          // the STORED unresolved summary records what the action covered.
          const newBody = action === 'redact' ? REDACTED_BODY : '';
          await conceptMeta().patchConceptFields(repo_id, doc.concept_id, { body: newBody });
          await appendResolution(doc._key, doc.pii_resolutions, {
            id: newResolutionId(),
            action: action === 'redact' ? 'redact_file' : 'remove_file',
            type: null,
            where: 'body',
            before: null,
            after: action === 'redact' ? 'REDACTED (whole repository)' : 'removed (whole repository)',
            hits_summary: prevSummary,
            at: now,
            actor: by
          });
        }
        await upsertPiiState(repo_id, doc.concept_id, {
          pii_state: 'clean',
          pii_hits_summary: {},
          pii_scanned_at: now,
          pii_scan_error: null, // no longer an error state — a stale reason would mislead
          accept_void: null // the re-accept RESOLVES the void — the reason does not linger
        });
        affected++;
        if (typeof opts.onProgress === 'function') opts.onProgress({ total: flagged.length, processed: affected });
      }
      if (affected > 0) {
        // The review decision doubles as the completed scan for the gate.
        await markRepoPiiScanned(repo_id);
        if (action === 'accept') {
          // CONVERGENCE (#2431): the repo-wide bulk accept IS the steward's
          // reviewed decision for every flagged concept — stamp the repo-level
          // ack AFTER the scan marker so ack.at >= pii_scanned_at (the currency
          // rule reads that ordering). Additive-safe like every stamp.
          await maybeStampRepoPiiAck(repo_id, actor, 'the repo-wide bulk accept').catch((e) =>
            logger.warn('PII repo ack convergence failed (non-fatal)', { repo_id, error: e.message })
          );
        }
      }
      recordOp('repoBulk', action);
      await auditService
        .writeAudit({
          action: 'repo.pii_bulk_' + action,
          actor: by,
          actor_name: (actor && actor.name) || null,
          repo_id,
          concepts_affected: affected,
          description:
            `PII BULK ${action.toUpperCase()} on repository — ${affected} flagged concept(s) processed ` +
            `(scan-free; publish gate satisfied without a new scan)`
        })
        .catch(() => {});
      logger.info('PII repo bulk action', { repo_id, action, affected, actor: by });
      return { ok: true, action, concepts_affected: affected };
    });
  }
  function startRepoBulkPiiJob(repo_id, payload, actor) {
    const action = payload && payload.action;
    if (!REPO_BULK_ACTION_ENUM.includes(action)) {
      throw piiError('VALIDATION_ERROR', "action must be one of 'redact'|'remove'|'accept'", 400);
    }
    const job = bulkPiiJobs.create({ repo_id, action, total: 0, processed: 0 });
    // fire-and-forget worker; every outcome lands ON the job (single producer,
    // constant total, monotonic processed — plain assignments).
    (async () => {
      try {
        const out = await repoBulkAction(repo_id, payload, actor, {
          onProgress: (p) => {
            job.total = p.total;
            job.processed = p.processed;
            bulkPiiJobs.settle(job); // #2481: coalesced mirror of the progress
          }
        });
        job.result = out;
        job.status = 'done';
      } catch (e) {
        job.status = 'failed';
        job.error = (e && e.message) || String(e);
      } finally {
        job.finished_at = new Date().toISOString();
        // #2481: the terminal mirror is awaited so any replica's poll reads the
        // final state (the lease would otherwise read it as failed later).
        if ((await bulkPiiJobs.settle(job, { immediate: true })) === false) {
          logger.warn('OKF bulk PII: terminal state not yet mirrored to the shared doc', { job_id: job.job_id });
        }
        logger.info('PII repo bulk job settled', {
          repo_id,
          action,
          job_id: job.job_id,
          status: job.status,
          total: job.total,
          processed: job.processed
        });
      }
    })();
    return { ...job };
  }

  async function getRepoBulkPiiJob(id) {
    return bulkPiiJobs.get(id);
  }
  async function redactWholeFile(repo_id, concept_id, actor) {
    return withSpan('okf.pii.redactFile', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      span.setAttribute('okf.concept_id', concept_id);
      const doc = await store.findConceptRow(repo_id, concept_id);
      if (!doc) {
        throw piiError('CONCEPT_NOT_FOUND', `Concept '${concept_id}' not found in repo '${repo_id}'`, 404);
      }
      const fm = doc.frontmatter || {};
      const insp = await inspectConcept(repo_id, concept_id, fm, String(doc.body || ''));
      const flaggedSummary = insp.state === 'error' ? null : insp.counts_by_type;
      const updated = await conceptMeta().patchConceptFields(repo_id, concept_id, { body: REDACTED_BODY });
      const resolutions = await appendResolution(doc._key, doc.pii_resolutions, {
        id: newResolutionId(),
        action: 'redact_file',
        type: null,
        where: 'body',
        before: null,
        after: 'REDACTED (whole file)',
        hits_summary: flaggedSummary, // counts only — NFR-P2
        at: new Date().toISOString(),
        actor: (actor && actor.sub) || 'system'
      });
      return finishRemediation(repo_id, concept_id, resolutions, updated, {
        action: 'concept.pii_redact_file',
        actor: (actor && actor.sub) || 'system',
        actor_name: (actor && actor.name) || null,
        description:
          `PII WHOLE-FILE redaction on concept "${concept_id}" — body replaced ` +
          '(frontmatter preserved); flagged before: ' +
          (flaggedSummary ? JSON.stringify(flaggedSummary) : 'unknown')
      });
    });
  }
  async function acknowledgePii(repo_id, acknowledge, actor) {
    return withSpan('okf.pii.acknowledge', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      const repo = await store.getRepoDoc(repo_id);
      if (!repo || repo.deleted_at) {
        throw Object.assign(new Error('Repository ' + repo_id + ' not found'), { code: 'REPO_NOT_FOUND', status: 404 });
      }
      // Count the currently-flagged concepts so the ack carries what was reviewed.
      const flagged = await store.countFlaggedConcepts(repo_id);
      const ts = new Date().toISOString();
      const patch = acknowledge
        ? { pii_ack: { by: (actor && actor.sub) || 'system', at: ts, flagged_concepts: flagged } }
        : { pii_ack: null };
      await store.updateRepoDoc(repo_id, patch);
      await auditService
        .writeAudit({
          actor: (actor && actor.sub) || 'system',
          actor_name: (actor && actor.name) || null,
          action: acknowledge ? 'repo.pii_ack' : 'repo.pii_ack_revoke',
          repo_id,
          flagged_concepts: flagged,
          description: acknowledge
            ? 'Steward acknowledged ' +
              flagged +
              ' PII-flagged concept(s) — the publish gate is waived for reviewed public entities'
            : 'Steward revoked the PII acknowledgement — flagged concepts block publishing again'
        })
        .catch(() => {});
      logger.info('PII acknowledgement ' + (acknowledge ? 'recorded' : 'revoked'), {
        repo_id,
        flagged_concepts: flagged,
        actor: (actor && actor.sub) || 'system'
      });
      return { ok: true, acknowledged: !!acknowledge, flagged_concepts: flagged };
    });
  }
  async function maybeStampRepoPiiAck(repo_id, actor, provenance) {
    const remaining = await ackCurrency.countRepoPiiHits(repo_id);
    if (remaining > 0) return false;
    const ts = new Date().toISOString();
    await store.updateRepoDoc(repo_id, {
      pii_ack: { by: (actor && actor.sub) || 'system', at: ts, flagged_concepts: 0 }
    });
    await auditService
      .writeAudit({
        action: 'repo.pii_ack',
        actor: (actor && actor.sub) || 'system',
        actor_name: (actor && actor.name) || null,
        repo_id,
        flagged_concepts: 0,
        description:
          'PII acknowledgement stamped automatically — ' +
          provenance +
          ' resolved the last flagged concept; the review decision converges on the repo-level ack (#2431)'
      })
      .catch(() => {});
    logger.info('PII repo ack stamped by convergence', {
      repo_id,
      actor: (actor && actor.sub) || 'system',
      via: provenance
    });
    return true;
  }
  async function markRepoPiiScanned(repo_id) {
    return withSpan('okf.pii.markScanned', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      await store.updateRepoDoc(repo_id, {
        pii_scan_status: 'complete',
        pii_scanned_at: new Date().toISOString()
      });
      recordOp('markScanned', 'success');
      logger.info('Repo marked PII-scanned', { repo_id });
    });
  }
  async function assertPiiClean(repo_id) {
    return withSpan('okf.pii.gate', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      const reasons = [];

      // Repo-level scan marker (the unscanned-content guard).
      let scanStatus = 'pending';
      try {
        const repo = await store.getRepoDoc(repo_id);
        scanStatus = (repo && repo.pii_scan_status) || 'pending';
      } catch {
        /* repo missing — the caller enforces existence; gate stays conservative */
      }
      if (scanStatus !== 'complete') {
        reasons.push('repository has not completed a PII scan (pii_scan_status != complete)');
      }

      // Per-concept states.
      const counts = await store.countConceptsByState(repo_id);
      const byState = Object.fromEntries(counts.map((r) => [r.state, r.n]));
      if ((byState.hit || 0) > 0) reasons.push(`${byState.hit} concept(s) with PII hits (pii_state=hit)`);
      if ((byState.error || 0) > 0) reasons.push(`${byState.error} concept(s) with scan errors (pii_state=error)`);

      const blocked = reasons.length > 0;
      span.setAttribute('okf.pii_gate_blocked', blocked);
      recordOp('gate', blocked ? 'blocked' : 'open');
      logger.info('PII publish gate evaluated', { repo_id, blocked, scanStatus, byState });
      return { blocked, reasons };
    });
  }
  async function recordIngestVersion(repo_id, input) {
    return withSpan('okf.pii.recordIngestVersion', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      let uploadedAt = null;
      let hash = null;
      try {
        const fileDoc = await store.getFileDoc(input.file_id);
        if (fileDoc) {
          uploadedAt = fileDoc.uploaded_date || null;
          hash = fileDoc.file_hash || null;
        }
      } catch {
        logger.warn('Ingest version: files doc lookup failed', { file_id: input.file_id });
      }
      // Sanitize curator to {sub, name} — never persist source_ip (code-review fix).
      const curator = input.curator ? { sub: input.curator.sub || null, name: input.curator.name || null } : null;
      const lastIngest = {
        file_id: input.file_id,
        uploaded_at: uploadedAt,
        curator,
        version_id: hash ? `sha256:${String(hash).slice(0, 16)}` : null
      };
      await store.updateRepoDoc(repo_id, { last_ingest: lastIngest });
      recordOp('recordIngestVersion', 'success');
      return lastIngest;
    });
  }
  async function getRepoDocumentReferences(repo_id) {
    const ids = await store.listRepoFileIds(repo_id);
    return ids.map(getDocumentReference).filter(Boolean);
  }
  async function discoverRepoFiles(repo_id) {
    const stamps = ['okf_repo_id', 'repo_id'];
    const byFileId = new Map();
    for (const stamp of stamps) {
      // `stamp` is a module-local constant (never request input), so inlining it
      // into the AQL text is safe; the repo_id VALUE stays a bound parameter.
      for (const f of await store.listFilesByStamp(stamp, repo_id)) {
        if (f && f.file_id && !byFileId.has(f.file_id)) byFileId.set(f.file_id, f);
      }
    }
    // Newest first (FR-3 recordIngestVersion takes sourceFileIds[0] as "the
    // latest file"). ISO-8601 sorts lexicographically; a missing date sorts last.
    const files = [...byFileId.values()].sort((x, y) => {
      const a = String(x.uploaded_date || '');
      const b = String(y.uploaded_date || '');
      if (a === b) return 0;
      return a < b ? 1 : -1;
    });
    const out = [];
    for (const f of files) {
      if (!SCANNABLE_FILE_TYPES.includes(f.file_type)) {
        logger.warn('PII discovery skipped non-text file', { file_id: f.file_id, file_type: f.file_type });
        continue; // zip/pdf/docx are not scanned as raw bytes
      }
      const bytes = await fetchFileBytes(f.file_id); // FAIL-CLOSED: throws on failure
      const text = bytes ? bytes.toString('utf-8') : '';
      out.push({ concept_id: f.file_id, frontmatter: {}, body: text, file_id: f.file_id, file_type: f.file_type });
    }
    return out;
  }
  async function fetchFileBytes(fileId) {
    let res;
    try {
      res = await authedAxiosGet(`${docRepoUrl()}/api/files/${fileId}/view`, { timeout: 30000 });
    } catch (err) {
      const status = err.response && err.response.status;
      logger.warn('Doc-repo view fetch FAILED (fail-closed)', { file_id: fileId, status });
      const e = new Error(`doc-repo view fetch failed (${status || 'network'})`);
      e.code = 'DOCREPO_FETCH_ERROR';
      throw e;
    }
    const b64 = res.data && res.data.data && res.data.data.base64;
    if (typeof b64 !== 'string' || b64.length === 0) {
      logger.warn('Doc-repo view returned no base64 (fail-closed)', { file_id: fileId });
      const e = new Error('doc-repo view returned no base64');
      e.code = 'DOCREPO_FETCH_ERROR';
      throw e;
    }
    return Buffer.from(b64, 'base64');
  }
  async function listRepoConceptIds(repo_id) {
    if (!repo_id) return [];
    const rows = await store.listConceptIds(repo_id);
    // Tolerate both the projection (bare strings) and a full-doc return.
    return rows.map((r) => (r && typeof r === 'object' ? r.concept_id : r)).filter((c) => typeof c === 'string');
  }
  async function scanRepoConceptWithRetry(repo_id, concept_id, meta) {
    let row = await scanConcept(repo_id, concept_id, meta.frontmatter || {}, meta.body || '');
    for (let attempt = 1; attempt <= CONCEPT_RETRY_ATTEMPTS && row.pii_state === 'error'; attempt += 1) {
      logger.warn('PII concept rescan: scan errored, retrying past a likely worker respawn', {
        repo_id,
        concept_id,
        attempt,
        reason: row.error || row.pii_scan_error || null
      });
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, conceptRetryPauseMs() * attempt);
        if (timer.unref) timer.unref();
      });
      row = await scanConcept(repo_id, concept_id, meta.frontmatter || {}, meta.body || '');
    }
    if (row.pii_state === 'error') {
      logger.error('PII concept rescan: still errored after retries', {
        repo_id,
        concept_id,
        attempts: CONCEPT_RETRY_ATTEMPTS,
        reason: row.error || row.pii_scan_error || null
      });
    }
    return row;
  }

  async function scanRepoConcepts(repo_id, opts = {}) {
    return withSpan('okf.pii.scanRepoConcepts', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      const conceptIds = await listRepoConceptIds(repo_id);
      const total = conceptIds.length;
      logger.info('PII concept rescan started', { repo_id, scan_key: opts.scanKey || null, concepts: total });

      // Progress rides the placeholder doc so the poll renders a REAL bar
      // (throttled — 141 writes would hammer the DB).
      const PROGRESS_WRITE_MIN_MS = 2000;
      let lastProgressWrite = 0;
      const report = async (done) => {
        if (!opts.reportProgress) return;
        const now = Date.now();
        if (now - lastProgressWrite < PROGRESS_WRITE_MIN_MS) return;
        lastProgressWrite = now;
        await opts.reportProgress({ phase: 'scanning', done, total }).catch((e) => {
          logger.warn('pii.concept_rescan.progress_write_failed', { repo_id, error: e.message });
        });
      };

      const results = [];
      let done = 0;
      for (const concept_id of conceptIds) {
        let row;
        try {
          const meta = await conceptMeta().getConceptMeta(repo_id, concept_id);
          if (!meta) {
            // The row vanished between enumeration and load — nothing to scan,
            // and nothing to write. Counted honestly, never as a clean pass.
            logger.warn('PII concept rescan: meta row missing', { repo_id, concept_id });
            row = { concept_id, pii_state: null, skipped: 'CONCEPT_NOT_FOUND' };
          } else {
            row = await scanRepoConceptWithRetry(repo_id, concept_id, meta);
          }
        } catch (err) {
          // scanConcept itself only throws on a persistence failure. Record it
          // as an errored concept and keep going — one bad row must not
          // abandon the other 140.
          logger.error('PII concept rescan: concept threw', { repo_id, concept_id, error: err.message });
          row = { concept_id, pii_state: 'error', error: err.code || err.message };
        }
        results.push({
          concept_id: row.concept_id,
          pii_state: row.pii_state,
          pii_hits_summary: row.pii_hits_summary || null,
          // #2516 — WHY a whole-concept accept did not apply on this row
          // ('legacy': the entry predates content pinning; 'edited': a pin
          // that no longer matches). The tally and the guard consume it.
          ...(row.accept_void ? { accept_void: row.accept_void } : {}),
          // Carried so the tally can count vanished rows honestly (never as a
          // clean pass) — and so the client can see WHICH concept was skipped.
          ...(row.skipped ? { skipped: row.skipped } : {})
        });
        done++;
        await report(done);
      }

      const scanned = results.filter((r) => r.pii_state === 'clean' || r.pii_state === 'hit').length;
      const tally = {
        repo_id,
        scanned,
        clean: results.filter((r) => r.pii_state === 'clean').length,
        hit: results.filter((r) => r.pii_state === 'hit').length,
        // #2516 — how many of those hits a whole-concept accept void explains:
        // 'legacy' (the entry predates #2245 pinning and suppresses nothing —
        // a deterministic ledger transition, not a degraded scanner) vs
        // 'edited' (content moved under a reviewed pin). The run doc and the
        // poll response carry the tally verbatim, so both surfaces get the
        // breakdown for free.
        legacy_voided: results.filter((r) => r.pii_state === 'hit' && r.accept_void === ACCEPT_VOID_LEGACY).length,
        edited_voided: results.filter((r) => r.pii_state === 'hit' && r.accept_void === ACCEPT_VOID_EDITED).length,
        error: results.filter((r) => r.pii_state === 'error').length,
        missing: results.filter((r) => r.skipped === 'CONCEPT_NOT_FOUND').length,
        results
      };

      if (scanned === 0) {
        const err = new Error(
          `PII rescan examined no concepts for repo ${repo_id} (${total} enumerated, ` +
            `${tally.error} errored, ${tally.missing} missing) — the repository was NOT marked PII-scanned`
        );
        err.code = 'PII_SCAN_NOTHING_SCANNED';
        err.status = 400;
        err.details = tally;
        throw err;
      }

      // THE TALLY GUARD (#2430): a completed pass that flags an implausible
      // share of the repository is not evidence — it is a degraded scanner (or
      // a mid-run accept-ledger race) being attested as compliance. Refuse the
      // PASS: no stamp (the line below never runs), the run doc lands 'failed'
      // carrying the tally (beginRepoConceptScan's catch serialises err.details),
      // and the operator re-runs. The verdicts themselves stay on the rows —
      // the guard questions the PASS, not the per-concept scanner.
      //
      // #2516 — the clamp counts only the hits NO LEGACY accept void explains.
      // A pre-#2245 whole-concept entry suppresses nothing BY CONSTRUCTION, so
      // a rescan re-flagging every concept it sat on is a deterministic ledger
      // transition the service already recognises per concept — not a degraded
      // scanner or a ledger race. Those passes complete as they did before the
      // guard existed: pass stamped, the publish gate stays blocked on the hit
      // rows, the steward re-accepts (one click, now durable). #2430's own
      // incident was exactly this path. (EDITED voids — content moved under a
      // reviewed pin — still count toward the clamp.) With the exclusion, a
      // pass dominated by legacy voids cannot refuse at all, so it needs no
      // separate refusal code; the remaining refusal is the genuinely
      // implausible tally, where the clamp hint is the right advice again.
      const clamp = hitRatioClamp();
      const floor = clampMinScanned();
      const unexplained = tally.hit - tally.legacy_voided;
      if (scanned >= floor && unexplained / scanned > clamp) {
        logger.error('PII concept rescan: tally guard tripped', {
          repo_id,
          scan_key: opts.scanKey || null,
          hit: tally.hit,
          legacy_voided: tally.legacy_voided,
          unexplained,
          scanned,
          clamp,
          floor,
          clamp_env: 'PII_SCAN_HIT_RATIO_CLAMP',
          floor_env: 'PII_SCAN_CLAMP_MIN_SCANNED'
        });
        const err = new Error(
          'PII rescan refused: unexplained hits ' +
            unexplained +
            '/' +
            scanned +
            ' for repo ' +
            repo_id +
            ' (unexplained ratio ' +
            (unexplained / scanned).toFixed(3) +
            ' > clamp ' +
            clamp +
            (tally.legacy_voided
              ? '; ' + tally.legacy_voided + ' of the raw ' + tally.hit + ' hits are pre-pin accept voids'
              : '') +
            ') — the pass is refused (PII_SCAN_FAILED) and the repository is NOT marked PII-scanned. ' +
            'To tune: PII_SCAN_HIT_RATIO_CLAMP (the refused share, default 0.5) and ' +
            'PII_SCAN_CLAMP_MIN_SCANNED (the floor below which the guard stays silent, default 20)'
        );
        err.code = 'PII_SCAN_FAILED';
        err.status = 503;
        err.details = tally;
        throw err;
      }

      // Only a scan that actually examined concepts may attest compliance.
      await markRepoPiiScanned(repo_id);
      tally.gate = await assertPiiClean(repo_id);
      span.setAttribute('okf.pii_scanned', scanned);
      span.setAttribute('okf.pii_error', tally.error);
      recordOp('scanRepoConcepts', tally.error > 0 ? 'error' : 'ok');
      logger.info('PII concept rescan finished', {
        repo_id,
        scan_key: opts.scanKey || null,
        scanned,
        clean: tally.clean,
        hit: tally.hit,
        legacy_voided: tally.legacy_voided,
        edited_voided: tally.edited_voided,
        error: tally.error,
        missing: tally.missing
      });
      return tally;
    });
  }
  const conceptScanInFlight = new Map();

  /**
   * The 409 both the in-process guard and the store claim answer with: the
   * client adopts the running scan's key and resumes polling it.
   * @param {string} scan_key the running scan's key
   * @returns {Error} the PII_SCAN_IN_FLIGHT error
   */
  function piiScanInFlightError(scan_key) {
    const err = new Error('a concept PII rescan is already running for this repository');
    err.code = 'PII_SCAN_IN_FLIGHT';
    err.status = 409;
    // The error-handler serializes `details` for client errors.
    err.details = { scan_key: scan_key || null };
    return err;
  }

  /**
   * Take the store claim for a repo's concept rescan (#2816). The save on a
   * fresh key IS the atomic step: a racing replica's save is refused, and the
   * held claim's lease decides between "wait" (409 with the held scan's key)
   * and "steal" (the holder stopped renewing; the claim is removed and taken
   * again).
   * @param {string} repo_id
   * @param {{scan_key: string, actor: object}} run the scan the claim names
   */
  async function takeRepoConceptScanClaim(repo_id, { scan_key, actor }) {
    const claim = {
      repo_id,
      kind: 'concept_scan_claim',
      scan_key,
      created_at: new Date().toISOString(),
      created_by: (actor && actor.sub) || 'system',
      liveness: runLease.leaseStamp()
    };
    if (await store.saveScanClaim(claim)) return;
    // Held. A FRESH FOREIGN claim means a live holder — wait (409, adopt).
    const held = await store.getScanClaim(repo_id);
    if (held && runLease.isLeaseFresh(held.liveness, LEASE_FRESH_MS)) throw piiScanInFlightError(held.scan_key);
    // The steal. It matched nothing (the holder refreshed between the read and
    // the steal, or the claim vanished under us): answer with what the store
    // last said held the repo.
    const reaped = await store.stealScanClaim(repo_id, runLease.leaseStaleBefore(LEASE_FRESH_MS));
    if (!reaped) throw piiScanInFlightError(held && held.scan_key);
    // The re-take. A conflict here means another replica re-took between the
    // steal and the save — its claim names the holder to adopt.
    if (await store.saveScanClaim({ ...claim, liveness: runLease.leaseStamp() })) return;
    const retaken = await store.getScanClaim(repo_id);
    throw piiScanInFlightError(retaken && retaken.scan_key);
  }

  /**
   * Release the store claim at the scan's terminal state. Only the claim
   * naming OUR scan is removed (a peer may have taken it over).
   * @param {string} repo_id
   * @param {string} scan_key
   */
  function releaseRepoConceptScanClaim(repo_id, scan_key) {
    return Promise.resolve(store.releaseScanClaim(repo_id, scan_key)).catch(() => {});
  }

  /**
   * ASYNC entry point (202 + poll). Mint the run key, persist the 'running'
   * placeholder, detach the worker, hand the caller the key.
   * @returns {Promise<{scan_key: string, done: Promise}>}
   */
  async function beginRepoConceptScan(repo_id, opts = {}) {
    await store.ensureScanRuns();
    const inflight = conceptScanInFlight.get(repo_id);
    if (inflight) throw piiScanInFlightError(inflight);
    const scanKey = `p${Date.now()}-${randomUUID().slice(0, 6)}`;
    await takeRepoConceptScanClaim(repo_id, { scan_key: scanKey, actor: opts.actor });
    conceptScanInFlight.set(repo_id, scanKey);
    const placeholder = {
      _key: scanKey,
      repo_id,
      kind: 'concept_scan',
      status: 'running',
      created_at: new Date().toISOString(),
      created_by: (opts.actor && opts.actor.sub) || 'system',
      progress: { phase: 'starting', done: 0, total: 0 },
      // #2482 — the lease: a peer replica sees this stamp and waits instead
      // of reaping the scan.
      liveness: runLease.leaseStamp()
    };
    try {
      await store.saveScanRun(placeholder);
    } catch (e) {
      // The lock is set BEFORE this awaited save — leaking it would wedge the
      // repo behind a permanent PII_SCAN_IN_FLIGHT with no doc behind the key.
      conceptScanInFlight.delete(repo_id);
      await releaseRepoConceptScanClaim(repo_id, scanKey);
      throw e;
    }
    // The heartbeat keeps the lease fresh for as long as the scan runs — on
    // the run doc AND on the claim.
    const releaseHeartbeat = await store.startScanHeartbeat(scanKey, repo_id, LEASE_HEARTBEAT_MS);
    logger.info('PII concept rescan queued', { repo_id, scan_key: scanKey, actor: placeholder.created_by });

    // Progress reports land in the placeholder doc (throttled, never fatal).
    const PROGRESS_WRITE_MIN_MS = 2000;
    let lastProgressWrite = 0;
    const reportProgress = async (progress) => {
      const now = Date.now();
      if (now - lastProgressWrite < PROGRESS_WRITE_MIN_MS) return;
      lastProgressWrite = now;
      await store.updateScanRunProgress(scanKey, { progress, updated_at: new Date().toISOString() }).catch((e) => {
        logger.warn('pii.concept_rescan.progress_write_failed', { repo_id, scan_key: scanKey, error: e.message });
      });
    };

    const done = scanRepoConcepts(repo_id, { ...opts, scanKey, reportProgress })
      .then(async (tally) => {
        const doc = {
          ...placeholder,
          ...tally,
          status: 'complete',
          // #2482 — a terminal doc carries no lease: the scan is over.
          liveness: null,
          progress: { phase: 'complete', done: tally.scanned + tally.missing, total: tally.results.length },
          completed_at: new Date().toISOString()
        };
        await store.replaceScanRun(scanKey, doc);
        return doc;
      })
      .catch(async (e) => {
        // The placeholder MUST reach a terminal state or the poll spins on
        // 'running' forever. Keep the mint time (created_at is the scan's
        // identity) and never leak a numeric driver code (the Arango driver
        // sets e.code=409 on write conflicts, which would mask PII_SCAN_
        // NOTHING_SCANNED).
        const code = typeof e.code === 'string' && e.code ? e.code : 'PII_SCAN_FAILED';
        const failDoc = {
          ...placeholder,
          status: 'failed',
          // #2482 — no lease on a terminal doc.
          liveness: null,
          error: { code, message: e.message },
          ...(e.details ? { tally: e.details } : {}),
          completed_at: new Date().toISOString()
        };
        await store.replaceScanRun(scanKey, failDoc).catch((dbErr) => {
          logger.error('pii.concept_rescan.fail_persist_failed', {
            repo_id,
            scan_key: scanKey,
            error: dbErr.message
          });
        });
        throw e;
      })
      .finally(() => {
        conceptScanInFlight.delete(repo_id);
        releaseHeartbeat();
        // The claim's terminal release (#2816): the repo is scannable again,
        // on every replica.
        releaseRepoConceptScanClaim(repo_id, scanKey);
      });
    done.catch((e) =>
      logger.error('pii.concept_rescan.async_failed', { repo_id, scan_key: scanKey, error: e.message })
    );
    return { scan_key: scanKey, done };
  }
  async function getRepoConceptScan(repo_id, scan_key) {
    if (conceptScanInFlight.get(repo_id) === scan_key) {
      // The live envelope carries the persisted progress so the UI's bar moves;
      // the doc may briefly predate the first report.
      const live = await store.getScanRun(scan_key).catch(() => null);
      return {
        repo_id,
        scan_key,
        status: 'running',
        progress: (live && live.progress) || { phase: 'starting', done: 0, total: 0 }
      };
    }
    let doc;
    try {
      doc = await store.getScanRun(scan_key);
    } catch {
      const err = new Error(`PII concept scan ${scan_key} not found`);
      err.code = 'PII_SCAN_NOT_FOUND';
      err.status = 404;
      throw err;
    }
    if (doc.repo_id !== repo_id || doc.kind === 'concept_scan_claim') {
      // A claim doc is internal bookkeeping (and its key is guessable): the
      // poll answers for RUN docs only.
      const err = new Error(`PII concept scan ${scan_key} not found for repo ${repo_id}`);
      err.code = 'PII_SCAN_NOT_FOUND';
      err.status = 404;
      throw err;
    }
    if (doc.status === 'running') {
      // #2482 — a FRESH FOREIGN lease means another replica holds this scan:
      // its in-process lock is not ours, so the 'no live lock' rule below
      // would reap a LIVE peer. Wait for the holder instead.
      if (runLease.isLeaseFresh(doc.liveness, LEASE_FRESH_MS)) {
        return {
          repo_id,
          scan_key,
          status: 'running',
          progress: doc.progress || { phase: 'starting', done: 0, total: 0 }
        };
      }
      // A 'running' DOC with no live lock is an orphan — the worker died
      // without its terminal write. Reap lazily so the poll TERMINATES with
      // the truth instead of spinning forever on a ghost.
      const failDoc = {
        ...doc,
        status: 'failed',
        error: {
          code: 'PII_SCAN_INTERRUPTED',
          message: 'the rescan was interrupted (worker died or the server restarted) — start a new one'
        }
      };
      await store.replaceScanRun(doc._key, failDoc).catch(() => {});
      return { repo_id, scan_key, status: 'failed', error: failDoc.error };
    }
    // #2482 — the lease stamp never leaves the host.
    return runLease.stripLease(doc);
  }
  async function sweepInterruptedScans() {
    const swept = await store.sweepRunningScans();
    // #2816 — the claim half: a claim whose holder is gone leaves the repo
    // wedged behind a PII_SCAN_IN_FLIGHT nobody will answer. Same reap rule;
    // a live holder's claim is left alone.
    const claims = await store.sweepScanClaims(runLease.leaseStaleBefore(LEASE_FRESH_MS));
    if (swept > 0 || claims > 0) {
      logger.warn('pii.concept_rescan.boot_sweep', { swept, claims });
    }
    return swept;
  }
  // ackCurrency passthroughs — resolved AT CALL time (tests mock the module)
  const svc = {
    isRepoPiiAckCurrent: (...a) => ackCurrency.isRepoPiiAckCurrent(...a),
    isRepoPiiAckCurrentForRepo: (...a) => ackCurrency.isRepoPiiAckCurrentForRepo(...a),
    countRepoPiiHits: (...a) => ackCurrency.countRepoPiiHits(...a),
    findingsSignature,
    listResolutions,
    subtractAccepted,
    upsertPiiState,
    scanConcept,
    inspectConcept,
    remediatePii,
    acceptPii,
    fileActionPii,
    repoBulkAction,
    startRepoBulkPiiJob,
    getRepoBulkPiiJob,
    redactWholeFile,
    assertPiiClean,
    markRepoPiiScanned,
    recordIngestVersion,
    getDocumentReference,
    getRepoDocumentReferences,
    discoverRepoFiles,
    fetchFileBytes,
    flattenFrontmatter,
    acknowledgePii,
    listRepoConceptIds,
    scanRepoConcepts,
    beginRepoConceptScan,
    getRepoConceptScan,
    sweepInterruptedScans,
    conceptRetryPauseMs,
    hitRatioClamp,
    clampMinScanned,
    buildScanError,
    sanitizeScanErrorText,
    operativeVoidedWildcard,
    locateSpan,
    spliceFrontmatter,
    fmSegments,
    setAtPath,
    countByType,
    piiError,
    isSuppressingAccept,
    newResolutionId
  };
  return svc;
}

module.exports = {
  flattenFrontmatter,
  countByType,
  sanitizeScanErrorText,
  buildScanError,
  isSuppressingAccept,
  operativeVoidedWildcard,
  subtractAccepted,
  locateSpan,
  fmSegments,
  setAtPath,
  spliceFrontmatter,
  newResolutionId,
  piiError,
  getDocumentReference,
  createPiiService
};
