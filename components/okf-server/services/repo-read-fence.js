// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * The shared 6-1c restricted-repo READ fence (#2413 — one copy of the
 * derive→callerMayTraverseRepo→audit→404 shape that the serving reads
 * (repository-controller's assertRepoReadableByCaller) and the access-panel
 * reads (access-controller's assertRepoReadableForPanel) used to paste).
 *
 * The verdict, the best-effort `authz.denied.repo` audit and the
 * anti-enumeration 404 are ONE shape; the denial envelope stays the
 * caller's — the error class (each surface's own vocabulary) is a
 * parameter. The audit write is best-effort: an audit outage must not turn
 * the 404 into a 500.
 */
const { callerMayTraverseRepo } = require('./access-control-service');
const { writeAudit } = require('./audit-service');

function assertRepoReadable({ req, repo, privileged, ErrorClass }) {
  if (callerMayTraverseRepo(repo, req.okfScopes, privileged)) return;
  writeAudit({
    action: 'authz.denied.repo',
    actor: (req.user && req.user.sub) || null,
    repo_id: repo && repo.repo_id,
    source_ip: req.ip
  }).catch(() => {
    /* best-effort */
  });
  throw new ErrorClass('REPO_NOT_FOUND', `Repository ${(repo && repo.repo_id) || 'unknown'} not found`, 404);
}

module.exports = { assertRepoReadable };
