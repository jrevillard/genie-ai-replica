'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The producer documents domain (MR 4l of the hexagonal carry-over,
// #2711 — carried verbatim from services/producer-service.js): the
// DOCUMENTS import route. One conversion per repository at a time is
// the SHARED crawl-conversion registry (injected — the crawl shim owns
// the slot and the failed-record vocabulary); every store effect
// crosses the producer-documents-store port; the doc-repo HTTP legs
// cross the producer-source adapter; the pdf/docx/html extractors and
// the xlsx/csv converters arrive as injected tools. The pure
// segmentation/linking vocabulary stays at module level (exported, ONE
// identity with the shim re-export).

const { assertPort } = require('../port-check');
<<<<<<< HEAD
const { PORT_MEMBERS } = require('../../ports/producer-documents-store');
=======

const PORT_MEMBERS = [
  'patchConversionReturningOld',
  'closeConversionIfOwned',
  'patchConversion',
  'fetchRepoDoc',
  'repoDocExists',
  'upsertSourceDocuments',
  'fetchDuplicateContentRow'
];
>>>>>>> origin/main

const MIN_SEGMENT_CHARS = 200; // smaller sections merge into the previous one

/** T6-lite (David, 2026-09-29: "I expected to see multiple markdown concept
 * files from the imported PDF"). pdf-parse/mammoth return FLAT text — no
 * heading structure — so segmentMarkdown kept the whole document as ONE
 * blob concept. This pass reconstructs conservative markdown structure so
 * the EXISTING segmenter can split:
 *   - numbered headings ("1. Introduction", "2.4 Filing") → "## …"
 *   - short standalone Title Case / ALL-CAPS lines → "## …"
 * Guard rails: text that already carries markdown headings is respected
 * (numbered headings only — never double-promote); prose lines never match
 * (word cap + standalone-line requirement); a hard cap on promotions bounds
 * garbage on pathological extractions. The full docling→producer pipeline
 * (real layout/table awareness) remains the P1 T6 item. */
