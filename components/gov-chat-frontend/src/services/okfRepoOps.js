/**
 * okfRepoOps — shared OKF repository operations library (Story #978).
 *
 * The ONE client-side implementation of repo/concept file operations, used by
 * BOTH UI approaches (Studio wizard steps and the Studio editor) so they have
 * equal features:
 *   createRepo        — empty repo + index.md skeleton (type: index)
 *   createConcept     — "+ Add concept": frontmatter-normalized paste, auto
 *                       append to the index body's `## Contents` TOC
 *   deleteConcept     — one-concept retraction (meta + chunks + edges)
 *   applyLabel        — Knowledge-Hierarchy label write for one concept
 *   splitModeConcepts — crawler split modes (re-exported for reuse)
 *
 * PARTIAL CREATE (#1350): when a repo is minted but its content import
 * fails, the error is promoted to the typed INDEX_IMPORT_FAILED contract
 * (stable code + the created repo as a first-class field) — see
 * promoteToPartialCreate.
 *
 * Pure orchestration over the service layer — no Vuex, no components — so
 * any UI can drive it.
 */

import repoOkfService from './repoOkfService';
import conceptService from './conceptService';
import httpService from './httpService';
import serviceTreeService from './serviceTreeService';
import { safeMatter } from './safeMatter';

/** Slug for new concept paths: a client-side mirror of the okf-server base
 * slug grammar (issue #1190 SSOT) for locally-minted concept paths. Two
 * LOCAL divergences from the server's ingest grammar, both deliberate:
 * the 80-char cap (ingest is uncapped) and no NFKD fold ('Café' stays
 * 'caf' here, 'cafe' server-side) — identity-visible across creation
 * venues; relocation to shared/lib is tracked in #1692. */
export function slugifyConcept(input) {
  if (!input) return 'concept';
  return (
    String(input)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 80) || 'concept'
  );
}

/**
 * The PARTIAL-CREATE contract (#1350 review closeout): the repository was MINTED
 * server-side but its content import (index skeleton, zip bundle) failed.
 * The three layers that read it — okfRepoOps → the store's create actions →
 * the create UIs (Entry step, StudioTab dialog) — agree on ONE discriminator:
 * the stable INDEX_IMPORT_FAILED code, with the created repo carried as a
 * FIRST-CLASS `repo` field of the envelope (open it instead of retrying —
 * a retry mints a SECOND repo). Before this contract the error object was
 * mutated with an undocumented `repo` field the consumers had to re-detect
 * by presence; a consumer reading `code` learned nothing.
 */
export const INDEX_IMPORT_FAILED = 'INDEX_IMPORT_FAILED';

/**
 * Promote a transport error to the partial-create contract above. The error
 * is annotated IN PLACE — every field the service layers attached (status,
 * message, ...) survives for upstream diagnostics — and the promotion is
 * logged structurally: this is a partial SUCCESS (the repo exists and stays
 * openable), not a plain failure, and the record must show both halves.
 */
function promoteToPartialCreate(err, repo, stage) {
  const transportCode = err && err.code;
  if (err && typeof err === 'object') {
    err.code = INDEX_IMPORT_FAILED;
    err.repo = repo;
  }
  console.warn('[okfRepoOps] repo minted but its content import failed — the repo stays openable', {
    code: INDEX_IMPORT_FAILED,
    stage,
    repo_id: (repo && repo.repo_id) || null,
    transport_code: transportCode || null,
    transport_message: (err && err.message) || null
  });
  return err;
}

/**
 * Subject-area options from the Knowledge Hierarchy CATEGORY level — the
 * same curated tree the editor's label picker uses (serviceTreeService.
 * getAdminCategories; David, 2026-09-04: dashboard Subject Areas follow the
 * Knowledge Hierarchy Categories, never a hard-coded list).
 *   - 'general' is the fallback ONLY when the hierarchy is unreachable or
 *     empty — never a listed option when the tree loads.
 *   - `repoDomains` (distinct live-repo domains) missing from the KH list
 *     are appended as "X (legacy)" so filters never orphan existing repos.
 */
