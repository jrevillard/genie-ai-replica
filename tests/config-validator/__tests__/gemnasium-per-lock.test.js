// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #3247 — pins the gemnasium-python per-lock job invariants on the real
// `.gitlab-ci.yml` and tracked repository tree, plus fixture mutation tests
// and POSIX-sh runtime guard execution tests.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const YAML = require('yaml');
const { extractCiShellBlocks } = require('../validators/extract-ci-shell');
const { gitlabGlobMatches } = require('../validators/gitlab-glob');
const { parseGitlabCiJobChanges } = require('../validators/parse-compose');
const { trackedFiles } = require('../validators/tracked-files');
const { compareDfsPath, validateGemnasiumPerLock } = require('../validators/validate-gemnasium-per-lock');

const ROOT = path.resolve(__dirname, '../../..');
const CI_FILE = path.join(ROOT, '.gitlab-ci.yml');

const YAML_PARSE_OPTIONS = { maxAliasCount: 10000, merge: true };

function parseGitlabCi(text) {
  return YAML.parse(text, YAML_PARSE_OPTIONS);
}

function validFixture(overrides = {}) {
  return {
    variables: {
      DS_MAX_DEPTH: '2'
    },
    '.gemnasium-per-lock-base': {
      extends: 'gemnasium-python-dependency_scanning',
      allow_failure: false,
      before_script: [
        ': "${GEMNASIUM_LOCK_DIR:?GEMNASIUM_LOCK_DIR must be set by each job}"',
        ': "${PIP_REQUIREMENTS_FILE:?PIP_REQUIREMENTS_FILE must be set by each job}"',
        'case "$PIP_REQUIREMENTS_FILE" in */*) exit 1 ;; esac'
      ],
      script: [
        '/analyzer run',
        [
          'if [ ! -f gl-dependency-scanning-report.json ]; then exit 1; fi',
          'if ! grep -qF "\\"$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE\\"" "$GEMNASIUM_LOCK_DIR"/gl-sbom-*.cdx.json 2>/dev/null; then',
          '  exit 1',
          'fi',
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
}

describe('gemnasium per-lock validator: fixtures', () => {
  const defaultFiles = [
    'genie-ai-overlay/dataprep/requirements-slim.txt',
    'components/agent-service/requirements.txt',
    'tests/rag-benchmarks/eval/requirements.txt'
  ];

  test('accepts a clean in-place per-lock config and ignores deeper non-colliding requirements.txt', () => {
    const result = validateGemnasiumPerLock(validFixture(), defaultFiles);
    expect(result.errors).toEqual([]);
    expect(result.checkedJobs).toEqual(['gemnasium-python-dataprep-slim']);
  });

  test('rejects missing or altered DS_MAX_DEPTH pin', () => {
    const ci = validFixture({ variables: {} });
    const { errors } = validateGemnasiumPerLock(ci, defaultFiles);
    expect(errors.some((e) => /DS_MAX_DEPTH/.test(e.message))).toBe(true);
  });

  test('rejects an unguarded custom gemnasium-python job not extending a per-lock base', () => {
    const ci = validFixture({
      'gemnasium-python-rogue': {
        extends: 'gemnasium-python-dependency_scanning',
        variables: {
          PIP_REQUIREMENTS_FILE: 'requirements.txt'
        }
      }
    });
    const { errors } = validateGemnasiumPerLock(ci, defaultFiles);
    expect(
      errors.some((e) => e.job === 'gemnasium-python-rogue' && /must extend a blocking per-lock/.test(e.message))
    ).toBe(true);
  });

  test('rejects a directory component in PIP_REQUIREMENTS_FILE', () => {
    const ci = validFixture({
      'gemnasium-python-agent-service': {
        extends: '.gemnasium-per-lock-base',
        variables: {
          GEMNASIUM_LOCK_DIR: 'components/agent-service',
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

  test('rejects bash-only [[ conditional in before_script', () => {
    const ci = validFixture();
    ci['.gemnasium-per-lock-base'].before_script.push('if [[ "$PIP_REQUIREMENTS_FILE" == */* ]]; then exit 1; fi');
    const { errors } = validateGemnasiumPerLock(ci, defaultFiles);
    expect(errors.some((e) => /bash-only/.test(e.message))).toBe(true);
  });

  test('rejects missing SBOM directory guard in script', () => {
    const ci = validFixture();
    ci['.gemnasium-per-lock-base'].script = [
      '/analyzer run',
      [
        'if [ ! -f gl-dependency-scanning-report.json ]; then exit 1; fi',
        'if grep -q \'"identifiers"\' gl-dependency-scanning-report.json && ! grep -qF "$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE" gl-dependency-scanning-report.json; then exit 1; fi'
      ].join('\n')
    ];
    const { errors } = validateGemnasiumPerLock(ci, defaultFiles);
    expect(errors.some((e) => /SBOM/.test(e.message))).toBe(true);
  });

  test('rejects a neutered or wrong-target SBOM directory guard even when the report guard is intact', () => {
    const neutered = validFixture();
    neutered['.gemnasium-per-lock-base'].script[1] = [
      'if [ ! -f gl-dependency-scanning-report.json ]; then exit 1; fi',
      'if ! true && grep -qF "\\"$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE\\"" "$GEMNASIUM_LOCK_DIR"/gl-sbom-*.cdx.json 2>/dev/null; then exit 1; fi',
      'if grep -q \'"identifiers"\' gl-dependency-scanning-report.json',
      '   && ! grep -qF "$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE" gl-dependency-scanning-report.json; then',
      '  exit 1',
      'fi'
    ].join('\n');
    expect(validateGemnasiumPerLock(neutered, defaultFiles).errors.some((e) => /SBOM/.test(e.message))).toBe(true);

    const wrongTarget = validFixture();
    wrongTarget['.gemnasium-per-lock-base'].script[1] = [
      'if [ ! -f gl-dependency-scanning-report.json ]; then exit 1; fi',
      'if ! grep -qF "\\"$GEMNASIUM_LOCK_DIR/wrong.txt\\"" "$GEMNASIUM_LOCK_DIR"/gl-sbom-*.cdx.json 2>/dev/null; then exit 1; fi',
      'if grep -q \'"identifiers"\' gl-dependency-scanning-report.json',
      '   && ! grep -qF "$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE" gl-dependency-scanning-report.json; then',
      '  exit 1',
      'fi'
    ].join('\n');
    expect(validateGemnasiumPerLock(wrongTarget, defaultFiles).errors.some((e) => /SBOM/.test(e.message))).toBe(true);

    const suppressed = validFixture();
    suppressed['.gemnasium-per-lock-base'].script[1] = [
      'if [ ! -f gl-dependency-scanning-report.json ]; then exit 1; fi',
      'if ! grep -qF "\\"$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE\\"" "$GEMNASIUM_LOCK_DIR"/gl-sbom-*.cdx.json 2>/dev/null || true; then exit 1; fi',
      'if grep -q \'"identifiers"\' gl-dependency-scanning-report.json',
      '   && ! grep -qF "$GEMNASIUM_LOCK_DIR/$PIP_REQUIREMENTS_FILE" gl-dependency-scanning-report.json; then',
      '  exit 1',
      'fi'
    ].join('\n');
    expect(validateGemnasiumPerLock(suppressed, defaultFiles).errors.some((e) => /SBOM/.test(e.message))).toBe(true);
  });

  test('rejects an after_script cleanup block on the per-lock base', () => {
    const ci = validFixture();
    ci['.gemnasium-per-lock-base'].after_script = ['rm -f "$GEMNASIUM_LOCK_DIR"/requirements-slim-scan-*.txt'];
    const { errors } = validateGemnasiumPerLock(ci, defaultFiles);
    expect(errors.some((e) => e.job === '.gemnasium-per-lock-base' && /after_script/.test(e.message))).toBe(true);
  });

  test('rejects a sub-base overriding script or allow_failure', () => {
    const ci = validFixture({
      '.gemnasium-agent-lock-base': {
        extends: '.gemnasium-per-lock-base',
        allow_failure: true,
        script: ['/analyzer run']
      }
    });
    const { errors } = validateGemnasiumPerLock(ci, defaultFiles);
    expect(errors.some((e) => e.job === '.gemnasium-agent-lock-base' && /allow_failure/.test(e.message))).toBe(true);
    expect(errors.some((e) => e.job === '.gemnasium-agent-lock-base' && /override script/.test(e.message))).toBe(true);
  });

  test('rejects a per-lock child overriding script or before_script', () => {
    const ci = validFixture({
      'gemnasium-python-dataprep-slim': {
        extends: '.gemnasium-per-lock-base',
        before_script: ['echo hi'],
        script: ['/analyzer run'],
        variables: {
          GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
          PIP_REQUIREMENTS_FILE: 'requirements-slim.txt'
        }
      }
    });
    const { errors } = validateGemnasiumPerLock(ci, defaultFiles);
    expect(errors.some((e) => e.job === 'gemnasium-python-dataprep-slim' && /before_script/.test(e.message))).toBe(
      true
    );
    expect(errors.some((e) => e.job === 'gemnasium-python-dataprep-slim' && /script/.test(e.message))).toBe(true);
  });

  test('rejects a duplicate filename anywhere in the tree (including depth > DS_MAX_DEPTH)', () => {
    const files = ['genie-ai-overlay/dataprep/requirements-slim.txt', 'a/b/c/requirements-slim.txt'];
    const { errors } = validateGemnasiumPerLock(validFixture(), files);
    expect(errors.some((e) => /not unique across tracked files/.test(e.message))).toBe(true);
  });

  test('models gemnasium-python DFS walk order (agent-service before agent-service-2, agent-cache before agent-service)', () => {
    const ordered = [
      'components/agent-service/requirements.txt',
      'components/agent-service-2/requirements.txt',
      'components/agent-cache/requirements.txt',
      'components/agent-service/sub/requirements.txt'
    ].sort(compareDfsPath);
    expect(ordered).toEqual([
      'components/agent-cache/requirements.txt',
      'components/agent-service/requirements.txt',
      'components/agent-service/sub/requirements.txt',
      'components/agent-service-2/requirements.txt'
    ]);

    const ci = validFixture({
      '.gemnasium-agent-lock-base': { extends: '.gemnasium-per-lock-base' },
      'gemnasium-python-agent-service': {
        extends: '.gemnasium-agent-lock-base',
        variables: {
          GEMNASIUM_LOCK_DIR: 'components/agent-service',
          PIP_REQUIREMENTS_FILE: 'requirements.txt'
        }
      }
    });
    const filesWithLaterSibling = [...defaultFiles, 'components/agent-service-2/requirements.txt'];
    expect(validateGemnasiumPerLock(ci, filesWithLaterSibling).errors).toEqual([]);
  });

  test('rejects an agent-service lock shadowed by an earlier-sorting path', () => {
    const ci = validFixture({
      '.gemnasium-agent-lock-base': { extends: '.gemnasium-per-lock-base' },
      'gemnasium-python-agent-service': {
        extends: '.gemnasium-agent-lock-base',
        variables: {
          GEMNASIUM_LOCK_DIR: 'components/agent-service',
          PIP_REQUIREMENTS_FILE: 'requirements.txt'
        }
      }
    });
    const files = [...defaultFiles, 'components/agent-cache/requirements.txt'];
    const { errors } = validateGemnasiumPerLock(ci, files);
    expect(
      errors.some((e) => e.job === 'gemnasium-python-agent-service' && /first-match resolution/.test(e.message))
    ).toBe(true);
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
  const ciSource = fs.readFileSync(CI_FILE, 'utf-8');
  const ci = parseGitlabCi(ciSource);
  const files = trackedFiles();

  test('every per-lock gemnasium-python job scans its committed file in place with no shim', () => {
    const result = validateGemnasiumPerLock(ci, files);
    expect(result.errors).toEqual([]);
    expect(result.checkedJobs).toContain('gemnasium-python-dataprep-slim');
    expect(result.checkedJobs).toContain('gemnasium-python-agent-service');
    expect(result.checkedJobs).toContain('gemnasium-python-agent-service-pydantic');
    expect(result.checkedJobs).toContain('gemnasium-python-agent-service-deep-agents');
    expect(result.checkedJobs).toContain('gemnasium-python-agent-service-test');
  });

  test('agent-service gemnasium jobs use bare filenames without directory components', () => {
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

  test('config:validate rules:changes triggers on any Python requirements*.txt change', () => {
    const validateChanges = parseGitlabCiJobChanges(CI_FILE, ['config:validate']).get('config:validate');
    expect(validateChanges).toBeDefined();
    for (const changedPath of [
      'components/new-service/requirements.txt',
      'components/pii-service/requirements.txt',
      'genie-ai-overlay/dataprep/requirements-slim.txt',
      'tests/rag-benchmarks/eval/requirements.txt'
    ]) {
      const matched = validateChanges.some((glob) => gitlabGlobMatches(glob, changedPath));
      expect(matched).toBe(true);
    }
  });
});

describe('gemnasium per-lock runtime shell guards (extracted from .gitlab-ci.yml, POSIX sh)', () => {
  const ciSource = fs.readFileSync(CI_FILE, 'utf-8');
  const { blocks } = extractCiShellBlocks(ciSource);
  const guardBlocks = blocks.filter(
    (b) => b.key === 'before_script' && b.text.includes('case "$PIP_REQUIREMENTS_FILE"')
  );
  const reportBlocks = blocks.filter(
    (b) => b.key === 'script' && b.text.includes('gl-dependency-scanning-report.json')
  );

  function runPosixSh(script, cwd, env) {
    return spawnSync('sh', ['-eu', '-c', script], {
      cwd,
      env: { PATH: process.env.PATH, ...env },
      encoding: 'utf8'
    });
  }

  function writeSbom(dir, lockDir, inputPath) {
    const targetDir = path.join(dir, lockDir);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, 'gl-sbom-pypi-pip.cdx.json'),
      JSON.stringify({
        metadata: {
          properties: [{ name: 'gitlab:dependency_scanning:input_file:path', value: inputPath }]
        },
        components: []
      })
    );
  }

  test('extracts both the bare-filename guard and the report-path guard', () => {
    expect(guardBlocks).toHaveLength(1);
    expect(reportBlocks).toHaveLength(1);
  });

  test('before_script rejects a PIP_REQUIREMENTS_FILE containing a directory separator under POSIX sh', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemnasium-guard-'));
    try {
      const res = runPosixSh(guardBlocks[0].text, tmpDir, {
        GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
        PIP_REQUIREMENTS_FILE: 'genie-ai-overlay/dataprep/requirements-slim.txt'
      });
      expect(res.status).not.toBe(0);
      expect(res.stdout + res.stderr).toMatch(/bare filename/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('before_script accepts a valid bare filename under POSIX sh', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemnasium-guard-'));
    try {
      const fullBeforeScript = blocks
        .filter((b) => b.owner === guardBlocks[0].owner && b.key === 'before_script')
        .map((b) => b.text)
        .join('\n');
      const res = runPosixSh(fullBeforeScript, tmpDir, {
        GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
        PIP_REQUIREMENTS_FILE: 'requirements-slim.txt'
      });
      expect(res.status).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('before_script rejects unset GEMNASIUM_LOCK_DIR or PIP_REQUIREMENTS_FILE under POSIX sh', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemnasium-guard-'));
    try {
      const fullBeforeScript = blocks
        .filter((b) => b.owner === guardBlocks[0].owner && b.key === 'before_script')
        .map((b) => b.text)
        .join('\n');
      const missingDir = runPosixSh(fullBeforeScript, tmpDir, {
        PIP_REQUIREMENTS_FILE: 'requirements-slim.txt'
      });
      expect(missingDir.status).not.toBe(0);
      expect(missingDir.stdout + missingDir.stderr).toMatch(/GEMNASIUM_LOCK_DIR/);

      const missingFile = runPosixSh(fullBeforeScript, tmpDir, {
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
      writeSbom(tmpDir, 'genie-ai-overlay/dataprep', 'genie-ai-overlay/dataprep/requirements-slim.txt');
      const res = runPosixSh(reportBlocks[0].text, tmpDir, {
        GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
        PIP_REQUIREMENTS_FILE: 'requirements-slim.txt'
      });
      expect(res.status).not.toBe(0);
      expect(res.stdout + res.stderr).toMatch(/produced no dependency-scanning report/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('script guard fails when report is clean but no SBOM exists under GEMNASIUM_LOCK_DIR', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemnasium-report-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'gl-dependency-scanning-report.json'),
        JSON.stringify({ vulnerabilities: [] })
      );
      const res = runPosixSh(reportBlocks[0].text, tmpDir, {
        GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
        PIP_REQUIREMENTS_FILE: 'requirements-slim.txt'
      });
      expect(res.status).not.toBe(0);
      expect(res.stdout + res.stderr).toMatch(/measured the wrong directory/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('script guard fails when findings cite another lock path', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemnasium-report-'));
    try {
      writeSbom(tmpDir, 'genie-ai-overlay/dataprep', 'genie-ai-overlay/dataprep/requirements-slim.txt');
      fs.writeFileSync(
        path.join(tmpDir, 'gl-dependency-scanning-report.json'),
        JSON.stringify({ vulnerabilities: [{ identifiers: ['CVE-1'], location: { file: 'other/lock.txt' } }] })
      );
      const res = runPosixSh(reportBlocks[0].text, tmpDir, {
        GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
        PIP_REQUIREMENTS_FILE: 'requirements-slim.txt'
      });
      expect(res.status).not.toBe(0);
      expect(res.stdout + res.stderr).toMatch(/measured the wrong lock/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('script guard passes when SBOM and findings cite expected lock path or report is clean', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemnasium-report-'));
    try {
      writeSbom(tmpDir, 'genie-ai-overlay/dataprep', 'genie-ai-overlay/dataprep/requirements-slim.txt');
      fs.writeFileSync(
        path.join(tmpDir, 'gl-dependency-scanning-report.json'),
        JSON.stringify({
          vulnerabilities: [
            { identifiers: ['CVE-1'], location: { file: 'genie-ai-overlay/dataprep/requirements-slim.txt' } }
          ]
        })
      );
      const withFindings = runPosixSh(reportBlocks[0].text, tmpDir, {
        GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
        PIP_REQUIREMENTS_FILE: 'requirements-slim.txt'
      });
      expect(withFindings.status).toBe(0);

      fs.writeFileSync(
        path.join(tmpDir, 'gl-dependency-scanning-report.json'),
        JSON.stringify({ vulnerabilities: [] })
      );
      const clean = runPosixSh(reportBlocks[0].text, tmpDir, {
        GEMNASIUM_LOCK_DIR: 'genie-ai-overlay/dataprep',
        PIP_REQUIREMENTS_FILE: 'requirements-slim.txt'
      });
      expect(clean.status).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
