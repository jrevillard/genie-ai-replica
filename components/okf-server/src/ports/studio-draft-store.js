'use strict';

/**
 * The studio-draft store port (MR 4studio, #2711) — the server half of
 * the OKF Studio wizard's resumable curation draft. ONE DRAFT PER REPO
 * IS STRUCTURAL (_key === repo_id, unique constraint enforced). The
 * collection + updated_at index bootstrap rides ensureCollection (the
 * caller passes the connection; the adapter memoises the round-trip).
 * Absence is the CALLER's classification: the read/remove ops THROW the
 * Arango not-found — the domain catches through the injected absence
 * classifier, so a transient outage never masks as "no draft yet".
 *
 * The sweep's two AQL passes carry the legacy query strings verbatim:
 * the retention sweep dispatches and the unit suite pin
 * 'updated_at < @cutoff' and the okf_repositories anti-join.
 */
const PORT_MEMBERS = [
  'ensureCollection',
  'getDraftDoc',
  'insertDraft',
  'updateDraft',
  'removeDraft',
  'listAgedKeys',
  'listOrphanKeys'
];

/** FIXED name (design decision 1): no plural/singular drift anywhere —
 * one contract, owned here; the adapter stores by it and the service
 * exports it to the wire surface. */
const DRAFTS_COLLECTION = 'okf_studio_drafts';

/**
 * @callback ensureCollection — create okf_studio_drafts on first use with
 *   ONE persistent index on updated_at (the sweep's only age signal);
 *   memoised once per process. The caller passes the connection.
 * @callback getDraftDoc — the raw stored document (throws not-found).
 * @callback insertDraft — save() the new draft doc (_key === repo_id).
 * @callback updateDraft — update() (not save(), not replace()) so
 *   created_at is preserved server-side.
 * @callback removeDraft — remove() by key; throws not-found when absent.
 * @callback listAgedKeys — pass 1: FOR d IN okf_studio_drafts FILTER
 *   d.updated_at < @cutoff RETURN d._key.
 * @callback listOrphanKeys — pass 2: drafts whose _key has no live row in
 *   okf_repositories (one anti-join, bounded by repo count).
 */
module.exports = { PORT_MEMBERS, DRAFTS_COLLECTION };