export async function loadSubjectAreaOptions(repoDomains = []) {
  let cats;
  try {
    cats = (await serviceTreeService.getAdminCategories('en')) || [];
  } catch {
    cats = [];
  }
  const opts = [];
  for (const cat of cats) {
    const name = cat && (cat.name || cat.nameEN);
    if (name) opts.push({ value: String(name), label: String(name) });
  }
  // Legacy-domain append runs BEFORE the empty-hierarchy early return
  // (round 16, #80129): the docstring above promises that a repo whose
  // domain is missing from the KH list is still offered, so an unreachable
  // hierarchy (the exact case that produced the empty list) must not leave
  // a 'water-supply' repo forced to 'general'.
  const known = new Set(opts.map((o) => o.value));
  for (const d of new Set((repoDomains || []).filter(Boolean).map((d) => String(d)))) {
    if (!known.has(d)) opts.push({ value: d, label: d + ' (legacy)' });
  }
  if (!opts.length) return [{ value: 'general', label: 'General' }];
  return opts;
}

/**
 * Scope-segment slug for ACL `required_scopes`: lowercase [a-z0-9-] only —
 * the scope parser shreds on whitespace, and Subject Areas are KH display
 * names ('Water Supply') since the hierarchy-driven wave (defense-in-depth;
 * server-side normalization lands separately). Empty input falls back to
 * 'general' so a scope segment is never blank.
 *
 * A MIRROR of the server's scope-segment grammar (services/slug.js slugFor,
 * #1190) with two local divergences: no 80-char cap and a 'general'
 * fallback (the server's is 'repo'). Currently masked — createRepo strips
 * client okf:t:* scopes and recomputes server-side — but keep the pairing
 * in mind before any path starts trusting client scopes (#1692).
 */
