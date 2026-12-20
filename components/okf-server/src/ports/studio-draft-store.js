'use strict';

/**
 * The studio-draft store port (MR 4studio, #2711) — the server half of
 * the OKF Studio wizard's resumable curation draft. ONE DRAFT PER REPO
 * IS STRUCTURAL (_key === repo_id, unique constraint enforced). The
 * collection + updated_at index bootstrap is the adapter's own lazy
 * concern (memoised; every op ensures before it runs). Absence is the CALLER's classification: the read/remove ops THROW the
 * Arango not-found — the domain catches through the injected absence
 * classifier, so a transient outage never masks as "no draft yet".
 *
 * The sweep's two AQL passes carry the legacy query strings verbatim:
 * the retention sweep dispatches and the unit suite pin
 * 'updated_at < @cutoff' and the okf_repositories anti-join.
 */
const PORT_MEMBERS = ['getDraftDoc', 'insertDraft', 'updateDraft', 'removeDraft', 'listAgedKeys', 'listOrphanKeys'];

/** FIXED name (design decision 1): no plural/singular drift anywhere —
 * one contract, owned here; the adapter stores by it and the service
 * exports it to the wire surface. */
const DRAFTS_COLLECTION = 'okf_studio_drafts';

module.exports = { PORT_MEMBERS, DRAFTS_COLLECTION };
