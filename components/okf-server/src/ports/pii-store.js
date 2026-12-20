/**
 * PORT — pii store (MR 4pi, #2711).
 *
 * The pii-service is collection-operation-heavy: per-concept rows
 * (find/upsert-with-race-retry/update), repo-doc stamps, the flagged
 * queries, the files-discovery queries (two stamps, unioned in the
 * domain), and the scan-run doc CRUD + the interrupted-sweep. Collection
 * names (okf_concepts_meta / okf_repositories / files /
 * okf_pii_scan_runs) are ADAPTER consts; the domain never names them.
 */
const PORT_MEMBERS = [
  'findConceptRow',
  'upsertConceptRow',
  'updateConceptRow',
  'getRepoDoc',
  'updateRepoDoc',
  'listFlaggedConcepts',
  'countFlaggedConcepts',
  'countConceptsByState',
  'getFileDoc',
  'listRepoFileIds',
  'listFilesByStamp',
  'listConceptIds',
  'ensureScanRuns',
  'saveScanRun',
  'getScanRun',
  'replaceScanRun',
  'updateScanRunProgress',
  'sweepRunningScans',
  'saveScanClaim',
  'getScanClaim',
  'stealScanClaim',
  'releaseScanClaim',
  'sweepScanClaims',
  'startScanHeartbeat'
];
module.exports = { PORT_MEMBERS };

/**
 * @callback findConceptRow — firstExample on the concept-meta row;
 *   a not-found resolves null; falsy ids REJECT (an undefined bind key
 *   would degrade the lookup to repo-wide).
 * @callback upsertConceptRow — the idempotent pii-state UPSERT with the
 *   unique-index race retry; resolves 'created' | 'updated'.
 * @callback updateConceptRow — patch a concept-meta row BY KEY.
 * @callback getRepoDoc — the repo doc; not-found resolves null.
 * @callback updateRepoDoc — patch the repo doc.
 * @callback listFlaggedConcepts — every concept row with pii_state='hit'.
 * @callback countFlaggedConcepts — the count of hit rows.
 * @callback countConceptsByState — group-by pii_state → [{state, n}].
 * @callback getFileDoc — the files doc by file_id (firstExample).
 * @callback listRepoFileIds — file ids stamped with this repo, newest first.
 * @callback listFilesByStamp — the discovery query for ONE stamp
 *   (the stamp is a module-local constant inlined adapter-side).
 * @callback listConceptIds — the repo's concept ids, sorted (the scan subject set).
 * @callback ensureScanRuns — create the scan-runs collection + indexes once
 *   (idempotent; the memo lives in the adapter).
 * @callback saveScanRun / getScanRun (not-found THROWS — the domain shapes 404) /
 *   replaceScanRun / updateScanRunProgress — the run-doc CRUD.
 * @callback sweepRunningScans — mark every 'running' run failed (boot self-heal);
 *   resolves the count swept.
 * @callback saveScanClaim — save the repo's concept-scan claim doc (one per
 *   repo); resolves TRUE when taken, FALSE when a claim already holds the key
 *   (the unique-constraint race), and rethrows any other driver error.
 * @callback getScanClaim — the repo's claim doc; not-found resolves null.
 * @callback stealScanClaim — remove the repo's claim when its lease is stale
 *   (the reap rule); resolves the count removed.
 * @callback releaseScanClaim — remove the claim ONLY when it still names this
 *   scan (a peer's taken-over claim is never erased).
 * @callback sweepScanClaims — remove every claim whose holder is gone (boot
 *   self-heal, the same reap rule); resolves the count removed.
 * @callback startScanHeartbeat — start the lease heartbeat on the scan doc and
 *   its repo claim; resolves the release callback.
 */
