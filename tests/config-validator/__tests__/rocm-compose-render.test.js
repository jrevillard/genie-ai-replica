// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Render gate for the AMD ROCm GPU tier — ONE file set, vendor as values.
//
// The vendor axis lives in the BASE compose files: env.strixhalo pins the
// images (VLLM_IMAGE, TEI_EMBEDDING_IMAGE, TEI_RERANKING_IMAGE), the device
// paths (GPU_DEVICE_KFD, GPU_DEVICE_DRI) and the device-group GIDs, and the
// two vLLM pooling services (vllm-embedding, vllm-reranker) sit behind the
// `rocm-models` profile in the same files. The overlays that used to carry
// all of this are gone — an unrendered overlay was exactly the hole this
// gate existed to close: the config-validator suite parses the base files
// only, and a typo in an overlay's merge tag, environment merge or service
// name reached the branch unrendered.
//
// The gate renders BOTH vendor shapes of the SAME files with the real
// compose binary:
//
//   ROCm shape:    base file(s) + env.strixhalo + --profile rocm-models
//   NVIDIA shape:  base file(s), no Strix Halo env, no rocm-models profile
//
// and asserts the ROCm facts (device rows, void env, pooling backends,
// image pins, the tool-calling parser pin) AND the NVIDIA inertness (the
// profile firewall, the every-host device defaults, the entrypoint no-op,
// the parser default).
//
// `docker compose config` is a CLIENT-SIDE render - it needs no daemon and
// touches no container - so the gate runs wherever a compose binary exists.

'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const YAML = require('yaml');

const { parseEnvTemplate } = require('../validators/parse-env');
const { withTree } = require('../validators/temp-tree');

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const ENV_FILE = 'env.strixhalo';
const COMPOSE_TIMEOUT_MS = 120000;

// Secrets the base compose interpolates. They carry no default, so an unset
// value renders as an empty string plus a warning - harmless for the render,
// but the placeholders keep the output free of unset-variable noise and make
// the render independent of whatever the developer's shell happens to hold.
const SECRET_PLACEHOLDERS = [
  'ARANGO_PASSWORD',
  'POSTGRES_PASSWORD',
  'KONG_DB_PASSWORD',
  'KEYCLOAK_DB_PASSWORD',
  'KEYCLOAK_ADMIN_PASSWORD',
  'KEYCLOAK_CLIENT_SECRET',
  'KEYCLOAK_PROXY_CLIENT_SECRET',
  'KC_DATAPREP_CLIENT_SECRET',
  'GENIE_ADMIN_PASSWORD',
  'GENIE_ADMIN_EMAIL',
  'KC_GRAFANA_CLIENT_SECRET',
  'KC_MOBILE_CLIENT_ID',
  'KC_MOBILE_REDIRECT_SCHEME',
  'HUGGING_FACE_HUB_TOKEN',
  'TRANSLATION_CACHE_PASSWORD',
  'NGINX_PUBLIC_DOMAIN'
];

// Knobs the assertions read. They are deleted from the child environment on
// purpose: compose gives the shell environment precedence over --env-file,
// so an ambient value would mask a missing pin in env.strixhalo. The env
// file must be the ONLY source of these on the ROCm render, and their
// ABSENCE must be the only source on the NVIDIA render.
const FILE_OWNED_KNOBS = [
  'EMBEDDING_BACKEND',
  'RERANKER_BACKEND',
  'RERANKER_VLLM_ENDPOINT',
  'EMBEDDING_VLLM_ENDPOINT',
  'NVIDIA_VISIBLE_DEVICES',
  'VLLM_IMAGE',
  'VLLM_TOOL_CALL_PARSER',
  'TEI_EMBEDDING_IMAGE',
  'TEI_RERANKING_IMAGE',
  'GPU_DEVICE_KFD',
  'GPU_DEVICE_DRI',
  'GPU_HTTPS_PORT',
  'GPU_HTTP_PORT',
  'RENDER_GID',
  'VIDEO_GID'
];

/**
 * Build the environment the compose render runs in.
 *
 * @returns {Object<string, string>} the child environment
 */
function buildRenderEnv() {
  const env = { ...process.env };
  for (const name of SECRET_PLACEHOLDERS) {
    env[name] = 'render-check-placeholder';
  }
  for (const name of FILE_OWNED_KNOBS) {
    delete env[name];
  }
  return env;
}

const RENDER_ENV = buildRenderEnv();

/**
 * Probe for a usable compose binary.
 *
 * `docker compose version` is daemon-free, so a binary without a running
 * daemon still probes green - which is what the render needs.
 *
 * @returns {{ available: boolean, version: string, raw: string }}
 */
function probeCompose() {
  const probe = spawnSync('docker', ['compose', 'version', '--short'], {
    encoding: 'utf8',
    timeout: COMPOSE_TIMEOUT_MS
  });
  if (probe.error || probe.status !== 0) {
    return { available: false, version: '', raw: (probe.stderr || '') + (probe.stdout || '') };
  }
  const version = (probe.stdout || '').trim();
  return { available: true, version, raw: version };
}

/**
 * Run `docker compose ... config` over a set of compose files.
 *
 * @param {string[]} files - compose file paths, in merge order
 * @param {string[]} profiles - profile names to enable
 * @param {{ json?: boolean, envFile?: string|null, env?: Object }} options -
 *   json=true renders to JSON, otherwise --quiet; envFile=null renders the
 *   NVIDIA shape (no Strix Halo env — and the ROCm pins pinned empty so a
 *   machine-local .env cannot change the answer)
 * @returns {{ status: number, stdout: string, stderr: string }}
 */