function slugScopeDomain(input) {
  return (
    String(input || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'general'
  );
}

/**
 * LABELS BOUNDED TO SUBJECT AREA (David's curation rule, 2026-09-05): the
 * label picker offers ONLY the services UNDER the repo's Subject Area —
 * getAdminCategories → the category matching `domain` → its children
 * (services level). A domain with no KH match (legacy repo) falls back to
 * the FULL tree so curation is never blocked, with `bounded: false` so the
 * UI can surface a hint. Pure function — single-sourced for the editor rail,
 * the tree label chips, and any future picker.
 *
 * @param {Array} categories  serviceTreeService.getAdminCategories('en') tree
 * @param {string} domain     the repo's Subject Area (KH category name)
 * @returns {{options: Array<{value,label}>, bounded: boolean}}
 */
export function labelOptionsForDomain(categories, domain) {
  const cats = Array.isArray(categories) ? categories : [];
  const toOption = (svc) => {
    const name = svc && (svc.name || svc.nameEN || svc.serviceKey || svc._key);
    return name ? { value: String(name), label: String(name) } : null;
  };
  const cat = cats.find((c) => c && (c.name || c.nameEN) === domain);
  if (cat) {
    const options = (cat.children || []).map(toOption).filter(Boolean);
    if (options.length) return { options, bounded: true };
    // Category exists but carries no services — full tree, still unbounded.
  }
  const options = [];
  for (const c of cats) {
    for (const svc of (c && c.children) || []) {
      const opt = toOption(svc);
      if (opt) options.push(opt);
    }
  }
  return { options, bounded: false };
}

/**
 * Create an empty draft repo with an index.md skeleton (bundle root).
 * Returns the created repo doc.
 */
export async function createRepo({ name, domain }) {
  if (!name || typeof name !== 'string') {
    const err = new Error('name is required');
    err.code = 'VALIDATION_ERROR';
    throw err;
  }
  const d = domain || 'general';
  let repo;
  try {
    repo = await repoOkfService.create({
      name: name.trim(),
      domain: d,
      acl: { required_scopes: [`okf:t:${slugScopeDomain(d)}:admin`] },
      lifecycle_state: 'draft'
    });
  } catch (err) {
    // 409 DUPLICATE_REPO is a HANDLED, user-facing outcome (the create dialog
    // tells the steward to pick another name) — surface it as its own code,
    // not a generic CREATE_FAILED.
    if (err && (err.status === 409 || (err.data && err.data.error === 'DUPLICATE_REPO'))) {
      err.code = 'DUPLICATE_REPO';
    }
    throw err;
  }
  if (!repo || !repo.repo_id) {
    const err = new Error('repo creation returned no repo_id');
    err.code = 'CREATE_FAILED';
    throw err;
  }
  try {
    await repoOkfService.importConcepts(repo.repo_id, [
      {
        path: 'index.md',
        frontmatter: { type: 'index', title: name.trim(), sources: [] },
        body: `# ${name.trim()}\n\n## Contents\n\n`
      }
    ]);
  } catch (err) {
    // The repo EXISTS server-side (round 16, #80123) — a bare CREATE_FAILED
    // here reads as "nothing happened", the user retries, and the first
    // repo lingers as an orphan draft card with no index concept. Round 30
    // (#1350): the partial result is the TYPED contract — the stable
    // INDEX_IMPORT_FAILED code with the created repo as a first-class
    // `repo` field — not an ad-hoc field mutation the consumers had to
    // re-detect by presence.
    throw promoteToPartialCreate(err, repo, 'index_skeleton');
  }
  return repo;
}

/**
 * Build the import-ready concept payload for a NEW concept file. Pasted
 * markdown is NORMALIZED to the OKF standard: frontmatter parsed + merged
 * over conformant defaults (paste wins per-field). Pure function.
 */
export function buildConceptPayload({ title, type = 'topic', body = '', existingIds = [] }) {
  const base = slugifyConcept(title);
  let slug = base;
  let n = 2;
  const taken = new Set(existingIds);
  while (taken.has(slug)) slug = `${base}-${n++}`;

  let pasteFm = {};
  let pasteBody = body || '';
  try {
    const parsed = safeMatter(pasteBody || '');
    pasteFm = parsed.data || {};
    pasteBody = parsed.content || '';
  } catch {
    /* no/invalid frontmatter — treat as raw body */
  }
  const frontmatter = {
    type: pasteFm.type || type,
    title: pasteFm.title || String(title).trim(),
    sources: Array.isArray(pasteFm.sources) ? pasteFm.sources : []
  };
  if (Array.isArray(pasteFm.tags) && pasteFm.tags.length) frontmatter.tags = pasteFm.tags;
  if (pasteFm.description) frontmatter.description = pasteFm.description;
  return { path: `${slug}.md`, frontmatter, body: pasteBody.trim(), concept_id: slug };
}

/**
 * Append a TOC line to the index concept's body and PATCH it. BODY-ONLY
 * (labels write-through, 2026-09-05): the server keeps the STORED
 * frontmatter, so the append can no longer round-trip a stale fm snapshot
 * and clobber a just-written label on the index concept. Best-effort: a
 * missing/failed index update never fails the concept creation.
 */
export async function appendToIndexToc(repoId, indexRow, conceptTitle, conceptSlug) {
  try {
    const got = await conceptService.get(repoId, indexRow.concept_id);
    const row = got && typeof got === 'object' && got.concept_id ? got : null;
    if (!row) return false;
    const bodyText = row.body || '';
    const line = `- [${conceptTitle}](concepts/${conceptSlug}.md)`;
    // Round 11 (!622): the line goes AFTER the Contents block — the old
    // form appended it to the END of the whole body, so once a curator
    // put real content below the TOC every later '+ Add concept' link
    // landed detached after the body text and the index drifted from the
    // concept set with each add. Insert after the heading's existing
    // contiguous list block (or right under the heading when it is empty).
    const headingRe = /(^|\n)(## Contents)[ \t]*\n/;
    const match = bodyText.match(headingRe);
    let nextBody;
    if (!match) {
      nextBody = `${bodyText.replace(/\s*$/, '')}\n\n## Contents\n\n${line}\n`;
    } else {
      const headEnd = match.index + match[0].length;
      const rest = bodyText.slice(headEnd);
      // The list block the heading already owns: the blank line(s) under the
      // heading, then contiguous list items (and blank lines between them) —
      // nothing else. Stops at the first non-list line, so the body content
      // after the TOC is never swallowed.
      const listBlock = rest.match(/^((?:[ \t]*\n)*(?:[ \t]*(?:[-*+]|\d+\.)[ \t]+[^\n]*\n(?:[ \t]*\n)*)*)/);
      const insertAt = headEnd + (listBlock ? listBlock[0].length : 0);
      // BLANK LINE AFTER THE BULLET (round 20, #80799): CommonMark reads a
      // paragraph on the line right after a list item as a LAZY CONTINUATION
      // of that item — the round-11 insert joined the following text
      // directly, so content below the TOC was absorbed INTO the last bullet
      // and vanished from the rendered body, on every '+ Add concept'.
      // The rest never starts with a newline (the list-block regex consumes
      // the trailing blanks); strip only indentation, never blank lines.
      nextBody = `${bodyText.slice(0, insertAt).replace(/\s*$/, '')}\n${line}\n\n${bodyText
        .slice(insertAt)
        .replace(/^[ \t]+/, '')}`;
    }
    await repoOkfService.patchConceptBody(repoId, indexRow.concept_id, nextBody);
    return true;
  } catch {
    return false;
  }
}

/**
 * Add a concept file end-to-end: build payload → import → auto-append the
 * index TOC. Returns { concept_id, index_updated }.
 */
export async function addConcept({ repoId, title, type, body, existingIds = [], indexRow = null }) {
  const payload = buildConceptPayload({ title, type, body, existingIds });
  await repoOkfService.importConcepts(repoId, [payload]);
  let indexUpdated = false;
  if (indexRow) {
    indexUpdated = await appendToIndexToc(repoId, indexRow, payload.frontmatter.title, payload.concept_id);
  }
  return { concept_id: payload.concept_id, title: payload.frontmatter.title, index_updated: indexUpdated };
}

/**
 * Knowledge-Hierarchy label write for one concept (used by BOTH the editor
 * right rail / tree label chips and the wizard Curate step).
 */
export async function applyLabel(repoId, conceptId, labels) {
  return conceptService.update(repoId, conceptId, { labels });
}

/**
 * Delete one concept (meta + chunks + graph edges) via the okf-server.
 */
export async function deleteConcept(repoId, conceptId) {
  return repoOkfService.deleteConcept(repoId, conceptId);
}

// ─── BUILDING GATE (David, 2026-09-02; import/RAG boundary 2026-09-04) ──────
// A repo whose source file is still converting is NOT reviewable content
// yet: the workflow pins it to Import and refuses lifecycle moves. Since
// the import/RAG boundary, RAG indexing does NOT exist before the lifecycle
// ingest transition — the drain arms at ingest (repo.rag_drain_active +
// repo.rag_ingestion), parsed counts never gate anything pre-ingest, and
// publish is gated by CONTENT only (conformance + PII; the mint refuses an
// ACTIVE drain with DRAIN_IN_PROGRESS). This mirrors the server's
// buildingBlocker for the UI. Terminal vocabulary is
// single-sourced with the crawl-conversion contract: terminal =
// 'done' | 'failed' ONLY (missing conversion = not building).

/** True while the repo is being built: an import conversion is active, or
 * the RAG drain is running (rag_ingestion.status === 'draining', armed by
 * the lifecycle ingest transition). Parsed rows accumulating at import are
 * NORMAL now — they wait, undrained, until ingest arms — so indexing_pending
 * alone is NOT "building". */
export function isBuilding(repo) {
  if (!repo) return false;
  // P0-UI (David's re-test, 2026-09-08): 'publish' is NEVER building —
  // serving truth wins (ingested_at set), and a post-publish re-drain is a
  // REBUILD (shown as the Re-draining chip), not an import-phase state.
  // This kills the stale-drain-flag projection that rendered serving repos
  // as Building/Import.
  if (repo.lifecycle_state === 'publish') return false;
  const conv = repo.conversion;
  if (conv && !['done', 'failed'].includes(conv.status)) return true;
  return !!(repo.rag_ingestion && repo.rag_ingestion.status === 'draining');
}

/** P0-UI: a publish-state repo whose RAG drain is genuinely running —
 * covers BOTH the serving re-drain AND the between-state after a
 * re-ingest click (publish, drain armed, settle not yet completed). Keys
 * on the drain flags, NOT on ingested_at. */
export function isRedraining(repo) {
  if (!repo) return false;
  if (repo.lifecycle_state !== 'publish') return false;
  if (repo.rag_drain_active === true) return true;
  return !!(repo.rag_ingestion && repo.rag_ingestion.status === 'draining');
}

/** #932 step-1 (operator ruling, 2026-11-05): the edit-to-drain window,
 * made visible. TRUE while the current bundle version has never completed a
 * drain AND a drain has happened before — i.e. the frontmatter labels the
 * curator sees were edited after the last drain, and the drained chunk
 * labels still carry the previous version until the next ingest applies
 * them ("labels stale — re-ingest to apply").
 *
 * Semantics per transition (lifecycle-service.js):
 *   publish mints a new version and resets ingested_at/ingested_version to
 *   null; the drain settle sets ingested_version = version. So the current
 *   version is live iff ingested_at is set AND ingested_version === version.
 *   A prior drain is evidenced by the persistent rag_ingestion record
 *   (status completed/failed/cancelled keeps requested_at) — without it the
 *   labels were never in RAG and there is nothing stale, so a fresh repo
 *   under curation stays marker-free. While a drain is RUNNING the
 *   Ingesting… chip owns the window (isRedraining), so this returns false —
 *   the application is already in flight, not pending.
 *   Retracted/unpublished repos are out of the publish lane entirely. */
export function isLabelsStale(repo) {
  if (!repo) return false;
  if (repo.lifecycle_state !== 'publish') return false;
  if (isRedraining(repo)) return false;
  if (repo.ingested_at && repo.ingested_version === repo.version) return false;
  return !!(repo.rag_ingestion && repo.rag_ingestion.requested_at);
}

// ─── Lifecycle (David, 2026-08-28) ───────────────────────────────────────────
// Lifecycle transitions go through the store's okfRepoOps.lifecycle()
// (store/modules/okf.js) — the single transition surface. Six thin wrappers
// that duplicated it per-action were removed as dead code (review !622
// wave 2, #78695: zero non-test callers, and the publish wrapper's docstring
// still described the retired supersede model).

/** Delete the whole repository (refused while an ingested version serves).
 * `reason` (W8 #925): optional steward-provided WHY, audited server-side. */
export function deleteRepo(repoId, reason) {
  return repoOkfService.deleteRepo(repoId, reason);
}

/** List the repo's version manifests (newest first) for the versions panel. */
export function listVersions(repoId) {
  return repoOkfService.listVersions(repoId);
}

// ─── Zip export / import (David, 2026-08-28) ────────────────────────────────
// Export: any repo, any state — the okf-server builds the zip on the fly
// (GET /okf/repos/:id/export) and the browser saves it under the repo+version
// file name. Import: a zip bundle creates a draft repo + imports its
// concepts (the server's 2.9.5 unzip path) — the zip's file doc carries repo_id +
// is_bundle, so the artifact linkage exists from the first minute.

/** Trigger a browser download of the repo's zip bundle. */
export async function exportRepoZip(repo) {
  if (!repo || !repo.repo_id) throw new Error('repo is required');
  const res = await httpService.get(
    `/okf/repos/${encodeURIComponent(repo.repo_id)}/export`,
    {},
    { responseType: 'blob' }
  );
  const headerName = (() => {
    const cd = (res && res.headers && res.headers['content-disposition']) || '';
    const m = /filename="?([^";]+)"?/.exec(cd);
    return m ? m[1] : null;
  })();
  const fallback = `${slugifyConcept(repo.name || repo.repo_id)}-v${repo.version || 0}.zip`;
  const blob = new Blob([res && res.data], { type: 'application/zip' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = headerName || fallback;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoke on the NEXT task (round 16, #80128): revoking in the same task
  // as the click can cancel the browser's asynchronous blob snapshot — the
  // download arrives empty/partial on some paths.
  setTimeout(() => URL.revokeObjectURL(url), 0);
  return headerName || fallback;
}

/** Read a File as base64 (no data: prefix). */
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',').pop());
    reader.onerror = () => reject(new Error('failed to read the selected file'));
    reader.readAsDataURL(file);
  });
}

