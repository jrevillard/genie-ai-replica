'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The ingest domain (MR 4m of the hexagonal carry-over, #2711 — carried
// verbatim from services/ingest-service.js): the write-side orchestrator
// (Story 2.9.1, gap G1 — ADR-okf-021 §2.3 steps 4a–4f). Every storage
// effect crosses the ingest-store port; the bundle unzip crosses the
// zip-intake adapter (RAW parse errors rethrow — the duplicate-entry
// mapping is the domain's); the parse/conformance/meta/PII/curation
// siblings, the identity grammar, the slug SSOT, the split engine, the
// ceiling, the audit and the doc-repo HTTP legs arrive as injected
// deps; the env knobs, the meter and the constants are the shim's
// wiring.

const { assertPort } = require('../port-check');

const { PORT_MEMBERS } = require('../../ports/ingest-store');
const { RESERVED_NON_CONCEPT_BASENAMES, isRootConceptId } = require('../repository/okf-vocabulary');
const { dirnamePosix, supersededByCandidates } = require('../repository/path-resolution');

/** Caller-supplied labels with an ACL prefix are NEVER trusted — the
 * orchestrator is the sole injector (a caller must not re-scope concepts). */
const ACL_LABEL_RE = /^t:|^r:|^d:/i;

class IngestError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Sole ACL injector (D-A): t: and d: carry the repo domain in v1 (no tenant
 * field exists; 6.1b's resolver owns per-axis derivation later); r: pins the
 * repo. Lowercase prefixes, case-sensitive — dataprep's pinned boundary. */
function deriveAclLabels(repo) {
  return [`t:${repo.domain}`, `r:${repo.repo_id}`, `d:${repo.domain}`];
}

/** Duplicate entry names in a bundle's central directory (crafted by foreign
 * zip tools; adm-zip's own writer dedups) — an ambiguous bundle is rejected,
 * never silently disambiguated. Pure, exported for unit tests. */
function findDuplicateEntryNames(entryNames) {
  return [...new Set(entryNames.filter((n, i) => entryNames.indexOf(n) !== i))];
}

/**
 * The ingest service factory (MR 4m). One factory per process;
 * src/host/composition.js owns the wiring.
 */
function createIngestService(deps) {
  const {
    store,
    parseZip,
    parserService,
    conformanceService,
    conceptMetaService,
    piiService,
    repositoryService,
    typeInference,
    auditService,
    workingGraphName,
    llmCuration,
    crawlIdentity,
    slugify,
    splitConceptBody,
    partPath,
    maxConceptDocChars,
    conceptTooLargeError,
    stringify,
    runPool,
    recordOp,
    withSpan,
    logger,
    config,
    crawlHelpers,
    maxConceptsFromEnv,
    maxZipBytesFromEnv,
    importConcurrency,
    piiWebConcurrency,
    enqueueTimeoutMs,
    docRepoClient,
    cores
  } = deps;
  assertPort(store, 'ingest-store', PORT_MEMBERS);
  const { conceptPathForUrl, deriveTitleFromUrl, deriveTitleFromBody, cleanTitle } = crawlIdentity;

  /**
   * Label composition — the SINGLE AUTHORITY (David's labels-reach-RAG fix,
   * 2026-09-05): the worker POSTs meta.ingest_labels to dataprep as fileLabels
   * (LLM labeling context + fallback + chunk finalization), so BOTH write paths
   * must compose through here:
   *   - import (4b upsert), and
   *   - concept patch (patchConceptMeta recomputes on every fm change).
   * Invariants preserved: ACL set FIRST (t:/r:/d: from the repo), caller labels
   * after (ACL-prefixed + mint-shaped entries stripped + warned — sole-injector
   * invariant), the STRICT okf:v<N> tag LAST (corrupted tags never trusted),
   * dedupe preserving first occurrence.
   * @param {object} repo the okf_repositories doc (domain/repo_id/okf_tag)
   * @param {string[]} [callerLabels] frontmatter/incoming labels (display set)
   * @returns {string[]} the composed ingest_labels
   */
  function composeIngestLabels(repo, callerLabels) {
    const acl = deriveAclLabels(repo);
    const okfTag = typeof repo.okf_tag === 'string' && /^okf:v\d+$/.test(repo.okf_tag) ? repo.okf_tag : null;
    const raw = Array.isArray(callerLabels) ? callerLabels.filter((l) => typeof l === 'string') : [];
    const stripped = raw.filter((l) => ACL_LABEL_RE.test(l) || /^okf:v\d+/i.test(l));
    if (stripped.length > 0) {
      logger.warn('Caller-supplied ACL/version-tag labels stripped (sole-injector invariant)', {
        repo_id: repo.repo_id,
        stripped
      });
    }
    const caller = raw.filter((l) => !ACL_LABEL_RE.test(l) && !/^okf:v\d+/i.test(l));
    const out = [];
    const seen = new Set();
    for (const label of [...acl, ...caller, ...(okfTag ? [okfTag] : [])]) {
      if (!seen.has(label)) {
        seen.add(label);
        out.push(label);
      }
    }
    return out;
  }

  /** Collision-free slug per batch (review fix): an empty slug (non-Latin) or an
   * in-batch duplicate gets a '-' + 8-hex content-hash suffix; identical title
   * AND body (hash collision too) falls back to a numeric tiebreaker. */
  function uniquifySlug(base, body, seen) {
    let slug = base;
    if (!slug || seen.has(slug)) {
      const hash8 = conceptMetaService.contentHash(body).slice(0, 8);
      slug = `${slug || 'concept'}-${hash8}`;
      for (let n = 2; seen.has(slug); n += 1) slug = `${base || 'concept'}-${hash8}-${n}`;
    }
    seen.add(slug);
    return slug;
  }

  /**
   * Split every concept document that exceeds the ceiling, in place, before the
   * concept cap is checked.
   *
   * Ordering matters: this runs BEFORE `TOO_MANY_CONCEPTS` so a large import that
   * expands past the cap fails loudly and early, rather than silently growing the
   * corpus. A document that cannot be split without damaging it (measured: one
   * Wikipedia page carries a single 315k-character section) is rejected with the
   * section size named, because hard-wrapping mid-sentence would produce a worse
   * document than the one we refused.
   *
   * @param {Array<{concept_id: string|null, path: string, frontmatter: object, body: string}>} rawInputs
   * @returns {{inputs: Array, splits: Array<{from: string, into: number, chars: number}>}}
   */
  function applyDocumentCeiling(rawInputs) {
    const ceiling = maxConceptDocChars();
    const inputs = [];
    const splits = [];

    for (const raw of rawInputs) {
      const body = raw.body || '';
      if (body.length <= ceiling) {
        inputs.push(raw);
        continue;
      }
      const result = splitConceptBody(body, ceiling);
      if (result.unsplittable) {
        // The shared refusal (concept-ceiling): the editor save and the publish
        // gate answer the same question with the same code, so a curator who
        // meets it in one surface recognises it in the others. The import path
        // keeps its 400 (a malformed IMPORT is a bad request); the two write
        // paths use 409 (a well-formed write that conflicts with the state it
        // targets).
        const err = conceptTooLargeError({
          label: `concept "${raw.path}"`,
          chars: body.length,
          ceiling,
          remedy:
            `It cannot be split without losing content: ${result.reason}. ` +
            "Shorten the source, or raise OKF_MAX_CONCEPT_DOC_CHARS if the served model's " +
            'context window allows a larger document.'
        });
        err.status = 400;
        throw err;
      }
      result.parts.forEach((part, i) => {
        inputs.push({
          concept_id: i === 0 ? raw.concept_id : null,
          path: partPath(raw.path, i),
          // W4.1: the §6 dir is the intake's knowledge — a rebuilt part that
          // dropped it would persist dir='' for a foldered concept, silently
          // (the standing property of this field-by-field rebuild: it already
          // dropped provenance the same way).
          dir: raw.dir,
          frontmatter: raw.frontmatter,
          body: part
        });
      });
      splits.push({ from: raw.path, into: result.parts.length, chars: body.length });
    }

    // The ceiling rides the result: the split-log line below must name the SAME
    // number the gate enforced, not a second ladder run.
    return { inputs, splits, ceiling };
  }

  /** Explicit concepts[] input → parse inputs (path from explicit path, else the
   * frontmatter title slug, else an index — concept_id derives concepts/<slug>). */
  function normalizeInputs(input) {
    const { concepts } = input || {};
    if (Array.isArray(concepts) && concepts.length > 0) {
      const seen = new Set();
      return concepts.map((c, i) => {
        const fm = c.frontmatter || {};
        const body = c.body || '';
        const name = c.path || fm.title || `concept-${i + 1}`;
        const base = name.includes('.md') ? name.replace(/\.md$/, '') : slugify(name);
        return {
          concept_id: null,
          path: `${uniquifySlug(base, body, seen)}.md`,
          // W4.1: the AUTHORIAL path's containing directory — the flattened
          // `path` above is presentation, the dir is the §6 anchor. Derived
          // from c.path ONLY: a title fallback is a display string, and a
          // '/' in a title would mint a wrong directory.
          dir: c.path ? dirnamePosix(c.path) : '',
          frontmatter: fm,
          body
        };
      });
    }
    return null; // file_ids/discover handled by the caller (async fetch)
  }

  /** Serialize concept input back to .md via gray-matter's js-yaml engine
   * (review fix — live-confirmed corruption: the hand-rolled line emitter
   * produced invalid YAML the moment a value carried a colon/quote, so 4a
   * re-parse threw PARSE_ERROR 400 mid-batch). Empty frontmatter emits NO block
   * (verified) — a stored file's own frontmatter stays intact for 4a to lift. */
  function markdownFor(input) {
    return stringify(input.body || '', input.frontmatter || {});
  }

  /** OKF bundle zip intake (Story 2.9.5 contract, pulled into 2.9.1 by the
   * 2026-08-16 directive): a bundle IS a zip of `.md` concept files. Server-side
   * unzip → one raw input per entry; each entry's own frontmatter is lifted by
   * the 4a parser (frontmatter:{} + body passthrough — markdownFor emits no
   * block for empty fm, keeping the stored .md byte-faithful). Guards: .md-only
   * entries, junk filtered, duplicate rejection, entry cap, decompressed-size
   * cap (zip bomb).
   * @throws IngestError BAD_ZIP | VALIDATION_ERROR | TOO_MANY_CONCEPTS | ZIP_TOO_LARGE (400) */
  async function zipToRawInputs(zipBase64, maxConcepts, bundleName) {
    // adm-zip >= 0.6 rejects duplicate entry names AT PARSE TIME (the writer
    // still dedups, so the only producer of such bundles is external tooling —
    // python zipfile et al.). The parse error therefore carries the ambiguity
    // signal, and the D-V3 contract (refuse with the names called out, as a
    // VALIDATION_ERROR distinct from an unreadable zip) is honoured by mapping
    // the parser's rejection onto the same IngestError the in-service guard
    // (kept as defense-in-depth) raises. The parser may throw a bare array of
    // errors, so the message extraction accepts both shapes.
    const parseErrMessage = (err) =>
      Array.isArray(err) ? err.map((e) => e && e.message).join('; ') : err && err.message;
    let entries;
    try {
      entries = await parseZip(zipBase64);
    } catch (err) {
      // The duplicate-entry AMBIGUITY signal arrives structured (dupNames) —
      // the zip-intake adapter owns adm-zip and extracts it; the domain owns
      // the D-V3 vocabulary decision (VALIDATION_ERROR vs BAD_ZIP).
      const dupNames = err && err.dupNames;
      if (dupNames && dupNames.length > 0) {
        throw new IngestError(
          'VALIDATION_ERROR',
          `bundle zip contains duplicate concept entries: ${[...new Set(dupNames)].join(', ')}`,
          400
        );
      }
      const msg = parseErrMessage(err);
      throw new IngestError('BAD_ZIP', `bundle zip could not be read: ${msg}`, 400);
    }
    const kept = entries.filter((e) => {
      if (e.isDirectory || !e.entryName.endsWith('.md') || e.entryName.startsWith('__MACOSX/')) return false;
      const base = e.entryName.split('/').pop();
      if (base.startsWith('.')) return false;
      // W3.1 (#3288, SPEC §3.1): the reserved non-concept basenames (log.md at
      // EVERY level) drop silently — never a concept, never an error; a zip of
      // nothing but reserved files refuses below as empty. The set lives in
      // the vocabulary leaf (okf-vocabulary.js) beside index.md's identity rule.
      if (RESERVED_NON_CONCEPT_BASENAMES.includes(base.toLowerCase())) return false;
      return true;
    });
    entries = kept;
    if (entries.length === 0) {
      throw new IngestError('VALIDATION_ERROR', 'bundle zip contains no .md concept files', 400);
    }
    // Input integrity (design addendum D-V3): a duplicate .md entry path makes
    // the bundle AMBIGUOUS — which copy is the concept? Reject loudly instead of
    // silently inventing a suffixed second concept.
    const dupes = findDuplicateEntryNames(entries.map((e) => e.entryName));
    if (dupes.length > 0) {
      throw new IngestError(
        'VALIDATION_ERROR',
        `bundle zip contains duplicate concept entries: ${dupes.join(', ')}`,
        400
      );
    }
    if (entries.length > maxConcepts) {
      throw new IngestError(
        'TOO_MANY_CONCEPTS',
        `bundle zip contains ${entries.length} concepts; the cap is ${maxConcepts} (OKF_INGEST_MAX_CONCEPTS)`,
        400
      );
    }
    const maxZipBytes = maxZipBytesFromEnv();
    const seen = new Set();
    const inputs = [];
    let totalBytes = 0;
    for (const e of entries) {
      const text = e.getData();
      totalBytes += text.length;
      if (totalBytes > maxZipBytes) {
        throw new IngestError(
          'ZIP_TOO_LARGE',
          `bundle zip decompresses beyond the ${maxZipBytes}-byte cap (OKF_INGEST_MAX_ZIP_BYTES)`,
          400
        );
      }
      // The concept id comes from the entry's BASENAME, never the zip's internal
      // folder path: a bundle stored under `kenya-okf/concepts/…` used to mint
      // ids WITH slashes, which crashed dataprep's file save (nested dirs) and
      // poisoned chunk/graph keys. Folder structure is presentation, not
      // identity — bare slugs match the editor-created convention.
      // (Live-caught 2026-08-30: "Kenya Government Services" imported from a
      // foldered zip drained 0/6 concepts and its publish was gate-blocked.)
      const base = e.entryName.split('/').pop().replace(/\.md$/, '');
      inputs.push({
        concept_id: null,
        path: `${uniquifySlug(base, text, seen)}.md`,
        // W4.1: the zip's internal folder is the containing directory (§6 rule
        // 3) — carried even though the path flattens to the basename.
        dir: dirnamePosix(e.entryName),
        frontmatter: {},
        body: text,
        // PROVENANCE (OKF standard — David's completeness review, 2026-09-08):
        // the zip path injected NO source, leaving every bundle concept
        // provenance-less. The bundle stamp rides the input; _importOneConcept
        // applies it only when the concept has no authorial sources.
        provenance: bundleName ? { kind: 'bundle', resource: String(bundleName) } : null
      });
    }
    return inputs;
  }

  /**
   * Execute the write-side ingest sequence for a repo's concepts.
   * @param {string} repo_id
   * @param {object} input { zip: base64 } (bundle zip of .md — 2.9.5 contract)
   *        OR { concepts: [{frontmatter?, body, path?}] } OR { file_ids: [...] }
   *        OR { discover: true } (+ optional labels[])
   * @param {object} actor { sub, name?, source_ip? }
   * @returns {Promise<object>} summary (see AC 1)
   */

  /**
   * !1080 — state the lane capacity an import actually got, once per import.
   *
   * The pairing rule (import concurrency <= the PII sidecar's worker count) was
   * prose in a comment nobody reads, so a deployment running 4 import lanes
   * against 2 sidecar workers just queues at the sidecar — more latency, no more
   * throughput — with nothing in the logs to show it. Raising one knob without
   * the other was invisible; this makes it visible at import start.
   *
   * PII_WEB_CONCURRENCY is read from THIS process's env only so the two can be
   * compared in one line. It is not set on okf-server (it belongs to the sidecar
   * service), so it is normally absent and reported as "unknown" — which is
   * itself the signal that the operator never set it on both ends.
   */
  function _logLaneCapacity(repoId, conceptCount) {
    const lanes = importConcurrency();
    // The pairing half of the lane log (injected like the other env knobs —
    // the value belongs to the pii-service deployment; the shim reads it).
    const sidecar = piiWebConcurrency();
    const paired = sidecar ? lanes <= parseInt(sidecar, 10) : null;
    logger.info('OKF import lane capacity', {
      repo_id: repoId,
      concepts: conceptCount,
      import_concurrency: lanes,
      pii_web_concurrency: sidecar || 'unset (set it on the pii-service too)',
      // false = import lanes exceed the sidecar's scan capacity. Not an error:
      // extra lanes queue rather than fail, so this is a WARN to make the
      // throughput ceiling visible instead of silently paid in latency.
      paired,
      cores,
      suggestion:
        sidecar && !paired
          ? `raise PII_WEB_CONCURRENCY to >= ${lanes} on the pii-service, or lower OKF_IMPORT_CONCURRENCY`
          : 'rule of thumb: both ≈ min(16, cores / 2)'
    });
    return lanes;
  }

  /**
   * The per-concept import pipeline (4a parse → 4b upsert → 4c conformance →
   * 4d PII → 4e dedup → 4f enqueue). ONE concept in, ONE outcome object out —
   * never throws (per-concept isolation; failures are the outcome). The
   * orchestrator folds outcomes into the summary so counters stay exact.
   */
  async function _importOneConcept(repo_id, raw, ctx) {
    const { bundleVersion, graphName, labels, classification, bundleFileId } = ctx;
    // [4a] parse — ALWAYS through the real parser (review fix: the old
    // raw.concept_id skip-branch bypassed frontmatter/link derivation for
    // stored files), and ISOLATED: a malformed concept records a per-concept
    // error; the request stays 202 (AC-2 contract).
    let parsed;
    try {
      parsed = await parserService.parseConcept(markdownFor(raw), { repo_id, path: raw.path });
    } catch (err) {
      logger.error('Import 4a parse failed (isolated)', { repo_id, path: raw.path, error: err.message });
      return { parse_error: err.message, id: raw.concept_id || raw.path };
    }

    // PROVENANCE APPLIED (OKF standard — David's completeness review, 2026-09-08):
    // a zip-imported concept with no authorial sources gets the bundle stamp;
    // authorial sources[] are never touched.
    if (
      raw.provenance &&
      !(parsed.frontmatter && Array.isArray(parsed.frontmatter.sources) && parsed.frontmatter.sources.length > 0)
    ) {
      parsed.frontmatter = { ...(parsed.frontmatter || {}), sources: [raw.provenance] };
      // The meta row's sources come from the PARSER's derived field
      // (concept-meta-service keeps p.sources), not from frontmatter — stamp
      // both or the row stays provenance-less (caught in David's redo).
      if (!Array.isArray(parsed.sources) || parsed.sources.length === 0) {
        parsed.sources = [raw.provenance];
      }
    }

    // W4.1: the intake's containing directory rides the parsed doc so 4b
    // persists it first-class (the parser never sees the raw entry name).
    if (typeof raw.dir === 'string') parsed.dir = raw.dir;

    // W5.3 (SPEC §5.4/§6.2, ADR okf-046): resolve `superseded_by` HERE — the
    // intake dir is the knowledge (the parse sees only the flattened path),
    // and the §6.4 "names a concept in THIS bundle" verdict needs the bundle
    // inventory. The resolved id lands first-class (parsed.superseded_by);
    // the WARNINGS are emitted by the 4c conformance pass (the vocabulary
    // owner — validateConcept reads the resolved fields off the parsed doc).
    // Fail-soft per concept: a resolution error degrades to null + the
    // unresolved warning, never an import failure.
    const sbRaw = parsed.frontmatter ? parsed.frontmatter.superseded_by : undefined;
    parsed.superseded_by = null;
    parsed.superseded_by_external = false;
    if (typeof sbRaw === 'string' && sbRaw) {
      try {
        const cand = supersededByCandidates(sbRaw, {
          containingDir: typeof raw.dir === 'string' ? raw.dir : dirnamePosix(parsed.path || ''),
          declaredVersion: parsed.frontmatter.okf_version
        });
        if (cand.kind === 'external') {
          parsed.superseded_by_external = true;
        } else if (cand.kind === 'candidates') {
          for (const id of cand.ids) {
            const row = await conceptMetaService.getConceptMeta(repo_id, id);
            if (row) {
              parsed.superseded_by = id;
              break;
            }
          }
        }
      } catch (err) {
        logger.warn('Import: superseded_by resolution failed (non-fatal — treated as unresolved)', {
          repo_id,
          concept_id: parsed.concept_id,
          error: err.message
        });
      }
    }

    // TYPE INFERENCE (David's categorization spec, 2026-09-05): classify when
    // a strategy was requested — unknown/absent resolves to heuristics (the
    // coordinator contract: one clean word, coerced, never a 400). An EXPLICIT
    // authorial type is never clobbered (classifyConcept guards). The resolved
    // type lands in the parsed frontmatter so 4b persists it like any type.
    if (classification) {
      // D-G (#985): the curation PROVENANCE rides the parsed doc so 4b persists
      // it first-class on the meta row (David's activity-log ruling — the log
      // must show the method and each decision's origin). label_source: the
      // labels present after classification are authorial (D-B extends this to
      // 'llm' when the vLLM pass assigns them).
      const authorialLabels = Array.isArray(parsed.frontmatter && parsed.frontmatter.labels)
        ? parsed.frontmatter.labels
        : [];
      const labelSource = authorialLabels.length ? 'author' : 'none';
      try {
        const verdict = typeInference.classifyConcept(
          { frontmatter: parsed.frontmatter, body: parsed.body, url: raw.url || null },
          classification
        );
        parsed.frontmatter = { ...(parsed.frontmatter || {}), type: verdict.type };
        parsed.curation = {
          method: typeInference.resolveStrategy(classification).strategy,
          resolved_by: verdict.resolved_by,
          label_source: labelSource
        };
      } catch (err) {
        logger.warn('Type inference failed (non-fatal — concept keeps its type)', {
          repo_id,
          path: raw.path,
          error: err.message
        });
        parsed.curation = {
          method: typeInference.resolveStrategy(classification).strategy,
          resolved_by: 'error',
          label_source: labelSource
        };
      }
    }

    // [4e-pre] read the PRE-upsert meta doc (review fix: the post-upsert doc
    // always carries THIS run's hash + 'parsed' status — dedupping against it
    // was dead code). The stored hash + index_status is the dedup basis.
    let preDoc = null;
    try {
      preDoc = await conceptMetaService.getConceptMeta(repo_id, parsed.concept_id);
    } catch (err) {
      logger.warn('Import 4e pre-read failed (dedup disabled for this concept)', {
        repo_id,
        concept_id: parsed.concept_id,
        error: err.message
      });
    }

    // W5.1 (SPEC §8.1 MUST, ADR okf-046 D3): a producer that REGENERATES the
    // bundle-root index.md KEEPS the existing frontmatter. The platform's
    // generators (crawl-conversion, producer-documents) mint a fresh
    // {type,title,sources}; the STORED index row may carry authorial/curated
    // keys (okf_version, title, description, license, x-* extensions). Merge:
    // the stored value wins on every key it carries EXCEPT the two the
    // platform legitimately regenerates — `type` (the reserved vocabulary
    // value) and `sources` (THIS run's provenance, born-right #1651).
    // Index-ONLY: a non-index concept's re-import still replaces wholesale.
    // ROOT identity: isRootConceptId (the vocabulary leaf owns the rule — the
    // bare 'index' id is unique per import even when the producer wrapped the
    // bundle in a folder; a section index never carries it).
    if (isRootConceptId(parsed.concept_id) && preDoc && preDoc.frontmatter && typeof preDoc.frontmatter === 'object') {
      const authorial = { ...preDoc.frontmatter };
      delete authorial.type; // regenerated every run (the reserved vocabulary value)
      delete authorial.sources; // regenerated every run (THIS run's provenance, #1651)
      parsed.frontmatter = { ...(parsed.frontmatter || {}), ...authorial };
    }

    // [4b] FULL upsert (first-class fields; index_status='parsed'; the writer's
    // minimal-input, pii_state and index_status protections apply automatically).
    let action;
    try {
      const r = await conceptMetaService.upsertConceptMeta(repo_id, parsed, {
        bundle_version: bundleVersion,
        // #1721: the mirror target identity — the row (and the drain it
        // becomes) names the bundle doc THIS import stored, never the repo's
        // newest bundle doc.
        bundle_file_id: bundleFileId ?? null,
        ingest_labels: labels,
        graph_name: graphName // born-right: the row drains into the SAME graph dataprep writes
      });
      action = r.action === 'created' ? 'created' : 'updated';
    } catch (err) {
      logger.error('Import 4b meta upsert failed', { repo_id, concept_id: parsed.concept_id, error: err.message });
      return { parse_ok: true, meta_error: err.message, id: parsed.concept_id };
    }

    // W5.1 (SPEC §8.1, ADR okf-046 D3): the BUNDLE-ROOT index.md carries the
    // bundle's metadata frontmatter ({okf_version,title,description,license}) —
    // land it on the registry doc (additive `bundle_metadata` + a DECLARED
    // okf_version). ONLY the root (isRootConceptId — same identity as the §8.1
    // merge above). The parsed frontmatter rides VERBATIM — the §8.1 key
    // picking happens in the repository service, so the authorial value never
    // gets re-spelled here. FAIL-SOFT (§12 best-effort): metadata never fails
    // an import — the authorial frontmatter is still curator-visible on the
    // row either way.
    if (isRootConceptId(parsed.concept_id)) {
      try {
        await repositoryService.ingestBundleMetadata(repo_id, parsed.frontmatter, null);
      } catch (err) {
        logger.warn('Import: bundle metadata landing failed (non-fatal)', {
          repo_id,
          path: parsed.path,
          error: err.message
        });
      }
    }

    // [4c] conformance — validate, route, then persist (patch-only via the
    // writer). ALWAYS after 4b (the 2.9.2 clobber-proof order). HARD errors
    // REJECT the concept at ingest — recorded with index_status='rejected' +
    // the issues, and NEVER chunked into the graph. Warning-only concepts
    // proceed. W3.2 (#3288, ADR D2): the SINGLE MISSING_TYPE hard error on an
    // otherwise-parseable .md is the TYPELESS-file case — the file skips
    // (index_status='skipped', the issue persisted at WARNING severity so the
    // severity-keyed publish gate passes) instead of rejecting: identical
    // data outcome to v0.2 (a typeless file never became a concept), only
    // the error surface softens so v0.3 bundles carrying README/CONTRIBUTING
    // import cleanly. Any OTHER hard-error family (or MISSING_TYPE beside
    // one) still rejects.
    let issues = [];
    let hardErrors = [];
    let typelessSkip = false;
    try {
      ({ issues, hardErrors } = conformanceService.validateConcept(parsed));
      // ONE spelling of the route predicate (the conformance module owns the
      // classification — see isTypelessOnlyHardError); it drives the severity
      // rewrite AND the index_status routing below.
      typelessSkip = conformanceService.isTypelessOnlyHardError(hardErrors);
      if (typelessSkip) {
        issues = issues.map((i) => (i && i.code === 'MISSING_TYPE' ? { ...i, severity: 'warning' } : i));
      }
      await conformanceService.persistConformanceIssues(repo_id, parsed.concept_id, issues);
    } catch (err) {
      logger.error('Import 4c conformance persist failed (non-fatal)', {
        repo_id,
        concept_id: parsed.concept_id,
        error: err.message
      });
    }
    if (hardErrors.length > 0) {
      try {
        await conceptMetaService.upsertConceptMeta(
          repo_id,
          { concept_id: parsed.concept_id, repo_id },
          {
            patch: { index_status: typelessSkip ? 'skipped' : 'rejected', conformance_issues: issues }
          }
        );
      } catch (err) {
        logger.error('Import 4c ' + (typelessSkip ? 'skip' : 'reject') + ' persist failed (non-fatal)', {
          repo_id,
          concept_id: parsed.concept_id,
          error: err.message
        });
      }
      if (typelessSkip) {
        // The skip FALLS THROUGH to 4d: the row is curator-visible and passes
        // the severity-keyed mint gate, so it MUST carry a real pii_state —
        // an 'unknown' skipped row would hold the repo's unscanned count above
        // zero forever and 409 the first publish (code-review round, W3).
        // It returns right after 4d: no dedup shortcut, no enqueue.
        logger.warn('Import 4c skipped a typeless .md (W3.2 — curator-visible warning, never chunked)', {
          repo_id,
          concept_id: parsed.concept_id
        });
      } else {
        logger.warn('Import 4c rejected a non-conformant concept (hard errors — never chunked)', {
          repo_id,
          concept_id: parsed.concept_id,
          hard_errors: hardErrors.map((e) => e.code)
        });
        return { parse_ok: true, action, rejected: true, id: parsed.concept_id };
      }
    }

    // [4d] PII scan — fail-closed: 'error' state blocks publish later; an
    // unexpected throw is isolated and recorded, the ingest continues.
    let piiState;
    try {
      const pii = await piiService.scanConcept(repo_id, parsed.concept_id, parsed.frontmatter, parsed.body);
      piiState = pii.pii_state;
    } catch (err) {
      piiState = 'error';
      logger.error('Import 4d PII scan threw (isolated, recorded as error state)', {
        repo_id,
        concept_id: parsed.concept_id,
        error: err.message
      });
    }

    // [4d-always] a SKIPPED row still carries its real pii_state (the scan
    // above persists it on the row) — the return lives between 4d and 4e: no
    // dedup, no enqueue. The summarizer consumes only the skipped flag (its
    // pii/curation tallies run after the skip `continue`), so the op carries
    // nothing else.
    if (typelessSkip) {
      return { parse_ok: true, action, skipped: true, id: parsed.concept_id };
    }

    // [4e] content-hash dedup on the PRE-upsert doc: unchanged hash AND already
    // indexed → skip enqueue (cannot fire until 2.9.4 writes 'indexed').
    if (preDoc && preDoc.index_status === 'indexed' && preDoc.content_hash) {
      const newHash = conceptMetaService.contentHash ? conceptMetaService.contentHash(parsed.body) : null;
      if (newHash && newHash === preDoc.content_hash) {
        return {
          parse_ok: true,
          action,
          pii_state: piiState,
          dedup: true,
          id: parsed.concept_id,
          curation: parsed.curation
        };
      }
    }

    // [4f] enqueue — the meta row (index_status='parsed') IS the queue.
    return {
      parse_ok: true,
      action,
      pii_state: piiState,
      dedup: false,
      id: parsed.concept_id,
      curation: parsed.curation
    };
  }

  /**
   * Import-time curation FINALIZE (D-B #980 + David's heuristics-labeling
   * ruling, 2026-09-08): stamps the classification on the repo doc, then runs
   * the curation pass ONCE over every parsed concept (KH-L2 labels, LLM
   * descriptions, type taxonomy per mode). SHARED across import adapters —
   * the zip flow calls it after its pool; the crawl conversion calls it once
   * at conversion end (multi-format end goal: adapters produce concepts, this
   * is the one curation entry every adapter reuses). Returns the curation
   * summary, or null on a non-fatal failure (the import never blocks on it).
   */
  async function runImportCuration(repo_id, repo, classification) {
    try {
      await store.updateRepoClassification(repo_id, classification);
    } catch (err) {
      logger.warn('Repo classification persist failed (non-fatal)', { repo_id, error: err.message });
    }
    try {
      const llm = await llmCuration();
      let lastProgressWrite = 0;
      return await llm.curateRepoConcepts(repo, {
        classification,
        lanes: importConcurrency(),
        onProgress: (p) => {
          // Throttled best-effort progress onto the repo's TOP-LEVEL curation
          // key — the field the Studio card reads (this.view.curation).
          // NEVER merge into repo.conversion: MERGE-manufacturing a conversion
          // object without a status left the building projection stuck on
          // "Building…" forever (David's card, 2026-09-08). At most one write
          // per 2s, plus the final.
          const now = Date.now();
          // `final` bypasses the throttle: total includes the never-curated
          // index row, so the finished pass could never satisfy
          // `curated === total` and the true final counters were throttled
          // away (live: repo.curation showed done=996 of 998, 2026-09-09).
          if (!p.final && p.curated < p.total && now - lastProgressWrite < 2000) return;
          lastProgressWrite = now;
          store.updateRepoCuration(repo_id, p).catch(() => {});
        }
      });
    } catch (err) {
      logger.warn('OKF curation pass failed (non-fatal — import continues)', { repo_id, error: err.message });
      return null;
    }
  }

  async function ingestRepoConcepts(repo_id, input, actor) {
    return withSpan('okf.ingest.repo', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      // The zip import holds the ONE shared conversion reservation (issue
      // #1795) — the crawl and documents flushes inside this service pass no
      // `zip` and take none. The claim throws 409 CONVERSION_IN_FLIGHT when
      // a crawl/documents/zip run already owns the repository, before any
      // work begins. The entry is released exactly once per import: by the
      // record's own close (including an async-curation close on the
      // background tail), or by this catch when the import died before its
      // close. The handle IS the release — a release without a matching
      // begin cannot steal ANOTHER import's entry.
      const zipRun = input && input.zip ? crawlHelpers.beginZipRun(repo_id) : null;
      try {
        return await _ingestWithCap(repo_id, input, actor, maxConceptsFromEnv(), span, zipRun);
      } catch (err) {
        if (zipRun) crawlHelpers.endZipRun(zipRun);
        throw err;
      }
    });
  }

  /** Cap-enforcing core (test hook: pass an explicit cap). */
  async function _ingestWithCap(repo_id, input, actor, maxConcepts = maxConceptsFromEnv(), span, zipRun) {
    // [2] Resolve repo — authz/existence handled by the controller's getById
    // pre-gate; this fetch carries the derivation fields (domain/graph/version).
    const repo = await repositoryService.getById(repo_id);
    // BORN-RIGHT naming (David, 2026-08-31): dataprep CREATES the repo's graph
    // under the versioned draft name on this very write — never OKF_{repo_id}.
    const graphName = workingGraphName(repo);
    // Labels compose through the SINGLE AUTHORITY (shared with the concept-
    // patch path — a post-import label edit must reach dataprep identically).
    const labels = composeIngestLabels(repo, input && input.labels);
    const bundleVersion = repo.version != null ? repo.version : null;

    // Gather concept inputs: a bundle ZIP (the 2.9.5 contract — server-side
    // unzip, one concept per .md entry), explicit concepts[] (D-C — the 7.2
    // producer calls this service directly), or the repo's stored plain-.md docs
    // (file_ids / discover via 2.8's discovery).
    let rawInputs;
    if (typeof (input || {}).zip === 'string' && input.zip) {
      rawInputs = await zipToRawInputs(input.zip, maxConcepts, (input && input.bundle_name) || null);
    } else {
      rawInputs = normalizeInputs(input);
    }
    let notFound = [];
    if (!rawInputs) {
      const { file_ids, discover } = input || {};
      let files;
      if (Array.isArray(file_ids) && file_ids.length > 0) {
        // Reconcile requested vs found — a silently-dropped id must be visible
        // in the summary (review fix), never a phantom success.
        const discovered = await piiService.discoverRepoFiles(repo_id);
        const foundIds = new Set(discovered.map((f) => f.file_id));
        notFound = file_ids.filter((id) => !foundIds.has(id));
        files = discovered.filter((f) => file_ids.includes(f.file_id));
      } else if (discover === true) {
        files = await piiService.discoverRepoFiles(repo_id);
      } else {
        throw new IngestError('VALIDATION_ERROR', 'body must contain concepts[], file_ids[], or discover:true', 400);
      }
      rawInputs = files.map((f) => ({
        concept_id: f.concept_id,
        path: `${f.file_id}.md`,
        dir: '', // doc-repo files are flat — the bundle root
        frontmatter: f.frontmatter || {},
        body: f.body || ''
      }));
    }
    // Split oversized documents BEFORE the cap check, so an import that expands
    // past OKF_INGEST_MAX_CONCEPTS fails loudly here instead of silently growing
    // the corpus. The cap is per import call, not per repo, so this is the only
    // bound on the expansion.
    const ceilingResult = applyDocumentCeiling(rawInputs);
    rawInputs = ceilingResult.inputs;
    if (ceilingResult.splits.length > 0) {
      logger.info(
        `[ingest] split ${ceilingResult.splits.length} oversized concept document(s) against the ` +
          `${ceilingResult.ceiling}-character ceiling: ` +
          ceilingResult.splits.map((s) => `${s.from} (${s.chars} chars → ${s.into} parts)`).join(', ')
      );
    }

    if (rawInputs.length > maxConcepts) {
      throw new IngestError(
        'TOO_MANY_CONCEPTS',
        `body contains ${rawInputs.length} concepts; the cap is ${maxConcepts} (OKF_INGEST_MAX_CONCEPTS)`,
        400
      );
    }

    const summary = {
      repo_id,
      total: rawInputs.length,
      parsed: 0,
      created: 0,
      updated: 0,
      skipped_dedup: 0,
      // W3.2 (#3288): typeless .md files (only MISSING_TYPE hard) skip instead
      // of rejecting — curator-visible, never chunked, never mint-blocking.
      skipped: 0,
      rejected: 0,
      pii: { clean: 0, hit: 0, error: 0 },
      enqueued: 0,
      enqueue_errors: [],
      not_found: notFound,
      // Documents the ceiling split into N parts at this import — surfaced so a
      // curator can see the seams rather than discovering N new concepts.
      split_documents: ceilingResult.splits,
      // D-G (#985): curation decision tallies by resolved_by ('author' guard vs
      // heuristic hits vs fallbacks) — one audit row per import carries them.
      curation_counts: {}
    };

    // WORKER POOL (OKF_IMPORT_CONCURRENCY, default 1 = the historical
    // sequential behavior): concepts flow through the 4a→4f pipeline N at a
    // time — the PII scans (the ~100% dominant stage, measured 69-111 s per
    // ~850 KB page) then overlap across concepts instead of serializing the
    // import. Outcomes fold back into the summary in COMPLETION order; at
    // concurrency 1 that is byte-for-byte the historical input order.
    // ZIP-IMPORT CONVERSION RECORD (David, 2026-09-08: the dashboard card must
    // show progress for bundle imports too — the Studio create flow now lands
    // on the dashboard while the import runs in the background): zip imports
    // get the same conversion shape as crawls (status 'adding' → 'done'|'failed',
    // both terminal for isBuilding) so the Building card shows real progress
    // and CLEARS on completion.
    const zipTotal = input.zip ? rawInputs.length : 0;
    let zipDone = 0;
    let zipLastTick = 0;
    // The zip run's token: the record's started_at names the run that owns
    // the shared slot, and the LAST writer owns it. A write without the
    // token would leave the slot owned by whichever converting run
    // overwrote it last, and this import's ownership-scoped close would
    // then match nothing.
    const zipStartedAt = input.zip ? new Date().toISOString() : null;
    const zipConvWrite = async (patch) => {
      try {
        await store.mergeConversionRecord(repo_id, { ...patch, started_at: zipStartedAt });
      } catch (e) {
        logger.warn('Zip conversion record write failed (non-fatal)', { repo_id, error: e.message });
      }
    };
    if (input.zip) {
      await zipConvWrite({
        status: 'adding',
        stage: 'adding',
        pages_done: 0,
        concepts_total: zipTotal
      });
    }
    // [4g] Story 2.9.5-amend (2026-08-18): when the input was a ZIP bundle, ALSO
    // store the bundle zip itself as a file doc in the doc-repo — associated with
    // the OKF repo (repo_id + graph_name) + the SAME knowledge-hierarchy labels
    // that flow to dataprep. The bundle is the ingestion INPUT (a means to feed
    // the process), stored with is_bundle=true (fileService.uploadBundle borns
    // it 'Pending'; the state machine + the born-Ingested patch below own the
    // transitions).
    // Isolated + non-fatal: a bundle-doc store failure never fails the ingest.
    //
    // ORDERING (issue #1709): the bundle doc is stored BEFORE the concepts are
    // parsed, not after. A concept becomes claimable — its meta row turns
    // 'parsed' — while the import is still working through the concepts that
    // follow it (the PII scan is ~100 s per concept), so the ingest worker can
    // drain a concept before this import's bundle doc exists. dataprep's
    // bundle-log mirror resolves the repo's bundle by (repo_id,
    // is_bundle=true) and caches POSITIVE answers (failures retry), so a drain that
    // starts before the bundle doc lands resolves the PREVIOUS import's bundle
    // and mirrors every stage row of this run into it — the admin Ingestion Log
    // of the current bundle stays empty. Storing the bundle first closes that
    // window: the repo's newest bundle doc is this import's by the time the
    // first concept can be claimed.
    if (typeof (input || {}).zip === 'string' && input.zip) {
      const bundleFileName = (input && input.bundle_name) || `${repo.name || 'repo'}-bundle.zip`;
      try {
        const bres = await docRepoClient.ingestBundle(
          {
            bundle: input.zip,
            graph_name: graphName,
            repo_id,
            originalFileName: bundleFileName,
            labels, // the ACL + caller hierarchy labels — the SAME set dataprep's
            // LLM labeler selects from (per-concept 4f + the bundle doc both carry it)
            bundle_version: bundleVersion,
            is_bundle: true,
            // ROUND 28 (review — ingest-bundle collision): declare the caller
            // class. A user-zip import must NEVER hit the doc-repo reuse guard
            // — it stores its OWN bytes even when the same (repo_id,
            // bundle_version) already holds the publish zip (the guard silently
            // substituted it before the source scoping).
            source: 'user-import'
          },
          { timeout: enqueueTimeoutMs }
        );
        summary.bundle_stored = bundleFileName;
        summary.bundle_file_id = bres.data && bres.data.file_id;
        logger.info('OKF bundle zip stored as a file doc', { repo_id, bundle_file_id: summary.bundle_file_id });
      } catch (err) {
        summary.bundle_storage_error = err.message;
        logger.error('Import 4g bundle-zip store failed (isolated, non-fatal)', { repo_id, error: err.message });
      }
    }

    const outcomes = await runPool(rawInputs, _logLaneCapacity(repo_id, rawInputs.length), async (raw) => {
      const o = await _importOneConcept(repo_id, raw, {
        bundleVersion,
        graphName,
        labels,
        classification: input.classification,
        // #1721: the bundle doc [4g] stored BEFORE this pool runs — every
        // row of THIS import carries its exact mirror target.
        bundleFileId: summary.bundle_file_id || null
      });
      if (input.zip) {
        zipDone += 1;
        const now = Date.now();
        if (zipDone === zipTotal || now - zipLastTick > 2000) {
          zipLastTick = now;
          await zipConvWrite({ pages_done: zipDone });
        }
      }
      return o;
    });
    for (const o of outcomes) {
      if (o.parse_error) {
        summary.enqueue_errors.push({ concept_id: o.id, stage: 'parse', error: o.parse_error });
        continue;
      }
      summary.parsed += 1;
      if (o.meta_error) {
        summary.enqueue_errors.push({ concept_id: o.id, stage: 'meta_upsert', error: o.meta_error });
        continue;
      }
      summary[o.action] += 1;
      if (o.skipped) {
        summary.skipped += 1;
        continue;
      }
      if (o.rejected) {
        summary.rejected += 1;
        continue;
      }
      if (o.pii_state) summary.pii[o.pii_state] = (summary.pii[o.pii_state] || 0) + 1;
      if (o.dedup) summary.skipped_dedup += 1;
      else summary.enqueued += 1;
      // D-G (#985): tally each concept's curation decision origin.
      if (o.curation && o.curation.resolved_by) {
        summary.curation_counts[o.curation.resolved_by] = (summary.curation_counts[o.curation.resolved_by] || 0) + 1;
      }
    }

    // D-B (#980): import-time curation through the SHARED finalize — the pass
    // runs once per classified import ('llm' | 'hybrid' run the vLLM pass;
    // David's 2026-09-08 ruling adds HEURISTICS labeling: keyword-matched
    // KH-L2 labels, zero LLM). skipCuration: the crawl conversion passes it on
    // every per-batch flush and runs the pass exactly once at conversion end
    // instead (per-flush it would re-run over the ever-growing row set —
    // O(n²) LLM calls). Fail-soft: an LLM outage degrades per-concept with a
    // logged fallback marker — the import NEVER blocks on the LLM.
    summary.curation = null;
    let curationTail = Promise.resolve();
    // ONE spelling of the model-pass rule (review round 3): the llm/hybrid
    // modes run the unbounded LLM pass — spelled once here, consumed at both
    // the curation block and the zip-record close below.
    const modelPass = input.classification === 'llm' || input.classification === 'hybrid';
    if (input.classification && !input.skipCuration) {
      if (modelPass) {
        // ASYNC CURATION (the 504, live 2026-11-03): an llm/hybrid pass is the
        // import's only unbounded cost — one LLM call per concept. A 344-concept
        // zip took 2m07s of request time under drain load, past the gateway
        // timeout, and the browser reported "background zip import failed" —
        // while the import itself had succeeded server-side long before (344
        // rows stored, 0 errors). The pass is already lane-based and already
        // publishes 2s-granularity progress onto the repo doc's `curation` key
        // (the Studio card reads it), so the await was the only thing holding
        // the response. Respond as soon as the rows are stored; the pass
        // continues below and the zip-conversion record closes when it lands
        // (2026-09-08 ordering: the card must not flip to completed while
        // labels are still landing). Heuristics stays synchronous: zero LLM,
        // bounded, and the audit row keeps its counts inline.
        summary.curation = { status: 'running', method: input.classification };
        // runImportCuration is fail-soft BY CONTRACT ("returns the curation
        // summary, or null on a non-fatal failure") — a null lands below and
        // the audit row simply omits the pass clause. The catch exists for the
        // drift case (a future edit breaking that contract): it keeps the
        // rejection LOUD without taking the process down — an unhandled
        // rejection under Node 22 crashes okf-server, killing unrelated
        // in-flight requests (review round 3).
        curationTail = runImportCuration(repo_id, repo, input.classification)
          .then((result) => {
            summary.curation = result;
          })
          .catch((err) => {
            logger.error(
              'OKF background curation tail rejected (contract drift — the pass is supposed to be fail-soft)',
              {
                repo_id,
                error: err.message
              }
            );
          });
        // Test hook + zip-close ordering — NON-enumerable: the controller
        // spreads {...summary} into the 202 response and a Promise would
        // serialize as `{}`.
        Object.defineProperty(summary, '_curationDone', { value: curationTail, enumerable: false });
      } else {
        summary.curation = await runImportCuration(repo_id, repo, input.classification);
      }
    }

    // The close writes the ONE failed-record vocabulary: a FAILED record
    // carries no result, so the previous run's summary must not survive beside
    // the failure (the Studio would read "import failed" next to the counts of
    // a run that succeeded). The vocabulary lives in crawl-conversion-service,
    // which requires THIS module — the injected crawlHelpers keep the
    // dependency one-way (the lookup happens at call time).
    const closeZipRecord = () => {
      const failed = summary.enqueue_errors.length > 0;
      let terminal;
      if (failed) {
        const first = summary.enqueue_errors[0] || {};
        terminal = crawlHelpers.closeConversionDurably(
          repo_id,
          zipStartedAt,
          crawlHelpers.failedConversionRecord(
            Object.assign(new Error(`enqueue failed: ${first.stage || 'unknown'} ${first.concept_id || ''}`.trim()), {
              code: 'CONVERSION_FAILED'
            }),
            { pages_done: zipDone }
          )
        );
      } else {
        terminal = crawlHelpers.closeConversionDurably(repo_id, zipStartedAt, {
          status: 'done',
          stage: 'done',
          pages_done: zipDone,
          // A stale failure from a foreign flip must not survive a completed
          // import — the same clearing the 'adding' write does.
          error: null,
          finished_at: new Date().toISOString()
        });
      }
      return terminal
        .then((closed) => {
          // The slot may no longer be this import's (a converting run took
          // it, #2533): the outcome is then in this log, not on the card.
          if (!closed.written && !closed.armed) {
            crawlHelpers.warnForeignClose(repo_id, 'Zip', "the import's outcome");
          }
        })
        .finally(() => {
          // The import's OWN release: the close ends the entry, including an
          // async-curation close that lands on the tail after the caller
          // returned. A direct call to the cap-enforcing test hook takes no
          // handle — the release is then a no-op.
          if (zipRun) crawlHelpers.endZipRun(zipRun);
        });
    };
    // ZIP CONVERSION RECORD CLOSE — AFTER the curation pass, so the dashboard
    // card does not flip to completed while labels are still landing (live:
    // the card cleared seconds before curation finished, 2026-09-08). With
    // async curation the close rides the background tail. The tail cannot
    // reject (the catch above), and zipConvWrite cannot throw (its own
    // try/catch) — the chain needs no further guard.
    if (input.zip) {
      if (modelPass) {
        curationTail.then(closeZipRecord);
      } else {
        await closeZipRecord();
      }
    }

    // A bundle whose concepts were ALL dedup-skipped has nothing in flight —
    // the zip must be born 'Ingested' (the state machine only advances on
    // concept callbacks; zero enqueues means it would sit 'Pending' forever
    // and the version mint's D1 gate would block publishing). Live-caught
    // 2026-08-30: a no-op re-ingest of a fully-indexed repo re-stored the
    // zip at Pending and bricked the publish. The bundle doc itself is stored
    // BEFORE the concepts are parsed (see the ORDERING note above) — only this
    // status flip waits for the enqueue tally.
    //
    // THE FAILED SHAPE IS EXCLUDED (issue #1732, the product call): `enqueued
    // === 0` also holds when EVERY concept FAILED, and stamping the bundle
    // 'Ingested' then lies — nothing was ever ingested, the admin sees an
    // ingested bundle whose Ingestion Log holds only errors. A wholly failed
    // import leaves the bundle 'Pending' with its error rows; the mint's
    // stale-Pending reconcile (version-service) then handles it honestly at
    // publish time — no in-flight import, so the Pending marker IS stale and
    // the reconcile flips it. The empty-corpus publish outcome is the
    // reconcile's own stale-marker contract; what changes is the badge, which
    // now stops reporting a failed import as ingested. The failed run is
    // visible where it happened: summary.success=false, the failed conversion
    // record, and last_ingest_summary's error rows.
    if (summary.enqueued === 0 && summary.enqueue_errors.length === 0 && summary.bundle_file_id) {
      try {
        await docRepoClient.patchFileStatus(
          summary.bundle_file_id,
          { dataprep: { status: 'Ingested' } },
          { timeout: 10000 }
        );
        logger.info('Bundle zip born Ingested (zero enqueues — nothing in flight)', {
          repo_id,
          bundle_file_id: summary.bundle_file_id
        });
      } catch (patchErr) {
        logger.warn('Bundle born-Ingested patch failed (non-fatal)', { repo_id, error: patchErr.message });
      }
    }

    // success=false + metric 'error' when every enqueue failed (nothing was
    // queued and nothing was a dedup skip — the request accomplished nothing).
    const allEnqueuesFailed = summary.enqueue_errors.length > 0 && summary.enqueued === 0;
    summary.success = !allEnqueuesFailed;
    if (span) {
      span.setAttribute('okf.ingest.total', summary.total);
      span.setAttribute('okf.ingest.parsed', summary.parsed);
      span.setAttribute('okf.ingest.enqueued', summary.enqueued);
      span.setAttribute('okf.ingest.skipped_dedup', summary.skipped_dedup);
      span.setAttribute('okf.ingest.skipped', summary.skipped); // W3.2 (#3288)
      span.setAttribute('okf.ingest.pii_error', summary.pii.error);
    }
    recordOp('ingest', allEnqueuesFailed ? 'error' : summary.enqueue_errors.length === 0 ? 'accepted' : 'partial');
    logger.info('OKF repository import orchestrated', { repo_id, total: summary.total, enqueued: summary.enqueued });

    // 2-9-5 atomicity pass (2026-08-24): surface the per-bundle totals on the
    // repo doc — a PARTIAL ingest (per-concept isolation means the 202 stays
    // valid even when concepts fail 4a/4b) was previously visible only in the
    // orchestrator's return value; the repo registry now carries the last
    // ingest's outcome so the admin UI / discovery can show it. Best-effort +
    // capped: a store failure never fails the ingest, and the error detail is
    // bounded (first 10 concepts, 200-char messages).
    const lastIngestSummary = {
      at: new Date().toISOString(),
      total: summary.total,
      parsed: summary.parsed,
      enqueued: summary.enqueued,
      skipped_dedup: summary.skipped_dedup,
      skipped: summary.skipped,
      rejected: summary.rejected,
      error_count: summary.enqueue_errors.length,
      errors: summary.enqueue_errors.slice(0, 10).map((e) => ({
        concept_id: e.concept_id,
        stage: e.stage,
        error: String(e.error || '').slice(0, 200)
      })),
      bundle_stored: summary.bundle_stored || null
    };
    try {
      // Story #978 (David, 2026-08-28): refresh concept_count in the same write —
      // the dashboard's topic counts went STALE the moment the editor added
      // concepts (the count was written only at create/crawl time, so a
      // populated repo showed "0 topics" forever).
      const conceptCount = await store.countConceptMeta(repo_id);
      await store.updateRepoDoc(repo_id, {
        last_ingest_summary: lastIngestSummary,
        concept_count: conceptCount
      });
      // Repo-level PII scan marker (David, 2026-08-30): the mint publish gate
      // requires pii_scan_status === 'complete', but the marker was ONLY set by
      // the file-discovery scan endpoint — a CONTENT-ONLY repository (editor or
      // zip import; every concept scanned inline at 4d) could NEVER publish.
      // When every concept row carries a pii_state, the scan IS complete.
      const unscannedRows = await store.countUnscannedConceptMeta(repo_id);
      if ((conceptCount || 0) > 0 && (unscannedRows || 0) === 0) {
        await store.updateRepoDoc(repo_id, { pii_scan_status: 'complete' });
        logger.info('Repo PII scan marked complete (all concepts scanned inline)', { repo_id });
      }
    } catch (countErr) {
      logger.warn('Import summary surfacing failed (non-fatal)', { repo_id, error: countErr.message });
    }

    // Audit (best-effort, actor = sub string — AC 9) — carries the totals so a
    // partial ingest is visible in the audit trail too.
    auditService
      .writeAudit({
        action: 'repo.import',
        actor: (actor && actor.sub) || null,
        actor_name: (actor && actor.name) || null,
        repo_id,
        source_ip: (actor && actor.source_ip) || null,
        description:
          'Imported ' +
          summary.total +
          ' concept(s): ' +
          summary.enqueued +
          ' stored as parsed rows (RAG preparation waits for the ingest transition), ' +
          summary.skipped_dedup +
          ' deduplicated, ' +
          summary.skipped +
          ' skipped (typeless), ' +
          summary.rejected +
          ' rejected, ' +
          summary.enqueue_errors.length +
          ' error(s)' +
          (input.classification
            ? ' — curation method: ' +
              typeInference.resolveStrategy(input.classification).strategy +
              ' (' +
              Object.entries(summary.curation_counts)
                .map(([k, v]) => k + '=' + v)
                .join(', ') +
              ')'
            : '') +
          (summary.curation
            ? summary.curation.status === 'running'
              ? ' — curation pass (' +
                summary.curation.method +
                '): RUNNING IN BACKGROUND (live progress on the repo card; the import response no longer waits for it)'
              : ' — curation pass (' +
                summary.curation.method +
                '): labeled=' +
                summary.curation.labeled +
                ', described=' +
                summary.curation.described +
                ', typed=' +
                summary.curation.typed +
                ', fallbacks=' +
                summary.curation.fallbacks
            : ''),
        details: {
          total: summary.total,
          enqueued: summary.enqueued,
          skipped_dedup: summary.skipped_dedup,
          skipped: summary.skipped,
          rejected: summary.rejected,
          error_count: summary.enqueue_errors.length,
          curation: {
            method: input.classification ? typeInference.resolveStrategy(input.classification).strategy : null,
            counts: summary.curation_counts,
            ...(summary.curation ? { [summary.curation.method]: summary.curation } : {})
          }
        }
      })
      .catch(() => {
        /* best-effort */
      });

    return summary;
  }

  /**
   * Story #978 — Editor "Re-split from source" action.
   *
   * Workflow:
   *   1. Look up the doc-repo file by file_id (the frontend passes the file_id
   *      it tracked when the OKF repo was created; eventually we'll wire
   *      `files.okf_repo_id` to remove that contract — see #978 risk section).
   *   2. Fetch the raw .md bytes from doc-repo via the doc-repo client.
   *   3. Delete all `okf_concepts_meta` rows for this repo + clear the per-repo
   *      graph collections (`OKF_<rid>_SOURCE`/`_ENTITY`/`_HAS_SOURCE`/`_LINKS_TO`)
   *      to avoid stale chunks re-referenced after split.
   *   4. Build the concepts[] payload from the .md per `mode`:
   *        A — 1 concept = the whole body (mega-concept).
   *        B — split on the `## Source: <url>` markers the crawler writes;
   *            each section becomes one concept with `sources[0].resource = <url>`.
   *        C — reserved for Story 10.6 LLM topic extraction. Today returns
   *            MODE_NOT_IMPLEMENTED.
   *   5. Call the existing `ingestRepoConcepts` (4a–4f) and return the summary.
   *
   * Errors:
   *   - 404 FILE_NOT_FOUND: no file_id provided or doc-repo returned 404.
   *   - 400 MODE_NOT_IMPLEMENTED: mode === 'C'.
   *
   * @param {string} repo_id
   * @param {'A'|'B'|'C'} mode
   * @param {{file_id?: string}} opts
   * @returns {Promise<Object>} ingest summary {total, parsed, created, rejected, enqueued, mode, file_id}
   */
  async function resplitRepo(repo_id, mode, opts = {}) {
    const fileId = opts.file_id;
    if (!fileId) {
      const e = new Error('resplitRepo requires opts.file_id');
      e.code = 'FILE_NOT_FOUND';
      e.status = 404;
      throw e;
    }
    if (mode === 'C') {
      const e = new Error("mode 'C' (LLM topic extraction) is not yet shipped (Story 10.6)");
      e.code = 'MODE_NOT_IMPLEMENTED';
      e.status = 400;
      throw e;
    }
    if (!['A', 'B'].includes(mode)) {
      const e = new Error(`mode must be 'A', 'B', or 'C' (got ${JSON.stringify(mode)})`);
      e.code = 'VALIDATION_ERROR';
      e.status = 400;
      throw e;
    }

    // Fetch the raw markdown from doc-repo via the existing fetchFileBytes helper
    // (same path used by PII discovery — DRY).
    const bytes = await piiService.fetchFileBytes(fileId);
    const raw = bytes ? bytes.toString('utf-8') : '';

    // Delete existing concepts + per-repo graph collections.
    await clearRepoConceptsAndGraph(repo_id);

    // Build the concepts[] payload per mode.
    const concepts = mode === 'A' ? buildMegaConcept(raw, fileId) : splitBySourceMarkers(raw, fileId);
    if (concepts.length === 0) {
      return {
        mode,
        file_id: fileId,
        total: 0,
        parsed: 0,
        created: 0,
        updated: 0,
        skipped_dedup: 0,
        skipped: 0,
        rejected: 0,
        enqueued: 0,
        enqueue_errors: [],
        not_found: []
      };
    }

    // Run the existing 4a–4f sequence.
    const summary = await ingestRepoConcepts(repo_id, { concepts }, opts.actor || null);
    return { ...summary, mode, file_id: fileId };
  }

  /** Delete all concepts for a repo + truncate the per-repo graph collections.
   * Idempotent — safe to call when the repo has no concepts yet. The content may
   * live under MORE than one graph name across a repo's history (born-right
   * draft name, a pre-convention legacy OKF_{repo_id} graph, a retracted
   * serving name) — the meta rows' graph_name values are the source of truth
   * and are collected BEFORE the rows are removed. */
  async function clearRepoConceptsAndGraph(repo_id) {
    const rowGraphs = await store.collectRowGraphNames(repo_id);
    await store.removeRepoConceptRows(repo_id);

    const repo = await repositoryService.getById(repo_id).catch(() => null);
    const candidates = new Set(rowGraphs);
    if (repo) {
      try {
        candidates.add(workingGraphName(repo));
      } catch {
        /* name derivation is best-effort here */
      }
    }
    candidates.add(`OKF_${repo_id}`); // the legacy pre-convention anchor
    await store.truncateGraphCollections([...candidates]);
  }

  /** Build a single mega-concept from the full markdown body (mode A). */
  function buildMegaConcept(raw, fileId) {
    // Strip the leading "## Source: <url>" header the crawler prepends (so the
    // concept's body starts at the actual content; the provenance goes on
    // frontmatter.sources).
    const body = raw.replace(/^## Source:[^\n]*\n+/i, '').trim();
    if (!body) return [];
    return [
      {
        path: `crawl-${fileId}.md`,
        frontmatter: {
          type: 'topic',
          title: 'Crawled page',
          // Born-right (#1651): the doc-repo file URL — a source entry without
          // a resource is flagged by conformance and was unfixable in step 8.
          sources: [
            { kind: 'crawl', resource: `${config.documentRepository.url}/api/files/${fileId}`, file_id: fileId }
          ]
        },
        body
      }
    ];
  }

  /** Split the combined .md on `## Source: <url>` markers (mode B).
   * Each section becomes one concept. */
  function splitBySourceMarkers(raw, fileId) {
    if (!raw) return [];
    // Split on the marker — keep the URL captured so we can attribute it.
    // The URL capture stays ON the marker line ([ \t], never \s): a greedy
    // \s* after the colon crossed the newline and swallowed the NEXT LINE into
    // the URL whenever a source marker carried no URL (#1172 identity drift).
    const re = /^## Source:[ \t]*([^\n]*?)[ \t]*\r?\n([\s\S]*?)(?=^## Source:|$(?![\s\S]))/gm;
    const concepts = [];
    let m;
    while ((m = re.exec(raw)) !== null) {
      const url = (m[1] || '').trim();
      const body = (m[2] || '').replace(/^---\s*\n/, '').trim(); // strip the page separator
      if (!body) continue;
      const path = conceptPathForUrl(url, concepts.length + 1);
      const title = deriveTitleFromUrl(url) || deriveTitleFromBody(body) || cleanTitle(path.replace(/\.md$/, ''));
      concepts.push({
        path,
        frontmatter: {
          type: 'topic',
          title,
          // No captured URL → the doc-repo file record is still a real
          // resource (#1651): a resource-less entry is flagged by conformance.
          sources: url
            ? [{ kind: 'crawl', resource: url, file_id: fileId }]
            : [{ kind: 'crawl', resource: `${config.documentRepository.url}/api/files/${fileId}`, file_id: fileId }]
        },
        body
      });
    }
    // If no `## Source:` markers are present (single-page crawl), fall back to
    // mode-A behavior — the body becomes one concept.
    if (concepts.length === 0) return buildMegaConcept(raw, fileId);
    return concepts;
  }

  /**
   * Story #978 — delete ONE concept: meta row + indexed chunks + graph edges.
   * Chunk rows carry `file_id == concept_id` (content-only chunking: "the
   * file_id IS the concept_id" — dataprep), so the SOURCE sweep keys off that.
   * LINKS_TO is ENTITY→ENTITY with vertex key safeKey('c', concept_id), so the
   * edge sweep filters on either endpoint. Returns removal counts (0-safe for
   * repos whose graph collections don't exist yet).
   */
  async function deleteConcept(repo_id, concept_id, opts = {}) {
    if (!repo_id || !concept_id) {
      const err = new Error('deleteConcept requires repo_id and concept_id');
      err.code = 'VALIDATION_ERROR';
      err.status = 400;
      throw err;
    }
    const removed = {
      meta: null,
      chunks: 0,
      has_source: 0,
      links_to: 0,
      entity: 0,
      reverse_link_rows: 0,
      log_rows_purged: 0
    };

    // 1. Meta row first — the worker's dedup (4e) reads it; once gone, an
    // in-flight re-index of this concept resolves to null and is skipped.
    removed.meta = await conceptMetaService.deleteConceptMeta(repo_id, concept_id);
    if (!removed.meta) return null; // 404 at the controller layer

    // 2. Graph content (best-effort — a fresh repo may have no collections).
    try {
      const repo = await repositoryService.getById(repo_id).catch(() => null);
      // The meta row's graph_name is where THIS concept's content actually lives
      // (born-right draft name; a legacy row may still carry OKF_{repo_id}) —
      // fall back to the computed working name for a row that predates the field.
      const graphName = (removed.meta && removed.meta.graph_name) || (repo ? workingGraphName(repo) : `OKF_${repo_id}`);

      // SOURCE chunks for this concept + the HAS_SOURCE edges touching them,
      // in one pass each (bounded by the concept's own chunk count).
      const chunks = await store.fetchConceptChunkIds(graphName, concept_id);
      if (chunks.length > 0) {
        removed.has_source = await store.removeHasSourceEdges(graphName, chunks);
        removed.chunks = await store.removeSourceChunks(graphName, chunks);
      }

      // LINKS_TO edges touching the concept's ENTITY vertex, then the vertex.
      const vertexId = `${graphName}_ENTITY/c:${concept_id}`;
      removed.links_to = await store.removeLinksToEdges(graphName, vertexId);
      removed.entity = await store.removeEntityVertex(graphName, vertexId);

      // #2230 G1 — REVERSE-LINKS SWEEP. The author graph is stored on the
      // meta rows (links[], {to_concept_id, label}): every OTHER concept
      // whose links[] named the deleted concept keeps an entry whose target
      // no longer exists, and the editor's graph view renders it as an edge
      // to a ghost. Sweep those entries; the deleted row's own links died
      // with the row.
      removed.reverse_link_rows = await store.sweepReverseLinks(repo_id, concept_id);

      // #2230 G2 — the concept's ingestion_log rows (dataprep keys
      // per-concept progress by file_id == concept_id). The W8 repo-wide
      // purge guards the SHARED-ID hazard (the same concept_id in another
      // repo must keep its log); the per-concept purge reuses that guard.
      removed.log_rows_purged = await store.purgeConceptLogRows(repo_id, concept_id);
    } catch (err) {
      // Meta row is already gone (source of truth) — graph leftovers are
      // orphaned-but-harmless; log and succeed. Mirrors clearRepoConceptsAndGraph's
      // tolerance of missing collections.
      logger.warn('deleteConcept: graph cleanup partial', {
        repo_id,
        concept_id,
        error: err.message
      });
    }

    try {
      // #2230 G3 — requirement 4: the audit names WHO, WHEN, the concept id
      // AND the repo's lifecycle state at deletion time. Read best-effort:
      // the registry read failing must not fail an already-done delete.
      let lifecycleState = null;
      try {
        const repo = await repositoryService.getById(repo_id).catch(() => null);
        lifecycleState = (repo && (repo.lifecycle_state || repo.status)) || null;
      } catch {
        /* the audit still carries the sweep facts */
      }
      await auditService.writeAudit({
        action: 'concept.delete',
        actor: (opts.actor && opts.actor.sub) || null,
        actor_name: (opts.actor && opts.actor.name) || null,
        repo_id,
        concept_id,
        repo_lifecycle_state: lifecycleState,
        source_ip: (opts.actor && opts.actor.source_ip) || null,
        description:
          'Deleted concept "' +
          concept_id +
          '" with its meta row, its graph content, its reverse links and its log rows',
        details: removed
      });
    } catch {
      /* audit is best-effort */
    }
    return removed;
  }

  return {
    ingestRepoConcepts,
    resplitRepo,
    deleteConcept,
    _ingestWithCap,
    composeIngestLabels,
    applyDocumentCeiling,
    uniquifySlug,
    markdownFor,
    zipToRawInputs,
    _logLaneCapacity,
    runImportCuration,
    clearRepoConceptsAndGraph,
    buildMegaConcept,
    splitBySourceMarkers,
    deriveAclLabels,
    findDuplicateEntryNames,
    IngestError
  };
}

module.exports = {
  createIngestService,
  IngestError,
  deriveAclLabels,
  findDuplicateEntryNames
};
