/**
 * repoOkfService — read-mostly OKF repo CRUD client.
 *
 * Backed by the existing /api/okf/repos routes on okf-server. Some methods
 * (manifest, metrics, clone) reference routes already shipped; mintVersion
 * already exists (Story 2.9.7). Update + clone are server-live from 2.9.7
 * and 4.8.
 */

import { assertApiClient } from '../ports/api-client';
import httpApiClient from '../adapters/http';
import { pollJob } from './pollJob';

const apiClient = assertApiClient(httpApiClient, ['amend', 'create', 'read', 'remove', 'replace']);

function notReady(reason) {
  const err = new Error('NOT_READY');
  err.code = 'NOT_READY';
  err.message = reason;
  return err;
}

/**
 * The list endpoint's body → the items it carries.
 *
 * The endpoint returns { items: [...], next_cursor } — unwrap it. (Returning
 * the raw body made the store call .forEach on an object, which threw inside
 * fetchRepos' try/catch and silently left the dashboard lanes empty:
 * "Repositories 0" no matter what existed.) The legacy array shape and the
 * empty answer are the two other shapes it really occurs in.
 *
 * ONE unwrapping for both readers of the list (the first load and the
 * dashboard's conditional poll) — a second copy would drift.
 */
function unwrapItems(body) {
  if (body && Array.isArray(body.items)) return body.items;
  if (Array.isArray(body)) return body; // legacy array shape
  return [];
}

/**
 * The catalogue's state, per stage (#2193 + #2200).
 *
 * ONE entry per stage: the validator (the catalogue's marker, as the
 * server's ETag), the marker itself (the same value, as the body carried
 * it), and whether the last read was the WHOLE catalogue.
 *
 * The poll revalidates ONE url — the first page's, rebuilt by the ONE url
 * builder. The server answers it with the catalogue's MARKER as the
 * validator — a hash over the WHOLE authorised set — so a 304 means "no
 * repository in the catalogue changed", not "page 1 did not change".
 *
 * The state is module state, not store state: the validator is an HTTP
 * concern (a response header), so the HTTP boundary keeps it — not the
 * store (whose state can be reset under it) and not the component (whose
 * lifetime is shorter than the answer's).
 */
const listState = new Map();

/**
 * The entity tag, or null when the response carries none we can echo.
 *
 * RFC 9110's entity-tag grammar. A value that does not parse is never
 * echoed back: the server treats `If-None-Match: *` as a match for ANY
 * body, so a wildcard reaching it would make the poll answer 304 forever
 * — and a value carrying CR/LF is a header injection in waiting. Both
 * browsers and Node refuse such a header, so the safe answer is to treat
 * the response as carrying no validator at all.
 */
const ENTITY_TAG_RE = /^(W\/)?"[\x21\x23-\x7E]*"$/;
function usableValidator(res) {
  // axios lower-cases the header names.
  const raw = (res && res.headers && res.headers.etag) || null;
  return raw && ENTITY_TAG_RE.test(raw) ? raw : null;
}

/** The catalogue's marker, as the body carried it. */
function readMarker(body) {
  return body && typeof body.catalogue_version === 'string' ? body.catalogue_version : null;
}

/**
 * The catalogue's first page — the url BOTH readers use.
 *
 * The FIRST page asks for the catalogue's VERSION (catalogue_version=1):
 * the server stamps the marker over the WHOLE authorised set as the
 * response's ETag, so the poll's revalidation of this ONE url answers
 * "did the catalogue change?" for every page of it. The walk's later
 * pages do not ask — the marker is a property of the catalogue, not of a
 * page.
 */
function catalogueUrl(stage, cursor) {
  const base = `/okf/repos?lifecycle=${encodeURIComponent(stage)}&limit=100`;
  return cursor ? `${base}&cursor=${encodeURIComponent(cursor)}` : `${base}&catalogue_version=1`;
}

/** A cursor the server sent that is not a cursor. */
const MAX_CURSOR_CHARS = 512;
function usableCursor(cursor) {
  return typeof cursor === 'string' && cursor.length > 0 && cursor.length <= MAX_CURSOR_CHARS;
}

/**
 * The catalogue walk — the pages, in order (#2200).
 *
 * The endpoint pages (server default 50, max 100), so the list follows
 * `next_cursor` at limit=100 with a hard page cap. Never a silent drop:
 * the cap warns.
 *
 * ONE walk serves both readers of the catalogue — the first load and the
 * dashboard's conditional poll — so the pages, the unwrapping and the
 * validator shape cannot drift apart.
 *
 * A page that fails mid-walk THROWS. The store replaces its lanes with
 * exactly what it is handed, so a partial catalogue would silently drop
 * the repositories it did not carry — and the poll would then certify
 * that partial catalogue as "unchanged" forever. An error the operator
 * can see is the honest outcome; the poll re-reads the catalogue on its
 * next tick and the lanes heal.
 *
 * @param {string} stage the lifecycle filter
 * @param {number} cap the hard page cap (pages of 100)
 * @param {(url: string) => Promise<any>} readPage reads one page
 * @param {*} [seed] the FIRST page's response, already in hand
 * @returns {Promise<{items: Array, first: {validator: string|null, marker: string|null}, exhausted: boolean}>}
 */
async function walkCatalogue(stage, cap, readPage, seed) {
  const items = [];
  let cursor = null;
  let first = null;
  for (let page = 0; page <= cap; page++) {
    const url = catalogueUrl(stage, cursor);
    // The seed is the first page, already fetched (the poll's revalidation
    // brought it): reusing it saves ONE request per change — a change used
    // to fetch page 1 twice (once to revalidate, once to walk).
    const res = page === 0 && seed ? seed : await readPage(url);
    const body = res && res.data;
    const pageItems = unwrapItems(body);
    if (!first) {
      first = { validator: usableValidator(res), marker: readMarker(body) };
    }
    items.push(...pageItems);
    if (!body || !body.next_cursor) return { items, first, exhausted: true };
    cursor = body.next_cursor;
    if (!usableCursor(cursor)) {
      // A cursor the server sent that is not a cursor: stop here, loudly.
      console.warn(`[repoOkfService] the catalogue sent an unusable cursor (${typeof cursor}); the walk stops here`);
      return { items, first, exhausted: false };
    }
  }
  // Cap hit: probe ONE more page. Items on it mean the catalogue really
  // continues past the cap — warn (the repos would otherwise vanish from
  // every list consumer); an empty page was just the exact-multiple
  // boundary. The probe's page rides along: more data beats less.
  let exhausted;
  try {
    const url = catalogueUrl(stage, cursor);
    const res = await readPage(url);
    const body = res && res.data;
    const more = unwrapItems(body);
    // The catalogue ends where the probe found nothing AND the server set
    // no further cursor. Items on the probe page mean it continues.
    exhausted = (!body || !body.next_cursor) && more.length === 0;
    if (more.length) {
      items.push(...more);
      console.warn(
        `[repoOkfService] repo list truncated at ${cap + 1} pages (cursor following hit the hard cap); the catalogue continues beyond it`
      );
    }
  } catch (err) {
    // The probe failed: where the catalogue ends is unknown.
    exhausted = false;
    console.warn(
      `[repoOkfService] repo list hit the ${cap}-page cap; the boundary probe failed (${(err && err.message) || err})`
    );
  }
  return { items, first, exhausted };
}