/**
 * Import a zip bundle as a NEW draft repository: create + import the zip.
 * The server unzips it (one concept per .md entry) and stores the zip itself
 * as the repo's bundle artifact (is_bundle). `classification` (heuristics |
 * llm | hybrid, David 2026-09-05) rides the import payload — the backend
 * converter wires the parameter (field name provisional until 65 announces).
 */
export async function importRepoZip({ file, name, domain, classification }) {
  if (!file) throw Object.assign(new Error('zip file is required'), { code: 'VALIDATION_ERROR' });
  if (!name || !String(name).trim()) throw Object.assign(new Error('name is required'), { code: 'VALIDATION_ERROR' });
  const repo = await createRepo({ name: String(name).trim(), domain });
  try {
    await importZipIntoRepo({ repoId: repo.repo_id, file, classification });
  } catch (err) {
    // Same typed contract as createRepo above (#1350): the bundle repo
    // exists server-side — the caller can still open it in the editor
    // instead of re-importing over it.
    throw promoteToPartialCreate(err, repo, 'zip_import');
  }
  return repo;
}

/**
 * Import a zip bundle INTO AN EXISTING repository (P0-UX, David,
 * 2026-09-08: create first, navigate to the dashboard, THEN run the zip
 * import in the background — the import must never block navigation).
 * Returns the import response; throws on failure (the caller owns the
 * error surface).
 */