function structurePlainText(text) {
  const raw = String(text || '');
  if (!raw.trim()) return raw;
  const lines = raw.split(/\r?\n/);
  // Respect real markdown: if headings already exist, leave the text alone.
  if (/^#{1,6}\s+\S/m.test(raw)) return raw;
  const out = [];
  let promotions = 0;
  const PROMOTION_CAP = 200;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const t = line.trim();
    if (!t) {
      out.push('');
      continue;
    }
    if (promotions < PROMOTION_CAP && isHeadingCandidate(t, lines[i + 1])) {
      out.push(`## ${t.replace(/\s+/g, ' ')}`);
      promotions += 1;
      continue;
    }
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

/** A conservative heading candidate: numbered sections always; otherwise a
 * SHORT standalone line in Title Case or ALL CAPS followed by body text. */
function isHeadingCandidate(t, nextLine) {
  if (t.length > 80) return false;
  const words = t.split(/\s+/);
  if (words.length > 10) return false;
  // numbered: "1. Foo", "2.4 Bar", "3) Baz" — must carry text after the number
  if (/^\d+(\.\d+)*[.)]\s+\S/.test(t)) return nextLine !== undefined;
  // ALL CAPS (with digits/punct allowed), short
  if (/^[A-Z0-9][A-Z0-9 ,'&/().-]{2,59}$/.test(t) && /[A-Z]{2,}/.test(t)) {
    return nextLine === '' || (nextLine !== undefined && nextLine.trim().length > 0);
  }
  // Title Case-ish: most words capitalised, no trailing sentence punctuation
  const capitalised = words.filter((w) => /^[A-Z0-9]/.test(w)).length;
  if (words.length >= 2 && capitalised / words.length >= 0.6 && !/[.!?,;:]$/.test(t)) {
    return nextLine !== undefined;
  }
  return false;
}

/** Cross-file link resolution (the crawl rewriteCrossLinks analog, generalized
 * to the whole corpus): a markdown link whose target resolves to ANOTHER
 * concept in THIS import becomes frontmatter links[]. Self-references and
 * dangling targets never enter the list. Runs AFTER all files are drafted —
 * a file may link to any other. */
function resolveCrossFileLinks(drafts) {
  const pathSet = new Set(drafts.map((d) => d.path.replace(/\.md$/, '')));
  let links = 0;
  for (const d of drafts) {
    const ownId = d.path.replace(/\.md$/, '');
    const resolved = [];
    const seen = new Set();
    const body = String(d.body || '');
    const re = /\[([^\]]*)\]\(([^)\s]+)\)/g;
    let m;
    while ((m = re.exec(body)) !== null) {
      let target = m[2].replace(/^\.\//, '').split('#')[0].trim();
      if (!target.toLowerCase().endsWith('.md')) target += '.md';
      const id = target.replace(/\.md$/, '');
      if (id === ownId || seen.has(id) || !pathSet.has(id)) continue;
      seen.add(id);
      resolved.push({ to_concept_id: id, label: (m[1] || '').trim() || 'related' });
    }
    if (resolved.length) {
      d.frontmatter = Object.assign({}, d.frontmatter, { links: resolved });
      links += resolved.length;
    }
  }
  return links;
}

/**
 * @param {{store: object, docRepo: object, sourceHttp: object, extractors: object,
 *   converters: object, ingest: object, topicLinkAuthoring: object,
 *   crawlConversion: object, claims: object, safeMatter: Function, logger: object,
 *   withSpan: Function, config: object, maxSegmentsPerFile: number, maxFiles: number,
 *   getDb: Function}} deps —
 *   docRepo is the MR 4a client hexagon (fetchDocMeta + docRepoFileFields);
 *   sourceHttp is the producer-source adapter (patchFileMeta/downloadBuffer/
 *   mirrorIngestionLog); crawlConversion is the crawl-conversion shim module
 *   (THE shared registry, slot and failed-record vocabulary — identity, not a
 *   copy); claims is the shim's content-claim registry (issue #1744).
 */
function createProducerDocumentsService(deps) {
  const {
    store,
    docRepo,
    sourceHttp,
    extractors,
    converters,
    ingest,
    topicLinkAuthoring,
    crawlConversion,
    claims,
    safeMatter,
    logger,
    withSpan,
    config,
    maxSegmentsPerFile,
    maxFiles,
    getDb
  } = deps;
  assertPort(store, 'producer-documents-store', PORT_MEMBERS);

  /**
   * Write the conversion record and hand back the record it REPLACED (AQL
   * RETURN OLD): the snapshot a refused start restores comes from the write
   * itself — no extra read, and exactly the record at the moment we took over.
   * (An ArangoDB UPDATE MERGES the nested `conversion` object by default — the
   * record is a SHARED slot: the crawl path and the zip path write their own
   * fields into it — so a write carries the fields it sets, not a replacement
   * of the whole record.)
   * @param {string} repoId
   * @param {object} patch the conversion record to write
   * @returns {Promise<object|null>} the previous record, or null when there was none
   */
  async function patchConversionReturningOld(repoId, patch) {
    return store.patchConversionReturningOld(repoId, patch, new Date().toISOString());
  }

<<<<<<< HEAD
=======
  /**
   * Close a refused start — ONE atomic statement: the record is written only
   * while it is still THIS run's ('queued' with this run's started_at). The
   * conversion record is a SHARED slot — the zip-ingest path (which takes no
   * reservation) writes its own fields into it — so a read-then-write would
   * clobber a writer that slipped in between.
   * @param {string} repoId
   * @param {string} startedAt the started_at of the run that owns the record
   * @param {object} patch the record to write
   * @param {boolean|null} restore replace the conversion object rather than merging it (null merges)
   * @returns {Promise<boolean>} true when the record was written
   */
  async function closeConversionIfOwned(repoId, startedAt, patch, restore) {
    return store.closeConversionIfOwned(repoId, startedAt, patch, restore, new Date().toISOString());
  }

>>>>>>> origin/main
  async function patchConversion(repoId, patch) {
    await store.patchConversion(repoId, patch, new Date().toISOString());
  }

  // ── source stamping ─────────────────────────────────────────────────────────

  /** The doc-repo metadata for one source file: the import pre-flight's cached
   * copy when it carries the file, else a fresh GET. The cache is a FAST PATH,
   * not a contract — a caller that omits an entry gets the GET (issue #1691).
   * The lookup is an OWN-property read: a plain object resolves
   * 'constructor'/'__proto__' to an INHERITED value — truthy — so a cache miss
   * would silently skip the GET and stamp null metadata (issue #1685). */
  async function sourceMeta(cache, file_id) {
    const cached = cache && Object.prototype.hasOwnProperty.call(cache, file_id) ? cache[file_id] : undefined;
    return cached || (await docRepo.fetchDocMeta(file_id));
  }

  /**
   * Record the repository's source documents — the DURABLE record of what this
   * repository backs. The DUPLICATE_CONTENT gate (issue #1744) and the
   * SOURCES-BUSY lifecycle gate read it, so a FAILED write is FATAL: the
   * repository does not own its sources as far as every other guard is
   * concerned, and the import must not report success. It is written FIRST, so
   * a failure leaves nothing stamped anywhere: the per-file doc-repo stamps
   * would otherwise leave the files owned by a repository that does not list
   * them, and no gate would see the content again. (A missing repository
   * DOCUMENT is a different case: the write matches no row, and the import
   * fails rather than stamping files for a repository that does not exist.)
   *
   * The list is UPSERTED per file: an entry for a file this import carries is
   * replaced, the entries of the OTHER files stay. A second import into the
   * same repository must not erase the first one's sources — the gate reads
   * this list, so an erased hash would let the same content land in another
   * repository.
   *
   * RETENTION: the list only grows — an import never forgets what the
   * repository backed, so the entries stay listed (with their content hash)
   * until the repository is deleted. What the GATE consults is the OTHER
   * repository's lifecycle, not these entries: a retracted repository does not
   * block a duplicate import (the content is out of service), while a live one
   * keeps its sources listed and blocking.
   */
  async function recordSourceDocuments(repoId, fileIds, metaByKey = Object.create(null)) {
    // The connection is taken BEFORE the wrapper — the legacy shape: a CONNECTION
    // failure propagates RAW, only the QUERY failure is wrapped (SOURCE_STAMP_FAILED).
    await getDb();
    const metas = [];
    for (const file_id of fileIds) {
      let meta = { file_id, file_name: null, file_type: null, size_bytes: null, uploaded_date: null };
      try {
        const f = await sourceMeta(metaByKey, file_id);
        meta = {
          file_id,
          ...docRepo.docRepoFileFields(f),
          file_hash: f.file_hash || null, // content key for the DUPLICATE_CONTENT gate
          dataprep_status: (f.dataprep && f.dataprep.status) || null,
          is_bundle: f.is_bundle === true
        };
      } catch (err) {
        logger.warn('Source-doc meta fetch failed (non-fatal)', { file_id, error: err.message });
      }
      metas.push(meta);
    }
    try {
      const docs = metas.map((m) => ({
        kind: 'document',
        file_id: m.file_id,
        file_name: m.file_name,
        file_type: m.file_type,
        size_bytes: m.size_bytes,
        uploaded_date: m.uploaded_date,
        file_hash: m.file_hash || null, // content key for the DUPLICATE_CONTENT gate
        import_state: 'imported',
        retracted_at: null
      }));
      const written = await store.upsertSourceDocuments(repoId, fileIds, docs, new Date().toISOString());
      if (!written) {
        // The write updates the repository document when it exists. False
        // means the document is gone (the repository was deleted mid-import):
        // nothing was recorded, and the doc-repo stamps would then point at a
        // repository that does not exist.
        logger.error('source_documents record was not written — the repository document is gone', {
          repo_id: repoId
        });
        throw Object.assign(new Error('the repository no longer exists — the import was not completed'), {
          code: 'SOURCE_REPO_VANISHED',
          status: 404
        });
      }
    } catch (err) {
      // The vanished-repository error carries its own message — it is not a
      // write failure, and the client must be able to tell them apart.
      if (err && (err.code === 'SOURCE_STAMP_FAILED' || err.code === 'SOURCE_REPO_VANISHED')) throw err;
      // The internal reason stays in the log — the client gets a fixed sentence.
      logger.error('source_documents record could not be written — the import was not completed', {
        repo_id: repoId,
        error: err.message
      });
      throw Object.assign(
        new Error("the repository's source documents could not be recorded — the import was not completed"),
        { code: 'SOURCE_STAMP_FAILED', status: 500 }
      );
    }
    return metas;
  }

  /**
   * Stamp okf_repo_id onto each source file's doc-repo metadata (Story 3.6's
   * additive field) so the UI can gate "already in an OKF repo". These stamps
   * are FAIL-SOFT: the conversion reports them, it does not die for them.
   * metaByKey carries the import pre-flight's per-file doc-repo metadata,
   * suppressing the per-file GET; when it does not carry the file, the GET
   * remains the fallback. The cache is read with an OWN-property lookup and
   * defaults to a null-prototype object, so a prototype-named file id can
   * never resolve to an inherited value (issue #1685).
   *
   * @param {string} repoId
   * @param {object[]} metas the recorded source entries
   */
  async function stampSourceFiles(repoId, metas) {
    await getDb(); // connection failure propagates RAW (the legacy shape)
    // D4 (W4 story 2, 2026-11-04): stamp the repo's 6-1c restriction beside the
    // repo id so doc-repo's serve paths can refuse locally (no okf-server
    // round-trip at download time). Read at stamp moment from the repo doc —
    // the Access-panel toggle re-propagates on every later flip.
    let restricted = false;
    try {
      const repoDoc = await store.fetchRepoDoc(repoId);
      restricted = Boolean(repoDoc && repoDoc.acl && repoDoc.acl.restricted);
    } catch (err) {
      logger.warn('okf_restricted stamp: repo doc unreadable — stamping unrestricted (non-fatal)', {
        repo_id: repoId,
        error: err.message
      });
    }
    let stampFailures = 0;
    for (const meta of metas) {
      try {
        await sourceHttp.patchFileMeta(meta.file_id, { okf_repo_id: repoId, okf_restricted: restricted });
      } catch (err) {
        stampFailures += 1;
        logger.warn('okf_repo_id stamp failed (non-fatal)', { file_id: meta.file_id, error: err.message });
      }
    }
    // A stamp failure is per-file and non-fatal (the import must complete), but a
    // 100% failure rate means the "already in an OKF repo" guard is silently
    // DISABLED for the whole repository — which is how a 41/41 stamp failure went
    // unnoticed (2026-10-11: doc-repo's PATCH /api/files/:id was Admin-only while
    // the stamp is sent with the okf-service token). Say so ONCE, loudly, instead
    // of one WARN per file that reads as noise nobody can aggregate.
    if (stampFailures > 0) {
      logger[stampFailures === metas.length ? 'error' : 'warn'](
        `okf_repo_id stamp: ${stampFailures}/${metas.length} source file(s) NOT stamped — ` +
          (stampFailures === metas.length
            ? 'EVERY file failed, so this repository is not protected against a duplicate import. ' +
              'Check that doc-repo PATCH /api/files/:id permits the okf-service role AND its update schema accepts okf_repo_id.'
            : 'some files are not protected against a duplicate import.'),
        { repo_id: repoId, stamp_failures: stampFailures, files: metas.length }
      );
    }
  }

  /** Stamp the repository's sources: the durable record first (fatal), then
   * the per-file document-repository stamps (fail-soft). */
  async function stampSources(repoId, fileIds, metaByKey = Object.create(null)) {
    const metas = await recordSourceDocuments(repoId, fileIds, metaByKey);
    await stampSourceFiles(repoId, metas);
    return metas;
  }

  /**
   * D4 (W4 story 2, 2026-11-04): re-propagate the repo's restriction snapshot
   * onto every stamped source file AFTER the import — the Access-panel toggle
   * (PUT /:repo_id/access) calls this on every flip so a repo restricted mid-
   * life does not leave its sources downloadable. Best-effort per file (the
   * per-file half of stampSources' contract): the toggle itself has already
   * succeeded and a
   * doc-repo hiccup must never undo it — the caller audits the result so a
   * stale snapshot is VISIBLE (named drift risk of the snapshot mechanism).
   * A source doc that is already gone (repo delete hard-purges backing files)
   * counts as settled, not failed.
   *
   * @param {string} repoId
   * @param {boolean} restricted
   * @returns {Promise<{repo_id, restricted, patched: string[], failed: Array<{file_id, error}>, gone: string[], total: number}>}
   */
  async function propagateRestrictedToSources(repoId, restricted) {
    await getDb(); // connection failure propagates RAW (the legacy shape)
    let fileIds; // the catch returns, so every fall-through use is assigned
    try {
      const repoDoc = await store.fetchRepoDoc(repoId);
      if (!repoDoc) {
        // The repository document is GONE (the canonical absence verdict): the
        // legacy path reached this state through a not-found throw and logged
        // the warn — a propagation against a deleted repo stays visible.
        logger.warn('okf_restricted propagation: repository document is gone — nothing propagated', {
          repo_id: repoId
        });
        return { repo_id: repoId, restricted, patched: [], failed: [], gone: [], total: 0 };
      }
      fileIds = ((repoDoc && repoDoc.source_documents) || []).map((s) => s && s.file_id).filter(Boolean);
    } catch (err) {
      logger.warn('okf_restricted propagation: repo doc unreadable — nothing propagated', {
        repo_id: repoId,
        error: err.message
      });
      return { repo_id: repoId, restricted, patched: [], failed: [], gone: [], total: 0 };
    }
    const patched = [];
    const failed = [];
    const gone = [];
    for (const file_id of fileIds) {
      try {
        await sourceHttp.patchFileMeta(file_id, { okf_restricted: restricted });
        patched.push(file_id);
      } catch (err) {
        // 404 = the backing file is already gone (delete cascade) — settled.
        if (err && err.response && err.response.status === 404) gone.push(file_id);
        else failed.push({ file_id, error: err && err.message ? err.message : String(err) });
      }
    }
    if (failed.length > 0) {
      logger.warn(
        `okf_restricted propagation: ${failed.length}/${fileIds.length} source file(s) NOT updated — ` +
          'their snapshot may be stale (a restricted repo whose sources still serve). Audit + re-toggle to repair.',
        { repo_id: repoId, restricted, failed: failed.map((f) => f.file_id) }
      );
    }
    return { repo_id: repoId, restricted, patched, failed, gone, total: fileIds.length };
  }

  /** Extract text (or structured drafts) from a document buffer by extension. */
  async function convertDocument(buffer, ext, meta) {
    if (ext === '.pdf') {
      const out = await extractors.pdf(buffer);
      return { text: structurePlainText((out && out.text) || '') };
    }
    if (ext === '.docx') {
      const out = await extractors.docx(buffer);
      return { text: structurePlainText((out && out.value) || '') };
    }
    if (ext === '.html' || ext === '.htm') {
      return { text: await extractors.html(buffer) };
    }
    if (ext === '.xlsx') {
      return converters.convertXlsx(buffer, meta); // FR-42: dictionary + row-groups, own links
    }
    if (ext === '.csv') {
      // FR-42: a CSV is ONE sheet — dictionary + row-groups, plus topics
      // summarised from the dictionary columns (csvSheetConverter). Without
      // this branch a CSV would fall through to the raw-text fallback below and
      // land as ONE comma-dense prose blob — content in the repo, but with no
      // table structure and nothing a row-level question could retrieve.
      return converters.convertCsv(buffer, meta);
    }
    // .md / .txt and every text/* fallback
    return { text: buffer.toString('utf8') };
  }

  /** WHOLE-FILE MARKDOWN IMPORT (field fix 2026-09-29, David's slaughterhouse
   * round-trip: "exported to a zip … imported the concept files … none of the
   * concept-to-concept links were created"). A .md file that already carries
   * frontmatter IS a curated concept file: it imports WHOLE — one concept,
   * concept id = the file stem (so exported repos round-trip and their
   * cross-file links resolve), frontmatter respected, body verbatim.
   * Re-segmenting such a file renamed every concept and stranded every link
   * (the editor graph drops dangling targets) and even produced empty
   * pre-heading fragments. Returns null for frontmatter-less markdown —
   * unstructured content keeps the T6-lite segmentation. */
  function draftWholeMarkdown(text, { baseSlug, title: _title, meta }) {
    const raw = String(text || '');
    if (!/^---\r?\n/.test(raw)) return null; // no frontmatter block at all
    let fm;
    let content;
    try {
      const parsed = safeMatter(raw); // gray-matter wants the WHOLE document (delimiters included)
      fm = parsed.data || {};
      content = parsed.content || '';
    } catch (err) {
      logger.warn('Whole-markdown frontmatter parse failed — falling back to segmentation', {
        baseSlug,
        error: err.message
      });
      return null;
    }
    if (!fm || typeof fm !== 'object' || !fm.title) return null; // no usable frontmatter
    const body = content.replace(/^\s*\n/, '').trim() + '\n';
    const frontmatter = { ...fm, title: String(fm.title).trim() };
    // Provenance (the standard rule — authorial sources are never touched):
    // a file with no authorial sources gets the importing document's stamp.
    if (!Array.isArray(frontmatter.sources) || frontmatter.sources.length === 0) {
      frontmatter.sources = [
        {
          kind: 'document',
          resource: meta.baseResource,
          file_id: meta.file_id,
          file_name: meta.file_name,
          locator: 'whole document'
        }
      ];
    }
    return [
      {
        path: `${baseSlug}.md`,
        frontmatter,
        body
      }
    ];
  }

  /** Split markdown text into section concepts on H1/H2/H3 headings; a document
   * without usable headings stays ONE concept. Tiny sections merge forward.
   * The locator rides sources[] so popup cards can point at the exact section. */
  function segmentMarkdown(text, { baseSlug, title, meta }) {
    const lines = String(text || '').split(/\r?\n/);
    const sections = [];
    let cur = { heading: null, lines: [] };
    for (const line of lines) {
      const m = line.match(/^(#{1,3})\s+(.+?)\s*$/);
      if (m) {
        if (cur.heading !== null || cur.lines.join('').trim()) sections.push(cur);
        cur = { heading: m[2], lines: [line] };
      } else {
        cur.lines.push(line);
      }
    }
    if (cur.heading !== null || cur.lines.join('').trim()) sections.push(cur);

    if (sections.length === 0) return [];
    let usable = sections.filter((s) => s.lines.join('').trim().length >= MIN_SEGMENT_CHARS);
    if (usable.length === 0) usable = [sections[0]];
    if (usable.length > maxSegmentsPerFile) {
      const overflow = usable.slice(maxSegmentsPerFile - 1).join('');
      usable = usable.slice(0, maxSegmentsPerFile - 1);
      usable[usable.length - 1].lines.push(overflow); // merged tail — never silently dropped
    }

    return usable.map((s, i) => {
      const multi = usable.length > 1;
      const path = multi ? `${baseSlug}-sec${i + 1}.md` : `${baseSlug}.md`;
      const secTitle = (s.heading && s.heading.trim()) || title || baseSlug;
      return {
        path,
        frontmatter: {
          type: 'topic',
          title: secTitle,
          sources: [
            {
              kind: 'document',
              resource: meta.baseResource,
              file_id: meta.file_id,
              file_name: meta.file_name,
              locator: multi ? `section "${secTitle}"` : 'whole document'
            }
          ]
        },
        body: `${s.lines.join('\n').trim()}\n`
      };
    });
  }

  // ── the run ──────────────────────────────────────────────────────────────────

  async function runDocumentsConversion(job) {
    const { repo_id, file_ids, requested_name, classification, actor } = job;
<<<<<<< HEAD
    // The run's token: the started_at the entry's queued write stamped. Every
    // write of this run carries it - a patch without it would leave the slot
    // owned by whichever writer overwrote it last (a zip import takes it with
    // its own), and this run's ownership-scoped close would match nothing.
    const startedAt = job.started_at || new Date().toISOString();
    const patchConversionOwned = (fields) => patchConversion(repo_id, { ...fields, started_at: startedAt });
    await patchConversionOwned({
=======
    const startedAt = new Date().toISOString();
    await patchConversion(repo_id, {
>>>>>>> origin/main
      status: 'converting',
      stage: 'converting',
      requested_name,
      files_done: 0,
      files_total: file_ids.length,
      concepts_done: 0,
      batches_done: 0,
      per_file: [],
      error: null,
      started_at: startedAt,
      finished_at: null
    });

    const assertRepoAlive = async () => {
      const repo = await store.fetchRepoDoc(repo_id);
      if (!repo || repo.deleted_at) {
        const e = new Error('repository ' + repo_id + ' was deleted mid-conversion — terminating the import');
        e.code = 'REPO_GONE';
        throw e;
      }
    };

    const cap = crawlConversion.maxSourceBytesFromEnv();
    const allDrafts = [];
    const perFile = [];
    let filesDone = 0;
    // B1 parity (audit 2026-09-29): the terminal record's summary now carries
    // the slug-merge counts too, so the wizard's accounting renders
    // "N new · M merged by slug" for BOTH conversion routes (the crawl path
    // writes the same shape). Index/meta rows are not special-cased here —
    // the documents route produces none.
    const ingestSummary = { created: 0, updated: 0, skipped_dedup: 0 };

    const flush = async (batch) => {
      if (batch.length === 0) return;
      await assertRepoAlive();
      const s = await ingest.ingestRepoConcepts(
        repo_id,
        { concepts: batch, classification, skipCuration: true },
        actor
      ); // IMPORT (not RAG)
      if (s) {
        ingestSummary.created += s.created || 0;
        ingestSummary.updated += s.updated || 0;
        ingestSummary.skipped_dedup += s.skipped_dedup || 0;
      }
    };

    try {
      for (const file_id of file_ids) {
        await assertRepoAlive();
        const meta = {
          file_id,
          file_name: file_id,
          baseResource: `${config.documentRepository.url}/api/files/${file_id}`
        };
        try {
          // SELF-SUFFICIENT metadata (issue #1691): the caller's cache is a fast
          // path, not a contract — a caller that omits an entry gets the
          // doc-repo GET instead of a per-file TypeError swallowed by the
          // per-file catch (every file reported CONVERSION_FAILED).
          const f = await sourceMeta(job.source_metas, file_id);
          meta.file_name = f.file_name || file_id;
          // The doc-repo field coercion is SHARED (doc-repo-client): the
          // importer, the crawl stamper and this conversion all read the same
          // doc-repo file, and a per-caller copy of the mapping drifts.
<<<<<<< HEAD
          const fields = docRepo.docRepoFileFields(f);
          meta.file_type = fields.file_type;
          // The size rides the SHARED coercion too (#1743): doc-repo writes
          // `file_size`, and a raw `f.size` read here was always undefined -
          // the DOC_SOURCE_TOO_LARGE fast path never fired.
          const size = fields.size_bytes;
=======
          meta.file_type = docRepo.docRepoFileFields(f).file_type;
          const size = Number.isFinite(f.size) ? f.size : null;
>>>>>>> origin/main
          if (size && size > cap) {
            throw Object.assign(new Error(`document too large (${size} > ${cap}) — raise OKF_MAX_CRAWL_SOURCE_MB`), {
              code: 'DOC_SOURCE_TOO_LARGE'
            });
          }
          const buf = await sourceHttp.downloadBuffer(file_id, cap);
          const ext = (String(meta.file_name).match(/(\.[a-z0-9]+)\s*$/i) || [])[1];
          const lower = (ext || '').toLowerCase();
          if (!['.pdf', '.docx', '.xlsx', '.csv', '.md', '.html', '.htm', '.txt'].includes(lower)) {
            throw Object.assign(new Error(`unsupported document format "${lower || meta.file_name}"`), {
              code: 'DOC_FORMAT_UNSUPPORTED'
            });
          }
          const converted = await convertDocument(buf, lower, meta);
          // BOTH tabular converters return {concepts, sheets} (an ARRAY of drafts)
          // while every other converter returns {text}. A .csv sibling of .xlsx MUST be
          // listed here too, or its concepts are silently dropped and the file
          // reports "imported" with nothing in the repo.
          if (lower === '.xlsx' || lower === '.csv') {
            allDrafts.push(...converted.concepts);
            const entry = {
              file_id,
              file_name: meta.file_name,
              status: 'imported',
              concepts: converted.concepts.length
            };
            // The topics leg states WHY it degraded (the fallback owner owns
            // the vocabulary); the importer copies that reason into the import
            // report and into the file's ingestion log. The import lands
            // anyway, but the operator must see the degradation.
            const topics = converted.topics;
            if (topics && topics.reason) {
              entry.topics_source = topics.source;
              // Phrased as the decision taken, not as an import outcome: the
              // ingestion log is append-only, so a warning that asserts
              // completion would survive a later failed flush as a lie. And
              // the two degradation shapes differ: a leg that degraded still
              // carries a fallback topic, a summariser that threw carries
              // none — the sentence says which.
              const hasFallbackTopic = Array.isArray(topics.topics) && topics.topics.length > 0;
              const warning = hasFallbackTopic
                ? `Topics degraded — ${topics.reason}. The concepts carry a fallback topic instead of an LLM-derived one.`
                : `Topics degraded — ${topics.reason}. No topic was applied to the concepts.`;
              entry.warning = warning;
              // NOT awaited: the mirror is best-effort (the same channel and the
<<<<<<< HEAD
              // same call the ingest worker fires without await — workers/ingestWorker.js),
=======
              // same call the ingest worker fires without await — src/host/workers/ingestWorker.js),
>>>>>>> origin/main
              // and a doc-repo round trip per file has no business on the import's
              // critical path. The conversion report above carries the same fact.
              sourceHttp.mirrorIngestionLog(file_id, `[${repo_id}] ${warning}`);
            }
            perFile.push(entry);
          } else {
            const baseSlug =
              converters.slugify(String(meta.file_name).replace(/\.[^.]+$/, '')) || `document-${perFile.length + 1}`;
            const title =
              String(meta.file_name)
                .replace(/\.[^.]+$/, '')
                .replace(/[-_]+/g, ' ')
                .trim() || baseSlug;
            // WHOLE-FILE first: a frontmatter-bearing .md is already a curated
            // concept (see draftWholeMarkdown) — never re-segment it.
            const drafts =
              (lower === '.md' && draftWholeMarkdown(converted.text, { baseSlug, title, meta })) ||
              segmentMarkdown(converted.text, { baseSlug, title, meta });
            allDrafts.push(...drafts);
            perFile.push({ file_id, file_name: meta.file_name, status: 'imported', concepts: drafts.length });
          }
        } catch (err) {
          // PER-FILE ISOLATION (the import report's partial-failure framing):
          // one bad document never aborts the batch.
          logger.warn(`Document import failed for file=${file_id}: ${err.message}`);
          perFile.push({
            file_id,
            file_name: meta.file_name,
            status: 'failed',
            error: err.message,
            code: err.code || 'CONVERSION_FAILED'
          });
        }
        filesDone += 1;
<<<<<<< HEAD
        await patchConversionOwned({
=======
        await patchConversion(repo_id, {
>>>>>>> origin/main
          status: 'converting',
          files_done: filesDone,
          per_file: perFile.slice()
        });
      }

      if (allDrafts.length === 0) {
        throw Object.assign(new Error('no concepts could be derived from the selected documents'), {
          code: 'NOTHING_IMPORTED'
        });
      }

      // WHOLE-CORPUS LINKING (David: "processed, linked … as a whole"): one pass
      // across ALL drafts — a file may link any other.
<<<<<<< HEAD
      await patchConversionOwned({ status: 'cross-linking', stage: 'cross-linking' });
=======
      await patchConversion(repo_id, { status: 'cross-linking', stage: 'cross-linking' });
>>>>>>> origin/main
      const linkCount = resolveCrossFileLinks(allDrafts);

      // Batched ingest (crawl-parity sizes).
      // CONCEPTS TOTAL published up front (David, 2026-10-11: "we need progress
      // bars with each of the stages being depicted in Step 4"). allDrafts is
      // complete by now — the file loop above drafted every topic — so the
      // denominator is known and the bar is a REAL count, not a guess. Without it
      // the concepts stage had no bar at all and Step 4 sat at 100% on files
      // while the topics were still being written.
<<<<<<< HEAD
      await patchConversionOwned({
=======
      await patchConversion(repo_id, {
>>>>>>> origin/main
        status: 'classifying',
        stage: 'classifying',
        concepts_total: allDrafts.length
      });
      const BATCH = 200;
      let batches = 0;
      for (let i = 0; i < allDrafts.length; i += BATCH) {
        await flush(allDrafts.slice(i, i + BATCH));
        batches += 1;
<<<<<<< HEAD
        await patchConversionOwned({ concepts_done: Math.min(allDrafts.length, i + BATCH), batches_done: batches });
=======
        await patchConversion(repo_id, { concepts_done: Math.min(allDrafts.length, i + BATCH), batches_done: batches });
>>>>>>> origin/main
      }

      // Rooted-graph index concept LAST (links resolve per-path) — the file set
      // becomes the repository's table of contents. Bypasses the accumulating
      // flush() on purpose (verifier B5, 2026-09-29): the index is a meta row,
      // not a produced topic — folding its created:1 into ingestSummary
      // over-counted every fresh repo's summary by exactly one. Mirrors the
      // crawl route, which never folds its index in.
      const indexTitle = requested_name || 'Imported knowledge base';
      const contents = allDrafts
        .map((d) => `- [${(d.frontmatter && d.frontmatter.title) || d.path.replace(/\.md$/, '')}](./${d.path})`)
        .join('\n');
      await ingest.ingestRepoConcepts(
        repo_id,
        {
          concepts: [
            {
              path: 'index.md',
              frontmatter: {
                type: 'index',
                title: indexTitle,
                // Born-right (#1651): every sources entry carries its resource —
                // the same baseResource shape every topic concept gets below —
                // or the conformance validator flags all 50 and the autocorrect
                // sheet has nothing derivable to propose (El Salvador, live).
                sources: file_ids.map((file_id) => ({
                  kind: 'document',
                  file_id,
                  resource: `${config.documentRepository.url}/api/files/${file_id}`
                }))
              },
              body:
                `# ${indexTitle}\n\nThis repository was imported from ${file_ids.length} document(s). ` +
                `The concepts below are the imported content, linked where the documents reference each other.\n\n## Contents\n\n${contents}\n`
            }
          ],
          classification,
          skipCuration: true
        },
        actor
      );
      batches += 1;

      // WHOLE-CORPUS LABELING: ONE curation pass over the whole import — the
      // SAME shared finalize every adapter uses (crawl parity; fail-soft).
      if (classification) {
<<<<<<< HEAD
        await patchConversionOwned({ status: 'classifying', stage: 'curating' });
=======
        await patchConversion(repo_id, { status: 'classifying', stage: 'curating' });
>>>>>>> origin/main
        try {
          const cRepo = await store.fetchRepoDoc(repo_id);
          await ingest.runImportCuration(repo_id, cRepo, classification);
        } catch (err) {
          logger.warn('Documents curation pass failed (non-fatal)', { repo_id, error: err.message });
        }
      }

      // WHOLE-CORPUS TOPIC LINK AUTHORING (Story 1-8g-p): the import above only
      // links what the source documents already cite. A corpus of bulletins that
      // never cites itself lands with an empty graph — this authors the missing
      // edges with the SAME generic service the editor exposes on demand
      // (POST /repos/:id/topic-links). Runs AFTER labeling so the neighbour index
      // sees labels + summaries. Fail-soft: a failed pass leaves the structural
      // links intact and the import still reports done.
      let topicLinks = null;
      if (topicLinkAuthoring.enabled()) {
<<<<<<< HEAD
        await patchConversionOwned({ status: 'linking-topics', stage: 'linking-topics' });
=======
        await patchConversion(repo_id, { status: 'linking-topics', stage: 'linking-topics' });
>>>>>>> origin/main
        try {
          const cRepo = await store.fetchRepoDoc(repo_id);
          // Per-batch progress so Step 4 can draw a REAL bar for this stage
          // (David, 2026-10-11: "we need progress bars with each of the stages
          // being depicted in Step 4"). Without it the stage is a flat panel for
          // ~3 minutes with no indication anything is happening — the exact
          // complaint. Throttled to one write per 2s; the final call passes
          // through unthrottled so the terminal counters are never lost.
          let lastLinkWrite = 0;
          // Progress writes are SERIALISED through one chain and the chain is
          // awaited before the run returns. Fired detached, an intermediate
          // write could land AFTER the terminal one, so the last value the UI
          // ever saw was a stale partial counter rather than the final state.
          let linkWrites = Promise.resolve();
          const writeLinkProgress = (p) => {
            linkWrites = linkWrites
              .then(() =>
<<<<<<< HEAD
                patchConversionOwned({
=======
                patchConversion(repo_id, {
>>>>>>> origin/main
                  link_progress: {
                    phase: p.phase || null,
                    batches_done: p.batches_done || 0,
                    batches_total: p.batches_total || 0,
                    written: p.written || 0,
                    // #2196 — the fail-soft tally travels with the import's own
                    // progress record too: a batch that failed is skipped, and
                    // the concepts in it end the import with no link.
                    batches_failed: p.batches_failed || 0,
                    concepts_unlinked: p.concepts_unlinked || 0
                  }
                })
              )
              .catch((e) => logger.warn('OKF topic-link progress write failed: ' + e.message, { repo_id }));
            return linkWrites;
          };
          topicLinks = await topicLinkAuthoring.authorRepoTopicLinksGuarded(cRepo, {
            actor,
            onProgress: (p) => {
              const now = Date.now();
              if (!p.final && now - lastLinkWrite < 2000) return;
              lastLinkWrite = now;
              writeLinkProgress(p);
            }
          });
          await linkWrites; // the terminal counters are durable before the run moves on
          logger.info(
            `Documents topic-link authoring: ${topicLinks.written} link(s) across ${topicLinks.concepts_linked}/${topicLinks.total} concept(s) in ${topicLinks.elapsed_ms}ms` +
              // #2196 — a skipped batch is not a clean success; the log says how
              // many concepts ended the import with no link.
              (topicLinks.batches_failed
                ? ` — ${topicLinks.batches_failed} batch(es) failed, ${topicLinks.concepts_unlinked} concept(s) left unlinked`
                : '')
          );
        } catch (err) {
          logger.warn('Documents topic-link authoring failed (non-fatal)', { repo_id, error: err.message });
        }
      }

      const failedFiles = perFile.filter((p) => p.status === 'failed').length;
<<<<<<< HEAD
      const closed = await crawlConversion.closeConversionDurably(repo_id, startedAt, {
=======
      await patchConversion(repo_id, {
>>>>>>> origin/main
        status: 'done',
        stage: 'done',
        files_done: filesDone,
        files_total: file_ids.length,
        per_file: perFile.slice(),
        concepts_done: allDrafts.length,
        batches_done: batches,
        links: linkCount,
        summary: {
          files_total: file_ids.length,
          files_imported: filesDone - failedFiles,
          files_failed: failedFiles,
          concepts: allDrafts.length,
          links: linkCount,
          // Story 1-8g-p: structural (authored-in-source) vs AUTHORED
          // (whole-corpus semantic) edges are counted separately so the wizard
          // can say which mechanism produced the graph.
          authored_links: topicLinks ? topicLinks.written : 0,
          created: ingestSummary.created,
          updated: ingestSummary.updated,
          skipped_dedup: ingestSummary.skipped_dedup
        },
<<<<<<< HEAD
        // A stale failure from a foreign flip must not survive a completed
        // run - the same clearing the run's start write does.
        error: null,
        finished_at: new Date().toISOString()
      });
      if (!closed.written && !closed.armed) {
        crawlConversion.warnForeignClose(repo_id, 'Documents', "the run's outcome");
      }
=======
        finished_at: new Date().toISOString()
      });
>>>>>>> origin/main
      logger.info(
        `Documents conversion DONE repo=${repo_id} files=${filesDone}/${file_ids.length} concepts=${allDrafts.length} links=${linkCount}` +
          (topicLinks ? ` authored=${topicLinks.written}` : '')
      );
    } catch (err) {
      logger.error(`Documents conversion FAILED repo=${repo_id} code=${err.code || '-'}: ${err.message}`);
<<<<<<< HEAD
      // The durable close: the failure is RECORDED (a keep-soft write left the
      // repository reading 'running' with no worker), the write is ownership-
      // scoped, and a write that fails twice arms the strand for a sweep to
      // close - the arm is persisted, so any replica closes it (#2524, #2525).
      const closed = await crawlConversion.closeConversionDurably(
        repo_id,
        startedAt,
        crawlConversion.failedConversionRecord(err, { per_file: perFile.slice() })
      );
      if (!closed.written && !closed.armed) {
        crawlConversion.warnForeignClose(repo_id, 'Documents', 'the failure');
      }
=======
      await patchConversion(repo_id, crawlConversion.failedConversionRecord(err, { per_file: perFile.slice() }));
>>>>>>> origin/main
      throw err;
    }
  }

  // ── entry ────────────────────────────────────────────────────────────────────

  async function startDocumentsConversion({ repo_id, file_ids, requested_name, classification, actor }) {
    if (!repo_id) throw Object.assign(new Error('repo_id is required'), { code: 'VALIDATION_ERROR', status: 400 });
    if (!Array.isArray(file_ids) || file_ids.length === 0) {
      throw Object.assign(new Error('file_ids must be a non-empty array'), { code: 'VALIDATION_ERROR', status: 400 });
    }
    if (file_ids.length > maxFiles) {
      throw Object.assign(
        new Error(`too many documents selected (${file_ids.length} > ${maxFiles}) — raise OKF_MAX_IMPORT_FILES`),
        { code: 'TOO_MANY_FILES', status: 400 }
      );
    }
    if (new Set(file_ids).size !== file_ids.length) {
      throw Object.assign(new Error('file_ids contains duplicates'), { code: 'VALIDATION_ERROR', status: 400 });
    }

    // ONE conversion per repo at a time, whichever path started it — claimed
    // synchronously by the one shared guard implementation (issue #1684), so
    // the repo is invisible to a second start for the whole of the awaited
    // window below (the pre-flight + the queued patch + the per-file source
    // stamping).
    //
    // The claim is taken BEFORE the import pre-flight (issue #1775): the
    // pre-flight costs up to OKF_MAX_IMPORT_FILES doc-repo metadata GETs plus
    // the duplicate query, and a racing start used to pay all of it before it
    // was refused. The cheap shape validations above still come first, so a
    // malformed request keeps its own VALIDATION_ERROR.
    await crawlConversion.sweepInterruptedOnce();
    const settleInFlight = crawlConversion.reserveConversion(repo_id);

    // Idempotency contract (story 7.7): a document stamped by a DIFFERENT,
    // still-existing OKF repository is a 409 — the UI badge is advisory only.
    // A stamp whose repo no longer exists is STALE and self-heals (restamped
    // by stampSources below), so a deleted repo never bricks its documents.
    // CONTENT contract (David, 2026-09-14): the same is true for the same
    // CONTENT in a DIFFERENT file — doc-repo stores every file's SHA-256, and
    // a candidate whose hash already backs a LIVE repository is refused, so
    // re-uploaded copies of one corpus can never fork the knowledge base.
    //
    // ONE metadata fetch per file: this pre-flight read is the import's single
    // doc-repo metadata round trip — it rides on to stamping (metaByKey) and
    // the conversion (job.source_metas). The cache is null-prototype: a plain
    // object resolves a prototype-named file id to an INHERITED value (issue
    // #1685).
<<<<<<< HEAD
    // ONE token per run: the `started_at` the queued write stamps, carried by
    // every write of this run. It identifies the run that owns the conversion
    // slot - what the terminal close is scoped to (#2524) and what the armed
    // sweep matches (#2523). The runner must not mint a second one.
    const runStartedAt = new Date().toISOString();
=======
>>>>>>> origin/main
    const queued = {
      status: 'queued',
      stage: 'queued',
      files_done: 0,
      files_total: file_ids.length,
      error: null,
<<<<<<< HEAD
      started_at: runStartedAt
=======
      started_at: new Date().toISOString()
>>>>>>> origin/main
    };
    const metaByKey = Object.create(null);
    // The content claim (issue #1744) — released on every path below.
    let claimed = [];
    // The conversion record as it stands BEFORE this run writes anything (the
    // queued write below hands it back): a refused start must leave the
    // repository as it found it.
    let previous = null;
    try {
      // The conversion record is written FIRST, so the repository SHOWS the run
      // while the pre-flight works: the reservation now spans the pre-flight,
      // and a lock with no visible owner is a lock nobody can explain (#1775).
      // The write hands back the record it replaced: a refused start restores
      // exactly that one (see the catch below).
      previous = await patchConversionReturningOld(repo_id, queued);

      // The FILES are claimed BEFORE the pre-flight: the claim is what closes
      // the duplicate-content window, and claiming the files first also keeps
      // a refused RETRY (the web client retries an in-flight answer) from
      // paying the pre-flight again.
      claimed = claims.claimContent(repo_id, 'file', file_ids);

      // The connection is taken BEFORE the pre-flight — the legacy shape: a
      // CONNECTION failure propagates RAW from the start (the duplicate gate
      // and the existence check stay inside). The ONE handle serves every
      // pre-flight read (the existence probes + the duplicate gate), exactly
      // as the legacy loop handle did.
      const db = await getDb();
      const candidateHashes = []; // the content hashes — the gate matches on them
      // The stamped-repository existence check is MEMOIZED: every candidate
      // file carries the same stamp when a corpus moves from one repository to
      // another, and the check is a database read per file.
      const stampedRepoExists = new Map();
      for (const file_id of file_ids) {
        let meta;
        try {
          meta = await docRepo.fetchDocMeta(file_id);
          metaByKey[file_id] = meta;
        } catch (err) {
          // The internal reason stays in the log — the client gets a fixed
          // sentence naming the document, not the upstream error text.
          logger.warn('Source document could not be verified in the document repository', {
            repo_id,
            file_id,
            error: err.message
          });
          throw Object.assign(
            new Error(`source document ${file_id} could not be verified in the document repository`),
            {
              code: 'SOURCE_UNVERIFIABLE',
              status: 502
            }
          );
        }
        const stamped = meta && meta.okf_repo_id;
        if (stamped && stamped !== repo_id) {
          let exists = stampedRepoExists.get(stamped);
          if (exists === undefined) {
            try {
              exists = !!(await store.repoDocExists(stamped, db));
            } catch {
              exists = false; // tombstoned/gone → stale stamp, import proceeds
            }
            stampedRepoExists.set(stamped, exists);
          }
          if (exists) {
            throw Object.assign(
              new Error(`document "${meta.file_name || file_id}" is already the source of OKF repository ${stamped}`),
              { code: 'DOCUMENT_IN_ANOTHER_REPO', status: 409 }
            );
          }
        }
        if (meta && meta.file_hash) {
          candidateHashes.push(meta.file_hash);
        }
      }
      // The CONTENT is claimed too, now that the hashes are known (issue
      // #1744): the duplicate query reads the OTHER repositories' stamped
      // sources, and this run's own stamp only lands later — so without the
      // claim two concurrent runs into two DIFFERENT repositories both pass the
      // query and the same content ends up in two live repositories.
      claimed = claimed.concat(claims.claimContent(repo_id, 'hash', candidateHashes));
      if (candidateHashes.length > 0) {
        const dup = await store.fetchDuplicateContentRow(repo_id, candidateHashes, db);
        if (dup) {
          const names = dup.dupFiles.map((d) => d.file_name || d.file_id).join(', ');
          throw Object.assign(
            new Error(
              `the same content is already imported into OKF repository "${dup.name}" (files: ${names}) — delete that repository before importing these documents`
            ),
            { code: 'DUPLICATE_CONTENT', status: 409 }
          );
        }
      }
      await stampSources(repo_id, file_ids, metaByKey);
    } catch (err) {
      // A refused start restores a prior TERMINAL conversion record — a healthy
      // 'done' with its summary, or an earlier 'failed' with its error — rather
      // than overwriting it with this refusal. The web client renders a failed
      // record as "import failed — delete the repository", which would be a lie
      // about a healthy repository. The conversion is restored while updated_at
      // changes; the reason for this refusal travels with the response. With no
      // prior terminal record, the record is closed as failed: the
      // interrupted-conversion sweep is one-shot per
      // process and has already run, so nothing else would ever close a queued
      // record with no worker. It is written BEFORE the reservation is
      // released — a write landing after a concurrent start's own record
      // would clobber it.
      //
      // COMPARE-AND-SET: the record is written only while it is still THIS
      // run's ('queued', with this run's started_at). The zip-ingest path does
      // NOT take the conversion reservation and MERGEs into the same
      // attribute — a blind write here would destroy that writer's progress
      // record, which is the very clobber this restore exists to avoid.
      const restore = previous && crawlConversion.isTerminal(previous);
      const close = restore
        ? previous
        : crawlConversion.failedConversionRecord(err, {
            files_done: 0,
            files_total: file_ids.length,
            per_file: [],
            started_at: queued.started_at
          });
<<<<<<< HEAD
      // The SHARED durable close (crawl-conversion owns the slot and the ONE
      // primitive): written only while the record is still THIS run's, one
      // retry spent, and a write that fails twice ARMS the strand - the arm is
      // persisted, so ANY replica's next sweep closes it (#2524, #2525).
      const closed = await crawlConversion.closeConversionDurably(repo_id, queued.started_at, close, {
        replace: restore
      });
      if (!closed.written) {
        if (closed.armed) {
          // The write failed twice and the strand is armed: an operator reading
          // "not this run's" would debug a concurrency story instead of the
          // outage that happened.
          logger.warn('Failed-start record could not be written — the strand is armed for a sweep to close', {
            repo_id
          });
        } else {
          logger.warn("Conversion record is not this run's — left untouched", { repo_id });
        }
=======
      try {
        // ONE atomic statement: the record is written only while it is still
        // THIS run's. The conversion record is a shared slot — the zip-ingest
        // path (which takes no reservation) writes its own fields into it — so
        // a blind write would clobber that writer.
        const written = await closeConversionIfOwned(repo_id, queued.started_at, close, restore);
        if (!written) {
          logger.warn("Conversion record is not this run's — left untouched", { repo_id });
        }
      } catch (patchErr) {
        // The request is already an error; this is the SECOND failure — the
        // repository keeps a 'queued' record it never closes, which blocks its
        // transitions. It must not be a quiet warning.
        logger.error('Failed-start record could not be written — the repository keeps a queued conversion', {
          repo_id,
          error: patchErr.message
        });
>>>>>>> origin/main
      }
      // The reservation must not outlive a failed start — the repo is free again.
      claims.releaseContent(repo_id, claimed);
      crawlConversion.releaseConversion(repo_id, settleInFlight);
      throw err;
    }
    // The sources are stamped: from here on the DUPLICATE_CONTENT gate reads
    // this repository's own content, so the claim has done its job.
    claims.releaseContent(repo_id, claimed);

<<<<<<< HEAD
    const job = {
      repo_id,
      file_ids,
      source_metas: metaByKey,
      requested_name,
      classification,
      actor: actor || null,
      started_at: queued.started_at
    };
=======
    const job = { repo_id, file_ids, source_metas: metaByKey, requested_name, classification, actor: actor || null };
>>>>>>> origin/main
    const runner = (async () => {
      let acquired = false;
      try {
        // The slot acquire is INSIDE the try: a rejection there must still
        // release the reservation, or the repo stays 409-locked forever.
        await crawlConversion.acquireSlot();
        acquired = true;
        await withSpan('okf.documents.conversion', async (span) => {
          span.setAttribute('okf.repo_id', repo_id);
          span.setAttribute('okf.files_total', file_ids.length);
          await runDocumentsConversion(job);
        });
      } catch {
        // Terminal state already recorded by runDocumentsConversion.
      } finally {
        if (acquired) crawlConversion.releaseSlot();
        crawlConversion.releaseConversion(repo_id, settleInFlight);
      }
    })();
    // The runner swallows its own errors (the terminal state is recorded by
    // runDocumentsConversion); this guard keeps a rejection raised in its
    // finally from surfacing as an unhandled rejection — Node 22 treats those
    // as fatal.
    runner.catch(() => {});
    return queued;
  }

  return {
    live: crawlConversion.live,
    startDocumentsConversion,
    stampSources,
    propagateRestrictedToSources,
    segmentMarkdown,
    draftWholeMarkdown
  };
}

module.exports = {
  createProducerDocumentsService,
  // the module-level pure vocabulary — ONE identity with the shim re-export
  structurePlainText,
  isHeadingCandidate,
  resolveCrossFileLinks
};
