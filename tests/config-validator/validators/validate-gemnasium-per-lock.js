// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #3247 — gemnasium-python per-lock job contract validator.
//
// GitLab's gemnasium-python v1 analyzer resolves `PIP_REQUIREMENTS_FILE` as a
// bare FILENAME against the repository root (up to `DS_MAX_DEPTH`, default 2)
// and takes the first match in lexicographical path order. When three OPEA
// locks shared `requirements-slim.txt`, the workaround copied locks to
// synthetic `requirements-slim-scan*.txt` files and removed them in
// `after_script`, minting vulnerability records under paths absent from git.
//
// Now that the legacy-query locks are retired (#3143/#3144), this validator
// pins the invariants on `.gitlab-ci.yml` and the tracked tree:
//   1. No scan-copy shim (`cp`, `GEMNASIUM_LOCK_FILE`, synthetic `*-scan*.txt`,
//      or `after_script` cleanup) survives in per-lock bases or jobs.
//   2. Every blocking per-lock base sets `allow_failure: false`, guards
//      `GEMNASIUM_LOCK_DIR` and bare-filename `PIP_REQUIREMENTS_FILE`, runs
//      `/analyzer run`, and verifies the report exists and (when findings
//      exist) cites `$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE`.
//   3. Every concrete `gemnasium-python*` job sets a bare-filename
//      `PIP_REQUIREMENTS_FILE` (no directory separator, no synthetic scan name,
//      unique across jobs).
//   4. Every blocking per-lock job's filename is strictly unique across the
//      tracked tree within `DS_MAX_DEPTH` and exists at
//      `$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE`.
//   5. Every advisory `.gemnasium-agent-lock-base` job's filename exists under
//      its service directory and sorts lexicographically first among tracked
//      matches within `DS_MAX_DEPTH` (matching gemnasium-python's first-match
//      resolution without re-minting GitLab vulnerability identities).

const path = require('path');

const DEFAULT_DS_MAX_DEPTH = 2;
const SYNTHETIC_SCAN_RE = /requirements-slim-scan/i;
const AGENT_LOCK_DIR = 'components/agent-service';

function collectScriptText(section) {
  if (!Array.isArray(section)) {
    return '';
  }
  return section
    .filter((item) => typeof item === 'string')
    .map((item) =>
      item
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('#'))
        .join('\n')
    )
    .join('\n');
}

function normalizeExtends(job) {
  if (!job || job.extends === undefined) {
    return [];
  }
  return Array.isArray(job.extends) ? job.extends : [job.extends];
}

function depthOf(repoRelPath) {
  return repoRelPath.split('/').length - 1;
}

function isTemplateKey(name) {
  return name.startsWith('.');
}

function resolveVariable(job, jobsMap, varName, seen = new Set()) {
  if (!job || typeof job !== 'object') {
    return undefined;
  }
  if (job.variables && Object.prototype.hasOwnProperty.call(job.variables, varName)) {
    return job.variables[varName];
  }
  for (const parentName of normalizeExtends(job)) {
    if (seen.has(parentName)) {
      continue;
    }
    seen.add(parentName);
    const resolved = resolveVariable(jobsMap[parentName], jobsMap, varName, seen);
    if (resolved !== undefined) {
      return resolved;
    }
  }
  return undefined;
}

function extendsTransitively(job, jobsMap, targetName, seen = new Set()) {
  for (const parentName of normalizeExtends(job)) {
    if (parentName === targetName) {
      return true;
    }
    if (seen.has(parentName)) {
      continue;
    }
    seen.add(parentName);
    if (extendsTransitively(jobsMap[parentName], jobsMap, targetName, seen)) {
      return true;
    }
  }
  return false;
}

function parseMaxDepth(ciConfig) {
  const raw =
    ciConfig && ciConfig.variables && ciConfig.variables.DS_MAX_DEPTH !== undefined
      ? ciConfig.variables.DS_MAX_DEPTH
      : ciConfig &&
          ciConfig.default &&
          ciConfig.default.variables &&
          ciConfig.default.variables.DS_MAX_DEPTH !== undefined
        ? ciConfig.default.variables.DS_MAX_DEPTH
        : undefined;
  if (raw === undefined) {
    return DEFAULT_DS_MAX_DEPTH;
  }
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_DS_MAX_DEPTH;
}