export async function importZipIntoRepo({ repoId, file, classification }) {
  if (!repoId) throw Object.assign(new Error('repoId is required'), { code: 'VALIDATION_ERROR' });
  if (!file) throw Object.assign(new Error('zip file is required'), { code: 'VALIDATION_ERROR' });
  const b64 = await fileToBase64(file);
  return repoOkfService.importConcepts(repoId, [], null, {
    zip: b64,
    bundle_name: file.name,
    classification: classification || 'heuristics'
  });
}

/**
 * Human-readable, ACTIONABLE text for lifecycle gate failures (David,
 * 2026-08-30: "retry after the worker drains" is not a user-facing sentence).
 *
 * I18N (round 17, #80361): this is a plain ES module — no Vue context, no
 * translate(). It returns the i18n KEY (okf.lifecycle.*) and the callers
 * translate it; the server's own `message` still wins when present for the
 * codes where it is user-meaningful (PUBLISH_GATE_BLOCKED lists the actual
 * blockers). Callers that cannot translate (none today) see a readable
 * English default through the key's fallback.
 */
export const LIFECYCLE_ERROR_KEYS = {
  DRAIN_IN_PROGRESS: 'okf.lifecycleErrors.drainInProgress',
  PUBLISH_GATE_BLOCKED: 'okf.lifecycleErrors.publishGateBlocked',
  PUBLISH_EMPTY: 'okf.lifecycleErrors.publishEmpty',
  INVALID_TRANSITION: 'okf.lifecycleErrors.invalidTransition',
  REPO_READ_ONLY: 'okf.lifecycleErrors.repoReadOnly',
  GRAPH_NAME_CONFLICT: 'okf.lifecycleErrors.graphNameConflict'
};

