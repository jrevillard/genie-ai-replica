// The dataprep task-liveness probe, in one place.
//
// Dataprep answers POST /v1/dataprep/task_status with body {fileId} →
// {alive} (producer pin: genie-ai-overlay/dataprep/genieai_dataprep_microservice.py,
// ingestion_task_status). Consumers: okf-server's ingest worker (reclaims a
// stuck concept only when no live task owns it) and document-repository's
// degraded re-ingest (probes BEFORE its destructive retract, #1262).
//
// One wire contract, one implementation: the endpoint, the body field, the
// timeout and the fail-open direction are shared facts. Two hand-rolled
// copies drift silently — one updated, the other left matching an old
// contract, with each component's tests still green.
//
// The HTTP client is INJECTED (okf-server passes its authenticated axios
// instance, document-repository its plain one) and so is the base URL: the
// components reach dataprep through different config shapes, but the path
// they append to it is not theirs to spell.
//
// The failure direction is deliberate: ANY failure (dead, unknown, transport)
// answers false = safe to reclaim. A dataprep outage must never block the
// remedy that exists for a stuck ingest.

const TASK_STATUS_PATH = '/v1/dataprep/task_status';
const DEFAULT_PROBE_TIMEOUT_MS = 10000;

/**
 * Is dataprep actively running this fileId's ingestion task?
 *
 * @param {{post: Function}} httpClient axios-shaped client (post(url, body, config))
 * @param {string} baseUrl dataprep base URL, e.g. http://dataprep-arango-service:5000
 * @param {string|number} fileId the file whose task is probed
 * @param {{timeoutMs?: number, onError?: (err: Error, fileId: string|number) => void}} [options]
 *   timeoutMs bounds the probe (a dataprep that accepts the connection but
 *   never answers must not hang the caller); onError lets each consumer keep
 *   its own log line without the shared module owning a logger.
 * @returns {Promise<boolean>} true only when dataprep says the task is alive
 */
async function isDataprepTaskAlive(httpClient, baseUrl, fileId, options = {}) {
  const { timeoutMs = DEFAULT_PROBE_TIMEOUT_MS, onError } = options;
  try {
    const probe = await httpClient.post(
      `${String(baseUrl).replace(/\/+$/, '')}${TASK_STATUS_PATH}`,
      { fileId },
      { timeout: timeoutMs }
    );
    return !!(probe.data && probe.data.alive);
  } catch (err) {
    if (onError) onError(err, fileId);
    return false;
  }
}

module.exports = { isDataprepTaskAlive, TASK_STATUS_PATH, DEFAULT_PROBE_TIMEOUT_MS };
