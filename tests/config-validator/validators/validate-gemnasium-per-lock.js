// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #3247 — gemnasium-python per-lock job contract validator.
//
// GitLab's gemnasium-python v1 analyzer resolves `PIP_REQUIREMENTS_FILE` as a
// bare FILENAME against the repository root and takes the first match in
// lexicographical path order. When three OPEA locks shared
// `requirements-slim.txt`, the workaround copied locks to synthetic
// `requirements-slim-scan*.txt` files and removed them in `after_script`,
// minting vulnerability records under paths absent from git.
//
// Now that the legacy-query locks are retired (#3143/#3144), this validator
// pins the invariants on `.gitlab-ci.yml` and the tracked tree:
//   1. `DS_MAX_DEPTH` is explicitly pinned to `"2"` in `.gitlab-ci.yml`
//      matching gemnasium-python's expected search depth.
//   2. Every custom per-lock base template extending
//      `gemnasium-python-dependency_scanning` is blocking
//      (`allow_failure: false`), contains no scan-copy shim (`cp`,
//      `GEMNASIUM_LOCK_FILE`, synthetic `*-scan*.txt`, or `after_script`),
//      uses a POSIX-sh bare-filename guard (no bashisms), runs `/analyzer run`,
//      guards that `gl-dependency-scanning-report.json` exists, guards that an
//      SBOM under `$GEMNASIUM_LOCK_DIR/` cites
//      `"$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE"` (closing the
//      clean-report wrong-directory hole), and verifies findings cite
//      `$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE`.
//   3. Sub-bases extending a per-lock base do not drop `allow_failure`,
//      `before_script`, `script`, or `after_script` guards.
//   4. Every concrete custom `gemnasium-python*` job extends a per-lock base,
//      never overrides `before_script`/`script`/`after_script`, sets a bare,
//      job-unique `PIP_REQUIREMENTS_FILE`, and targets a tracked file at
//      `$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE`.
//   5. Across the WHOLE tracked repository (independent of `DS_MAX_DEPTH`, so
//      even `DS_MAX_DEPTH=-1` cannot shadow a lock):
//      - non-agent-service locks have a strictly tree-unique basename;
//      - agent-service locks are visited first in segment-by-segment DFS
//        order (matching gemnasium-python's sorted directory walk without
//        re-minting GitLab vulnerability identities).

const path = require('path');

const EXPECTED_DS_MAX_DEPTH = 2;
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

function extendsTransitively(job, jobsMap, targetNames, seen = new Set()) {
  for (const parentName of normalizeExtends(job)) {
    if (targetNames.has(parentName)) {
      return true;
    }
    if (seen.has(parentName)) {
      continue;
    }
    seen.add(parentName);
    if (extendsTransitively(jobsMap[parentName], jobsMap, targetNames, seen)) {
      return true;
    }
  }
  return false;
}

