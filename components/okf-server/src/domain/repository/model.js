'use strict';

// The repository domain's PURE model (MR 2 of the hexagonal carry-over,
// #2711): constants, projections, codecs and diff shapes — zero imports
// (C1/R1: nothing here reaches I/O, a package, or a sibling service).
// Everything moved verbatim from services/repository-service.js; the two
// functions that needed a dependency they cannot import take it as an
// argument (toSummary's availability verdict, ledgerRowsFor's id mint).

// FR-9 lifecycle states — inlined per story; extract to lifecycle.js in Story 4.3.
// 'draft' (Story 4.8, design addendum D-V5): a CLONED repository enters 'draft' —
// a fork not yet in the register→…→retire flow. Story 4.3's TRANSITIONS map must
// include a 'draft' entry (noted in the 4.8 scope boundary). Manually-created
// repos keep INITIAL_STATE='register' — two distinct entry states, both valid.
const LIFECYCLE_STATES = [
  'draft',
  'register',
  'validate',
  'review',
  'approve',
  'publish',
  'retracted', // Story #978 lifecycle: a pulled-from-service repo (own lane)
  'version',
  'deprecate',
  'retire'
];
const INITIAL_STATE = 'register';
const IMMUTABLE_FIELDS = ['graph_name', 'repo_id', 'domain'];
// Story 1.7 (2026-10-08): `frontmatter` is now a top-level updatable
// field on the repo doc (the canonical store for the per-repo tag
// set). The wizard's Curate step / editor's center pane write the
// index.md YAML and that writes through to this field (via the
// concept-meta PATCH in the existing concept service). Adding it
// here so a direct PATCH /api/okf/repos/:id with a `frontmatter` key
// is also accepted (back-stop for the operator migration script).
const UPDATABLE_FIELDS = ['name', 'source', 'acl', 'retention', 'studio_step', 'frontmatter'];
// How long a frontmatter save will WAIT for the routing head before
// releasing the HTTP response. The head is a derived artifact and the TEI
// embed behind it is a network call to the shared remote GPU node, so the
// save must never be hostage to another tenant's load. See the bounded
// rebuild in the service's update.
const HEAD_REBUILD_BUDGET_MS = 5000;
// Story 1-8d — frontmatter_history bound (revert support for the Lab).
const FRONTMATTER_HISTORY_LIMIT = 10;

// #2335 WI-4a — the head-tuning ledger: append-only applied-edit rows.
const LEDGER_ARRAY_FIELDS = ['topic', 'entity', 'keyword', 'forbidden'];
const LEDGER_SCALAR_FIELDS = ['scope', 'summary'];