/**
 * Validate per-lock gemnasium-python jobs in a parsed `.gitlab-ci.yml` object
 * against a list of repository-relative tracked file paths.
 *
 * @param {object} ciConfig - Parsed `.gitlab-ci.yml` document
 * @param {string[]} trackedPaths - Repository-relative tracked file paths
 * @returns {{ errors: Array<{ job: string, message: string }>, checkedJobs: string[] }}
 */
function validateGemnasiumPerLock(ciConfig, trackedPaths) {
  const errors = [];
  const checkedJobs = [];

  if (!ciConfig || typeof ciConfig !== 'object') {
    errors.push({ job: '<root>', message: 'CI config is empty or not an object' });
    return { errors, checkedJobs };
  }

  const maxDepth = parseMaxDepth(ciConfig);
  const trackedSet = new Set(trackedPaths);
  const sortedTracked = [...trackedPaths].sort();
  const perLockBases = Object.entries(ciConfig).filter(
    ([name, job]) =>
      isTemplateKey(name) &&
      job &&
      typeof job === 'object' &&
      normalizeExtends(job).includes('gemnasium-python-dependency_scanning') &&
      name !== '.gemnasium-agent-lock-base'
  );

  if (perLockBases.length === 0) {
    errors.push({
      job: '<root>',
      message:
        'no blocking per-lock gemnasium-python base template found extending gemnasium-python-dependency_scanning'
    });
    return { errors, checkedJobs };
  }

  const baseNames = new Set(perLockBases.map(([name]) => name));
  const seenFilenames = new Map();

  for (const [baseName, baseJob] of perLockBases) {
    if (baseJob.allow_failure !== false) {
      errors.push({
        job: baseName,
        message: 'must set allow_failure: false so empty/broken scans block instead of passing silently'
      });
    }

    const beforeText = collectScriptText(baseJob.before_script);
    const scriptText = collectScriptText(baseJob.script);

    if (/\bcp\b/.test(beforeText) || /\bGEMNASIUM_LOCK_FILE\b/.test(beforeText)) {
      errors.push({
        job: baseName,
        message: 'before_script still contains scan-copy shim logic (cp or GEMNASIUM_LOCK_FILE)'
      });
    }

    if (/\bGEMNASIUM_LOCK_FILE\b/.test(scriptText)) {
      errors.push({
        job: baseName,
        message: 'script still references retired GEMNASIUM_LOCK_FILE variable'
      });
    }

    if (
      baseJob.after_script !== undefined &&
      (!Array.isArray(baseJob.after_script) || collectScriptText(baseJob.after_script).trim().length > 0)
    ) {
      errors.push({
        job: baseName,
        message: 'must not define after_script (scan-copy cleanup is retired)'
      });
    }

    if (!beforeText.includes('GEMNASIUM_LOCK_DIR:?')) {
      errors.push({
        job: baseName,
        message: 'before_script must fail loudly when GEMNASIUM_LOCK_DIR is unset'
      });
    }

    if (!beforeText.includes('PIP_REQUIREMENTS_FILE:?')) {
      errors.push({
        job: baseName,
        message: 'before_script must fail loudly when PIP_REQUIREMENTS_FILE is unset'
      });
    }

    if (beforeText.includes('PIP_REQUIREMENTS_FILE') && !beforeText.includes('*/*')) {
      errors.push({
        job: baseName,
        message: 'before_script must guard PIP_REQUIREMENTS_FILE against directory separators'
      });
    }

    if (!scriptText.includes('/analyzer run')) {
      errors.push({
        job: baseName,
        message: 'script must invoke /analyzer run'
      });
    }

    if (!scriptText.includes('gl-dependency-scanning-report.json')) {
      errors.push({
        job: baseName,
        message: 'script must guard that gl-dependency-scanning-report.json was produced'
      });
    }

    if (!scriptText.includes('$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE')) {
      errors.push({
        job: baseName,
        message: 'script must verify findings cite $GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE'
      });
    }
  }

  // Check every concrete custom gemnasium-python* job (excluding the upstream
  // template job `gemnasium-python-dependency_scanning`).
  const pythonJobs = Object.entries(ciConfig).filter(
    ([name, job]) =>
      !isTemplateKey(name) &&
      name !== 'gemnasium-python-dependency_scanning' &&
      name.startsWith('gemnasium-python') &&
      job &&
      typeof job === 'object'
  );

  for (const [jobName, job] of pythonJobs) {
    const reqRaw = resolveVariable(job, ciConfig, 'PIP_REQUIREMENTS_FILE');
    if (typeof reqRaw !== 'string' || reqRaw.trim() === '') {
      errors.push({
        job: jobName,
        message: 'must set a non-empty PIP_REQUIREMENTS_FILE'
      });
      continue;
    }

    if (reqRaw.includes('/') || reqRaw.includes('\\')) {
      errors.push({
        job: jobName,
        message: `PIP_REQUIREMENTS_FILE "${reqRaw}" must be a bare filename without a directory component`
      });
      continue;
    }

    if (SYNTHETIC_SCAN_RE.test(reqRaw)) {
      errors.push({
        job: jobName,
        message: `PIP_REQUIREMENTS_FILE "${reqRaw}" must not use a synthetic scan-copy filename`
      });
    }

    if (seenFilenames.has(reqRaw)) {
      errors.push({
        job: jobName,
        message: `PIP_REQUIREMENTS_FILE "${reqRaw}" collides with job "${seenFilenames.get(reqRaw)}"`
      });
    } else {
      seenFilenames.set(reqRaw, jobName);
    }

    const searchableMatches = sortedTracked.filter((p) => depthOf(p) <= maxDepth && path.posix.basename(p) === reqRaw);

    const isPerLockChild =
      extendsTransitively(job, ciConfig, '.gemnasium-per-lock-base') ||
      normalizeExtends(job).some((parent) => baseNames.has(parent));

    if (!isPerLockChild) {
      const isAgentChild = extendsTransitively(job, ciConfig, '.gemnasium-agent-lock-base');
      if (isAgentChild) {
        const expectedPath = `${AGENT_LOCK_DIR}/${reqRaw}`;
        if (!trackedSet.has(expectedPath)) {
          errors.push({
            job: jobName,
            message: `agent-service lock "${expectedPath}" does not exist in tracked files`
          });
        } else if (searchableMatches[0] !== expectedPath) {
          errors.push({
            job: jobName,
            message: `first-match resolution for "${reqRaw}" within DS_MAX_DEPTH=${maxDepth} picks "${searchableMatches[0]}", not "${expectedPath}"`
          });
        }
      } else if (searchableMatches.length === 0) {
        errors.push({
          job: jobName,
          message: `PIP_REQUIREMENTS_FILE "${reqRaw}" does not match any tracked file within DS_MAX_DEPTH=${maxDepth}`
        });
      }
      continue;
    }

    checkedJobs.push(jobName);

    if (job.before_script !== undefined) {
      errors.push({
        job: jobName,
        message: 'must not define before_script (would replace the base template guards)'
      });
    }

    const lockDir = resolveVariable(job, ciConfig, 'GEMNASIUM_LOCK_DIR');
    if (typeof lockDir !== 'string' || lockDir.trim() === '') {
      errors.push({
        job: jobName,
        message: 'must set a non-empty GEMNASIUM_LOCK_DIR'
      });
      continue;
    }

    const fullPath = `${lockDir}/${reqRaw}`;
    if (!trackedSet.has(fullPath)) {
      errors.push({
        job: jobName,
        message: `target lock "${fullPath}" does not exist in tracked files`
      });
      continue;
    }

    if (searchableMatches.length > 1) {
      errors.push({
        job: jobName,
        message: `PIP_REQUIREMENTS_FILE "${reqRaw}" is not unique within DS_MAX_DEPTH=${maxDepth}: matches ${searchableMatches.join(', ')}`
      });
    }
  }

  return { errors, checkedJobs };
}

module.exports = {
  DEFAULT_DS_MAX_DEPTH,
  validateGemnasiumPerLock
};
