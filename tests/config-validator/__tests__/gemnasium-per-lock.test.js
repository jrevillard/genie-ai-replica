// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #3247 — pins the gemnasium-python per-lock job invariants on the real
// `.gitlab-ci.yml` and tracked repository tree, plus fixture mutation tests
// proving the validator catches each regression class.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const YAML = require('yaml');
const { extractCiShellBlocks } = require('../validators/extract-ci-shell');
const { trackedFiles } = require('../validators/tracked-files');
const { validateGemnasiumPerLock } = require('../validators/validate-gemnasium-per-lock');

const ROOT = path.resolve(__dirname, '../../..');
const CI_FILE = path.join(ROOT, '.gitlab-ci.yml');

const YAML_PARSE_OPTIONS = { maxAliasCount: 10000, merge: true };

function parseGitlabCi(text) {
  return YAML.parse(text, YAML_PARSE_OPTIONS);
}

function validFixture(overrides = {}) {
  const base = {
    '.gemnasium-per-lock-base': {
      extends: 'gemnasium-python-dependency_scanning',
      allow_failure: false,
      before_script: [
        ': "${GEMNASIUM_LOCK_DIR:?GEMNASIUM_LOCK_DIR must be set by each job}"',
        ': "${PIP_REQUIREMENTS_FILE:?PIP_REQUIREMENTS_FILE must be set by each job}"',
        'if [[ "$PIP_REQUIREMENTS_FILE" == */* ]]; then exit 1; fi'
      ],
      script: [
        '/analyzer run',
        [
          'if [ ! -f gl-dependency-scanning-report.json ]; then exit 1; fi',
          'if grep -q \'"identifiers"\' gl-dependency-scanning-report.json',
          '   && ! grep -qF "$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE" gl-dependency-scanning-report.json; then',
          '  exit 1',
          'fi'
        ].join('\n')
      ]
    },
    'gemnasium-python-dataprep-slim': {
      extends: '.gemnasium-per-lock-base',
      variables: {
        GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
        PIP_REQUIREMENTS_FILE: 'requirements-slim.txt'
      }
    },
    ...overrides
  };
  return base;
}

describe('gemnasium per-lock validator: fixtures', () => {
  const defaultFiles = [
    'genie-ai-overlay/dataprep/requirements-slim.txt',
    'components/agent-service/requirements.txt',
    'tests/rag-benchmarks/eval/requirements.txt'
  ];

  test('accepts a clean in-place per-lock config and ignores deeper files past DS_MAX_DEPTH', () => {
    const result = validateGemnasiumPerLock(validFixture(), defaultFiles);
    expect(result.errors).toEqual([]);
    expect(result.checkedJobs).toEqual(['gemnasium-python-dataprep-slim']);
  });

  test('rejects a directory component in PIP_REQUIREMENTS_FILE', () => {
    const ci = validFixture({
      'gemnasium-python-agent-service': {
        extends: 'gemnasium-python-dependency_scanning',
        variables: {
          PIP_REQUIREMENTS_FILE: 'components/agent-service/requirements.txt'
        }
      }
    });
    const { errors } = validateGemnasiumPerLock(ci, defaultFiles);
    expect(errors.some((e) => e.job === 'gemnasium-python-agent-service' && /bare filename/.test(e.message))).toBe(
      true
    );
  });

  test('rejects a surviving scan-copy shim in before_script', () => {
    const ci = validFixture();
    ci['.gemnasium-per-lock-base'].before_script.push(
      'if [ "$GEMNASIUM_LOCK_FILE" != "$PIP_REQUIREMENTS_FILE" ]; then cp "$GEMNASIUM_LOCK_DIR/$GEMNASIUM_LOCK_FILE" "$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE"; fi'
    );
    const { errors } = validateGemnasiumPerLock(ci, defaultFiles);
    expect(errors.some((e) => e.job === '.gemnasium-per-lock-base' && /scan-copy shim/.test(e.message))).toBe(true);
  });

  test('rejects an after_script cleanup block on the per-lock base', () => {
    const ci = validFixture();
    ci['.gemnasium-per-lock-base'].after_script = ['rm -f "$GEMNASIUM_LOCK_DIR"/requirements-slim-scan-*.txt'];
    const { errors } = validateGemnasiumPerLock(ci, defaultFiles);
    expect(errors.some((e) => e.job === '.gemnasium-per-lock-base' && /after_script/.test(e.message))).toBe(true);
  });

  test('rejects a duplicate filename within DS_MAX_DEPTH', () => {
    const files = ['genie-ai-overlay/dataprep/requirements-slim.txt', 'genie-ai-overlay/other/requirements-slim.txt'];
    const { errors } = validateGemnasiumPerLock(validFixture(), files);
    expect(errors.some((e) => /not unique within DS_MAX_DEPTH/.test(e.message))).toBe(true);
  });

  test('rejects a per-lock job pointing at a nonexistent lock file', () => {
    const ci = validFixture({
      'gemnasium-python-dataprep-slim': {
        extends: '.gemnasium-per-lock-base',
        variables: {
          GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
          PIP_REQUIREMENTS_FILE: 'requirements-missing.txt'
        }
      }
    });
    const { errors } = validateGemnasiumPerLock(ci, defaultFiles);
    expect(errors.some((e) => /does not exist in tracked files/.test(e.message))).toBe(true);
  });

  test('rejects two jobs sharing the same PIP_REQUIREMENTS_FILE', () => {
    const ci = validFixture({
      'gemnasium-python-dataprep-slim-2': {
        extends: '.gemnasium-per-lock-base',
        variables: {
          GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
          PIP_REQUIREMENTS_FILE: 'requirements-slim.txt'
        }
      }
    });
    const { errors } = validateGemnasiumPerLock(ci, defaultFiles);
    expect(errors.some((e) => /collides with job/.test(e.message))).toBe(true);
  });

  test('rejects a per-lock base missing allow_failure: false or report path guard', () => {
    const ci = validFixture();
    delete ci['.gemnasium-per-lock-base'].allow_failure;
    ci['.gemnasium-per-lock-base'].script = ['/analyzer run'];
    const { errors } = validateGemnasiumPerLock(ci, defaultFiles);
    expect(errors.some((e) => /allow_failure/.test(e.message))).toBe(true);
    expect(errors.some((e) => /verify findings cite/.test(e.message))).toBe(true);
  });
});

