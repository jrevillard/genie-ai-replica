// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The agent service is always part of the deployment (#3127 Phase 1,
// #3142). These gates are STATIC repository checks - they inspect the
// sources, they never start the stack.

'use strict';

const fs = require('fs');
const path = require('path');
const {
  parseComposeServiceContracts,
  parseComposeServiceBlock,
  composeAgentRow
} = require('../validators/parse-compose');
const { parseEnvTemplate } = require('../validators/parse-env');
const {
  parseGenieAiImageNames,
  parseEnvTemplateImageVars,
  stripCommentLines
} = require('../validators/parse-env-template');
const { parseAnsibleEnvVars } = require('../validators/parse-ansible');

const ROOT = path.join(__dirname, '..', '..', '..');
const COMPOSE_PATH = path.join(ROOT, 'docker-compose.yaml');
const ENV_PATH = path.join(ROOT, 'env');
const ENV_J2_PATH = path.join(ROOT, 'deploy/ansible/templates/env.j2');
const SHARED_FACTS_PATH = path.join(ROOT, 'deploy/ansible/tasks/deploy-shared-facts.yml');
const GROUP_VARS_PATH = path.join(ROOT, 'deploy/ansible/group_vars/all.yml');
const CI_PATH = path.join(ROOT, '.gitlab-ci.yml');
const AGENT_DIR = path.join(ROOT, 'components/agent-service');
function jobBlock(ciText, job) {
  // The block of ONE job: the file up to the next top-level key. A regex
  // across the whole file would let another job's line satisfy the assertion.
  // The job key matches at a LINE boundary: `test:agent-service` is a prefix
  // of any sibling job name (`test:agent-service-arango` once existed), and
  // indexOf would slice the wrong job whenever such a job is written first.
  const start = ciText.search(new RegExp(`^${job}:$`, 'm'));
  if (start < 0) throw new Error(`job ${job} not found in .gitlab-ci.yml`);
  return ciText.slice(start).split(/\n(?=\S)/)[0];
}

/**
 * The admission-lane knobs the agent port reads, with the default each
 * read carries.
 *
 * Parsed from the port's own config module — the source of truth for what
 * the service reads and what it falls back to. The shapes are the two the
 * module uses: `_env_int(<src>, "NAME", 1)` and `<src>.get("NAME", "x")`,
 * where <src> is whatever identifier the load classmethod names its
 * environment source — matched by shape, not by that name.
 *
 * @param {string} configPy - The port config module's content
 * @returns {Map<string, string>} Each knob name, with its default
 */
function parseLaneKnobs(configPy) {
  const knobs = new Map();
  for (const match of configPy.matchAll(/_env_int\(\s*\w+,\s*"(AGENT_LANE_[A-Z_]+)",\s*(-?\d+)\s*\)/g)) {
    knobs.set(match[1], match[2]);
  }
  for (const match of configPy.matchAll(/\w+\.get\(\s*"(AGENT_LANE_[A-Z_]+)",\s*"([^"]*)"\s*\)/g)) {
    knobs.set(match[1], match[2]);
  }
  return knobs;
}