function runComposeConfig(files, profiles, options = {}) {
  const args = ['compose'];
  if (options.envFile !== null) {
    args.push('--env-file', options.envFile || ENV_FILE);
  }
  for (const file of files) {
    args.push('-f', file);
  }
  for (const profile of profiles) {
    args.push('--profile', profile);
  }
  args.push('config');
  if (options.json) {
    args.push('--format', 'json');
  } else {
    args.push('--quiet');
  }

  const result = spawnSync('docker', args, {
    cwd: REPO_ROOT,
    env: { ...RENDER_ENV, ...(options.env || {}) },
    encoding: 'utf8',
    timeout: COMPOSE_TIMEOUT_MS
  });

  if (result.error) {
    throw new Error(`docker compose config could not run: ${result.error.message}`);
  }
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

/**
 * The launcher script of the main vLLM service, unescaped for execution.
 *
 * compose re-escapes `$` as `$$` in its config output (round-trip
 * validity) — the runtime receives single `$`, so everything that runs or
 * inspects the script text goes through this.
 *
 * @param {{ vllm: { entrypoint: string[] } }} services - a rendered
 *   `services` map of one compose shape
 * @returns {string}
 */
function scriptOf(services) {
  return String(services.vllm.entrypoint[2]).replace(/\$\$/g, '$');
}

/**
 * Run the main vLLM service's launcher script the way the container would.
 *
 * The entrypoint is `/bin/sh -ec <script>`; the tool-calling flags are
 * derived at container start, so resolving the argv is the only way to pin
 * the parser a shape really boots with. A stub `vllm` on PATH echoes its
 * argv; the script's environment is the service's rendered environment,
 * with `extraEnv` overriding single values (e.g. to resolve the derivation
 * against a model id a shape does not carry).
 *
 * @param {{ vllm: { entrypoint: string[], environment: Object<string,string> } }} services -
 *   the rendered `services` map of one compose shape
 * @param {Object<string, string>} [extraEnv] - environment overrides on top
 *   of the rendered values
 * @returns {string[]} the argv `vllm serve` would have been launched with
 */
function runVllmEntrypoint(services, extraEnv = {}) {
  const script = scriptOf(services);
  return withTree('vllm-stub-', { vllm: '#!/bin/sh\necho "$@"\n' }, (stubDir) => {
    fs.chmodSync(path.join(stubDir, 'vllm'), 0o755);
    const env = { PATH: `${stubDir}:/usr/bin:/bin` };
    for (const [key, value] of Object.entries(services.vllm.environment || {})) {
      env[key] = String(value);
    }
    Object.assign(env, extraEnv);
    const result = spawnSync('/bin/sh', ['-ec', script], { env, encoding: 'utf8', timeout: COMPOSE_TIMEOUT_MS });
    if (result.error || result.status !== 0) {
      throw new Error(`the vLLM launcher script failed: ${(result.stderr || '') + (result.stdout || '')}`);
    }
    return (result.stdout || '').trim().split(/\s+/);
  });
}

/**
 * Read one variable out of the env file the render consumes.
 *
 * @param {Object<string, string>} envValues - name → value map
 * @param {string} name - the variable name
 * @returns {string}
 */
function envValue(envValues, name) {
  const value = envValues[name];
  if (value === undefined) {
    throw new Error(`${ENV_FILE} does not define ${name}`);
  }
  return value;
}

/**
 * The device sources a rendered service is given.
 *
 * @param {Object} service - a rendered compose service
 * @returns {string[]}
 */
function deviceSources(service) {
  return (service.devices || []).map((device) => device.source);
}

/**
 * Does one rendered service's argv carry a tool-calling pin?
 *
 * Per-TOKEN PREFIX check, not a substring match: argparse's default
 * `allow_abbrev` accepts unambiguous long-option prefixes, so a token that
 * merely PREFIXES the flag name (`--tool-call-p`) is a pin too — a
 * substring check for the full flag spelling reads past it. Tokens are
 * compared dash-stripped and prefix-wise (`tool-call*`, `enable-auto-tool*`)
 * over BOTH the command and the entrypoint arrays; the equals-form
 * (`--tool-call-parser=granite`) prefix-matches the same way.
 *
 * Scope assumption, documented: this reads the file-local service block
 * ONLY. A future `extends`/`include` partial merge (a child carrying
 * `command`, an extended base carrying the pin in `entrypoint`) would keep
 * this guard green while the EFFECTIVE argv carries the pin — compose
 * merges what `yaml.safe_load` never sees. Neither form exists in the
 * shipped file; if one lands, the guard moves to the merged render.
 *
 * @param {{command?: string[]|string, entrypoint?: string[]|string}} service -
 *   one rendered compose service
 * @returns {boolean} True when any token prefixes a tool-calling flag
 */
function carriesToolCallingFlag(service) {
  const tokens = [];
  for (const field of ['command', 'entrypoint']) {
    const value = service?.[field];
    if (Array.isArray(value)) tokens.push(...value.map(String));
    else if (value !== undefined && value !== null) tokens.push(...String(value).split(/\s+/));
  }
  return tokens.some((token) => {
    const bare = token.replace(/^-+/, '');
    return bare.startsWith('tool-call') || bare.startsWith('enable-auto-tool');
  });
}

describe('the tool-calling pin guard (per-token prefix)', () => {
  it('reads tokens, so an abbreviated pin cannot slip past', () => {
    // The guard is per-TOKEN PREFIX: argparse's default `allow_abbrev`
    // accepts unambiguous long-option prefixes, so `--tool-call-p` IS a
    // pin. A substring check for the full flag spelling reads past it.
    expect(carriesToolCallingFlag({ command: ['vllm', 'serve', '--tool-call-parser', 'granite'] })).toBe(true);
    expect(carriesToolCallingFlag({ command: ['vllm', 'serve', '--tool-call-p'] })).toBe(true);
    expect(carriesToolCallingFlag({ command: ['vllm', 'serve', '--enable-auto-tool-c'] })).toBe(true);
    expect(carriesToolCallingFlag({ command: ['vllm', 'serve', '--tool-call-parser=granite'] })).toBe(true);
    expect(carriesToolCallingFlag({ entrypoint: ['vllm', 'serve', '--enable-auto-tool-choice'] })).toBe(true);
    expect(carriesToolCallingFlag({ command: 'vllm serve --tool-call-p' })).toBe(true);
    // And the shipped shapes carry no pin.
    expect(carriesToolCallingFlag({ command: ['vllm', 'serve', 'granite-3.1-2b'] })).toBe(false);
    expect(carriesToolCallingFlag({ command: [], entrypoint: ['vllm', 'serve'] })).toBe(false);
  });
});

/**
 * The published host ports a rendered service exposes.
 *
 * @param {Object} service - a rendered compose service
 * @returns {string[]}
 */
function publishedPorts(service) {
  return (service.ports || []).map((port) => String(port.published));
}

const compose = probeCompose();
const envValues = Object.fromEntries(
  parseEnvTemplate(path.join(REPO_ROOT, ENV_FILE)).variables.map((variable) => [variable.name, variable.value])
);

// A machine without a compose binary is not a broken repository: the gate
// skips there rather than blocking the developer. CI installs the compose
// CLI in the config:validate job, so the gate runs there.
const describeCompose = compose.available ? describe : describe.skip;

if (!compose.available) {
  // A skip is right on a developer machine without the compose CLI. In CI
  // it is a lie: the gate reports itself "skipped" and the pipeline reads
  // green while asserting NOTHING — the ROCm vendor axis would be rendered
  // by no gate at all. So in CI, a missing compose binary FAILS the job.
  if (process.env.CI) {
    throw new Error(
      "[rocm-compose-render] no usable 'docker compose' binary in CI " +
        `(${compose.raw.trim() || 'not found'}). The gate would assert nothing ` +
        'while the pipeline reads green - install the compose CLI in the CI image.'
    );
  }
  console.warn(
    `[rocm-compose-render] skipped: no usable 'docker compose' binary (${compose.raw.trim() || 'not found'})`
  );
}

// The family membership's data home is the chart's opea.legacyQuery.components
// (#2376): the compose `legacy-query` profile ships the SAME family, so the
// gates derive their list from the chart values through the per-component
// compose-name projection below. A component added to or removed from
// values.yaml fails the keys==components assertion and forces this projection
// to be updated in the same change, instead of drifting silently. textgen and
// guardrail ride with the family in compose but have no chart orchestrator
// node (guardrail is disabled outright), so they stay an explicit
// compose-only list. TOP LEVEL, deliberately: the two membership assertions
// are static parses of values.yaml and docker-compose.yaml — they need no
// compose binary and must run on every machine, unlike the render assertions
// inside describeCompose below.
const chartValues = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, 'charts/genieai-umbrella/values.yaml'), 'utf8'));
// A missing data home must fail with the contract named, not a TypeError
// about properties of undefined (the key is exactly what a follow-up
// refactor might rename — #2376).
const COMPONENTS = chartValues?.opea?.legacyQuery?.components;
if (!Array.isArray(COMPONENTS)) {
  throw new Error(
    'opea.legacyQuery.components is missing or not a list in charts/genieai-umbrella/values.yaml - the data home this gate derives its family list from (#2376)'
  );
}
const COMPONENT_TO_COMPOSE_SERVICES = {
  chatqna: ['chatqna-xeon-backend-server', 'chatqna-xeon-ui-server', 'chatqna-xeon-nginx-server'],
  retriever: ['retriever-arango-service'],
  embedding: ['embedding'],
  reranker: ['reranker'],
  translation: ['translation']
};
const COMPOSE_ONLY_FAMILY = ['textgen', 'guardrail'];
const unmapped = COMPONENTS.filter((c) => !(c in COMPONENT_TO_COMPOSE_SERVICES));
if (unmapped.length > 0) {
  throw new Error(
    `opea.legacyQuery.components names ${unmapped.join(', ')} with no compose-name projection in COMPONENT_TO_COMPOSE_SERVICES - extend the mapping in this file (#2376)`
  );
}
const LEGACY_FAMILY = [...COMPONENTS.flatMap((c) => COMPONENT_TO_COMPOSE_SERVICES[c]), ...COMPOSE_ONLY_FAMILY];

