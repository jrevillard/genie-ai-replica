// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The agentic answer-translation leg is wired, its
// REQUIRED knobs are present, and the OPEA translation image stays out of
// the agentic path. These gates are STATIC repository checks - they
// inspect the sources, they never start the stack.

'use strict';

const fs = require('fs');
const path = require('path');
const {
  parseComposeServiceContracts,
  parseComposeImages,
  parseComposeServiceBlock
} = require('../validators/parse-compose');
const { parseEnvTemplate } = require('../validators/parse-env');

const ROOT = path.join(__dirname, '..', '..', '..');
const COMPOSE_PATH = path.join(ROOT, 'docker-compose.yaml');
const ENV_PATH = path.join(ROOT, 'env');

// The two REQUIRED knobs: the BFF reads them fail-closed, so a
// deployment without them skips answer translation — the wiring must at
// least reach the container and be documented.
const KNOBS = ['AGENT_TRANSLATION_MAX_TOKENS', 'AGENT_TRANSLATION_MAX_CALLS'];

describe('the agentic translation leg is wired and GPU-only (story 2.10)', () => {
  let composeText;
  let backendBlock;
  let contracts;
  let env;

  beforeAll(() => {
    composeText = fs.readFileSync(COMPOSE_PATH, 'utf-8');
    backendBlock = parseComposeServiceBlock(composeText, 'backend');
    contracts = parseComposeServiceContracts(COMPOSE_PATH);
    env = parseEnvTemplate(ENV_PATH);
  });

  test('both REQUIRED knobs reach the backend container with the deployment budget', () => {
    expect(backendBlock).not.toBeNull();
    const backend = contracts.find((entry) => entry.service === 'backend');
    for (const knob of KNOBS) {
      // The knob pattern: pass-through with the DEPLOYMENT's budget as its
      // default (#3127 Phase 1). The reader is still fail-closed — the CODE
      // invents no number — but the deployment carries the size, so a
      // deployment that does not size its own translation leg still
      // answers. An EMPTY value is unset there (the reader skips).
      expect(backendBlock).toMatch(new RegExp(`- ${knob}=\\$\\{${knob}:-[0-9]+\\}`));
      expect(backend.envVars).toContain(knob);
    }
  });

  test('the env template documents both knobs with the deployment budget', () => {
    for (const knob of KNOBS) {
      const documented = env.documented.find((entry) => entry.name === knob);
      expect(documented).toBeDefined();
      expect(documented.value).not.toBe('');
    }
  });

  test('the OPEA translation image stays profile-gated on the legacy-query profile', () => {
    const translation = contracts.find((entry) => entry.service === 'translation');
    expect(translation).toBeDefined();
    expect(translation.profiles).toEqual(['legacy-query']);
  });

  test('the OPEA translation service is the opea/translation image', () => {
    const images = parseComposeImages(COMPOSE_PATH);
    const translation = images.find((entry) => entry.service === 'translation');
    expect(translation).toBeDefined();
    expect(translation.image).toMatch(/^opea\/translation:/);
  });

  test('the backend block never references the OPEA translation service', () => {
    // The agentic selection is GPU-only: the BFF names the vLLM
    // translation worker, never the OPEA image or its service endpoint.
    expect(backendBlock).not.toMatch(/opea\/translation/);
    // The OPEA service's own endpoint wiring (chatqna's env carries it; the
    // BFF must not).
    expect(backendBlock).not.toMatch(/TRANSLATION_SERVICE_HOST_IP/);
    expect(backendBlock).not.toMatch(/\btranslation:8888\b/);
    // The only translation endpoint the block names is the vLLM worker.
    const endpointLine = backendBlock.split('\n').find((line) => line.includes('VLLM_TRANSLATION_ENDPOINT'));
    expect(endpointLine).toBeDefined();
    expect(endpointLine).toMatch(/vllm-translation-guardrail/);
  });
});