describe('agent service (story 1.3)', () => {
  let composeText;
  let block;

  beforeAll(() => {
    composeText = fs.readFileSync(COMPOSE_PATH, 'utf-8');
    block = parseComposeServiceBlock(composeText, 'agent-service');
  });

  test('the compose block exists and carries the deployment contract', () => {
    expect(block).not.toBeNull();
    // Least privilege: no capabilities at all, no privilege escalation.
    expect(block).toMatch(/cap_drop:\s*\n\s*- ALL/);
    expect(block).toMatch(/no-new-privileges:true/);
    // The logs travel through the fluentd driver like every other service.
    expect(block).toMatch(/logging: \*fluent-logging/);
    // A healthcheck, so the stack knows whether the service answers.
    expect(block).toMatch(/healthcheck:/);
    expect(block).toMatch(/\/ready/);
    // Non-root: the image's runtime user is pinned at compose level too.
    expect(block).toMatch(/user: "10001:10001"/);
  });

  test('the service is internal only - it declares no host port', () => {
    expect(block).not.toMatch(/^\s*ports:/m);
  });

  test('the image comes from the per-service image variable', () => {
    expect(block).toMatch(/image: \$\{GENIE_AI_AGENT_SERVER_IMAGE:-/);
    expect(block).toMatch(/GENIE_AI_AGENT_SERVER_IMAGE_TAG:-/);
  });

  test('the service is always-on: no agent profile, no AGENT_ENABLED switch', () => {
    const contracts = parseComposeServiceContracts(COMPOSE_PATH);
    const contract = contracts.find((entry) => entry.service === 'agent-service');

    expect(contract).toBeDefined();
    // #3142: the agent stack is part of the default deployment, with no
    // profile and no activation flag (the okf profile is the only remaining
    // opt-in for its own services).
    expect(contract.profiles).toEqual([]);
    expect(contract.replicas).toBe('1');
    expect(contract.envVars).not.toContain('AGENT_ENABLED');
    expect(block).not.toContain('AGENT_ENABLED');
  });
});

describe('the agent service is documented and wired', () => {
  test('the env template documents no AGENT_ENABLED switch', () => {
    const env = parseEnvTemplate(ENV_PATH);
    const documented = env.documented.find((entry) => entry.name === 'AGENT_ENABLED');

    expect(documented).toBeUndefined();
  });

  test('the ansible deployment carries the image and no activation flag', () => {
    const images = parseGenieAiImageNames(SHARED_FACTS_PATH);
    expect(images).toContain('genie-ai-agent-server');

    const imageVars = parseEnvTemplateImageVars(ENV_J2_PATH, SHARED_FACTS_PATH);
    const agent = imageVars.find((entry) => entry.image === 'genie-ai-agent-server');
    expect(agent).toBeDefined();
    expect(agent.imageVar).toBe('GENIE_AI_AGENT_SERVER_IMAGE');
    expect(agent.tagVar).toBe('GENIE_AI_AGENT_SERVER_IMAGE_TAG');

    const envJ2 = fs.readFileSync(ENV_J2_PATH, 'utf-8');
    expect(envJ2).not.toMatch(/AGENT_ENABLED/);

    const groupVars = fs.readFileSync(GROUP_VARS_PATH, 'utf-8');
    expect(groupVars).not.toMatch(/^agent_enabled:/m);
  });

  test('the CI triplet, the lint lane and the test lane exist', () => {
    const ci = fs.readFileSync(CI_PATH, 'utf-8');

    for (const job of ['build:agent-service', 'scan:agent-service', 'promote:agent-service']) {
      expect(ci).toContain(`${job}:`);
    }
    expect(ci).toContain('lint:agent-service:');
    expect(ci).toContain('test:agent-service:');
    // The lanes build the image the ansible deployment pulls - asserted on
    // the job's OWN block, so another job's IMAGE_NAME cannot satisfy it.
    const build = jobBlock(ci, 'build:agent-service');
    expect(build).toMatch(/IMAGE_NAME: "genie-ai-agent-server"/);
    expect(build).toMatch(/CONTEXT: "components\/agent-service\/"/);
  });

  test('the gateway routes nothing to the agent service', () => {
    // The agentic path is not reachable from the gateway: no route, no
    // service, no caller. A route added later must arrive with its flag
    // wiring - this gate is what makes that visible.
    for (const file of [
      'api-gateway-solution/new-config/kong_config.json',
      'api-gateway-solution/new-config/restore-kong-config.sh'
    ]) {
      expect(fs.readFileSync(path.join(ROOT, file), 'utf-8')).not.toMatch(/agent-service/);
    }
  });
});

describe('the agent service compose block forwards the shared corpus/model endpoints', () => {
  let agentBlock;
  let env;

  beforeAll(() => {
    agentBlock = parseComposeServiceBlock(fs.readFileSync(COMPOSE_PATH, 'utf-8'), 'agent-service');
    env = parseEnvTemplate(ENV_PATH);
  });

  test('the retrieval-service URL and the LLM endpoint ride the shared spellings', () => {
    // The run surface's assembly reads these fail-closed: an unset
    // retrieval-service URL is a 503 naming it, and the LLM endpoint is
    // what the generation leg calls. The TEI pair is the SERVICE's now
    // (ADR agentic-018 T5): the agent reaches no TEI endpoint directly.
    expect(agentBlock).toMatch(/- AGENT_RETRIEVAL_SERVICE_URL=\$\{AGENT_RETRIEVAL_SERVICE_URL:-\}/);
    expect(agentBlock).not.toMatch(/- TEI_EMBEDDING_ENDPOINT=/);
    expect(agentBlock).not.toMatch(/- TEI_RERANKING_ENDPOINT=/);
    expect(agentBlock).toMatch(/- VLLM_ENDPOINT=\$\{VLLM_ENDPOINT:-http:\/\/vllm:8000\}/);
  });

  test('the ArangoDB knobs follow the deployment, not the code defaults', () => {
    // The graph name MUST follow the deployment's real graph: a diverging
    // default silently drops every legacy hit and refuses every legacy
    // read_source. The credential has no default (a placeholder would
    // authenticate nothing).
    expect(agentBlock).toMatch(/- ARANGO_URL=\$\{ARANGO_URL:-http:\/\/arango-vector-db:8529\}/);
    // One database, one credential (ADR-017 D2/D19): ARANGO_DB is the
    // agent's OWN run store - the corpus is retrieval-service's and the
    // agent opens no corpus handle.
    expect(agentBlock).toMatch(/- ARANGO_DB=\$\{AGENT_ARANGO_DB:-genie-agent\}/);
    expect(agentBlock).not.toMatch(/- CORPUS_ARANGO_DB=/);
    // One spelling for the database user: ARANGO_USERNAME, everywhere the
    // agent service reads. The user is the least-privilege one the migrate
    // tier creates - never root.
    expect(agentBlock).toMatch(/- ARANGO_USERNAME=\$\{AGENT_ARANGO_USERNAME:-agent-service\}/);
    expect(agentBlock).not.toMatch(/- ARANGO_USERNAME=\$\{[A-Z_]*:-root\}/);
    expect(agentBlock).toMatch(/- ARANGO_PASSWORD=\$\{AGENT_ARANGO_PASSWORD\}/);
    expect(agentBlock).toMatch(/- ARANGO_GRAPH_NAME=\$\{ARANGO_GRAPH_NAME:-GRAPH\}/);
  });

  test("the run store's one-shot provisions before the agent starts", () => {
    // ADR-017 D2: the agent demands the store at assembly and never creates
    // schema itself - the compose one-shot creates it, and the service
    // waits for it (Compose-only: Swarm strips depends_on, and there the
    // refusal is the honest 503 naming the store).
    const init = parseComposeServiceBlock(fs.readFileSync(COMPOSE_PATH, 'utf-8'), 'agent-run-store-migrations');
    expect(init).toMatch(/entrypoint: \["node", "scripts\/run-store\/000-provision-agent-store\.js"\]/);
    expect(init).toMatch(/- AGENT_ARANGO_PASSWORD=\$\{AGENT_ARANGO_PASSWORD\}/);
    expect(agentBlock).toMatch(/agent-run-store-migrations:\n(\s+#.*\n)*\s+condition: service_completed_successfully/);
  });

  test('the env template documents the knobs that have no other home', () => {
    // ARANGO_DB / ARANGO_PASSWORD / ARANGO_GRAPH_NAME / VLLM_ENDPOINT are
    // documented at their own sections; the agent section carries only the
    // four knobs that were homeless.
    for (const name of ['AGENT_RETRIEVAL_SERVICE_URL', 'ARANGO_URL', 'ARANGO_USERNAME']) {
      const documented = env.documented.find((entry) => entry.name === name);
      expect(documented).toBeDefined();
    }
  });
});

describe('the agent service carries no OPEA overlay dependency', () => {
  test('no module of the service imports the overlay package', () => {
    const offenders = [];

    for (const file of fs.readdirSync(AGENT_DIR)) {
      if (!file.endsWith('.py')) {
        continue;
      }
      const source = fs.readFileSync(path.join(AGENT_DIR, file), 'utf-8');
      if (/^\s*(?:from|import)\s+comps\b/m.test(source)) {
        offenders.push(file);
      }
    }
    for (const file of fs.readdirSync(path.join(AGENT_DIR, 'tests'))) {
      if (!file.endsWith('.py')) {
        continue;
      }
      const source = fs.readFileSync(path.join(AGENT_DIR, 'tests', file), 'utf-8');
      if (/^\s*(?:from|import)\s+comps\b/m.test(source)) {
        offenders.push(`tests/${file}`);
      }
    }

    expect(offenders).toEqual([]);
  });
});

describe('the agent service observability pair (story 2.11 — AD-11)', () => {
  let tracingSource;
  let appSource;
  let agentBlock;

  beforeAll(() => {
    agentBlock = parseComposeServiceBlock(fs.readFileSync(COMPOSE_PATH, 'utf-8'), 'agent-service');
    tracingSource = fs.readFileSync(path.join(AGENT_DIR, 'tracing.py'), 'utf-8');
    appSource = fs.readFileSync(path.join(AGENT_DIR, 'app.py'), 'utf-8');
  });

  test('the compose block carries the OTel env pair naming the service', () => {
    // The compose↔source pair convention (the backend block is the
    // pattern): the SDK gate, the collector endpoint and the service name —
    // the name the dashboards' `service_name` label discovery resolves.
    expect(agentBlock).toMatch(/- ENABLE_OBSERVABILITY=\$\{ENABLE_OBSERVABILITY:-0\}/);
    expect(agentBlock).toMatch(
      /- OTEL_EXPORTER_OTLP_ENDPOINT=\$\{OTEL_EXPORTER_OTLP_ENDPOINT:-http:\/\/otel-collector:4318\}/
    );
    expect(agentBlock).toMatch(/- OTEL_SERVICE_NAME=agent-service/);
    // The fluentd anchor stays: container logs reach VictoriaLogs
    // unconditionally (the existing pin, re-asserted on the same block).
    expect(agentBlock).toMatch(/logging: \*fluent-logging/);
  });

  test('the source default and the compose name agree', () => {
    expect(appSource).toMatch(/SERVICE_NAME = "agent-service"/);
    expect(appSource).toMatch(/setup_tracing\(SERVICE_NAME\)/);
    expect(agentBlock).toMatch(/OTEL_SERVICE_NAME=agent-service/);
  });

  test('the outbound hops are instrumented behind the observability gate', () => {
    // W3C propagation on every outbound hop: httpx (the model endpoint, the
    // TEI calls) and requests (the doc-repo / okf-server adapters).
    expect(tracingSource).toMatch(/HTTPXClientInstrumentor/);
    expect(tracingSource).toMatch(/RequestsInstrumentor/);
    // Behind the SINGLE gate: the instrumentors are installed inside
    // setup_tracing, which no-ops unless ENABLE_OBSERVABILITY is "1" — the
    // install sites must come after the gate check.
    const gate = tracingSource.indexOf('ENABLE_OBSERVABILITY');
    const httpxInstall = tracingSource.indexOf('HTTPXClientInstrumentor().instrument()');
    const requestsInstall = tracingSource.indexOf('RequestsInstrumentor().instrument()');
    expect(gate).toBeGreaterThan(-1);
    expect(httpxInstall).toBeGreaterThan(gate);
    expect(requestsInstall).toBeGreaterThan(gate);
  });

  test('the outbound instrumentation pins are in the audited tree', () => {
    const requirements = fs.readFileSync(path.join(AGENT_DIR, 'requirements.txt'), 'utf-8');
    expect(requirements).toMatch(/^opentelemetry-instrumentation-httpx==0\.66b2$/m);
    expect(requirements).toMatch(/^opentelemetry-instrumentation-requests==0\.66b2$/m);
  });
});

describe('the CI lanes install the pinned trees, not a floating pin list', () => {
  // The licence AUDIT is not enforced here any more (issue #2182: GitLab
  // License Compliance carries it, on the licences the dependency scan
  // reports). What stays is the lane's SHAPE: it installs the pinned tree,
  // so the suite runs against the tree the image ships — a lane naming its
  // own versions would test something the image does not carry.
  test('the CI lanes install the pinned trees, not a floating pin list', () => {
    const ci = fs.readFileSync(CI_PATH, 'utf-8');
    // The lane block only: the repository's other lanes pin their own test
    // dependencies, and this gate is about the agent service's own surface.
    const lane = jobBlock(ci, 'test:agent-service');

    expect(lane).toMatch(/-r components\/agent-service\/requirements-test\.txt/);
    // No dependency pinned outside the audited tree sneaks back into the lane.
    expect(lane).not.toMatch(/httpx==/);
    expect(lane).not.toMatch(/pytest==/);
  });

  test('the shared integration lane installs the pinned integration subset', () => {
    // The Python suites run inside test:integration (node:22-alpine) with
    // requirements-integration.txt (#3022): exact pins for the packages the
    // integration collection actually imports. Every pin must also live in
    // the audited trees (requirements.txt / requirements-test.txt): the
    // subset can never carry a version the unit lane or the image does not
    // ship.
    const ci = fs.readFileSync(CI_PATH, 'utf-8');
    const lane = jobBlock(ci, 'test:integration');
    expect(lane).toMatch(/-r components\/agent-service\/requirements-integration\.txt/);

    const readPins = (file) => {
      const pins = new Map();
      for (const line of fs.readFileSync(path.join(AGENT_DIR, file), 'utf-8').split('\n')) {
        const match = line.match(/^([A-Za-z0-9._-]+)==(\S+)$/);
        if (match) pins.set(match[1].toLowerCase().replace(/_/g, '-'), match[2]);
      }
      return pins;
    };
    const runtime = readPins('requirements.txt');
    const tests = readPins('requirements-test.txt');
    // The compiled test lock must carry every runtime pin unchanged.
    for (const [name, version] of runtime) {
      expect({ name, testVersion: tests.get(name) }).toEqual({ name, testVersion: version });
    }
    const pins = fs
      .readFileSync(path.join(AGENT_DIR, 'requirements-integration.txt'), 'utf-8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
    expect(pins.length).toBeGreaterThanOrEqual(15);
    for (const line of pins) {
      const match = line.match(/^([A-Za-z0-9._-]+)==([A-Za-z0-9._+!-]+)$/);
      expect({ line, pinned: Boolean(match) }).toEqual({ line, pinned: true });
      const [, name, version] = match;
      const key = name.toLowerCase().replace(/_/g, '-');
      const audited = runtime.has(key) ? runtime.get(key) : tests.get(key);
      expect({ name, version }).toEqual({ name, version: audited });
    }
  });
});

describe('agentic activation wiring on the BFF container', () => {
  let backendBlock;
  let backendEnvVars;
  let envDocumented;

  beforeAll(() => {
    const composeText = fs.readFileSync(COMPOSE_PATH, 'utf-8');
    backendBlock = parseComposeServiceBlock(composeText, 'backend');
    backendEnvVars = parseComposeServiceContracts(COMPOSE_PATH).find((s) => s.service === 'backend').envVars;
    envDocumented = parseEnvTemplate(ENV_PATH).documented;
  });

  test('the backend container receives AGENT_SERVICE_URL and no AGENT_ENABLED switch', () => {
    // Guards the wiring the shared query routing helper needs: a variable
    // absent from the service's environment block is unreachable by the
    // container. #3142: the agentic path is the only answering path, so
    // no activation flag remains and the URL default names the documented
    // topology.
    expect(backendEnvVars).toContain('AGENT_SERVICE_URL');
    expect(backendEnvVars).toContain('CHAT_STREAMING_ENABLED');
    expect(backendEnvVars).not.toContain('AGENT_ENABLED');
    expect(backendBlock).not.toMatch(/- AGENT_ENABLED=/);
    expect(backendBlock).toMatch(/- AGENT_SERVICE_URL=\$\{AGENT_SERVICE_URL:-http:\/\/agent-service:8010\}/);
    expect(backendBlock).toMatch(/- CHAT_STREAMING_ENABLED=\$\{CHAT_STREAMING_ENABLED:-\}/);
  });

  test('the env template documents the routing target as an optional override', () => {
    const documented = envDocumented.find((entry) => entry.name === 'AGENT_SERVICE_URL');
    expect(documented).toBeDefined();
    expect(documented.value).toBe('http://agent-service:8010');
    // The ansible channel renders the same knob (the pair rides together —
    // the flag and its target must never half-wire on one deployment
    // channel).
    const envJ2 = fs.readFileSync(ENV_J2_PATH, 'utf-8');
    expect(envJ2).toMatch(/AGENT_SERVICE_URL=\{\{ agent_service_url \| default\('http:\/\/agent-service:8010'\) \}\}/);
    const groupVars = fs.readFileSync(GROUP_VARS_PATH, 'utf-8');
    expect(groupVars).toMatch(/^agent_service_url: "http:\/\/agent-service:8010"$/m);
  });
});

describe('the agent tool catalog is declared, mounted and seeded', () => {
  test('the env template documents the catalog path', () => {
    const env = parseEnvTemplate(ENV_PATH);
    const documented = env.documented.find((entry) => entry.name === 'AGENT_TOOL_CATALOG_PATH');

    expect(documented).toBeDefined();
    expect(documented.value).toBe('/app/config/tool-catalog.json');
  });

  test('the compose block forwards the knob and mounts the catalog read-only', () => {
    const composeText = fs.readFileSync(COMPOSE_PATH, 'utf-8');
    const block = parseComposeServiceBlock(composeText, 'agent-service');

    expect(block).toMatch(/AGENT_TOOL_CATALOG_PATH=\$\{AGENT_TOOL_CATALOG_PATH:-\/app\/config\/tool-catalog\.json\}/);
    // Read-only: the service reads the catalog, it never writes it.
    expect(block).toMatch(/\.\/configs\/agent\/tool-catalog\.json:\/app\/config\/tool-catalog\.json:ro/);
  });

  test('the ansible deployment renders the knob and seeds the file', () => {
    const envJ2 = fs.readFileSync(ENV_J2_PATH, 'utf-8');
    expect(envJ2).toMatch(
      /AGENT_TOOL_CATALOG_PATH=\{\{ agent_tool_catalog_path \| default\('\/app\/config\/tool-catalog\.json'\) \}\}/
    );

    const groupVars = fs.readFileSync(GROUP_VARS_PATH, 'utf-8');
    expect(groupVars).toMatch(/^agent_tool_catalog_path: "\/app\/config\/tool-catalog\.json"$/m);

    // The node must carry the file: the bind mount's source has to exist
    // there (swarmkit silently creates a missing bind source ROOT-owned).
    // The assertion is ANCHORED, not a substring: the var must be defined
    // INSIDE the "Define deploy files" task's vars: mapping (a definition
    // anywhere else is swallowed by the union's | default([]) — silently,
    // with no error), the union must name it, and the gating must be the
    // swarm activation flag.
    const deploy = fs.readFileSync(path.join(ROOT, 'deploy/ansible/deploy.yml'), 'utf-8');
    const taskMatch = deploy.match(/- name: Define deploy files\n(?:(?!- name:)[\s\S])*/);
    expect(taskMatch).not.toBeNull();
    const task = taskMatch[0];
    const varsMatch = task.match(/vars:\n(?:(?!- name:)[\s\S])*/);
    expect(varsMatch).not.toBeNull();
    expect(varsMatch[0]).toMatch(/_deploy_files_agent: \[\{'src': 'configs\/agent\/tool-catalog\.json'/);
    // #3142: the catalog is always seeded — no activation switch.
    expect(varsMatch[0]).not.toMatch(/agent_enabled/);
    expect(task).toMatch(/union\(_deploy_files_agent \| default\(\[\]\)\)/);
  });

  test('the shipped catalog exists and parses (the mount subject)', () => {
    // The CONTENT contract (version, names, the six fields per entry) is
    // owned by the loader-side Python pin — this gate owns what the compose
    // mount consumes: the file exists and is valid JSON.
    const catalogPath = path.join(ROOT, 'configs', 'agent', 'tool-catalog.json');
    expect(fs.existsSync(catalogPath)).toBe(true);
    expect(() => JSON.parse(fs.readFileSync(catalogPath, 'utf-8'))).not.toThrow();
  });
});

describe('the web-search egress is deployed behind the pii service', () => {
  let composeText;
  let searxngBlock;
  let searxngContract;
  let piiContract;
  let agentBlock;
  let envDocumented;

  beforeAll(() => {
    composeText = fs.readFileSync(COMPOSE_PATH, 'utf-8');
    searxngBlock = parseComposeServiceBlock(composeText, 'searxng');
    const contracts = parseComposeServiceContracts(COMPOSE_PATH);
    searxngContract = contracts.find((entry) => entry.service === 'searxng');
    piiContract = contracts.find((entry) => entry.service === 'pii-service');
    agentBlock = parseComposeServiceBlock(composeText, 'agent-service');
    envDocumented = parseEnvTemplate(ENV_PATH).documented;
  });

  test('the searxng service ships unmodified, internal and parked', () => {
    expect(searxngBlock).not.toBeNull();
    // The unmodified upstream image, PINNED — never latest.
    expect(searxngBlock).toMatch(/image: searxng\/searxng:2026\.11\.23-a7163d091/);
    // Internal only: no host port, no gateway route.
    expect(searxngBlock).not.toMatch(/^\s*ports:/m);
    // Least privilege, the file's convention for every sidecar.
    expect(searxngBlock).toMatch(/cap_drop:\s*\n\s*- ALL/);
    expect(searxngBlock).toMatch(/no-new-privileges:true/);
    expect(searxngBlock).toMatch(/logging: \*fluent-logging/);
  });

  test('the searxng activation is the DARK pair', () => {
    // The okf-server/certbot/agent-service shape: the profile keeps it out
    // of a plain compose up; the replicas gate is the swarm-side activation
    // (Swarm ignores profiles).
    expect(searxngContract.profiles).toEqual(['agent']);
    expect(searxngContract.replicas).toBe('${AGENT_WEB_SEARCH_ENABLED:-0}');
    // The JSON API's settings file — the mount an enabled-but-unseeded
    // deployment would silently boot without (a bind mount never falls
    // back to image contents).
    expect(searxngBlock).toMatch(/\.\/configs\/agent\/searxng-settings\.yml:\/etc\/searxng\/settings\.yml:ro/);
    expect(searxngBlock).toMatch(/healthcheck:/);
  });

  test('the shipped settings file turns the json format on', () => {
    const settings = fs.readFileSync(path.join(ROOT, 'configs/agent/searxng-settings.yml'), 'utf-8');
    expect(settings).toMatch(/use_default_settings: true/);
    expect(settings).toMatch(/formats:\s*\n\s*- html\s*\n\s*- json\s*\n/);
  });

  test('the pii service leaves the park through the derived flag', () => {
    // The profiles widen (okf keeps the OKF posture, agent adds the web-search
    // one) and the replicas gate is the DERIVED variable — no longer OKF_ENABLED
    // directly (the raw-compose OKF deployment contract changes with this).
    // The gate is NESTED: the derived knob wins, then the OKF pillar, then the
    // agent's web search (the query is redacted through the pii-service, so a
    // web-search deployment runs it), so a raw-compose deployment that sets
    // OKF_ENABLED=1 or AGENT_WEB_SEARCH_ENABLED=1 keeps its sidecar instead of
    // parking it and failing every OKF publish or web redaction closed.
    expect(piiContract.profiles).toEqual(['okf', 'agent']);
    expect(piiContract.replicas).toBe('${PII_SERVICE_ENABLED:-${OKF_ENABLED:-${AGENT_WEB_SEARCH_ENABLED:-0}}}');
  });

  test('the env template documents the knob pair and the two activation flags', () => {
    const pair = Object.fromEntries(
      ['AGENT_SEARXNG_URL', 'PII_SERVICE_URL', 'AGENT_WEB_SEARCH_ENABLED', 'PII_SERVICE_ENABLED'].map((name) => [
        name,
        envDocumented.find((entry) => entry.name === name)
      ])
    );
    for (const name of Object.keys(pair)) {
      expect(pair[name]).toBeDefined();
    }
    expect(pair.AGENT_SEARXNG_URL.value).toBe('http://searxng:8080');
    expect(pair.PII_SERVICE_URL.value).toBe('http://pii-service:8000');
    expect(pair.AGENT_WEB_SEARCH_ENABLED.value).toBe('1');
    expect(pair.PII_SERVICE_ENABLED.value).toBe('1');
  });

  test('the agent-service container receives the knob pair', () => {
    // A variable absent from the service's environment block is unreachable
    // by the container — the half-wired 503 would be unreachable with it.
    expect(agentBlock).toMatch(/- AGENT_SEARXNG_URL=\$\{AGENT_SEARXNG_URL:-\}/);
    expect(agentBlock).toMatch(/- PII_SERVICE_URL=\$\{PII_SERVICE_URL:-\}/);
  });

  test('the ansible deployment renders the knobs, derives the flag and seeds the settings file', () => {
    const envJ2 = fs.readFileSync(ENV_J2_PATH, 'utf-8');
    expect(envJ2).toMatch(/AGENT_SEARXNG_URL=\{\{ agent_searxng_url \| default\(''\) \}\}/);
    // The ONE PII_SERVICE_URL render is the okf-server's line 294, UNCHANGED —
    // the agent container drinks it through compose interpolation. A second
    // render with default('') (or a pii_service_url group var at "") would
    // flip this line to EMPTY (jinja's default fires on undefined only).
    expect(envJ2).toMatch(/PII_SERVICE_URL=\{\{ pii_service_url \| default\('http:\/\/pii-service:8000'\) \}\}/);
    expect(envJ2).toMatch(
      /AGENT_WEB_SEARCH_ENABLED=\{\{ agent_web_search_enabled \| default\('0'\) \| string \| trim \}\}/
    );
    // The DERIVATION, not a passthrough: the pii service runs when EITHER
    // consumer needs it — the OKF pillar or the agent's web search.
    expect(envJ2).toMatch(
      /PII_SERVICE_ENABLED=\{\{ '1' if \(okf_enabled \| default\('0'\) \| string \| trim\) == '1' or \(agent_web_search_enabled \| default\('0'\) \| string \| trim\) == '1' else '0' \}\}/
    );

    const groupVars = fs.readFileSync(GROUP_VARS_PATH, 'utf-8');
    expect(groupVars).toMatch(/^agent_web_search_enabled: "0"$/m);
    expect(groupVars).toMatch(/^agent_searxng_url: ""$/m);
    // pii_service_url is deliberately ABSENT from group_vars — a definition,
    // even at "", would flip env.j2 line 294's default to an empty render.
    expect(groupVars).not.toMatch(/^pii_service_url:/m);

    // The seeded file, ANCHORED (the tool-catalog gate's pattern): the var
    // must be defined INSIDE the "Define deploy files" task's vars: mapping
    // (a definition anywhere else is swallowed by the union's | default([])
    // — silently), the union must name it, and the gating must be the
    // web-search flag.
    const deploy = fs.readFileSync(path.join(ROOT, 'deploy/ansible/deploy.yml'), 'utf-8');
    const taskMatch = deploy.match(/- name: Define deploy files\n(?:(?!- name:)[\s\S])*/);
    expect(taskMatch).not.toBeNull();
    const task = taskMatch[0];
    const varsMatch = task.match(/vars:\n(?:(?!- name:)[\s\S])*/);
    expect(varsMatch).not.toBeNull();
    expect(varsMatch[0]).toMatch(/_deploy_files_searxng: "[^"]*configs\/agent\/searxng-settings\.yml[^"]*"/);
    expect(varsMatch[0]).toMatch(/agent_web_search_enabled \| default\('0'\) \| string \| trim\) == '1'/);
    expect(task).toMatch(/union\(_deploy_files_searxng \| default\(\[\]\)\)/);
  });

  test('a catalog that declares web_search requires the deployed infrastructure', () => {
    // THE CONSISTENCY GATE. The shipped catalog declares no web entry, so the
    // branch is armed but not taken today; the day the catalog (shipped or
    // an operator's committed copy) declares a web_search entry, the
    // searxng service and the documented knobs must exist with it — the
    // declaration and the infrastructure move together or the deployment
    // lies about what it serves.
    const requireInfrastructureFor = (catalog) => {
      const declaresWeb = catalog.tools.some((entry) => entry.name === 'web_search' || entry.source === 'web');
      expect(searxngBlock).not.toBeNull(); // asserted either way: the service ships
      if (!declaresWeb) {
        return;
      }
      expect(searxngBlock).toMatch(/image: searxng\/searxng:/);
      for (const name of ['AGENT_SEARXNG_URL', 'PII_SERVICE_URL']) {
        expect(envDocumented.find((entry) => entry.name === name)).toBeDefined();
      }
    };

    // The SHIPPED posture: no web entry — the rule's branch is
    // not taken, and the searxng service still ships (the catalog's CONTENT
    // contract stays owned by the loader-side Python pin).
    const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, 'configs/agent/tool-catalog.json'), 'utf-8'));
    requireInfrastructureFor(shipped);

    // The FIXTURE: a catalog that DOES declare a web entry — the rule's
    // branch, exercised here against the real files so it is a live gate
    // and not one that never ran.
    requireInfrastructureFor({
      version: 2,
      tools: [
        { name: 'search_knowledge', source: 'document', egress: 'internal' },
        { name: 'web_search', source: 'web', egress: 'open_web' }
      ]
    });
  });
});

describe('the mock-scheduler sidecar and the agent MCP knob', () => {
  let mockBlock;
  let mockContract;
  let agentBlock;
  let envDocumented;
  let envJ2;
  let groupVars;

  beforeAll(() => {
    const composeText = fs.readFileSync(COMPOSE_PATH, 'utf-8');
    mockBlock = parseComposeServiceBlock(composeText, 'mock-scheduler');
    mockContract = parseComposeServiceContracts(COMPOSE_PATH).find((entry) => entry.service === 'mock-scheduler');
    agentBlock = parseComposeServiceBlock(composeText, 'agent-service');
    envDocumented = parseEnvTemplate(ENV_PATH).documented;
    envJ2 = fs.readFileSync(ENV_J2_PATH, 'utf-8');
    groupVars = fs.readFileSync(GROUP_VARS_PATH, 'utf-8');
  });

  test('the mock-scheduler service is always-on, internal and hardened', () => {
    expect(mockBlock).not.toBeNull();
    // #3142: no profile, no activation switch — one replica by default.
    // Consumption is the URL knob's decision, not the service's presence.
    expect(mockContract.profiles).toEqual([]);
    expect(mockContract.replicas).toBe('1');
    // Internal only: no host port, no gateway route.
    expect(mockBlock).not.toMatch(/^\s*ports:/m);
    // Least privilege, the file's convention for every Python sidecar.
    expect(mockBlock).toMatch(/cap_drop:\s*\n\s*- ALL/);
    expect(mockBlock).toMatch(/no-new-privileges:true/);
    expect(mockBlock).toMatch(/logging: \*fluent-logging/);
    // Non-root: the image's runtime user is pinned at compose level too
    // (the Dockerfile USER is the numeric source of truth).
    expect(mockBlock).toMatch(/user: "10001:10001"/);
    // Built from its own sovereign component (never the agent-service's
    // heavier tree); the healthcheck is the TCP probe (/mcp is a JSON-RPC
    // endpoint — no honest single-URL 200 probe exists).
    expect(mockBlock).toMatch(/context: components\/mock-scheduler\//);
    expect(mockBlock).toMatch(/healthcheck:/);
    expect(mockBlock).toMatch(/create_connection/);
  });

  test('the agent-service container receives the scheduler knob', () => {
    // A variable absent from the service's environment block is unreachable
    // by the container; an unset one costs the catalog's scheduler entries
    // at startup (the loud ERROR names the knob) — the compose default
    // stays EMPTY, so the shipped posture serves without the mock.
    expect(agentBlock).toMatch(/- AGENT_MCP_SERVER_SCHEDULER_URL=\$\{AGENT_MCP_SERVER_SCHEDULER_URL:-\}/);
  });

  test('the knob carries the documentation-channel coverage (env, env.j2, group_vars — the compose leg is the sibling pin)', () => {
    // The web-search knob pattern: the four deployment channels move
    // TOGETHER — a knob half-wired on one channel is a deployment whose
    // channels disagree about what the agent could serve. Unconditional:
    // the knob's wiring does not depend on the catalog's content — the
    // catalog's own content contract is the loader-side Python pin.
    const documented = envDocumented.find((entry) => entry.name === 'AGENT_MCP_SERVER_SCHEDULER_URL');
    expect(documented).toBeDefined();
    expect(documented.value).toBe('');
    expect(envJ2).toMatch(/AGENT_MCP_SERVER_SCHEDULER_URL=\{\{ agent_mcp_server_scheduler_url \| default\(''\) \}\}/);
    expect(groupVars).toMatch(/^agent_mcp_server_scheduler_url: ""$/m);
  });
});

describe('the pause lifetime knob', () => {
  let agentBlock;
  let envDocumented;
  let envJ2;
  let groupVars;

  beforeAll(() => {
    const composeText = fs.readFileSync(COMPOSE_PATH, 'utf-8');
    agentBlock = parseComposeServiceBlock(composeText, 'agent-service');
    envDocumented = parseEnvTemplate(ENV_PATH).documented;
    envJ2 = fs.readFileSync(ENV_J2_PATH, 'utf-8');
    groupVars = fs.readFileSync(GROUP_VARS_PATH, 'utf-8');
  });

  test('AGENT_PAUSE_TTL reaches the container and carries the documentation-channel coverage', () => {
    // The four deployment channels move TOGETHER (the scheduler-knob
    // pattern): a knob half-wired on one channel is a deployment whose
    // channels disagree about how long a pause lives. The compose default
    // ships 86400 — the service's own tolerant-read default — and the
    // lifetime is consumed AT MINT: the resume validates against the
    // CONTINUATION's carried value, so a knob change never strands a
    // live pause.
    expect(agentBlock).toMatch(/- AGENT_PAUSE_TTL=\$\{AGENT_PAUSE_TTL:-86400\}/);
    const documented = envDocumented.find((entry) => entry.name === 'AGENT_PAUSE_TTL');
    expect(documented).toBeDefined();
    expect(documented.value).toBe('86400');
    expect(envJ2).toMatch(/AGENT_PAUSE_TTL=\{\{ agent_pause_ttl \| default\('86400'\) \}\}/);
    expect(groupVars).toMatch(/^agent_pause_ttl: "86400"$/m);
  });
});

describe('the pause secret knob', () => {
  let agentBlock;
  let envDocumented;
  let envJ2;
  let groupVars;

  beforeAll(() => {
    const composeText = fs.readFileSync(COMPOSE_PATH, 'utf-8');
    agentBlock = parseComposeServiceBlock(composeText, 'agent-service');
    envDocumented = parseEnvTemplate(ENV_PATH).documented;
    envJ2 = fs.readFileSync(ENV_J2_PATH, 'utf-8');
    groupVars = fs.readFileSync(GROUP_VARS_PATH, 'utf-8');
  });

  test('AGENT_PAUSE_SECRET reaches the container fail-closed across the four deployment channels', () => {
    // The four deployment channels move TOGETHER (the scheduler-knob
    // pattern). The knob is FAIL-CLOSED by design: the EMPTY shipped
    // default keeps the pause path dark — the core's mint and resume
    // refuse naming AGENT_PAUSE_SECRET while it is unset, because an
    // unsigned continuation is a forgeable client-held blob. The pins
    // therefore assert the EMPTY default on every channel (not a value):
    // a channel that ships a default value would silently turn the pause
    // path on for venues that never chose a secret.
    expect(agentBlock).toMatch(/- AGENT_PAUSE_SECRET=\$\{AGENT_PAUSE_SECRET:-\}/);
    const documented = envDocumented.find((entry) => entry.name === 'AGENT_PAUSE_SECRET');
    expect(documented).toBeDefined();
    expect(documented.value).toBe('');
    expect(envJ2).toMatch(/AGENT_PAUSE_SECRET=\{\{ agent_pause_secret \| default\(''\) \}\}/);
    expect(groupVars).toMatch(/^agent_pause_secret: ""$/m);
  });
});

describe('the admission lane knobs are declared in the deployment surface', () => {
  let agentEnvRows;
  let envDocumented;
  let envJ2Vars;
  let groupVars;
  let configPy;
  let laneKnobs;

  beforeAll(() => {
    const composeText = fs.readFileSync(COMPOSE_PATH, 'utf-8');
    // A commented-out row documents nothing the deployment passes: the
    // block's comment lines must go before the env rows are matched, or a
    // stale commented row would satisfy the gate while the live row drifts.
    agentEnvRows = stripCommentLines(parseComposeServiceBlock(composeText, 'agent-service'));
    envDocumented = parseEnvTemplate(ENV_PATH).documented;
    envJ2Vars = parseAnsibleEnvVars(fs.readFileSync(ENV_J2_PATH, 'utf-8'));
    groupVars = fs.readFileSync(GROUP_VARS_PATH, 'utf-8');
    // A commented-out statement is not code: it reads nothing. The scan is
    // textual, so the comment lines must go before the reads are found.
    configPy = stripCommentLines(fs.readFileSync(path.join(AGENT_DIR, 'agent/config.py'), 'utf-8'));
    laneKnobs = parseLaneKnobs(configPy);
  });

  test('every lane knob the code names carries a parsed default', () => {
    // The knob SET comes from the THIRD artifact — the port's own config
    // module — never from a hand-written list: a knob the code reads but
    // no deployment file declares runs the code default with no way for an
    // operator to size it out-of-band (#2271). Deriving the set means a
    // lane knob added to the code fails this gate until the deployment
    // declares it — and a knob read through a shape the parser does not
    // know fails it too, instead of passing vacuously.
    const named = [...new Set([...configPy.matchAll(/['"](AGENT_LANE_[A-Z_]+)['"]/g)].map((match) => match[1]))].sort();
    expect(named.length).toBeGreaterThan(0);
    expect(named).toEqual([...laneKnobs.keys()].sort());
  });

  test('every lane knob reaches the container and the deployment channels', () => {
    // The four deployment channels move TOGETHER (the pause-knob pattern):
    // a knob half-wired on one channel is a deployment whose channels
    // disagree about how many runs may be admitted at once. The default
    // each channel carries is the CODE's own — the deployment declares
    // what the service does today, and the operator sizes the lane where
    // the lane is configured. A deployment advertising a default the code
    // does not use misleads the operator, so the two are compared here
    // rather than each restated by hand.
    const problems = [];
    for (const [name, value] of laneKnobs) {
      const snake = name.toLowerCase();
      const literal = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (!new RegExp(`^\\s*- ${name}=\\$\\{${name}:-${literal}\\}\\s*(?:#.*)?$`, 'm').test(agentEnvRows)) {
        problems.push(`compose: the agent-service block does not pass ${name} with the default ${value}`);
      }
      const documented = envDocumented.find((entry) => entry.name === name);
      if (!documented) {
        problems.push(`env template: ${name} is not documented`);
      } else if (documented.value !== value) {
        problems.push(`env template: ${name} is documented as ${documented.value}, the code default is ${value}`);
      }
      const emitted = envJ2Vars[name];
      if (!emitted) {
        problems.push(`env.j2: ${name} is not rendered`);
      } else if (emitted.count !== 1) {
        problems.push(`env.j2: ${name} is emitted ${emitted.count}x (last-wins shadowing)`);
      } else if (emitted.default !== value) {
        problems.push(`env.j2: ${name} renders ${emitted.default}, the code default is ${value}`);
      }
      if (!new RegExp(`^${snake}: "${literal}"\\s*(?:#.*)?$`, 'm').test(groupVars)) {
        problems.push(`group_vars: ${snake} is not declared with the default ${value}`);
      }
    }
    expect(problems).toEqual([]);
  });
});

describe('the run store knobs (#2409)', () => {
  let agentBlock;
  let envDocumented;
  let envJ2;
  let groupVars;

  beforeAll(() => {
    const composeText = fs.readFileSync(COMPOSE_PATH, 'utf-8');
    agentBlock = parseComposeServiceBlock(composeText, 'agent-service');
    envDocumented = parseEnvTemplate(ENV_PATH).documented;
    envJ2 = fs.readFileSync(ENV_J2_PATH, 'utf-8');
    groupVars = fs.readFileSync(GROUP_VARS_PATH, 'utf-8');
  });

  test('AGENT_AUDIT_KEY reaches the container fail-closed across the four deployment channels', () => {
    // The audit rows' digest, MAC and encrypted-argument key (ADR-018 R9).
    // REQUIRED at the config load — a run whose evidence cannot be keyed
    // is refused — and the EMPTY shipped default is what every channel
    // ships: the operator's per-venue secret is what turns the audit on,
    // never a repo default. The env template declares it as an ACTIVE row
    // beside AGENT_ARANGO_PASSWORD (the agent tier is always on), so
    // `cp env .env` puts the empty secret in front of the operator; a
    // commented row would read as an optional knob.
    expect(agentBlock).toMatch(/- AGENT_AUDIT_KEY=\$\{AGENT_AUDIT_KEY:-\}/);
    const declared = parseEnvTemplate(ENV_PATH).variables;
    const auditKey = declared.find((entry) => entry.name === 'AGENT_AUDIT_KEY');
    const storePassword = declared.find((entry) => entry.name === 'AGENT_ARANGO_PASSWORD');
    expect(auditKey).toBeDefined();
    expect(auditKey.value).toBe('');
    expect(storePassword).toBeDefined();
    expect(declared.indexOf(auditKey)).toBe(declared.indexOf(storePassword) + 1);
    expect(envJ2).toMatch(/AGENT_AUDIT_KEY=\{\{ agent_audit_key \| default\(''\) \}\}/);
    expect(groupVars).toMatch(/^agent_audit_key: ""$/m);
  });

  test('the Ansible vault assert judges each agent secret by what env.j2 renders', () => {
    // The agent tier is always on and the agent service refuses an empty
    // audit key or store password at runtime. The assert therefore judges
    // the value the .env row will carry, as trimmed text. A null value
    // renders an EMPTY row but reads as the text "None" inside an
    // expression, so the assert refuses it explicitly (`is not none`);
    // without that the deploy passes and the refusal waits for runtime:
    // the migrate one-shot fails on an empty store password, and every run
    // answers 503 on an empty audit key. The expected text is pinned line
    // for line, so a change to either predicate fails here.
    const deploy = fs.readFileSync(path.join(ROOT, 'deploy/ansible/deploy.yml'), 'utf-8');
    const vaultAssert = deploy.split('- name: Validate required vault variables')[1].split('- name:')[0];
    // Comment lines are dropped first: a condition that is commented out is
    // not asserted, and must not satisfy the pin.
    const conditions = vaultAssert
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    for (const secret of ['agent_audit_key', 'agent_arango_password']) {
      // The row the service reads is rendered from the same variable.
      expect(envJ2).toMatch(new RegExp(`^${secret.toUpperCase()}=\\{\\{ ${secret} \\| default\\(''\\) \\}\\}$`, 'm'));
      expect(conditions).toContain(
        `- ${secret} is defined and ${secret} is not none and ${secret} | trim | length > 0`
      );
    }
  });

  test('AGENT_RUN_RETENTION_DAYS ships the 90-day default across the four deployment channels', () => {
    // ADR-018 T10: the audit, the run record and the usage ledger expire
    // at the same figure by default; a deployment that reports cost over a
    // longer window raises it.
    expect(agentBlock).toMatch(/- AGENT_RUN_RETENTION_DAYS=\$\{AGENT_RUN_RETENTION_DAYS:-90\}/);
    const documented = envDocumented.find((entry) => entry.name === 'AGENT_RUN_RETENTION_DAYS');
    expect(documented).toBeDefined();
    expect(documented.value).toBe('90');
    expect(envJ2).toMatch(/AGENT_RUN_RETENTION_DAYS=\{\{ agent_run_retention_days \| default\('90'\) \}\}/);
    expect(groupVars).toMatch(/^agent_run_retention_days: "90"$/m);
  });
});

describe('the reference budget ships the same sizing on every deployment channel', () => {
  let agentBlock;
  let envDocumented;
  let envJ2;
  let envJ2Vars;
  let groupVars;

  beforeAll(() => {
    const composeText = fs.readFileSync(COMPOSE_PATH, 'utf-8');
    // A commented-out row documents nothing the deployment passes: the
    // block's comment lines must go before the rows are matched, or a
    // stale commented row would satisfy the gate while the live row
    // drifts — and the knob would never reach the container (the reader
    // is fail-closed: every agentic run answers 503 naming it).
    agentBlock = stripCommentLines(parseComposeServiceBlock(composeText, 'agent-service'));
    envDocumented = parseEnvTemplate(ENV_PATH).documented;
    envJ2 = fs.readFileSync(ENV_J2_PATH, 'utf-8');
    envJ2Vars = parseAnsibleEnvVars(envJ2);
    groupVars = fs.readFileSync(GROUP_VARS_PATH, 'utf-8');
  });

  // The deployment carries the budget (#3127 Phase 1): the agentic path is
  // the default answering path, so a deployment that sizes nothing must
  // still answer — and the run surface reads its knobs fail-closed (the
  // code invents no number). The FOUR channels (the compose block, the env
  // template, the ansible env template and the ansible group_vars) must
  // agree on the size: a venue that reads a different budget runs
  // different runs, with every other gate green.
  const BUDGET = [
    ['AGENT_RUN_MAX_STEPS', 'agent_run_max_steps', '8'],
    ['AGENT_RUN_MAX_MODEL_CALLS', 'agent_run_max_model_calls', '12'],
    ['AGENT_RUN_MAX_TOOL_CALLS', 'agent_run_max_tool_calls', '12'],
    ['AGENT_RUN_MAX_TOTAL_TOKENS', 'agent_run_max_total_tokens', '30000'],
    ['AGENT_RUN_MAX_EVIDENCE_BYTES', 'agent_run_max_evidence_bytes', '200000'],
    ['AGENT_RUN_MAX_WALL_CLOCK_SECONDS', 'agent_run_max_wall_clock_seconds', '240'],
    ['AGENT_TOOL_TIMEOUT_MS', 'agent_tool_timeout_ms', '30000'],
    ['AGENT_TOOL_MAX_RESULTS', 'agent_tool_max_results', '10'],
    ['AGENT_TOOL_MAX_RESULT_BYTES', 'agent_tool_max_result_bytes', '50000'],
    ['AGENT_VERDICT_JUDGE_TIMEOUT_MS', 'agent_verdict_judge_timeout_ms', '30000']
  ];

  test('every budget knob carries the same size on the four deployment channels', () => {
    for (const [name, ansibleName, value] of BUDGET) {
      // The compose row's own default, read through the SHARED row
      // contract — one copy of the row's shape, never two. The row must
      // also read the knob's OWN host variable (`sameTarget`): a row
      // piped from another knob's variable takes that knob's value, and
      // no other gate sees it (the env-template row of a commented knob
      // is absent from the cross-reference).
      const shipped = agentBlock.match(composeAgentRow(name, { sameTarget: true }));
      expect(shipped).not.toBeNull();
      expect(shipped[1]).toBe(value);
      const documented = envDocumented.find((entry) => entry.name === name);
      expect(documented).toBeDefined();
      expect(documented.value).toBe(value);
      // The env.j2 row's default, read through the SHARED ansible parser
      // (its count catches a last-wins shadowing); the row's SHAPE and
      // its BINDING to the group_vars name are asserted here, because
      // that link is what carries the operator's override to the
      // container, and the parser reads a default out of any row.
      const emitted = envJ2Vars[name];
      expect(emitted).toBeDefined();
      expect(emitted.count).toBe(1);
      expect(emitted.default).toBe(value);
      expect(envJ2).toMatch(new RegExp(`${name}=\\{\\{ ${ansibleName} \\| default\\('${emitted.default}'\\) \\}\\}`));
      expect(groupVars).toMatch(new RegExp(`^${ansibleName}: "${value}"$`, 'm'));
    }
  });

  test('the runtime id carries the same name on the four deployment channels', () => {
    // The runtime the deployment serves must match the IMAGE it pulls:
    // the base image serves the reference loop, a variant build serves its
    // harness. A channel that names another runtime serves a runtime the
    // image does not carry — the service refuses at startup, naming the
    // dependency it misses.
    const shipped = agentBlock.match(composeAgentRow('AGENT_RUNTIME_ID', { sameTarget: true }));
    expect(shipped).not.toBeNull();
    expect(shipped[1]).toBe('custom-minimal-loop');
    const documented = envDocumented.find((entry) => entry.name === 'AGENT_RUNTIME_ID');
    expect(documented).toBeDefined();
    expect(documented.value).toBe('custom-minimal-loop');
    const emitted = envJ2Vars.AGENT_RUNTIME_ID;
    expect(emitted).toBeDefined();
    expect(emitted.count).toBe(1);
    expect(emitted.default).toBe('custom-minimal-loop');
    // The row's SHAPE — the ansible binding, the cast and the trim — is
    // the parser's blind spot, so it is asserted here; the VALUE is the
    // parser's business.
    expect(envJ2).toMatch(/AGENT_RUNTIME_ID=\{\{ agent_runtime_id \| default\('[^']+'\) \| string \| trim \}\}/);
    expect(groupVars).toMatch(/^agent_runtime_id: "custom-minimal-loop"$/m);
  });
});

describe('the compose agentic stack is always-on', () => {
  let composeText;
  let contracts;

  beforeAll(() => {
    composeText = fs.readFileSync(COMPOSE_PATH, 'utf-8');
    contracts = parseComposeServiceContracts(COMPOSE_PATH);
  });

  test('the compose file header states the agentic path is the default', () => {
    // The chart refuses a release with no answering path; Compose has no
    // render step, so the counterpart is the compose file's own header —
    // the surface the operator reads. #3142 removed the AGENT_ENABLED
    // switch: the header must not advertise a profile or flag that no
    // longer exists.
    const headerLines = [];
    for (const line of composeText.split('\n')) {
      if (line.trim() === '' || line.trimStart().startsWith('#')) {
        headerLines.push(line);
        continue;
      }
      break;
    }
    const header = headerLines.join('\n');
    expect(header).not.toContain('AGENT_ENABLED');
    expect(header).not.toContain('profiles: [agent]');
    expect(header).not.toMatch(/legacy-query/);
    expect(header).toMatch(/agent/i);
  });

  test('the agent stack services run one replica with no profile or flag', () => {
    // #3142: the compose half-activation defect is gone — every core agent
    // service is part of the default deployment at one replica, with no
    // profile and no AGENT_ENABLED reference anywhere in their blocks.
    const agentBlock = parseComposeServiceBlock(composeText, 'agent-service');
    expect(agentBlock).not.toMatch(/AGENT_ENABLED/);
    for (const name of ['agent-run-store-migrations', 'agent-service', 'retrieval-service', 'mock-scheduler']) {
      const service = contracts.find((entry) => entry.service === name);
      expect({ name, defined: Boolean(service) }).toEqual({ name, defined: true });
      expect({ name, profiles: service.profiles }).toEqual({ name, profiles: [] });
      expect({ name, replicas: service.replicas }).toEqual({ name, replicas: '1' });
    }
  });
});