const repoOkfService = {
  // #2200 — the endpoint pages (server default 50, max 100) and the RAGAS
  // repo picker rendered only the first page: past 50 repositories the
  // checkboxes silently lost repos. Follow next_cursor at limit=100 (the
  // okf-server conformance controller's pattern) with a hard page cap.
  // Never a silent drop: a mid-loop failure resolves the pages already in
  // hand (warned) — only a FIRST-page failure throws into the caller's
  // error path; hitting the cap probes one more page, because the server
  // sets next_cursor on every FULL page and an exact-multiple boundary
  // would otherwise warn about truncation that is not there.
  LIST_PAGE_CAP: 20, // pages of 100 → a ~2,000-repo ceiling
  async list({ stage = 'all', firstPage = null } = {}) {
    const previous = listState.get(stage);
    let walked;
    try {
      walked = await walkCatalogue(
        stage,
        this.LIST_PAGE_CAP,
        async (url) =>
          // axios rejects anything outside 2xx by default, so a 304 (which
          // carries NO body) throws here rather than reading as an empty
          // catalogue — that would blank the dashboard's lanes.
          apiClient.read(url),
        firstPage
      );
    } catch (err) {
      // The catalogue could not be read whole: the next poll must try
      // again, never certify the partial state as "unchanged".
      listState.set(stage, { ...(previous || {}), trustworthy: false });
      throw err;
    }
    listState.set(stage, {
      validator: walked.first.validator,
      marker: walked.first.marker,
      // The poll may only answer "unchanged" about a catalogue it read
      // WHOLE — a capped or truncated read is not one.
      trustworthy: walked.exhausted
    });
    return walked.items;
  },

  /**
   * The CONDITIONAL list — the dashboard poll's path (#2193).
   *
   * ONE request. The first page's validator covers the WHOLE catalogue
   * (the server stamps the catalogue's marker — a hash over the
   * authorised set — as that validator), so a 304 means "no repository
   * changed" — the poll never has to walk the catalogue to know, and a
   * repository whose state changed on the last page is seen exactly like
   * one on the first.
   *
   * The VALIDATOR is the server's own marker: the same validator means
   * the same catalogue, so the cards cannot have changed and the caller
   * can skip the commit (and the re-render with it).
   *
   * `revalidate: false` is the CALLER's answer to "do I already have this
   * list?" — a store with nothing must not revalidate, because a 304
   * carries no body to show.
   *
   * @param {{stage?: string, revalidate?: boolean}} [opts]
   * @returns {Promise<{notModified: boolean, items: Array, validator: string|null}>}
   */
  async listConditional({ stage = 'all', revalidate = true } = {}) {
    const options = {
      validateStatus: (status) => (status >= 200 && status < 300) || status === 304
    };
    const state = listState.get(stage);
    // The poll may only answer "unchanged" about a catalogue it read
    // WHOLE — and only when it holds a validator to revalidate with.
    const trustworthy = Boolean(state && state.trustworthy);
    const validator = revalidate && trustworthy ? state.validator : null;
    const url = catalogueUrl(stage, null);
    const res = await apiClient.read(
      url,
      {},
      validator ? { ...options, headers: { 'If-None-Match': validator } } : { ...options }
    );
    const etag = usableValidator(res);
    // The answer "unchanged" has ONE shape, whatever the reason: a 304, a
    // response whose validator is the one we sent, or a body whose marker
    // is the one we hold (a proxy that stripped the header). The validator
    // handed back is the response's when it carries one, else the one sent.
    const unchanged = (carried) => ({ notModified: true, items: [], validator: carried });
    if (res && res.status === 304) {
      return unchanged(validator || null);
    }
    if (validator && etag && etag === validator) {
      return unchanged(etag);
    }
    const marker = readMarker(res && res.data);
    if (trustworthy && state && state.marker && marker && marker === state.marker) {
      // The body came without a usable validator (a proxy that strips the
      // header), but the catalogue's marker is unchanged: the catalogue
      // did not change.
      return unchanged(etag || validator || null);
    }
    // The catalogue changed — or there was nothing to revalidate. Hand
    // back the WHOLE catalogue: the store recomputes its lanes from it.
    // The revalidation ALREADY fetched the first page — it is handed to the
    // walk as the seed, so a change costs ONE request for page 1 (not two)
    // plus the pages after it.
    const items = await this.list({ stage, firstPage: res });
    return { notModified: false, items, validator: etag || null };
  },

  async get(repoId) {
    const res = await apiClient.read(`/okf/repos/${encodeURIComponent(repoId)}`);
    return res && res.data ? res.data : null;
  },

  /**
   * Amendment A (Labels step preview): the repo's concept meta rows —
   * {concept_id, path, title, labels, tags, ...} per Story #978's KEEP list.
   * The controller returns the legacy full array (no pagination opts sent).
   * opts.strict: rethrow instead of resolving [] — callers that must
   * DISTINGUISH failure from empty (Choose's clone, LabelOnboard's error
   * branch) use it; previews stay permissive by default.
   */
  async listConcepts(repoId, opts = {}) {
    try {
      const res = await apiClient.read(`/okf/repos/${encodeURIComponent(repoId)}/concepts`, {}, { silent: true });
      const body = res && res.data;
      if (Array.isArray(body)) return body;
      if (body && Array.isArray(body.concepts)) return body.concepts;
      return [];
    } catch (err) {
      if (opts.strict) throw err;
      return []; // a preview must never block the step
    }
  },

  /**
   * Amendment A (wizard clone): ONE concept's full meta row — frontmatter +
   * body included (persisted on the meta doc since 4.8-amend content-only
   * chunking) — so the wizard's clone path can re-import the source's
   * concepts into the new repository via the standard /import upsert.
   */
  async getConcept(repoId, conceptId) {
    const res = await apiClient.read(
      `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}`,
      {},
      { silent: true }
    );
    return res && res.data ? res.data : null;
  },

  async create(body) {
    // silent: the create dialog owns the outcome display (e.g. a friendly
    // DUPLICATE_REPO message) — no global toast, no console.error.
    const res = await apiClient.create('/okf/repos', body, { silent: true });
    return res && res.data ? res.data : null;
  },

  // Story 7.7 (David, 2026-09-14): multi-select doc-repo documents into ONE
  // OKF repository — whole-corpus linking/labeling; ingested sources allowed
  // (the repo's own ingest is gated downstream: SOURCES_NOT_RETRACTED).
  // Amendment A (B1): repoId targets an EXISTING repo (the wizard's Entry
  // already created it) — the conversion lands there instead of minting one.
  async importDocuments({ file_ids, name, domain, classification, repo_id }) {
    // silent: the import dialog owns the outcome display.
    const res = await apiClient.create(
      '/okf/repos/convert-from-documents',
      { file_ids, name, domain, classification, repo_id },
      { silent: true }
    );
    return res && res.data ? res.data : null;
  },

  // Amendment A (B1): crawl conversion into an EXISTING repo (wizard Input
  // → Produce). split_mode 'B' (per-page) is the historical default.
  async convertFromCrawlInto({ repo_id, file_id, url, crawl_job_id, classification, split_mode = 'B' }) {
    const res = await apiClient.create(
      '/okf/repos/convert-from-crawl',
      { repo_id, file_id, url, crawl_job_id, classification, split_mode },
      { silent: true }
    );
    return res && res.data ? res.data : null;
  },

  async update(repoId, patch) {
    const res = await apiClient.amend(`/okf/repos/${encodeURIComponent(repoId)}`, patch);
    return res && res.data ? res.data : { ok: true };
  },

  /**
   * Studio wizard resume pointer (3.4 Amendment A, A4): best-effort
   * persistence of the wizard's current step on the repo doc
   * (okf_repositories.studio_step, int 0-9 or null). Silent + non-throwing:
   * resume persistence must never break the wizard flow — a failure just
   * means the next session resumes from the in-memory default.
   */
  async saveStudioStep(repoId, studioStep) {
    try {
      await apiClient.amend(`/okf/repos/${encodeURIComponent(repoId)}`, { studio_step: studioStep }, { silent: true });
      return true;
    } catch {
      return false;
    }
  },

  async getManifest(repoId) {
    try {
      // silent: a fresh repo's bundle is NOT settled until the indexing worker
      // finishes — the 404 is an expected, handled outcome (the graph view
      // renders nodes without edges). No toast, no console noise.
<<<<<<< HEAD
      const res = await apiClient.read(
        `/okf/repos/${encodeURIComponent(repoId)}/manifest`,
        {},
        { silentStatuses: [404, 501] }
      );
=======
      const res = await apiClient.read(`/okf/repos/${encodeURIComponent(repoId)}/manifest`, {}, { silent: true });
>>>>>>> origin/main
      return res && res.data ? res.data : null;
    } catch (err) {
      if (err && (err.status === 404 || err.status === 501)) throw notReady('okf.repos.manifest.notReady');
      throw err;
    }
  },

  async getMetrics(repoId) {
    try {
      const res = await apiClient.read(`/okf/repos/${encodeURIComponent(repoId)}/metrics`);
      return res && res.data ? res.data : null;
    } catch (err) {
      if (err && (err.status === 404 || err.status === 501)) return null;
      throw err;
    }
  },

  // --- Story 6-1c: per-repository access control (the admin facility,
  //     enterprise scale: bulk user grants + group grants via roles). ---
  async getAccess(repoId) {
    const res = await apiClient.read(`/okf/repos/${encodeURIComponent(repoId)}/access`);
    const b = res && res.data;
    return {
      restricted: Boolean(b && b.restricted),
      required_scopes: (b && b.required_scopes) || [],
      user_holders: (b && b.user_holders) || [],
      group_holders: (b && b.group_holders) || [],
      configured: Boolean(b && b.configured)
    };
  },
  /**
   * The panel's ONE read (#2192) — the holders, the restriction and the
   * role state in a single answer.
   *
   * The panel used to ask for the read, the group search and the user
   * search on mount, and each asked the server the same question about
   * this repository's access. One call replaces the first; the other two
   * now read the server's shared answer.
   */
  async getAccessSummary(repoId) {
    const res = await apiClient.read(`/okf/repos/${encodeURIComponent(repoId)}/access/summary`);
    const b = res && res.data;
    return {
      restricted: Boolean(b && b.restricted),
      required_scopes: (b && b.required_scopes) || [],
      users: (b && b.users) || [],
      groups: (b && b.groups) || [],
      role_state: (b && b.role_state) || {},
      configured: Boolean(b && b.configured)
    };
  },
  async putAccess(repoId, restricted) {
    const res = await apiClient.replace(`/okf/repos/${encodeURIComponent(repoId)}/access`, { restricted });
    return res && res.data;
  },
  /** Picker search: server-side Keycloak user search + has_access marks. */
  async getAccessUsers(repoId, q) {
    const res = await apiClient.read(
      `/okf/repos/${encodeURIComponent(repoId)}/access/users?q=${encodeURIComponent(q || '')}`
    );
    return res && res.data;
  },
  /** Group combobox search: server-side Keycloak group search + has_access. */
  async getAccessGroups(repoId, q) {
    const res = await apiClient.read(
      `/okf/repos/${encodeURIComponent(repoId)}/access/groups?q=${encodeURIComponent(q || '')}`
    );
    return res && res.data;
  },
  /** Grant query access — checkboxes (usernames[]), single (username), or
   * grant-by-search (query: every matching directory user, server-side). */
  async grantAccess(repoId, { usernames, username, query }) {
    const body = query ? { query } : usernames ? { usernames } : { username };
    const res = await apiClient.create(`/okf/repos/${encodeURIComponent(repoId)}/access/grant`, body);
    return res && res.data;
  },
  async revokeAccess(repoId, { usernames, username }) {
    const body = usernames ? { usernames } : { username };
    const res = await apiClient.create(`/okf/repos/${encodeURIComponent(repoId)}/access/revoke`, body);
    return res && res.data;
  },
  async grantGroupAccess(repoId, { group, level }) {
    const res = await apiClient.create(`/okf/repos/${encodeURIComponent(repoId)}/access/grant-group`, { group, level });
    return res && res.data;
  },
  async revokeGroupAccess(repoId, { group, level }) {
    const res = await apiClient.create(
      `/okf/repos/${encodeURIComponent(repoId)}/access/revoke-group`,
      level ? { group, level } : { group }
    );
    return res && res.data;
  },

  async getRepoLinks(repoId) {
    // Editor graph projection (David, 2026-09-04): the LIVE author-stated
    // edges from okf_concepts_meta — never the ArangoDB serving graph. Silent:
    // legacy backends without the route return 404 and the graph view falls
    // back to the settled manifest.
    try {
<<<<<<< HEAD
      const res = await apiClient.read(
        `/okf/repos/${encodeURIComponent(repoId)}/links`,
        {},
        { silentStatuses: [404, 501] }
      );
=======
      const res = await apiClient.read(`/okf/repos/${encodeURIComponent(repoId)}/links`, {}, { silent: true });
>>>>>>> origin/main
      return res && res.data ? res.data : null;
    } catch (err) {
      if (err && (err.status === 404 || err.status === 501)) return null;
      throw err;
    }
  },

  async mintVersion(repoId, body = {}, actor = {}) {
    const res = await apiClient.create(`/okf/repos/${encodeURIComponent(repoId)}/versions`, body, {
      headers: actor && actor.sub ? { 'x-actor-sub': actor.sub } : {}
    });
    return res && res.data ? res.data : { ok: true };
  },

  async clone(sourceId, body = {}) {
    const res = await apiClient.create(`/okf/repos/${encodeURIComponent(sourceId)}/clone`, body);
    return res && res.data ? res.data : null;
  },

  /**
   * Story #978 — Editor: PATCH a single concept's markdown (frontmatter +
   * body). Returns { ok, concept_id, content_hash, index_status, updated_at }.
   */
  async patchConcept(repoId, conceptId, markdown, actor = {}) {
    const res = await apiClient.amend(
      `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}`,
      { markdown },
      // The PATCH re-scans server-side (Presidio) — a big page legitimately
      // takes a while; a default client timeout would orphan the save and
      // re-arm the autosave loop (2026-09-09 lockup fix).
      { headers: actor && actor.sub ? { 'x-actor-sub': actor.sub } : {}, timeout: 180000 }
    );
    return res && res.data ? res.data : { ok: true };
  },

  /**
   * Story #978 — body-only PATCH (labels write-through, 2026-09-05): the
   * server replaces the body and keeps the STORED frontmatter, so the client
   * never round-trips a frontmatter snapshot (no stale-fm clobber of a
   * concurrent label write). Returns the same shape as patchConcept.
   */
  async patchConceptBody(repoId, conceptId, body, actor = {}) {
    const res = await apiClient.amend(
      `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}`,
      { body },
      { headers: actor && actor.sub ? { 'x-actor-sub': actor.sub } : {}, timeout: 180000 }
    );
    return res && res.data ? res.data : { ok: true };
  },

  /**
   * Story #978 — Editor: re-split the repo from its source file. mode
   * 'A' (mega) | 'B' (per `## Source:` page, default) | 'C' (LLM, 10.6).
   * Returns { ok, mode, total, parsed, created, rejected, enqueued }.
   */
  async resplit(repoId, mode, fileId, actor = {}) {
    const body = { mode };
    if (fileId) body.file_id = fileId;
    const res = await apiClient.create(`/okf/repos/${encodeURIComponent(repoId)}/resplit`, body, {
      headers: actor && actor.sub ? { 'x-actor-sub': actor.sub } : {}
    });
    return res && res.data ? res.data : { ok: true };
  },

  /**
   * #1577 story 2 — SPLIT PREVIEW: the SAME server preflight the POST runs,
   * minus the write. Resolves {ok:true, concept_id, parts:[{concept_id, path,
   * title, chars}], ceiling, body_chars} for a plan, or {ok:false, code,
   * message, serverRefusal} — serverRefusal=true when the answer came from
   * the SERVER (its `error` code; the message is the server's own words and
   * the dialog renders it verbatim), false for a transport failure (code
   * PREVIEW_FAILED/PREVIEW_EMPTY; the dialog shows its own honest error
   * line). NEVER throws — the dialog keeps confirm disabled until a plan is
   * on screen (CAP-3 "legible before"). The ORIGIN classification lives here,
   * not in the dialog: a new server refusal code can never be mis-rendered
   * as a transport failure by a stale client-side vocabulary.
   * silent: a refusal is the dialog's own content — the global toast would
   * duplicate it.
   */
  async splitPreview(repoId, conceptId) {
    try {
      const res = await apiClient.read(
        `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}/split-preview`,
        {},
        { silent: true }
      );
      return res && res.data ? res.data : { ok: false, code: 'PREVIEW_EMPTY', message: 'Empty preview answer' };
    } catch (err) {
      // the api client rejects SERVER answers carrying their body (data.error =
      // the typed refusal code); transport failures have no data — the two
      // origins are distinguishable exactly here, at the one place that sees
      // the rejection's shape.
      const serverCode = err && err.data && err.data.error;
      return {
        ok: false,
        code: serverCode || (err && err.code) || 'PREVIEW_FAILED',
        message: (err && err.message) || 'The split preview could not be loaded',
        serverRefusal: !!serverCode
      };
    }
  },

  /**
   * #1577 story 2 — the CONFIRM leg: POST the split (the story-1 route;
   * no options in the first cut — the ceiling is the only target).
   * silent: a write refusal (409 PART_ID_CONFLICT after a preview race, …)
   * is rendered verbatim IN the dialog — the global toast would duplicate it.
   * Throws on non-2xx; the store action owns the catch.
   */
  async splitConcept(repoId, conceptId, actor = {}) {
    const res = await apiClient.create(
      `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}/split`,
      {},
      {
        headers: actor && actor.sub ? { 'x-actor-sub': actor.sub } : {},
        silent: true
      }
    );
    return res && res.data ? res.data : { ok: true };
  },

  /**
   * Story #978 — Editor: frontmatter-only autocorrect. dry_run=true (the
   * server default) proposes without applying; dry_run=false applies
   * atomically. D-L/D-B (coordinator, 8f46b3345): mode 'llm'|'hybrid'
   * returns curated proposals {ok, mode, dry_run, proposals:
   * [{concept_id, before, after, changes}], applied} (single-concept:
   * proposals is one object); 'heuristics' keeps the legacy
   * {ok, changes, warnings} path byte-for-byte.
   */
  async autocorrect(repoId, { dryRun = true, mode, conceptId } = {}, actor = {}) {
    const body = { dry_run: !!dryRun };
    if (mode) body.mode = mode;
    if (conceptId) body.concept_id = conceptId;
    const res = await apiClient.create(`/okf/repos/${encodeURIComponent(repoId)}/autocorrect`, body, {
      headers: actor && actor.sub ? { 'x-actor-sub': actor.sub } : {}
    });
    return res && res.data ? res.data : { ok: true };
  },

  /**
   * Story #978 — IMPORT N concepts (also the primitive behind "create repo
   * from scratch" and "+ Add concept"). Same shape as the crawler path.
   * /import since David's 2026-09-04 vocabulary ruling (import ≠ RAG):
   * importing stores parsed meta rows — NOTHING is chunked pre-ingest.
   */
  async importConcepts(repoId, concepts, actor = {}, extras = {}) {
    const res = await apiClient.create(
      `/okf/repos/${encodeURIComponent(repoId)}/import`,
      { concepts, ...extras },
      { headers: actor && actor.sub ? { 'x-actor-sub': actor.sub } : {} }
    );
    return res && res.data ? res.data : { ok: true };
  },

  /**
   * #2232 — start the dedup analysis (202 → { job_id, repo_id, status }).
   */
  async dedupAnalyze(repoId, actor = {}) {
    const res = await apiClient.create(
      `/okf/repos/${encodeURIComponent(repoId)}/concepts/dedup/analyze`,
      {},
      {
        headers: actor && actor.sub ? { 'x-actor-sub': actor.sub } : {},
        silent: true
      }
    );
    return res && res.data ? res.data : { ok: true };
  },

  /** #2232 — poll the analysis job. #2728: the 404 is the expected
   * "not visible yet" answer; anything else must still surface. */
  async dedupPoll(repoId, jobId) {
    const res = await apiClient.read(
      `/okf/repos/${encodeURIComponent(repoId)}/concepts/dedup/analyze/${encodeURIComponent(jobId)}`,
      {},
<<<<<<< HEAD
      { silentStatuses: [404] }
=======
      { silent: true }
>>>>>>> origin/main
    );
    return res && res.data ? res.data : null;
  },

  /**
   * #2232 — prune ONE group's selection (the server applies the
   * single-concept cascade per prunee and writes one audit row per group).
   */
  async dedupPrune(repoId, { group, keeper, prune } = {}, actor = {}) {
    const res = await apiClient.create(
      `/okf/repos/${encodeURIComponent(repoId)}/concepts/dedup/prune`,
      { group, keeper, prune },
      {
        headers: actor && actor.sub ? { 'x-actor-sub': actor.sub } : {},
        silent: true
      }
    );
    return res && res.data ? res.data : { ok: true };
  },

  /**
   * #2231 — rename ONE concept pre-publish (the id follows the filename,
   * every reference follows the id).
   */
  async renameConcept(repoId, conceptId, newName, actor = {}) {
    const res = await apiClient.replace(
      `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}/rename`,
      { new_name: newName },
      // silent: the rename DIALOG renders the refusal inline — the global
      // toast would say it twice.
      {
        headers: actor && actor.sub ? { 'x-actor-sub': actor.sub } : {},
        silent: true
      }
    );
    return res && res.data ? res.data : { ok: true };
  },

  /**
   * Story #978 — delete ONE concept (meta row + indexed chunks + graph).
   */
  async deleteConcept(repoId, conceptId, actor = {}) {
    const res = await apiClient.remove(
      `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}`,
      { headers: actor && actor.sub ? { 'x-actor-sub': actor.sub } : {} }
    );
    return res && res.data ? res.data : { ok: true };
  },

  /**
   * Story #978 lifecycle — apply ONE lifecycle transition (submit / approve /
   * publish / ingest / retract). publish mints the next version + exports the
   * bundle zip (<name>-v<N>.zip) to the document repository.
   */
  async lifecycle(repoId, action, actor = {}) {
    const res = await apiClient.create(
      `/okf/repos/${encodeURIComponent(repoId)}/lifecycle`,
      { action },
      { headers: actor && actor.sub ? { 'x-actor-sub': actor.sub } : {} }
    );
    return res && res.data ? res.data : { ok: true };
  },

  /**
   * Story #978 — delete the whole repository (cascade: graph + meta rows +
   * bundle artifacts + manifests). Refused with INGESTED_DELETE_BLOCKED while
   * an ingested version is serving.
   * W8 (#925 split ruling): `reason` is the optional steward-provided WHY —
   * the server trims it (500-char cap) and writes it onto the audit row.
   */
  async deleteRepo(repoId, reason) {
    // No reason → the exact wire shape the route has always seen (a bare
    // DELETE); a reason rides a JSON body.
    const res = reason
      ? await apiClient.remove(`/okf/repos/${encodeURIComponent(repoId)}`, { data: { reason: String(reason) } })
      : await apiClient.remove(`/okf/repos/${encodeURIComponent(repoId)}`);
    return res && res.data ? res.data : { ok: true };
  },

  /**
   * Story #978 (David, 2026-08-30) — steward PII acknowledgement. Waives the
   * PII 'hit' publish gate for REVIEWED public entities (audited server-side).
   */
  async acknowledgePii(repoId, acknowledge = true, actor = {}) {
    const res = await apiClient.create(
      `/okf/repos/${encodeURIComponent(repoId)}/pii-acknowledge`,
      { acknowledge },
      { headers: actor && actor.sub ? { 'x-actor-sub': actor.sub } : {} }
    );
    return res && res.data ? res.data : { ok: true };
  },

  /**
   * Story #978 — list the repo's version manifests (newest first). Shape:
   * { repo_id, versions: [{bundle_version, okf_tag, trigger, curator,
   * minted_at, concept_count}] }.
   */
  async listVersions(repoId) {
    const res = await apiClient.read(`/okf/repos/${encodeURIComponent(repoId)}/versions`);
    return res && res.data && Array.isArray(res.data.versions) ? res.data.versions : [];
  },

  /**
   * Story #978 (David, 2026-08-31) — the repository's action/audit log
   * (okf_audit_logs, newest first). Shape: { repo_id, logs: [{ts, actor,
   * actor_name, action, description, details, concept_id?}] }.
   */
  async getRepoLogs(repoId) {
    const res = await apiClient.read(`/okf/repos/${encodeURIComponent(repoId)}/logs`);
    return res && res.data && Array.isArray(res.data.logs) ? res.data.logs : [];
  },

  // --- Story 10.7 (#995): the retrieval governance posture (ADR-okf-039) ---
  //
  // GLOBAL, not per-repo: the mode (legacy / okf_only / hybrid) and the
  // caps govern the whole OKF grounding path. The read-model is per-caller
  // (the SERVING view follows the caller's scopes) while the config posture
  // stays global — the card shows the EFFECTIVE posture, not a default.

  /** The live posture: effective config + source + engagement gate + the
   *  caller's serving-graph view + the server's validation limits. */
  async getRetrievalConfig() {
    const res = await apiClient.read('/okf/retrieval-config');
    return res && res.data ? res.data : null;
  },

  /** Write the governance posture (tools-admin only server-side). The body
   *  is a PATCH of the fields that change; the server validates, bumps the
   *  revision and audits before→after. */
  async putRetrievalConfig(patch) {
    const res = await apiClient.replace('/okf/retrieval-config', patch);
    return res && res.data ? res.data : null;
  },

  /** The governance trail: the newest before→after audit rows for the
   *  config (tools-admin only server-side). */
  async getRetrievalConfigAudit(limit = 25) {
    const res = await apiClient.read(`/okf/retrieval-config/audit?limit=${encodeURIComponent(limit)}`);
    return res && res.data && Array.isArray(res.data.rows) ? res.data.rows : [];
  },

  /** Cross-repo conformance-debt aggregation (#948, David's 2026-11-05
   *  disposition — the narrowed Story 10.4): ONE read-only read — per-repo
   *  {issues, stale, pii} for every repo the caller can read, mirroring the
   *  per-repo /metrics field names. NO mutations; the per-repo popups stay
   *  the remediation surface. Returns the full envelope ({items, truncated})
   *  — a catalog past the server's page cap reports truncated, and the panel
   *  names it rather than silently dropping repos. */
  async getConformanceDebt() {
    const res = await apiClient.read('/okf/repos/conformance-debt');
    const body = res && res.data ? res.data : {};
    return {
      items: Array.isArray(body.items) ? body.items : [],
      truncated: body.truncated === true
    };
  },

  /** The repo's unified validation report (#1650-C): the debt card's Issues
   *  cell opens this in place — per-concept conformance, orphans,
   *  near-duplicate groups and unlinked citations, each with severity +
   *  remedy. Read-only. */
  async getRepoValidation(repoId) {
    const res = await apiClient.read(`/okf/repos/${encodeURIComponent(repoId)}/validation`);
    const body = res && res.data ? res.data : {};
    return {
      issues: Array.isArray(body.issues) ? body.issues : [],
      summary: body.summary || null,
      generated_at: body.generated_at || null
    };
  },

  /**
   * PII REVIEW (David, 2026-09-09): a live Presidio scan of a concept's
   * CURRENT content returning per-occurrence {where, type, start, end, score}
   * so the editor can locate each flagged entity. Nothing persisted; flagged
   * VALUES never returned — the editor renders excerpts from content it has.
   */
  async inspectPii(repoId, conceptId, opts = {}) {
    // rescan (David, 2026-09-13): the explicit Re-scan button forces a live
    // Presidio scan; plain opens are served from the server's persisted
    // span cache when the content is unchanged.
    const res = await apiClient.create(
      `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}/pii-inspect`,
      { rescan: Boolean(opts.rescan) },
      { timeout: 120000 }
    );
    return res && res.data ? res.data : { ok: false, occurrences: [] };
  },

  /**
   * PII REMEDIATION (David, 2026-09-09): process one flagged issue IN PLACE —
   * action 'redact' | 'replace' | 'remove'; selection carries the panel's
   * occurrence (where/start/end/type/hit) and replacement is the user text
   * for 'replace'. The server splices its own scan offsets, records the
   * before/after resolution, re-scans, and returns the fresh payload
   * {ok, pii_state, occurrences, resolutions, frontmatter, body}.
   */
  async remediatePii(repoId, conceptId, selection) {
    const res = await apiClient.create(
      `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}/pii-remediate`,
      selection,
      { timeout: 120000 }
    );
    return res && res.data ? res.data : { ok: false };
  },

  /**
   * PII REMEDIATION — ACCEPT one occurrence: the text stays, the flag is
   * suppressed (reviewed decision; audited). SCAN-FREE server-side — state
   * derives arithmetically. Returns {ok, pii_state, counts_by_type, ...}.
   */
  async acceptPii(repoId, conceptId, selection) {
    const res = await apiClient.create(
      `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}/pii-accept`,
      selection,
      { timeout: 120000 }
    );
    return res && res.data ? res.data : { ok: false };
  },

  /**
   * PII WHOLE-FILE ACTION (David, 2026-09-09): redact | remove | accept for
   * the ENTIRE file. Occurrences ride the request (the panel's current scan)
   * so the server path is scan-free. Returns the standard action payload.
   */
  async fileActionPii(repoId, conceptId, payload) {
    const res = await apiClient.create(
      `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}/pii-file-action`,
      payload,
      { timeout: 120000 }
    );
    return res && res.data ? res.data : { ok: false };
  },

  /**
   * PII REMEDIATION — REDACT THE WHOLE FILE: the body is replaced with a
   * redaction notice (frontmatter identity preserved). Returns the same
   * payload shape as remediatePii.
   */
  async redactWholeFilePii(repoId, conceptId) {
    const res = await apiClient.create(
      `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}/pii-redact-file`,
      {},
      { timeout: 120000 }
    );
    return res && res.data ? res.data : { ok: false };
  },

  /**
   * UX-4 (#1514): the DETACHED bulk PII action. Arms the job (202), then
   * polls until done/failed on the SHARED pollJob loop (transient-tolerant,
   * cancellable via `signal`, backoff after the first polls — a minutes-long
   * job's majority of polls carry an unchanged counter). onProgress receives
   * {total, processed} per poll so the editor can drive a real progress bar.
   * The arm answers the SAME validation/freeze errors the synchronous call
   * answers (400 bad action, 409 drain-freeze via assertWritable). Terminal
   * contract: resolves the job result on done; THROWS on failed/timeout —
   * {ok:false} on abort (the consumer went away; the server job continues).
   */
  async bulkPiiActionDetached(repoId, action, { onProgress, signal, pollMs = 2000, timeoutMs = 15 * 60 * 1000 } = {}) {
    const base = `/okf/repos/${encodeURIComponent(repoId)}/pii-bulk`;
    const start = await apiClient.create(`${base}/jobs`, { action });
    const job = start && start.data;
    const jobId = job && job.job_id;
    if (!jobId) return { ok: false };
    const report = (snap) => {
      if (typeof onProgress === 'function') {
        onProgress({ total: Number((snap && snap.total) || 0), processed: Number((snap && snap.processed) || 0) });
      }
    };
    report(job);
    const res = await pollJob({
      fetchDoc: async () => {
        const r = await apiClient.read(`${base}/jobs/${encodeURIComponent(jobId)}`);
        return r && r.data;
      },
      pollMs,
      deadlineMs: timeoutMs,
      isRunning: (doc) => !doc || doc.status === 'running',
      onProgress: report,
      timeout: { code: 'BULK_PII_TIMEOUT', message: 'bulk PII job did not finish in time' },
      failed: { code: 'BULK_PII_FAILED', message: 'bulk PII job failed' },
      // pollJob only taps onProgress for RUNNING docs — the terminal snapshot
      // (processed = total) must also reach the bar, so done reports it.
      done: (doc) => {
        report(doc);
        return doc.result || { ok: true, action, concepts_affected: doc.processed || 0 };
      },
      signal,
      // 1s while the early progress matters, 5s once the run settles in —
      // a 10-minute job goes from ~600 polls to ~130.
      backoffAfter: 10,
      backoffTo: 5000
    });
    // pollJob returns the done() mapping VERBATIM — the service's own
    // {ok, action, concepts_affected} shape, ready to hand back.
    if (res.ok) return res;
    if (res.code === 'POLL_ABORTED') return { ok: false };
    const err = new Error(res.message || 'bulk PII job failed');
    err.code = res.code;
    throw err;
  },

  /**
   * RE-INGEST FAILED CONCEPTS (David, 2026-10-14).
   *
   * The recovery path the drain's dead-letter text has always promised
   * ("recovery = re-ingest") and that never existed — the only way to retry a
   * failed concept was retracting the whole repo, which drops the serving graph
   * and re-ingests everything.
   *
   * Server-side this requeues ONLY rows at index_status='failed' AND re-arms the
   * RAG drain (a requeue alone is invisible to the worker on a published repo,
   * because the drain is disarmed there). Repos-only: 409 NOT_INGESTED before
   * ingestion, 409 DRAIN_IN_PROGRESS while a drain runs.
   *
   * Omit conceptId for the whole repo; pass one for a single row.
   */
  async reingestFailed(repoId, { conceptId } = {}, actor = {}) {
    const base = `/okf/repos/${encodeURIComponent(repoId)}`;
    const path = conceptId ? `${base}/concepts/${encodeURIComponent(conceptId)}/reingest` : `${base}/reingest-failed`;
    // Conditional header like every sibling — an absent actor must not send
    // `x-actor-sub: undefined` (review !622 round 10, #78753).
    const res = await apiClient.create(path, {}, { headers: actor && actor.sub ? { 'x-actor-sub': actor.sub } : {} });
    return res && res.data ? res.data : { ok: false };
  },

  /**
   * PII RE-SCAN — THE PERSISTING PER-CONCEPT SCAN (2026-10-12).
   *
   * WHY THIS EXISTS. `inspectPii` is documented server-side as "Nothing
   * persisted" — it refreshes the DISPLAYED occurrences and leaves pii_state
   * exactly as it was. The panel's Re-scan button used to call it with
   * {rescan:true}, so pressing Re-scan on a concept whose scan had ERRORED
   * looked like it worked and changed nothing: the publish gate kept reading
   * the stale 'error'.
   *
   * This is the `concepts[]` mode of POST /:repo_id/pii-scan — the server runs
   * the real `piiService.scanConcept` per input and writes pii_state onto the
   * meta row. It is the SAME route and the SAME service the repo-wide rescan
   * uses, just scoped to one concept and answered synchronously, so the panel
   * needs no second endpoint.
   *
   * The caller must supply `frontmatter` and `body` (fetch the concept with
   * `getConcept`): the server scans the content it is given, so sending an
   * empty body would scan nothing and write a meaningless verdict.
   *
   * Body:  { concepts: [{ concept_id, frontmatter, body }] }
   * 200:    { repo_id, scanned, results: [{ concept_id, pii_state,
   *           pii_hits_summary }], gate, version? }
   * Errors: 400 { error:'PII_SCAN_NOTHING_SCANNED', message } (empty concepts[])
   *         404 { error, message }  403 (repo scope)
   *         409 (assertWritable drain freeze — the scan overwrites pii_state)
   *
   * FAIL-CLOSED: a sidecar transport failure is NOT an HTTP error — the server
   * records pii_state 'error' and still answers 200. The caller must read
   * results[].pii_state and render 'error' as blocking, never as success.
   */
  async scanConceptPii(repoId, conceptId, opts = {}) {
    const res = await apiClient.create(
      `/okf/repos/${encodeURIComponent(repoId)}/pii-scan`,
      {
        concepts: [
          {
            concept_id: conceptId,
            frontmatter: opts.frontmatter || {},
            body: typeof opts.body === 'string' ? opts.body : ''
          }
        ]
      },
      { timeout: 120000, silent: true }
    );
    return res && res.data ? res.data : null;
  },

  /**
   * PII RE-SCAN — ARM THE REPOSITORY-WIDE CONCEPT RESCAN (2026-10-12).
   *
   * `POST /:repo_id/pii-scan {"scope":"concepts"}` is the ONLY server mode that
   * reaches the rows the publish gate reads: it enumerates okf_concepts_meta
   * and runs the persisting scanConcept on each. The sibling modes
   * ({file_ids}/{discover:true}) scan the `files` documents and write
   * pii_state keyed by file_id — a different subject entirely, so a perfect
   * file scan leaves every concept row untouched.
   *
   * It is ASYNC: the server answers 202 and keeps working (141 concepts x one
   * sidecar round-trip cannot finish inside a gateway timeout). Poll with
   * `getRepoPiiScan` below — the same 202+poll idiom as the head suite run.
   *
   * 202:    { repo_id, scan_key, status: 'running' }
   * Errors: 400 { error:'PII_SCAN_*', message, details? }  404 { error, message }
   *         403 (repo scope)  409 (assertWritable drain freeze)
   *         422 { details } (body validation)
   */
  async startRepoPiiScan(repoId) {
    const res = await apiClient.create(
      `/okf/repos/${encodeURIComponent(repoId)}/pii-scan`,
      { scope: 'concepts' },
      { timeout: 120000, silent: true }
    );
    return res && res.data ? res.data : null;
  },

  /**
   * PII RE-SCAN — POLL an armed repository-wide concept rescan.
   *
   * `GET /:repo_id/pii-scan/:scan_key` (read scope, like every other poll).
   * The response is the run document:
   *   running → { repo_id, scan_key, status:'running', progress:{phase, done, total} }
   *   failed  → { ..., status:'failed', error:{code, message}, tally? }
   *   done    → { ..., scanned, clean, hit, error, missing,
   *               results:[{ concept_id, pii_state, pii_hits_summary,
   *                           skipped? }], gate }
   *
   * A 'failed' run is TERMINAL (the server reaps orphaned 'running' docs on a
   * restart), so a poll must stop on it — never spin.
   *
   * Errors: 404 { error:'PII_SCAN_NOT_FOUND', message }
   */
  async getRepoPiiScan(repoId, scanKey) {
    const res = await apiClient.read(
      `/okf/repos/${encodeURIComponent(repoId)}/pii-scan/${encodeURIComponent(scanKey)}`,
      {},
      { silent: true }
    );
    return res && res.data ? res.data : null;
  }
};

