const fs = require('fs');
const os = require('os');
const path = require('path');

const { findShadowedVariant } = require('../validators/check-image-tag-composition');

const ROOT = path.resolve(__dirname, '../../..');
const COMPOSE = path.join(ROOT, 'docker-compose.yaml');
const ENV_TEMPLATE = path.join(ROOT, 'env');

// The variant suffix must be composed where it cannot be shadowed.
//
// Docker Compose resolves an `.env` reference against the values DEFINED
// ABOVE it in the same file: a suffix composed INTO the `.env`'s own
// per-service lines only works if the suffix is declared above them. An
// operator who appends the line at the end of their `.env` — the natural
// thing to do — got the FAT image, with no warning: the 4.9 GB image whose
// disk pressure evicted a pod (issue #2000). The composition therefore
// lives in docker-compose.yaml, and the env template declares no
// per-service tag for it (such a line would shadow it).

describe('image tag composition gate: the repository', () => {
  test('the variant suffix is composed where an .env cannot shadow it', () => {
    const findings = findShadowedVariant(COMPOSE, ENV_TEMPLATE);
    const report = findings.map((finding) => `  ${finding.where}: ${finding.problem}`).join('\n');
    expect(findings).toEqual([]);
    expect(report).toBe('');
  });
});

describe('image tag composition gate: the checks', () => {
  const { fallbackSpan, imageExpression, MODEL_SERVING } = require('../validators/check-image-tag-composition');

  test('the fallback span ends at the matching brace', () => {
    const text = '${A:-${B:-x}${C:-y}}';
    const span = fallbackSpan(text, 0);
    expect(span.fallback).toBe('${B:-x}${C:-y}');
    expect(text[span.end]).toBe('}');
  });

  test('the image expression of a service is found by its repository', () => {
    const images = [{ service: 'reranker', image: 'registry/genie-ai-reranker:tag' }];
    expect(imageExpression(images, 'genie-ai-reranker')).toContain('genie-ai-reranker');
    expect(imageExpression(images, 'genie-ai-other')).toBeNull();
  });

  test('the model-serving image the gate watches is genie-ai-dataprep-arango', () => {
    // #3142 retired the compose reranker and retriever-arango services; only
    // the dataprep image remains an OPEA model-serving image in compose.
    expect(MODEL_SERVING).toEqual({
      envName: 'GENIE_AI_DATAPREP_ARANGO',
      repository: 'genie-ai-dataprep-arango'
    });
  });
});

describe('image tag composition gate: the findings', () => {
  // A gate that only ever saw the repository's healthy state would also
  // pass over a composition undone. Each case builds a compose file and an
  // env template with one difference and states the finding it must raise.
  const PIN = 'GENIE_AI_DATAPREP_ARANGO_IMAGE_TAG';
  const SUFFIX = 'GENIE_AI_OPEA_IMAGE_TAG_SUFFIX';
  const REPOSITORY = 'registry.example/genie-ai-dataprep-arango';
  const COMPOSE_WHERE = 'docker-compose.yaml (genie-ai-dataprep-arango)';
  const COMPOSED_TAG = `\${${PIN}:-\${GENIE_AI_IMAGE_TAG:-main}\${${SUFFIX}:-}}`;

  /** A pattern matching the start of a finding, built from its literal text. */
  function startsWith(text) {
    return new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
  }

  function compose(tag, service = 'dataprep-arango-service', repository = REPOSITORY) {
    return [
      'services:',
      `  ${service}:`,
      `    image: \${GENIE_AI_DATAPREP_ARANGO_IMAGE:-${repository}}:${tag}`,
      ''
    ].join('\n');
  }

  const CASES = [
    {
      name: 'a tag composed from the version and the suffix raises no finding',
      compose: compose(COMPOSED_TAG),
      env: '',
      findings: []
    },
    {
      name: 'a tag that takes no suffix is reported',
      compose: compose(`\${${PIN}:-\${GENIE_AI_IMAGE_TAG:-main}}`),
      env: '',
      findings: [startsWith(`${COMPOSE_WHERE}: the ${SUFFIX} is not composed inside the ${PIN} fallback`)]
    },
    {
      name: 'a tag that cannot be pinned per image is reported',
      compose: compose('${GENIE_AI_IMAGE_TAG:-main}'),
      env: '',
      findings: [startsWith(`${COMPOSE_WHERE}: the tag is not read from ${PIN}`)]
    },
    {
      name: 'an unclosed pin fallback is reported',
      compose: compose(`\${${PIN}:-\${GENIE_AI_IMAGE_TAG:-main}`),
      env: '',
      findings: [startsWith(`${COMPOSE_WHERE}: the ${PIN} fallback is malformed`)]
    },
    {
      name: 'an image the compose file no longer renders is reported',
      compose: compose('${GENIE_AI_IMAGE_TAG:-main}', 'other-service', 'registry.example/genie-ai-other'),
      env: '',
      findings: [startsWith(`${COMPOSE_WHERE}: the image is not rendered`)]
    },
    {
      name: 'a per-service tag line in the env template is reported',
      compose: compose(COMPOSED_TAG),
      env: `${PIN}=v2.1.0\n`,
      findings: [startsWith(`env (${PIN}): the template declares a per-service image tag for the model-serving image`)]
    },
    {
      // The commented line is how the template documents the pin: it
      // names the line an operator adds and declares nothing.
      name: 'a commented-out per-service tag line in the env template raises no finding',
      compose: compose(COMPOSED_TAG),
      env: `# ${PIN}=v2.1.0\n`,
      findings: []
    }
  ];

  test.each(CASES)('$name', ({ compose: composeText, env, findings: expected }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-tag-composition-'));
    try {
      const composeFile = path.join(root, 'docker-compose.yaml');
      const envTemplate = path.join(root, 'env');
      fs.writeFileSync(composeFile, composeText);
      fs.writeFileSync(envTemplate, env);
      const findings = findShadowedVariant(composeFile, envTemplate).map(
        (finding) => `${finding.where}: ${finding.problem}`
      );
      expect(findings).toHaveLength(expected.length);
      expected.forEach((pattern, index) => expect(findings[index]).toMatch(pattern));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