describe('gemnasium per-lock contract: the real .gitlab-ci.yml', () => {
  const ci = parseGitlabCi(fs.readFileSync(CI_FILE, 'utf-8'));
  const files = trackedFiles();

  test('every per-lock gemnasium-python job scans its committed file in place with no shim', () => {
    const result = validateGemnasiumPerLock(ci, files);
    expect(result.errors).toEqual([]);
    expect(result.checkedJobs).toContain('gemnasium-python-dataprep-slim');
  });

  test('agent-service gemnasium jobs use bare unique filenames without directory components', () => {
    const agentJobs = [
      'gemnasium-python-agent-service',
      'gemnasium-python-agent-service-pydantic',
      'gemnasium-python-agent-service-deep-agents',
      'gemnasium-python-agent-service-test'
    ];
    for (const jobName of agentJobs) {
      expect(ci[jobName]).toBeDefined();
      const reqFile = ci[jobName].variables && ci[jobName].variables.PIP_REQUIREMENTS_FILE;
      expect(typeof reqFile).toBe('string');
      expect(reqFile).not.toContain('/');
    }
  });
});

describe('gemnasium per-lock runtime shell guards (extracted from .gitlab-ci.yml)', () => {
  const ciSource = fs.readFileSync(CI_FILE, 'utf-8');
  const { blocks } = extractCiShellBlocks(ciSource);
  const guardBlocks = blocks.filter((b) => b.key === 'before_script' && b.text.includes('== */*'));
  const reportBlocks = blocks.filter(
    (b) => b.key === 'script' && b.text.includes('gl-dependency-scanning-report.json')
  );

  function runBash(script, cwd, env) {
    return spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
      cwd,
      env: { PATH: process.env.PATH, ...env },
      encoding: 'utf8'
    });
  }

  test('extracts both the bare-filename guard and the report-path guard', () => {
    expect(guardBlocks).toHaveLength(1);
    expect(reportBlocks).toHaveLength(1);
  });

  test('before_script rejects a PIP_REQUIREMENTS_FILE containing a directory separator', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemnasium-guard-'));
    try {
      const res = runBash(guardBlocks[0].text, tmpDir, {
        GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
        PIP_REQUIREMENTS_FILE: 'genie-ai-overlay/dataprep/requirements-slim.txt'
      });
      expect(res.status).not.toBe(0);
      expect(res.stdout + res.stderr).toMatch(/bare filename/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('before_script rejects unset GEMNASIUM_LOCK_DIR or PIP_REQUIREMENTS_FILE', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemnasium-guard-'));
    try {
      const fullBeforeScript = blocks
        .filter((b) => b.owner === guardBlocks[0].owner && b.key === 'before_script')
        .map((b) => b.text)
        .join('\n');
      const missingDir = runBash(fullBeforeScript, tmpDir, {
        PIP_REQUIREMENTS_FILE: 'requirements-slim.txt'
      });
      expect(missingDir.status).not.toBe(0);
      expect(missingDir.stdout + missingDir.stderr).toMatch(/GEMNASIUM_LOCK_DIR/);

      const missingFile = runBash(fullBeforeScript, tmpDir, {
        GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep'
      });
      expect(missingFile.status).not.toBe(0);
      expect(missingFile.stdout + missingFile.stderr).toMatch(/PIP_REQUIREMENTS_FILE/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('script guard fails when the report is missing', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemnasium-report-'));
    try {
      const res = runBash(reportBlocks[0].text, tmpDir, {
        GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
        PIP_REQUIREMENTS_FILE: 'requirements-slim.txt'
      });
      expect(res.status).not.toBe(0);
      expect(res.stdout + res.stderr).toMatch(/produced no dependency-scanning report/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('script guard fails when findings cite another lock path', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemnasium-report-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'gl-dependency-scanning-report.json'),
        JSON.stringify({ vulnerabilities: [{ identifiers: ['CVE-1'], location: { file: 'other/lock.txt' } }] })
      );
      const res = runBash(reportBlocks[0].text, tmpDir, {
        GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
        PIP_REQUIREMENTS_FILE: 'requirements-slim.txt'
      });
      expect(res.status).not.toBe(0);
      expect(res.stdout + res.stderr).toMatch(/measured the wrong lock/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('script guard passes when findings cite the expected lock path or report is clean', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemnasium-report-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'gl-dependency-scanning-report.json'),
        JSON.stringify({
          vulnerabilities: [
            { identifiers: ['CVE-1'], location: { file: 'genie-ai-overlay/dataprep/requirements-slim.txt' } }
          ]
        })
      );
      const withFindings = runBash(reportBlocks[0].text, tmpDir, {
        GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
        PIP_REQUIREMENTS_FILE: 'requirements-slim.txt'
      });
      expect(withFindings.status).toBe(0);

      fs.writeFileSync(
        path.join(tmpDir, 'gl-dependency-scanning-report.json'),
        JSON.stringify({ vulnerabilities: [] })
      );
      const clean = runBash(reportBlocks[0].text, tmpDir, {
        GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
        PIP_REQUIREMENTS_FILE: 'requirements-slim.txt'
      });
      expect(clean.status).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