export function friendlyLifecycleError(code, message, fallback) {
  if (code === 'DRAIN_IN_PROGRESS') {
    return 'okf.lifecycleErrors.drainInProgress';
  }
  if (code === 'PUBLISH_GATE_BLOCKED') {
    // The server message names the ACTUAL blockers (which concept, which
    // gate) — more actionable than the generic sentence.
    return message || 'okf.lifecycleErrors.publishGateBlocked';
  }
  if (code === 'PUBLISH_EMPTY') {
    return 'okf.lifecycleErrors.publishEmpty';
  }
  if (code === 'INVALID_TRANSITION') {
    return message || 'okf.lifecycleErrors.invalidTransition';
  }
  if (code === 'REPO_READ_ONLY') {
    return 'okf.lifecycleErrors.repoReadOnly';
  }
  if (code === 'GRAPH_NAME_CONFLICT') {
    return 'okf.lifecycleErrors.graphNameConflict';
  }
  return message || fallback || 'okf.lifecycleErrors.generic';
}

/**
 * Render friendlyLifecycleError's output for the USER (round 18, #80462/#80463).
 * The producer returns either an i18n KEY (okf.lifecycleErrors.*) or an
 * already-human string (the server's own message). Keys pass through
 * `translate(key, key)` — the fallback is the key itself only against a
 * locale that lacks it, which localeConsistency's deep-key parity already
 * prevents; anything else returns verbatim.
 *
 * THE ONE translate decision lives HERE, next to the key producer — the
 * round-17 shape (a local helper per component) is how three call sites
 * shipped rendering the raw key. `translate` is the component's translate
 * (mixin method or component-local): translate(key, fallback).
 */
export function translateLifecycleError(text, translate) {
  if (typeof text === 'string' && text.startsWith('okf.lifecycleErrors.')) {
    return typeof translate === 'function' ? translate(text, text) : text;
  }
  return text;
}

/**
 * Render the Testing-Lab/RAGAS POLL-ENVELOPE messages for the USER (#80805).
 * The store's poll actions author their abort/timeout/failed-fallback
 * messages as okf.labErrors.* KEYS (same producer-returns-key shape as
 * translateLifecycleError above — the store has no translate context), while
 * anything the SERVER said (doc.error.message, err.message) passes through
 * verbatim: actionable server detail must not be swapped for a generic
 * translated sentence. `translate` is the component's translate mixin
 * method: translate(key, fallback). Keys exist in every locale
 * (localeConsistency deep-key parity), so the key-as-fallback only shows
 * against a locale that lacks it — which that guard already prevents.
 */
export function translateLabError(text, translate) {
  if (typeof text === 'string' && text.startsWith('okf.labErrors.')) {
    return typeof translate === 'function' ? translate(text, text) : text;
  }
  return text;
}

/**
 * #2276 Req3 — the machine refusal/run codes the Lab can surface, each mapped
 * to a variant + the i18n keys for its PLAIN-LANGUAGE REASON and its REQUIRED
 * NEXT ACTION. Unknown codes answer null: the caller keeps the plain error
 * line. The producer-returns-keys shape is the okf.labErrors.* contract —
 * the component resolves them through translate() so a locale gap degrades
 * to the English default, never to a blank line.
 */
