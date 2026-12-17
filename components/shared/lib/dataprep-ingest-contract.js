// The dataprep ingest IDEMPOTENCY-GUARD contract, in one place.
//
// Dataprep answers HTTP 409 with body {detail, code: 'ingest_already_running'}
// when an ingest task for the SAME fileId is already in flight (producer pin:
// genie-ai-overlay/dataprep/genieai_dataprep_microservice.py, the 409
// CONTRACT block of TestDocRepoIngestPayload). That guard says the live task
// OWNS the fileId, not that the request failed. Consumers: doc-repo's
// ingest path (carves the 409 out of the failure path) and okf-server's
// ingest worker (defers the concept instead of erroring — #1259/#1262).
//
// `code` is the machine-readable half: classify on it when present, so a
// REWORD of the prose cannot silently disable the carve-out. The prose match
// is the backward-compat path for producer images predating the field, on
// BOTH halves: the id must be the one submitted, compared EXACTLY (a
// substring match would swallow a conflict about a different file whose id
// merely contains ours), and the message must carry the guard's meaning.
// Failure direction is deliberate: if both paths stop matching, the caller
// falls back to its visible failure path — never a silent fake success.

/**
 * Is this axios error dataprep's ingest-already-running idempotency guard?
 *
 * @param {object} err an axios-shaped error (err.response.status / .data)
 * @param {string|number} fileId the fileId the caller submitted
 * @returns {boolean}
 */
function isIngestAlreadyRunning(err, fileId) {
  const response = err && err.response;
  if (!response || response.status !== 409) return false;
  const data = response.data || {};
  if (data.code) return data.code === 'ingest_already_running';
  const detail = String(data.detail || data.message || (err && err.message) || '');
  const named = detail.match(/fileId\s+'?([^'\s]+)'?/);
  if (!named || !fileId || named[1] !== String(fileId)) return false;
  return /already running/i.test(detail);
}

module.exports = { isIngestAlreadyRunning };