test('the compose family mapping tracks the chart data home (#2376)', () => {
  expect([...COMPONENTS].sort()).toEqual(Object.keys(COMPONENT_TO_COMPOSE_SERVICES).sort());
});

// The reciprocal direction (#2376): the mapping is checked against the
// FILE, not only through the render — a compose service rename, a dropped
// family service or a newly added one fails here with both sets named,
// instead of the render assertions drifting on a stale mapping.
test('the compose legacy-query profile membership tracks the mapping (#2376)', () => {
  const composeFile = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yaml'), 'utf8'));
  const profileMembers = Object.entries(composeFile.services)
    .filter(([, cfg]) => (cfg.profiles || []).includes('legacy-query'))
    .map(([name]) => name)
    .sort();
  expect(profileMembers).toEqual([...LEGACY_FAMILY].sort());
});

describeCompose('ROCm compose render gate (single file set, vendor as values)', () => {
  let single;
  let gpu;
  let singleNvidia;
  let gpuNvidia;

  beforeAll(() => {
    // The ROCm shapes: the base files, the Strix Halo env, the rocm-models
    // profile. Nothing else — there is no overlay to merge anymore.
    single = runComposeConfig(['docker-compose.yaml'], ['opea', 'gpu-models', 'rocm-models', 'okf', 'legacy-query'], {
      json: true
    });
    gpu = runComposeConfig(['docker-compose.gpu.yaml'], ['rocm-models'], { json: true });
    // The NVIDIA shapes: the SAME files, no Strix Halo env, no rocm-models
    // profile. These are the renders every existing NVIDIA deployment gets.
    singleNvidia = runComposeConfig(['docker-compose.yaml'], ['opea', 'gpu-models', 'okf', 'legacy-query'], {
      json: true,
      envFile: null,
      env: {
        EMBEDDING_VLLM_ENDPOINT: '',
        RERANKER_VLLM_ENDPOINT: '',
        VLLM_TOOL_CALL_PARSER: '',
        GPU_DEVICE_KFD: '',
        GPU_DEVICE_DRI: '',
        RENDER_GID: '',
        VIDEO_GID: '',
        TEI_EMBEDDING_IMAGE: '',
        TEI_RERANKING_IMAGE: '',
        VLLM_IMAGE: ''
      }
    });
    gpuNvidia = runComposeConfig(['docker-compose.gpu.yaml'], [], {
      json: true,
      envFile: null,
      env: {
        GPU_DEVICE_KFD: '',
        GPU_DEVICE_DRI: '',
        RENDER_GID: '',
        VIDEO_GID: '',
        TEI_EMBEDDING_IMAGE: '',
        TEI_RERANKING_IMAGE: '',
        VLLM_IMAGE: '',
        GPU_HTTP_PORT: '',
        GPU_HTTPS_PORT: ''
      }
    });
  });

  describe('vendor files are gone (one file set)', () => {
    test.each(['docker-compose.rocm.yaml', 'docker-compose.rocm.gpu.yaml'])('%s no longer exists', (file) => {
      expect({ file, exists: fs.existsSync(path.join(REPO_ROOT, file)) }).toEqual({ file, exists: false });
    });
  });

  describe('the opea / legacy-query profile split (#2359)', () => {
    // The agentic path carries zero legacy-query services, so the `opea`
    // profile must express "ingestion-only" on its own: `--profile opea`
    // brings dataprep and NOTHING of the chatqna family. The family stays
    // renderable through its own profile (the BFF legacy relay's rollback
    // path), and the GPU-tier services stay on their own profiles — joining
    // them to `opea` would start local vllm/tei containers on a remote-GPU
    // compose deployment (a documented topology) and would pierce the ROCm
    // pair's NVIDIA firewall (the rocm-models profile IS the firewall).
    let legacy;

    beforeAll(() => {
      legacy = runComposeConfig(['docker-compose.yaml'], ['legacy-query'], { json: true });
    });

    // LEGACY_FAMILY and its derivation live at the top level, above
    // describeCompose: the two membership assertions are static parses
    // that run without the compose binary.

    test('the opea profile alone renders dataprep and none of the legacy family', () => {
      const ingestionOnly = runComposeConfig(['docker-compose.yaml'], ['opea'], { json: true });
      expect(ingestionOnly.status).toBe(0);
      const services = JSON.parse(ingestionOnly.stdout).services;
      expect(services['dataprep-arango-service']).toBeDefined();
      for (const name of LEGACY_FAMILY) {
        expect({ service: name, inOpeaRender: services[name] !== undefined }).toEqual({
          service: name,
          inOpeaRender: false
        });
      }
    });

    test('the legacy-query profile renders exactly the retired family', () => {
      expect(legacy.status).toBe(0);
      const services = JSON.parse(legacy.stdout).services;
      for (const name of LEGACY_FAMILY) {
        expect({ service: name, inLegacyRender: services[name] !== undefined }).toEqual({
          service: name,
          inLegacyRender: true
        });
      }
      expect(services['dataprep-arango-service']).toBeUndefined();
    });

    test('the retired family defaults to zero replicas (retired, not deleted)', () => {
      // DEPLOY_LEGACY_QUERY defaults to 0: the rollback path is the explicit
      // opt-in, on both surfaces (Swarm ignores profiles — the replica gate
      // IS its activation). A silent default of 1 would keep booting chatqna
      // on every deployment that never heard of the split.
      const services = JSON.parse(legacy.stdout).services;
      for (const name of [
        'textgen',
        'embedding',
        'reranker',
        'retriever-arango-service',
        'chatqna-xeon-backend-server'
      ]) {
        expect({ service: name, replicas: services[name].deploy.replicas }).toEqual({
          service: name,
          replicas: 0
        });
      }
    });
  });

  describe('the Compose floor holds (no merge tags in the base files)', () => {
    // `!override` requires Compose >= 2.24.4, while the repo documents
    // 2.20+ as its floor. The ports are VALUES in the base files now, so
    // no merge tag is needed anywhere in the GPU path; one creeping back
    // in silently raises the minimum compose version. The files that carry
    // them are named here.
    for (const file of ['docker-compose.yaml', 'docker-compose.gpu.yaml']) {
      test(`${file} carries no merge tag`, () => {
        const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
        const withoutComments = text
          .split('\n')
          .filter((line) => !line.trim().startsWith('#'))
          .join('\n');
        expect({ file, mergeTag: /!override|!reset|!replace/.test(withoutComments) }).toEqual({
          file,
          mergeTag: false
        });
      });
    }
  });

  describe('ROCm single-server render (docker-compose.yaml + env.strixhalo + rocm-models)', () => {
    test('renders without error', () => {
      if (single.status !== 0) {
        throw new Error(`docker compose config failed (exit ${single.status}):\n${single.stderr}`);
      }
      expect(single.status).toBe(0);
    });

    test('the pooling services are in the render under the rocm-models profile', () => {
      const services = JSON.parse(single.stdout).services;
      expect(Object.keys(services)).toEqual(expect.arrayContaining(['vllm-embedding', 'vllm-reranker']));
      expect(services['vllm-embedding'].profiles).toContain('rocm-models');
      expect(services['vllm-reranker'].profiles).toContain('rocm-models');
    });

    test('the image pins from env.strixhalo reach every GPU-tier service', () => {
      const services = JSON.parse(single.stdout).services;
      const rocmImage = envValue(envValues, 'VLLM_IMAGE');
      expect(services.vllm.image).toBe(rocmImage);
      expect(services['vllm-translation-guardrail'].image).toBe(rocmImage);
      expect(services['vllm-embedding'].image).toBe(rocmImage);
      expect(services['vllm-reranker'].image).toBe(rocmImage);
      expect(services.tei.image).toBe(envValue(envValues, 'TEI_EMBEDDING_IMAGE'));
      expect(services.tei_reranker.image).toBe(envValue(envValues, 'TEI_RERANKING_IMAGE'));
    });

    test('the pooling vLLM services carry the serve entrypoint (repairs the ROCm image)', () => {
      // The ROCm image ships ENTRYPOINT=null, CMD=/bin/bash; the NVIDIA
      // image's own entrypoint IS `vllm serve`. One explicit entrypoint on
      // each pooling service makes the flag `command:` attach on both
      // vendors from the same definition. The main `vllm` service carries
      // its own launcher (the derived-flags script, pinned below).
      const services = JSON.parse(single.stdout).services;
      for (const name of ['vllm-translation-guardrail', 'vllm-embedding', 'vllm-reranker']) {
        expect({ service: name, entrypoint: services[name].entrypoint }).toEqual({
          service: name,
          entrypoint: ['vllm', 'serve']
        });
      }
    });

    test('the main vLLM entrypoint is the derived-flags launcher script', () => {
      // The launcher is /bin/sh -ec <script>: the tool-calling flags are
      // DERIVED at container start, so the render cannot pin a resolved
      // parser into the file. The script's BEHAVIOR is pinned by the argv
      // resolution test below; this pins the launcher shape itself — the
      // shell wrapper (what makes derivation possible) and the exec tail
      // (vLLM replaces the shell as PID 1, signals included).
      const services = JSON.parse(single.stdout).services;
      const entrypoint = services.vllm.entrypoint;
      expect(entrypoint.slice(0, 2)).toEqual(['/bin/sh', '-ec']);
      expect(scriptOf(services).trim().endsWith('exec vllm serve "$@"')).toBe(true);
    });

    test('the tool-calling pin resolves per vendor shape through the launcher script', () => {
      // granite4 is the vLLM 0.29 parser for Granite 4.x (the base files'
      // default model); env.strixhalo serves granite-3.1-2b and pins
      // VLLM_TOOL_CALL_PARSER=granite. The RESOLVED argv must carry the
      // right parser per shape — a flipped or dropped pin silently misparses
      // the model's tool output. The pin is derived at container start, so
      // the proof RUNS the launcher script: the service's rendered
      // environment in, argv out (a stub `vllm` echoes its argv).
      const singleServices = JSON.parse(single.stdout).services;
      const nvidiaServices = JSON.parse(singleNvidia.stdout).services;
      const rocmArgv = runVllmEntrypoint(singleServices);
      const nvidiaArgv = runVllmEntrypoint(nvidiaServices);
      expect(rocmArgv).toContain('--enable-auto-tool-choice');
      expect(nvidiaArgv).toContain('--enable-auto-tool-choice');
      const parserAfter = (argv) => argv[argv.indexOf('--tool-call-parser') + 1];
      expect(parserAfter(rocmArgv)).toBe('granite');
      expect(parserAfter(nvidiaArgv)).toBe('granite4');
      // The derivation case this whole contract exists for: a model OUTSIDE
      // Granite 4.x with NO explicit parser boots with NEITHER flag — the
      // granite4 default must not silently misparse that model's tools.
      const noPinArgv = runVllmEntrypoint(singleServices, {
        VLLM_LLM_MODEL_ID: 'ibm-granite/granite-3.3-2b-instruct',
        VLLM_TOOL_CALL_PARSER: ''
      });
      expect(noPinArgv).not.toContain('--enable-auto-tool-choice');
      expect(noPinArgv).not.toContain('--tool-call-parser');
    });

    test('the GPU device mappings come from env.strixhalo', () => {
      const services = JSON.parse(single.stdout).services;
      for (const name of ['vllm', 'vllm-translation-guardrail', 'vllm-embedding', 'vllm-reranker']) {
        expect({ service: name, devices: deviceSources(services[name]) }).toEqual({
          service: name,
          devices: expect.arrayContaining(['/dev/kfd', '/dev/dri'])
        });
      }
    });

    test('the device-group GIDs come from env.strixhalo', () => {
      const services = JSON.parse(single.stdout).services;
      const expected = [envValue(envValues, 'RENDER_GID'), envValue(envValues, 'VIDEO_GID')];
      for (const name of ['vllm', 'vllm-translation-guardrail', 'vllm-embedding', 'vllm-reranker']) {
        expect({ service: name, groupAdd: services[name].group_add }).toEqual({
          service: name,
          groupAdd: expect.arrayContaining(expected)
        });
      }
    });

    test('the NVIDIA device variable is neutralized on every ROCm GPU-tier service', () => {
      const services = JSON.parse(single.stdout).services;
      for (const name of [
        'vllm',
        'vllm-translation-guardrail',
        'tei',
        'tei_reranker',
        'vllm-embedding',
        'vllm-reranker'
      ]) {
        expect({ service: name, nvidia: services[name].environment.NVIDIA_VISIBLE_DEVICES }).toEqual({
          service: name,
          nvidia: 'void'
        });
      }
    });

    test('the embedding and reranker backends switch to the GPU instances', () => {
      // The base compose already wires these knobs with a `${VAR:-tei}`
      // default, so the EFFECTIVE value is what env.strixhalo pins (the
      // single-server profile documents EMBEDDING_BACKEND=vllm and
      // RERANKER_BACKEND=vllm as its contract). A flip in either the env
      // file or the base default silently demotes the whole ROCm profile to
      // the TEI path - the gate catches it here.
      const services = JSON.parse(single.stdout).services;
      expect(services['dataprep-arango-service'].environment.EMBEDDING_BACKEND).toBe('vllm');
      expect(services['retriever-arango-service'].environment.EMBEDDING_BACKEND).toBe('vllm');
      expect(services.reranker.environment.RERANKER_BACKEND).toBe('vllm');
      expect(services.reranker.environment.RERANKER_VLLM_MAX_MODEL_LEN).toBe(
        envValue(envValues, 'VLLM_RERANKER_MAX_MODEL_LEN')
      );
    });

    test('the backend endpoints name services that exist in the render', () => {
      // The endpoints address the pooling services by compose name. A
      // renamed service leaves the wrapper pointing at a name that resolves
      // to nothing - the container resolves at request time and fails every
      // call, long after the render succeeded.
      const services = JSON.parse(single.stdout).services;
      const hosts = (url) =>
        String(url || '')
          .replace(/^https?:\/\//, '')
          .split(':')[0];
      expect(hosts(services.reranker.environment.RERANKER_VLLM_ENDPOINT)).toBe('vllm-reranker');
      expect(hosts(services['dataprep-arango-service'].environment.EMBEDDING_VLLM_ENDPOINT)).toBe('vllm-embedding');
      expect(Object.keys(services)).toEqual(expect.arrayContaining(['vllm-reranker', 'vllm-embedding']));
    });

    test('the QUERY encoder moves to the GPU pool with the corpus encoder', () => {
      // MR !968 review: "only two embedding consumers move to vLLM — the
      // query encoder stays on the CPU TEI". chatqna's RAG graph encodes the
      // query through its `embedding` node, which the base compose points at
      // the OPEA embedding microservice — which fronts the CPU TEI. So the
      // GPU embedder served ingestion only.
      //
      // All three consumers now read the same base URL:
      //   - dataprep (corpus), the retriever's fallback branch, and
      //   - chatqna's embedding node (the query).
      const services = JSON.parse(single.stdout).services;
      const gpuPool = 'http://vllm-embedding:8000';
      expect(services['dataprep-arango-service'].environment.EMBEDDING_BACKEND).toBe('vllm');
      expect(services['dataprep-arango-service'].environment.EMBEDDING_VLLM_ENDPOINT).toBe(gpuPool);
      expect(services['retriever-arango-service'].environment.EMBEDDING_BACKEND).toBe('vllm');
      expect(services['retriever-arango-service'].environment.EMBEDDING_VLLM_ENDPOINT).toBe(gpuPool);
      expect(services['chatqna-xeon-backend-server'].environment.EMBEDDING_VLLM_ENDPOINT).toBe(gpuPool);
    });

    test('the split-URL OIDC passthroughs carry the env values', () => {
      // The trio (backend / okf-server / document-repository) reads
      // KEYCLOAK_DISCOVERY_URL / KEYCLOAK_JWKS_URL / KEYCLOAK_PUBLIC_URL from
      // the base compose with EMPTY defaults — the NVIDIA shape. The Strix
      // Halo env supplies the in-network legs; the venue .env supplies the
      // browser-edge leg (it needs the venue's domain, so it is not in the
      // shared profile). Here only the shared profile is in play: the
      // discovery/JWKS pins must reach the services, and the render must not
      // depend on a venue .env.
      const services = JSON.parse(single.stdout).services;
      const discovery = envValue(envValues, 'KEYCLOAK_DISCOVERY_URL');
      const jwks = envValue(envValues, 'KEYCLOAK_JWKS_URL');
      for (const name of ['backend', 'okf-server', 'document-repository']) {
        expect({ service: name, discovery: services[name].environment.KEYCLOAK_DISCOVERY_URL }).toEqual({
          service: name,
          discovery
        });
        expect({ service: name, jwks: services[name].environment.KEYCLOAK_JWKS_URL }).toEqual({
          service: name,
          jwks
        });
      }
    });
  });

  describe('NVIDIA single-server render (docker-compose.yaml, no Strix Halo env)', () => {
    test('renders without error', () => {
      if (singleNvidia.status !== 0) {
        throw new Error(`docker compose config failed (exit ${singleNvidia.status}):\n${singleNvidia.stderr}`);
      }
      expect(singleNvidia.status).toBe(0);
    });

    test('the profile firewall: the pooling services do NOT render', () => {
      // A profile-disabled service is absent from the resolved config —
      // not stopped, not created, not visible to `docker compose up` or a
      // `docker stack deploy` resolved file. This is what keeps every
      // NVIDIA deployment exactly the stack it always was.
      const services = JSON.parse(singleNvidia.stdout).services;
      expect(services['vllm-embedding']).toBeUndefined();
      expect(services['vllm-reranker']).toBeUndefined();
    });

    test('the vendor-axis deltas are the every-host defaults (inert by construction)', () => {
      // The one NVIDIA-visible change the collapse makes, pinned so it
      // cannot silently grow: devices map /dev/null and /dev/zero (paths
      // that exist on every host — a missing device path is a hard
      // create-time error), the groups are nobody/nogroup (two DISTINCT
      // numbers: the group_add list rejects duplicates), and the
      // translation-guardrail entrypoint restates the NVIDIA image's own
      // (`vllm serve` — the flag `command:` always attached to it), so it
      // is a no-op there. The main `vllm` service's launcher is the
      // derived-flags script, pinned in the ROCm describe.
      const services = JSON.parse(singleNvidia.stdout).services;
      // The main `vllm` service's entrypoint is the launcher script (pinned
      // in the ROCm describe); the translation guardrail restates the
      // NVIDIA image's own serve entrypoint.
      expect(services.vllm.entrypoint.slice(0, 2)).toEqual(['/bin/sh', '-ec']);
      expect(services['vllm-translation-guardrail'].entrypoint).toEqual(['vllm', 'serve']);
      for (const name of ['vllm', 'vllm-translation-guardrail']) {
        expect({ service: name, devices: deviceSources(services[name]) }).toEqual({
          service: name,
          devices: ['/dev/null', '/dev/zero']
        });
        expect({ service: name, groupAdd: services[name].group_add }).toEqual({
          service: name,
          groupAdd: ['65534', '65533']
        });
        expect({ service: name, image: services[name].image }).toEqual({
          service: name,
          image: 'vllm/vllm-openai:v0.29.0'
        });
        expect({ service: name, nvidia: services[name].environment.NVIDIA_VISIBLE_DEVICES }).toEqual({
          service: name,
          nvidia: 'all'
        });
      }
    });

    test('the reranker window pin reaches the wrapper only as the wrapper reads it', () => {
      // RERANKER_VLLM_MAX_MODEL_LEN is new in the base render (the
      // `${VAR:-${VLLM_RERANKER_MAX_MODEL_LEN:-8192}}` row). The TEI
      // backend never reads it — this pins the VALUE the wrapper would see
      // if a venue flipped RERANKER_BACKEND=vllm without setting anything
      // else: the same window the pooling instance is started with.
      const services = JSON.parse(singleNvidia.stdout).services;
      expect(services.reranker.environment.RERANKER_VLLM_MAX_MODEL_LEN).toBe('8192');
      expect(services.reranker.environment.RERANKER_BACKEND).toBe('tei');
    });

    test('the NVIDIA base render leaves the query encoder on the microservice', () => {
      // The NVIDIA-inertness proof: with EMBEDDING_VLLM_ENDPOINT unset, the
      // chatqna code keeps the base compose's embedding microservice (TEI)
      // — the row is empty, so the derivation never fires.
      const services = JSON.parse(singleNvidia.stdout).services;
      expect(services['chatqna-xeon-backend-server'].environment.EMBEDDING_VLLM_ENDPOINT).toBe('');
      expect(services['chatqna-xeon-backend-server'].environment.EMBEDDING_SERVER_HOST_IP).toBe('embedding');
      expect(String(services['chatqna-xeon-backend-server'].environment.EMBEDDING_SERVER_PORT)).toBe('6000');
    });

    test('the split-URL OIDC passthroughs stay empty (the NVIDIA shape)', () => {
      // The trio's defaults are EMPTY in the base compose — the one-URL
      // shape every NVIDIA deployment runs. The Strix Halo env is what
      // fills them on the ROCm venue; without it, NVIDIA renders must not
      // suddenly carry discovery/JWKS pins.
      const services = JSON.parse(singleNvidia.stdout).services;
      for (const name of ['backend', 'okf-server', 'document-repository']) {
        expect({ service: name, discovery: services[name].environment.KEYCLOAK_DISCOVERY_URL }).toEqual({
          service: name,
          discovery: ''
        });
        expect({ service: name, jwks: services[name].environment.KEYCLOAK_JWKS_URL }).toEqual({
          service: name,
          jwks: ''
        });
      }
    });

    test('the collector host publish survives profile activation', () => {
      // The base publishes the fluentforward receiver on 127.0.0.1:24224 —
      // the endpoint the Docker logging driver delivers every container's
      // stdout to. Activating rocm-models must not change that (the old
      // overlay once dropped it with a `ports: !override []`).
      const withProfile = runComposeConfig(
        ['docker-compose.yaml'],
        ['opea', 'gpu-models', 'rocm-models', 'okf', 'legacy-query'],
        {
          json: true,
          envFile: null,
          env: { GPU_DEVICE_KFD: '', GPU_DEVICE_DRI: '', RENDER_GID: '', VIDEO_GID: '' }
        }
      );
      const basePorts = JSON.parse(singleNvidia.stdout).services['otel-collector'].ports ?? null;
      const profiledPorts = JSON.parse(withProfile.stdout).services['otel-collector'].ports ?? null;
      expect({ service: 'otel-collector', ports: profiledPorts }).toEqual({
        service: 'otel-collector',
        ports: basePorts
      });
      expect(publishedPorts({ ports: basePorts })).toContain('24224');
    });
  });

  describe('ROCm GPU-node render (docker-compose.gpu.yaml + env.strixhalo + rocm-models)', () => {
    test('renders without error', () => {
      if (gpu.status !== 0) {
        throw new Error(`docker compose config failed (exit ${gpu.status}):\n${gpu.stderr}`);
      }
      expect(gpu.status).toBe(0);
    });

    test('the pooling services are in the render under the rocm-models profile', () => {
      const services = JSON.parse(gpu.stdout).services;
      expect(Object.keys(services)).toEqual(expect.arrayContaining(['vllm-embedding', 'vllm-reranker']));
      expect(services['vllm-embedding'].profiles).toContain('rocm-models');
      expect(services['vllm-reranker'].profiles).toContain('rocm-models');
      expect(services['vllm-reranker'].image).toBe(envValue(envValues, 'VLLM_IMAGE'));
    });

    test('the GPU device mappings come from env.strixhalo', () => {
      const services = JSON.parse(gpu.stdout).services;
      for (const name of ['vllm-llm', 'vllm-translation', 'vllm-reranker', 'vllm-embedding']) {
        expect({ service: name, devices: deviceSources(services[name]) }).toEqual({
          service: name,
          devices: expect.arrayContaining(['/dev/kfd', '/dev/dri'])
        });
      }
    });

    test('the vLLM services carry the serve entrypoint (repairs the ROCm image)', () => {
      const services = JSON.parse(gpu.stdout).services;
      for (const name of ['vllm-llm', 'vllm-translation', 'vllm-reranker', 'vllm-embedding']) {
        expect({ service: name, entrypoint: services[name].entrypoint }).toEqual({
          service: name,
          entrypoint: ['vllm', 'serve']
        });
      }
    });

    test('the NVIDIA device variable is neutralized on every ROCm service', () => {
      const services = JSON.parse(gpu.stdout).services;
      for (const name of ['vllm-llm', 'vllm-translation', 'tei-embedding', 'tei-reranker']) {
        expect({ service: name, nvidia: services[name].environment.NVIDIA_VISIBLE_DEVICES }).toEqual({
          service: name,
          nvidia: 'void'
        });
      }
    });

    test('the TEI images are the CPU build on this venue', () => {
      const services = JSON.parse(gpu.stdout).services;
      expect(services['tei-embedding'].image).toBe(envValue(envValues, 'TEI_EMBEDDING_IMAGE'));
      expect(services['tei-reranker'].image).toBe(envValue(envValues, 'TEI_RERANKING_IMAGE'));
    });

    test('the published ports are values on the base file — no clash, no merge tag', () => {
      // The base GPU file publishes "80:80" alongside the configurable HTTPS
      // port. The rows are parameterized values now (that is why no merge
      // tag is needed), so the published pair is exactly the two configured
      // ports.
      const baseGpu = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.gpu.yaml'), 'utf8');
      expect(baseGpu).toMatch(/"\$\{GPU_HTTP_PORT:-80\}:80"/);
      expect(baseGpu).toMatch(/"\$\{GPU_HTTPS_PORT:-443\}:443"/);

      const services = JSON.parse(gpu.stdout).services;
      const published = publishedPorts(services['nginx-gpu']);
      expect(published.sort()).toEqual(
        [envValue(envValues, 'GPU_HTTPS_PORT'), envValue(envValues, 'GPU_HTTP_PORT')].sort()
      );
      expect(published).not.toContain('80');
    });
  });

  describe('NVIDIA GPU-node render (docker-compose.gpu.yaml, no Strix Halo env)', () => {
    test('renders without error', () => {
      if (gpuNvidia.status !== 0) {
        throw new Error(`docker compose config failed (exit ${gpuNvidia.status}):\n${gpuNvidia.stderr}`);
      }
      expect(gpuNvidia.status).toBe(0);
    });

    test('the profile firewall: the pooling services do NOT render', () => {
      const services = JSON.parse(gpuNvidia.stdout).services;
      expect(services['vllm-embedding']).toBeUndefined();
      expect(services['vllm-reranker']).toBeUndefined();
    });

    test('the vendor-axis deltas are the every-host defaults (inert by construction)', () => {
      const services = JSON.parse(gpuNvidia.stdout).services;
      for (const name of ['vllm-llm', 'vllm-translation']) {
        expect({ service: name, devices: deviceSources(services[name]) }).toEqual({
          service: name,
          devices: ['/dev/null', '/dev/zero']
        });
        expect({ service: name, groupAdd: services[name].group_add }).toEqual({
          service: name,
          groupAdd: ['65534', '65533']
        });
        expect({ service: name, entrypoint: services[name].entrypoint }).toEqual({
          service: name,
          entrypoint: ['vllm', 'serve']
        });
        expect({ service: name, image: services[name].image }).toEqual({
          service: name,
          image: 'vllm/vllm-openai:v0.29.0'
        });
        expect({ service: name, nvidia: services[name].environment.NVIDIA_VISIBLE_DEVICES }).toEqual({
          service: name,
          nvidia: 'all'
        });
      }
    });

    test('the GPU-node stack stays deliberately unpinned for tool calling (#2096)', () => {
      // #2096: the stack's shipped default model is Granite 3.x, whose
      // documented parser (`granite`) also needs a chat template this
      // stack cannot reference — the flags must never appear here (the
      // file's own comment carries the reasoning and the by-hand remedy
      // for a Granite 4.x override). Checked on the resolved command in
      // BOTH vendor shapes (the file renders under the rocm-models
      // profile too, so a vendor-conditional pin row cannot hide from
      // this guard), joined then substring-matched so an equals-form
      // token cannot slip past element equality.
      const renders = [JSON.parse(gpuNvidia.stdout).services, JSON.parse(gpu.stdout).services];
      for (const services of renders) {
        expect(carriesToolCallingFlag(services['vllm-llm'])).toBe(false);
      }
    });

    test('the NVIDIA GPU-node render keeps its historical published ports', () => {
      // The NVIDIA GPU-node stack must publish exactly what it always did:
      // the parameterized rows render as "443"/"80" when the port vars are
      // unset.
      const services = JSON.parse(gpuNvidia.stdout).services;
      expect(publishedPorts(services['nginx-gpu']).sort()).toEqual(['443', '80']);
    });

    test('the NVIDIA GPU-node TEI images fall back to the NVIDIA-capable build', () => {
      // TEI_EMBEDDING_IMAGE / TEI_RERANKING_IMAGE unset → the compose
      // defaults: the same image this file always shipped. The CPU build is
      // a Strix Halo env value, never a file default — otherwise a compose
      // NVIDIA GPU node would lose GPU embedding.
      const services = JSON.parse(gpuNvidia.stdout).services;
      expect(services['tei-embedding'].image).toMatch(/text-embeddings-inference:1\.9\.3$/);
      expect(services['tei-reranker'].image).toMatch(/text-embeddings-inference:1\.9\.3$/);
      expect(services['tei-embedding'].image).not.toMatch(/cpu-/);
      expect(services['tei-reranker'].image).not.toMatch(/cpu-/);
    });
  });
});