const LAB_OUTCOMES = {
  PAIRING_BLOCKED: {
    variant: 'danger',
    reasonKey: 'okf.testingLab.outcome.PAIRING_BLOCKED.reason',
    actionKey: 'okf.testingLab.outcome.PAIRING_BLOCKED.action'
  },
  CROSS_CONTEXT_BLOCKED: {
    variant: 'danger',
    reasonKey: 'okf.testingLab.outcome.CROSS_CONTEXT_BLOCKED.reason',
    actionKey: 'okf.testingLab.outcome.CROSS_CONTEXT_BLOCKED.action'
  },
  EVAL_CONTEXT_STALE: {
    variant: 'warning',
    reasonKey: 'okf.testingLab.outcome.EVAL_CONTEXT_STALE.reason',
    actionKey: 'okf.testingLab.outcome.EVAL_CONTEXT_STALE.action'
  },
  CARRIER_NOT_TRAVERSABLE: {
    variant: 'warning',
    reasonKey: 'okf.testingLab.outcome.CARRIER_NOT_TRAVERSABLE.reason',
    actionKey: 'okf.testingLab.outcome.CARRIER_NOT_TRAVERSABLE.action'
  },
  EMPTY_CARRIER: {
    variant: 'warning',
    reasonKey: 'okf.testingLab.outcome.EMPTY_CARRIER.reason',
    actionKey: 'okf.testingLab.outcome.EMPTY_CARRIER.action'
  },
  NO_GRAPH: {
    variant: 'warning',
    reasonKey: 'okf.testingLab.outcome.NO_GRAPH.reason',
    actionKey: 'okf.testingLab.outcome.NO_GRAPH.action'
  },
  POOL_EVAPORATED: {
    variant: 'warning',
    reasonKey: 'okf.testingLab.outcome.POOL_EVAPORATED.reason',
    actionKey: 'okf.testingLab.outcome.POOL_EVAPORATED.action'
  },
  NOTHING_MEASURED: {
    variant: 'warning',
    reasonKey: 'okf.testingLab.outcome.NOTHING_MEASURED.reason',
    actionKey: 'okf.testingLab.outcome.NOTHING_MEASURED.action'
  },
  REPO_NOT_INGESTED: {
    variant: 'warning',
    reasonKey: 'okf.testingLab.outcome.REPO_NOT_INGESTED.reason',
    actionKey: 'okf.testingLab.outcome.REPO_NOT_INGESTED.action'
  },
  SUITE_RUN_FAILED: {
    variant: 'danger',
    reasonKey: 'okf.testingLab.outcome.SUITE_RUN_FAILED.reason',
    actionKey: 'okf.testingLab.outcome.SUITE_RUN_FAILED.action'
  },
  RUN_FAILED: {
    variant: 'danger',
    reasonKey: 'okf.testingLab.outcome.RUN_FAILED.reason',
    actionKey: 'okf.testingLab.outcome.RUN_FAILED.action'
  }
};

function labOutcomeFor(code) {
  return LAB_OUTCOMES[code] || null;
}

// #2276: the English copy for every mapped outcome — the translate()
// fallback, so a locale gap degrades to these, never to a code or a blank.
// SHARED by the Testing Lab dialog and the RAGAS panel (single source).
const OUTCOME_EN = {
  PAIRING_BLOCKED: {
    reason:
      'This run was refused: the suite and the carrier are not about the same thing — the repository under test is missing from the carrier, or more than half of the pool the suite was minted for is gone.',
    action: 'Refresh the evaluation context (Contexts tab), or mint the suite again against the carrier as it stands.'
  },
  CROSS_CONTEXT_BLOCKED: {
    reason: 'This suite was minted for a different evaluation context than the one this run measures over.',
    action:
      'Run the suite against the context it was minted for; a superadmin may record a deliberate cross-context experiment.'
  },
  EVAL_CONTEXT_STALE: {
    reason:
      'The evaluation context froze serving graph names that are no longer current — a repository re-published or retracted after the freeze.',
    action:
      'Refresh the evaluation context (Contexts tab → Refresh), then run again. A publish in progress also reads this way.'
  },
  CARRIER_NOT_TRAVERSABLE: {
    reason:
      'This caller may traverse no serving repository the evaluation context names — the run would measure nothing this caller may read.',
    action: 'Bind the suite to a context whose repositories this caller may traverse, or run without a context.'
  },
  EMPTY_CARRIER: {
    reason: 'The evaluation context resolves no serving repository — there is nothing to serve.',
    action: 'Grant the context a repository that is published and drained, then run again.'
  },
  NO_GRAPH: {
    reason: 'The selected repositories have no ingested graphs yet.',
    action: 'Publish and wait for the drain to finish, then run again.'
  },
  POOL_EVAPORATED: {
    reason:
      'Nothing was measured: the corpus has not landed — the repositories this suite was minted from have no ingested content (pool_evaporated).',
    action:
      'Expected before ingest. The routing suite (Suites tab) needs no corpus and already runs; the RAGAS benchmark becomes available once content is ingested — ingest and drain, then re-run.'
  },
  NOTHING_MEASURED: {
    reason:
      'None of the questions could be measured — every one was skipped because its repository is not in the carrier.',
    action: 'Refresh or widen the evaluation context, then run again.'
  },
  REPO_NOT_INGESTED: {
    reason: 'The corpus probe searches the INGESTED corpus, and this repository has none yet.',
    action: 'Ingest the repository first; the head verdicts above still stand.'
  },
  SUITE_RUN_FAILED: {
    reason: 'The suite run failed.',
    action: 'Check the service logs for the cause, then re-run the suite.'
  },
  RUN_FAILED: {
    reason: 'The benchmark run failed.',
    action: 'Check the service logs for the cause, then re-run the benchmark.'
  }
};