export default repoOkfService;

/**
 * PII REVIEW (David, 2026-09-09) — the PII surface lives on the service
 * OBJECT above (repoOkfService.inspectPii — the one carrying the rescan
 * option — plus remediate/accept/fileAction/redactWholeFile). The two
 * named-export twins that used to live here were deleted (round 20,
 * #80806): the inspectPii twin had already drifted (no opts.rescan) and
 * neither it nor the redactWholeFilePii twin had a production caller.
 * Do NOT re-add twins — extend the object.
 */

/** PII REMEDIATION (David, 2026-09-09): named export twin of the class
 * method — in-place Redact/Replace/Remove on one occurrence. */
export async function remediatePii(repoId, conceptId, selection) {
  return repoOkfService.remediatePii(repoId, conceptId, selection);
}

/** PII REMEDIATION: named export twin — Accept one occurrence (audited). */
export async function acceptPii(repoId, conceptId, selection) {
  return repoOkfService.acceptPii(repoId, conceptId, selection);
}

/** PII WHOLE-FILE ACTION: named export twin — redact | remove | accept. */
export async function fileActionPii(repoId, conceptId, payload) {
  return repoOkfService.fileActionPii(repoId, conceptId, payload);
}

// ─── STEP-7 VALIDATION (#1030 + #1036, David 2026-10-02) ─────────────────────