class RepoError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Strip Arango internals; repo_id already carries identity (it IS _key). */
<<<<<<< HEAD
function toResponse(doc, stripLease) {
  if (!doc) return null;
  // #2625 - the CONVERSION lease is stripped by the SHARED vocabulary (the
  // same rule every other lease-bearing surface uses): the lease is
  // internal - it names the instance that holds the conversion, and the
  // instance id has no business leaving the host. The vocabulary arrives by
  // injection (the domain imports no legacy helper).
  const out = stripLease ? stripLease({ ...doc }) : { ...doc };
=======
function toResponse(doc) {
  if (!doc) return null;
  const out = { ...doc };
>>>>>>> origin/main
  delete out._id;
  delete out._rev;
  delete out._key;
  // #2196 — the topic-link run state's CURSOR is internal (it certifies which
  // batches are on disk) and it grows with the run — one entry per done
  // batch. The run state itself stays (the editor reads its counters); the
  // cursor never leaves the server.
  if (out.topic_links && typeof out.topic_links === 'object') {
    out.topic_links = { ...out.topic_links };
    delete out.topic_links.cursor;
  }
  // #2196 — the LEASE is internal too: it names the instance that holds the
  // run (the container id). It is the service's own liveness signal, not the
  // caller's business, and the instance id has no business leaving the host.
  delete out.topic_links_heartbeat;
<<<<<<< HEAD
  // #2482 - so is the ACCESS VERSION: the server-side cache stamp that tells
  // the replicas the access state moved. Not the caller's business.
  delete out.access_version;
=======
>>>>>>> origin/main
  return out;
}

// #2191 (2026-11-26, measured): GET /okf/repos shipped the FULL document per
// repo ({...doc}) — 33 repos × ~158 KB = 5.2 MB per list call, JSON.parsed on
// the dashboard's main thread, spooling through Kong's proxy buffers. The
// LIST endpoint needs the CARD, not the corpus: this allowlist is pinned from
// an exhaustive sweep of the fields the STORE-FED consumers read — the
// dashboard cards (StudioDashboard.vue r.*) AND the surfaces hydrated from
// the same rows (okfRepoOps.isLabelsStale's ingested_version, isRedraining's
// rag_drain_active, the wizard/editor provenance fields, frontmatter + head
// for the editor shell). The truly heavy payload — documents, crawl_seeds,
// artifacts — stays where it belongs, behind GET /:id.
const SUMMARY_FIELDS = [
  'repo_id',
  'name',
  'domain',
  'version',
  'lifecycle_state',
  'created_at',
  'updated_at',
  'ingested_at',
  'ingested_version',
  'ingested_graph_name',
  'studio_step',
  'conversion',
  'rag_ingestion',
  'rag_drain_active',
  // #2438: the publish banner's repository inputs. PiiReviewSummary reads
  // them off the STORE row (#2227 prefers the store row over the prop) and
  // the #2227 scanKey watcher keys on pii_scan_status/pii_scanned_at — a
  // list row without them computed !scanned from undefined and rendered
  // 'Not scanned' over a clean scan. The ack is small ({by, at,
  // flagged_concepts}); project it whole.
  'pii_scan_status',
  'pii_scanned_at',
  'pii_ack',
  'source_document',
  'source_documents',
  'metrics',
  'trust',
  'cloned_from',
  'frontmatter',
  'head'
];

/**
 * The card projection. `assessAvailability` is the availability verdict's
 * SOURCE (#2202 — the ragas-availability service today; the adapter of that
 * capability arrives as an argument because the model imports nothing): the
 * panel MUST NOT re-derive the verdict, the server is the authority, the
 * verdict travels with the row. The carrier gate is NOT applied here — it is
 * context-specific and the summary is context-free; the server applies it on
 * the bound paths.
 */
<<<<<<< HEAD
function toSummary(doc, assessAvailability, stripLease) {
=======
function toSummary(doc, assessAvailability) {
>>>>>>> origin/main
  if (!doc) return null;
  const out = {};
  for (const k of SUMMARY_FIELDS) {
    if (doc[k] !== undefined) out[k] = doc[k];
  }
<<<<<<< HEAD
  // The CONVERSION lease is internal and never leaves the server (the same
  // rule toResponse applies to the full document). The projection does not
  // carry it; the strip is the belt to that braces.
  if (stripLease) stripLease(out);
=======
>>>>>>> origin/main
  if (out.head) {
    // #2191 (live-measured on the first deploy): `head` carried the whole
    // computed head — per_field alone is ~143 KB and the embedding vector
    // ~19 KB per repo, i.e. the whale inside the whale. NOTHING in the
    // store-fed surfaces reads them from a LIST row: the three head.vector
    // call sites test TRUTHINESS only ('missing' gates). The summary keeps
    // every scalar and replaces the vector with its LENGTH — truthy ⟺ a
    // vector exists, and the number carries the dim.
    const { vector, ...headRest } = out.head;
    out.head = { ...headRest, vector: Array.isArray(vector) ? vector.length : vector ? 1 : 0 };
    delete out.head.per_field; // the ~143 KB per-field map no list consumer reads
  }
  out.availability = assessAvailability(out);
  return out;
}

function encodeCursor(created_at, repo_id) {
  return Buffer.from(JSON.stringify({ ts: created_at, id: repo_id })).toString('base64url');
}

function decodeCursor(cursor) {
  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new RepoError('VALIDATION_ERROR', 'Invalid cursor', 400);
  }
  // An empty ts/id is INVALID, not "no filter": the adapter gates the cursor
  // predicate on the cursor's presence, and a cursor carrying '' would
  // otherwise replay page 1 forever (the !1491 review round).
  if (
    !decoded ||
    typeof decoded.ts !== 'string' ||
    typeof decoded.id !== 'string' ||
    decoded.ts === '' ||
    decoded.id === ''
  ) {
    throw new RepoError('VALIDATION_ERROR', 'Invalid cursor payload', 400);
  }
  return decoded;
}

/**
 * The per-field diff: one ledger row per CHANGED field. Array fields
 * compare element-wise (gained/lost → add/remove/reword); scalars compare
 * directly. No diff → no rows. `mintId` is injected (the row _key comes
 * from node:crypto in the wiring — a package the model cannot import).
 */
function ledgerRowsFor(repo_id, oldFm, newFm, meta, appliedBy, appliedAt, mintId) {
  const rows = [];
  const evidence = {
    run_key: (meta && meta.run_key) || null,
    query: (meta && meta.query) || null
  };
  const rationale = (meta && meta.rationale) || 'editor-save';
  // ONE row shape — the external TSV contract pins these ten fields; a
  // future column lands here once, not in two near-identical literals
  const row = (field, action, was, now) => ({
    _key: mintId(),
    repo_id,
    field,
    action,
    was,
    now,
    evidence,
    applied_by: appliedBy,
    applied_at: appliedAt,
    rationale
  });
  for (const field of [...LEDGER_ARRAY_FIELDS, ...LEDGER_SCALAR_FIELDS]) {
    const was = oldFm ? oldFm[field] : undefined;
    const now = newFm ? newFm[field] : undefined;
    if (LEDGER_ARRAY_FIELDS.includes(field)) {
      const w = Array.isArray(was) ? was : was ? [String(was)] : [];
      const n = Array.isArray(now) ? now : now ? [String(now)] : [];
      const gained = n.filter((x) => !w.includes(x));
      const lost = w.filter((x) => !n.includes(x));
      if (!gained.length && !lost.length) continue;
      const action = gained.length && lost.length ? 'reword' : gained.length ? 'add' : 'remove';
      rows.push(row(field, action, w, n));
    } else {
      const w = was === undefined || was === null ? undefined : String(was);
      const n = now === undefined || now === null ? undefined : String(now);
      if (w === n) continue;
      const action = w === undefined ? 'add' : n === undefined ? 'remove' : 'reword';
      rows.push(row(field, action, w === undefined ? null : w, n === undefined ? null : n));
    }
  }
  return rows;
}

/**
 * THE CONTRACT — stable TSV serialization (#2335 WI-4a). Columns, in order:
 * repo, field, action, was, now, run_key, rationale. The repo column is
 * the deployment display name. Array cells comma-space-joined; tabs and
 * newlines inside any cell become spaces (TSV safety); missing → empty.
 * Owner: David FORDEN, 2026-12-04 — changing the columns is a coordinated
 * cross-repo change with a pinned drift test, never a drive-by.
 */
function headTuningLedgerTsv(rows, nameById = {}) {
  const HEADER = 'repo\tfield\taction\twas\tnow\trun_key\trationale';
  const cell = (v) => {
    if (v === undefined || v === null) return '';
    const s = Array.isArray(v) ? v.join(', ') : String(v);
    return s.replace(/[\t\n\r]+/g, ' ');
  };
  const lines = [HEADER];
  for (const r of rows) {
    lines.push(
      [
        cell((nameById && nameById[r.repo_id]) || r.repo_id),
        cell(r.field),
        cell(r.action),
        cell(r.was),
        cell(r.now),
        cell(r.evidence && r.evidence.run_key),
        cell(r.rationale)
      ].join('\t')
    );
  }
  return lines.join('\n') + '\n';
}

module.exports = {
  LIFECYCLE_STATES,
  INITIAL_STATE,
  IMMUTABLE_FIELDS,
  UPDATABLE_FIELDS,
  HEAD_REBUILD_BUDGET_MS,
  FRONTMATTER_HISTORY_LIMIT,
  LEDGER_ARRAY_FIELDS,
  LEDGER_SCALAR_FIELDS,
  SUMMARY_FIELDS,
  RepoError,
  toResponse,
  toSummary,
  encodeCursor,
  decodeCursor,
  ledgerRowsFor,
  headTuningLedgerTsv
};