/**
 * #2276 Req3 — resolve a machine code to the STRUCTURED outcome strings the
 * panels render: {variant, reason, action} with the plain-language reason
 * and the REQUIRED NEXT ACTION. Unknown codes answer null (the caller keeps
 * the plain error line). The 'translate' arg is the component's translate
 * mixin method; the EN strings are the fallbacks.
 */
function labOutcomeText(code, translate) {
  const o = labOutcomeFor(code);
  if (!o) return null;
  const en = OUTCOME_EN[code] || {};
  const t = typeof translate === 'function' ? translate : (k, f) => f;
  return {
    code,
    variant: o.variant,
    reason: t(o.reasonKey, en.reason || code),
    action: t(o.actionKey, en.action || '')
  };
}

/** #2276 Req3: a pairing reason, in plain admin language (EN fallback). */
const PAIRING_REASON_EN = {
  unbound_suite: 'unbound suite — minted before contexts existed (diagnostic only)',
  cross_context: 'cross-context run',
  carrier_grew: 'the carrier grew — it holds repositories the suite never saw',
  pool_not_in_carrier: 'part of the suite pool is no longer in the carrier',
  repo_set_drift: 'the serving set drifted since the suite was minted',
  head_version_drift: 'the head vectors moved since the suite was minted'
};

function pairingReasonText(reason, translate) {
  const t = typeof translate === 'function' ? translate : (k, f) => f;
  return t('okf.testingLab.pairing.' + reason, PAIRING_REASON_EN[reason] || reason);
}

/** Steward PII acknowledgement (audited server-side; waives the PII hit gate). */
export function acknowledgePii(repoId, acknowledge = true, actor = {}) {
  return repoOkfService.acknowledgePii(repoId, acknowledge, actor);
}

/** UX-5 measurement channel (#1516, #1523): time ONE store dispatch as a
 * named Lab leg, replacing the hand-rolled `const t0 = Date.now()` dance at
 * every dispatch-shaped call site. `timing` is the caller's legTiming
 * (same signature: leg, startedAtMs, extra) — the console.debug line and
 * its payload stay exactly what the channel logged before. */
export async function timedDispatch(store, type, payload, leg, timing, extra) {
  const startedAtMs = Date.now();
  try {
    return await store.dispatch(type, payload);
  } finally {
    // A REJECTED dispatch is timed too — the slowest, failed leg is the
    // one the channel exists to find (same convention as timedLoad).
    if (timing) timing(leg, startedAtMs, extra);
  }
}

/** Generic lifecycle dispatcher — the single entry point for the store's
 * lifecycleTransition action (wizard + editor + dashboard all route here). */
export function lifecycle(repoId, action, actor = {}) {
  return repoOkfService.lifecycle(repoId, action, actor);
}

/** Default export: the same surface, importable either way (RepoEditor.vue
 * imports the default binding; tests import named members). */
export { labOutcomeFor, labOutcomeText, pairingReasonText };

export default {
  labOutcomeFor,
  labOutcomeText,
  pairingReasonText,
  slugifyConcept,
  loadSubjectAreaOptions,
  labelOptionsForDomain,
  isBuilding,
  isRedraining,
  isLabelsStale,
  buildConceptPayload,
  addConcept,
  appendToIndexToc,
  applyLabel,
  deleteConcept,
  createRepo,
  deleteRepo,
  listVersions,
  lifecycle,
  exportRepoZip,
  importRepoZip,
  importZipIntoRepo,
  friendlyLifecycleError,
  translateLifecycleError,
  translateLabError,
  acknowledgePii,
  timedDispatch
};