/** The unified Step-7 issue list: per-concept conformance, orphaned concepts,
 * near-duplicate groups, unlinked citations — each with severity + remedy. */
export async function getValidation(repoId) {
  const res = await apiClient.read(`/okf/repos/${encodeURIComponent(repoId)}/validation`, {}, { silent: true });
  return res && res.data ? res.data : null;
}

/** CITATION HUB WIRING (#1036): create the Sources page when missing (from
 * the citing pages' own metadata) and link every citing page to it. */
export async function wireCitations(repoId, hubConceptId) {
  const res = await apiClient.create(
    `/okf/repos/${encodeURIComponent(repoId)}/citations/wire`,
    hubConceptId ? { hub_concept_id: hubConceptId } : {},
    { silent: true }
  );
  return res && res.data ? res.data : null;
}

/** LINK SUGGESTIONS (#1036 Class A): the LLM proposes which existing concepts
 * an orphaned page references. Read-only — nothing is written on accept-less. */
export async function suggestLinks(repoId, conceptId) {
  const res = await apiClient.create(
    `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}/link-suggestions`,
    {},
    { silent: true }
  );
  return res && res.data ? res.data : null;
}

/** ACCEPT one suggested link: a frontmatter links[] append (born right —
 * survives body saves and feeds the editor projection + the ingest graph). */