function compareCodePoints(a, b) {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

// Segment-by-segment pre-order DFS comparator matching Go's filepath.Walk +
// os.ReadDir (how gemnasium-python traverses the repo): at the first differing
// segment, compare directory/file names by code point (e.g. `agent-cache` <
// `agent-service`), and when one path is a prefix of the other (`agent-service`
// vs `agent-service-2`), the shallower directory is entered BEFORE sibling
// `agent-service-2` (unlike raw string sort where '-' < '/').
function compareDfsPath(a, b) {
  const segA = a.split('/');
  const segB = b.split('/');
  const len = Math.min(segA.length, segB.length);
  for (let i = 0; i < len; i += 1) {
    const cmp = compareCodePoints(segA[i], segB[i]);
    if (cmp !== 0) {
      return cmp;
    }
  }
  return segA.length - segB.length;
}

function readGlobalVariable(ciConfig, varName) {
  if (ciConfig && ciConfig.variables && ciConfig.variables[varName] !== undefined) {
    return ciConfig.variables[varName];
  }
  if (ciConfig && ciConfig.default && ciConfig.default.variables && ciConfig.default.variables[varName] !== undefined) {
    return ciConfig.default.variables[varName];
  }
  return undefined;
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

  const rawMaxDepth = readGlobalVariable(ciConfig, 'DS_MAX_DEPTH');
  if (rawMaxDepth === undefined || String(rawMaxDepth).trim() !== String(EXPECTED_DS_MAX_DEPTH)) {
    errors.push({
      job: '<root>',
      message: `DS_MAX_DEPTH must be explicitly pinned to "${EXPECTED_DS_MAX_DEPTH}" in global variables (got ${rawMaxDepth === undefined ? 'unset' : JSON.stringify(rawMaxDepth)})`
    });
  }

  const trackedSet = new Set(trackedPaths);
  const dfsSortedTracked = [...trackedPaths].sort(compareDfsPath);
  const perLockBases = Object.entries(ciConfig).filter(
    ([name, job]) =>
      isTemplateKey(name) &&
      job &&
      typeof job === 'object' &&
      normalizeExtends(job).includes('gemnasium-python-dependency_scanning')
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

    if (/\[\[/.test(beforeText)) {
      errors.push({
        job: baseName,
        message: 'before_script must not use bash-only [[ conditionals (analyzer image uses POSIX/ash shell)'
      });
    }

    if (!beforeText.includes('case ') || !beforeText.includes('*/*')) {
      errors.push({
        job: baseName,
        message: 'before_script must guard PIP_REQUIREMENTS_FILE against directory separators using POSIX case */*'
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

    const sbomGuardRe =
      /^\s*if\s+!\s+grep\s+-[a-zA-Z]*F[a-zA-Z]*\s+(?:"\\"?\$GEMNASIUM_LOCK_DIR\/\$PIP_REQUIREMENTS_FILE\\"?"|'\\"\$GEMNASIUM_LOCK_DIR\/\$PIP_REQUIREMENTS_FILE\\"')\s+"\$GEMNASIUM_LOCK_DIR"\/gl-sbom-\*\.cdx\.json(?:\s+2>\s*\/dev\/null)?\s*;\s*then$/;
    const sbomGuardOk = scriptText.split('\n').some((line) => sbomGuardRe.test(line));
    if (!sbomGuardOk) {
      errors.push({
        job: baseName,
        message:
          'script must verify an SBOM under "$GEMNASIUM_LOCK_DIR"/gl-sbom-*.cdx.json cites escaped "$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE"'
      });
    }

    if (!scriptText.includes('$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE')) {
      errors.push({
        job: baseName,
        message: 'script must verify findings cite $GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE'
      });
    }
  }

  // Any hidden sub-base extending a per-lock base (e.g. .gemnasium-agent-lock-base)
  // must not override or drop the inherited guards.
  const subBases = Object.entries(ciConfig).filter(
    ([name, job]) =>
      isTemplateKey(name) &&
      !baseNames.has(name) &&
      job &&
      typeof job === 'object' &&
      normalizeExtends(job).some((parent) => baseNames.has(parent))
  );

  for (const [subName, subJob] of subBases) {
    if (subJob.allow_failure !== undefined && subJob.allow_failure !== false) {
      errors.push({
        job: subName,
        message: 'must not weaken allow_failure inherited from per-lock base'
      });
    }
    if (subJob.before_script !== undefined) {
      errors.push({
        job: subName,
        message: 'must not override before_script (would replace base guards)'
      });
    }
    if (subJob.script !== undefined) {
      errors.push({
        job: subName,
        message: 'must not override script (would replace base report guards)'
      });
    }
    if (subJob.after_script !== undefined) {
      errors.push({
        job: subName,
        message: 'must not define after_script (scan-copy cleanup is retired)'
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
    const isPerLockChild = extendsTransitively(job, ciConfig, baseNames);
    if (!isPerLockChild) {
      errors.push({
        job: jobName,
        message: 'must extend a blocking per-lock gemnasium-python base template so guards apply'
      });
      continue;
    }

    checkedJobs.push(jobName);

    if (job.allow_failure !== undefined && job.allow_failure !== false) {
      errors.push({
        job: jobName,
        message: 'must not weaken allow_failure inherited from per-lock base'
      });
    }

    if (job.before_script !== undefined) {
      errors.push({
        job: jobName,
        message: 'must not define before_script (would replace the base template guards)'
      });
    }

    if (job.script !== undefined) {
      errors.push({
        job: jobName,
        message: 'must not define script (would replace the base template report guards)'
      });
    }

    if (job.after_script !== undefined) {
      errors.push({
        job: jobName,
        message: 'must not define after_script (scan-copy cleanup is retired)'
      });
    }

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

    // Whole-tree basename check (depth-independent): even if DS_MAX_DEPTH is
    // raised (e.g. -1), non-agent locks stay strictly tree-unique and
    // agent-service locks are visited first in gemnasium-python's DFS walk.
    const allMatches = dfsSortedTracked.filter((p) => path.posix.basename(p) === reqRaw);
    if (lockDir === AGENT_LOCK_DIR) {
      if (allMatches[0] !== fullPath) {
        errors.push({
          job: jobName,
          message: `first-match resolution for "${reqRaw}" across repo picks "${allMatches[0]}", not "${fullPath}"`
        });
      }
    } else if (allMatches.length > 1) {
      errors.push({
        job: jobName,
        message: `PIP_REQUIREMENTS_FILE "${reqRaw}" is not unique across tracked files: matches ${allMatches.join(', ')}`
      });
    }
  }

  return { errors, checkedJobs };
}

module.exports = {
  EXPECTED_DS_MAX_DEPTH,
  compareDfsPath,
  validateGemnasiumPerLock
};