export async function acceptLink(repoId, conceptId, toConceptId, label) {
  const res = await apiClient.create(
    `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}/links`,
    { to_concept_id: toConceptId, label },
    { silent: true }
  );
  return res && res.data ? res.data : null;
}

/** START a whole-corpus topic-link run (Story 1-8g-p) — the SAME generic pass
 * the wizard runs at import time (no domain lexicon; works for any subject).
 * Detached server-side (202), so this resolves as soon as the run is armed;
 * poll getTopicLinkRun for progress. */
export async function startTopicLinks(repoId, dryRun) {
  const res = await apiClient.create(
    `/okf/repos/${encodeURIComponent(repoId)}/topic-links`,
    dryRun ? { dry_run: true } : {},
    { silent: true }
  );
  return res && res.data ? res.data : null;
}

/** The topic-link run state (poll target) — null when the repo never ran one. */
export async function getTopicLinkRun(repoId) {
  const res = await apiClient.read(`/okf/repos/${encodeURIComponent(repoId)}/topic-links`, {}, { silent: true });
  return res && res.data ? res.data.run || null : null;
}

// Default-object surface (the store lazy-requires .default) — the inverse of
// the PII twin pattern above.
repoOkfService.getValidation = getValidation;
repoOkfService.wireCitations = wireCitations;
repoOkfService.suggestLinks = suggestLinks;
repoOkfService.acceptLink = acceptLink;
repoOkfService.startTopicLinks = startTopicLinks;
repoOkfService.getTopicLinkRun = getTopicLinkRun;
