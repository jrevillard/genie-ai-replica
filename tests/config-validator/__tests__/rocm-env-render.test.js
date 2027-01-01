/**
 * The ROCm branches of the Ansible deployment templates — rendered, not
 * read: deploy/ansible/templates/env.j2, gpu-proxy.conf.j2 and
 * docker-compose.gpu.yaml.j2.
 *
 * The ROCm rows live inside Jinja conditionals. A static read of a template
 * cannot say whether a row renders on a given deployment, and a mistake here
 * is invisible until a deployment starts: the app stack then posts to a route
 * that answers nothing, per call, long after the deploy reported success.
 *
 * The gate renders the templates for the three shapes the repository cares
 * about (NVIDIA, co-located ROCm node, remote ROCm node), plus the
 * rocm_pooling split-venue toggles (false or 0, quoted or not), with the
 * real group_vars/ROCm vars and asserts:
 *   - the embedding rows (backend switch, base URL, RAGAS embedder base)
 *     render ONLY on the ROCm shapes, and the vLLM rows are omitted when
 *     rocm_pooling is false or 0;
 *   - the NVIDIA render carries none of it — the NVIDIA deployment keeps
 *     the TEI path and its .env is unchanged;
 *   - the base URL the ROCm shapes carry points at the shape's own GPU
 *     endpoint (the co-located node's address, the remote node's host),
 *     never at the local vLLM service that does not run there;
 *   - the gpu-proxy routes /rerank/ to TEI in every shape, and /
 *     v1/embeddings to the vLLM pooling instance only while rocm_pooling
 *     is enabled;
 *   - the GPU-node compose template renders vllm-embedding with the
 *     rocm-models profile only for ROCm with rocm_pooling enabled;
 *   - a quoted rocm_pooling value renders exactly like the unquoted one in
 *     every template (the profile flags' spelling contract).
 *
 * The gate skips when the renderer cannot run (a machine without python3,
 * jinja2 or yaml is not a broken repository). CI installs all three.
 */

const { spawnSync } = require('child_process');
const path = require('path');
const YAML = require('yaml');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const RENDERER = path.join(REPO_ROOT, 'tests/config-validator/tools/render_env_template.py');
const RENDER_TIMEOUT_MS = 60000;
/** The renders already made, keyed by renderCase's arguments. */
const rendered = new Map();

/**
 * Can the renderer run? (python3 + jinja2 + yaml + the template's variables)
 *
 * @returns {{available: boolean, reason: string}}
 */
function probeRenderer() {
  const probe = spawnSync('python3', [RENDERER, 'nvidia'], {
    encoding: 'utf8',
    timeout: RENDER_TIMEOUT_MS
  });
  if (probe.error) {
    return { available: false, reason: `no python3: ${probe.error.message}` };
  }
  if (probe.status !== 0) {
    return { available: false, reason: `renderer failed: ${(probe.stderr || '').trim().split('\n').slice(-1)[0]}` };
  }
  return { available: true, reason: '' };
}

/**
 * Render one case. A render depends on nothing but its arguments, so one
 * (case, template, sets) triple is rendered once, however many tests ask.
 *
 * @param {string} name - the case name
 * @param {string} [template] - the template to render (env | gpu-proxy | gpu-compose)
 * @param {string[]} [sets] - key=value overrides passed to the renderer
 * @returns {string} the rendered template
 */
function renderCase(name, template = 'env', sets = []) {
  const key = JSON.stringify([name, template, sets]);
  if (!rendered.has(key)) {
    const args = [
      RENDERER,
      ...(template === 'env' ? [] : ['--template', template]),
      ...sets.flatMap((value) => ['--set', value]),
      name
    ];
    const result = spawnSync('python3', args, {
      encoding: 'utf8',
      timeout: RENDER_TIMEOUT_MS
    });
    if (result.status !== 0) {
      throw new Error(`rendering ${template} for ${name} failed: ${(result.stderr || '').trim()}`);
    }
    rendered.set(key, result.stdout);
  }
  return rendered.get(key);
}

/**
 * The EFFECTIVE value of one variable in a rendered .env.
 *
 * dotenv is last-wins: a variable rendered twice keeps the LAST
 * assignment. The gate therefore reads the last occurrence — and the
 * ordering test below proves which one that is.
 *
 * @param {string} text - the rendered file
 * @param {string} name - the variable name
 * @returns {string|null} the effective value, or null when the variable is absent
 */
function variable(text, name) {
  const matches = [...text.matchAll(new RegExp(`^${name}=(.*)$`, 'gm'))];
  if (matches.length === 0) {
    return null;
  }
  return matches[matches.length - 1][1].trim();
}

const probe = probeRenderer();
const describeRender = probe.available ? describe : describe.skip;

if (!probe.available) {
  // A skip is right on a developer machine that does not have python's
  // jinja2/yaml. In CI it is a lie: the gate would report itself as
  // "skipped" and the pipeline would read green while asserting NOTHING.
  // The renderer gained a yaml import after the CI job installed only
  // jinja2 — and the gate quietly ran zero assertions because of
  // it. So in CI, a renderer that cannot run FAILS the job instead.
  if (process.env.CI) {
    throw new Error(
      `[rocm-env-render] the renderer could not run in CI (${probe.reason}). ` +
        'The gate would assert nothing while the pipeline reads green - install ' +
        "the renderer's dependencies (python3, jinja2, yaml) in the CI image."
    );
  }
  console.warn(`[rocm-env-render] skipped: ${probe.reason}`);
}

describeRender('ROCm env.j2 render gate', () => {
  let nvidia;
  let local;
  let remote;

  beforeAll(() => {
    nvidia = renderCase('nvidia');
    local = renderCase('rocm-local');
    remote = renderCase('rocm-remote');
  });

  test('the NVIDIA deployment renders no ROCm embedding rows', () => {
    // The NVIDIA deployment keeps TEI for embeddings: any of these rows
    // appearing here would silently move an NVIDIA deployment's vectors
    // onto another model.
    expect(variable(nvidia, 'EMBEDDING_BACKEND')).toBeNull();
    expect(variable(nvidia, 'EMBEDDING_VLLM_ENDPOINT')).toBeNull();
  });

  test('no shape renders the retired vLLM reranker rows', () => {
    // #3142 removed the `vllm-reranker` service; retrieval-service and the
    // gpu-proxy `/rerank/` route stay on the TEI reranker.
    for (const [name, text] of [
      ['nvidia', nvidia],
      ['rocm-local', local],
      ['rocm-remote', remote]
    ]) {
      for (const key of [
        'RERANKER_BACKEND',
        'RERANKER_VLLM_ENDPOINT',
        'RERANKER_VLLM_MODEL',
        'RERANKER_VLLM_MAX_MODEL_LEN'
      ]) {
        expect({ name, key, value: variable(text, key) }).toEqual({ name, key, value: null });
      }
    }
  });

  test('the NVIDIA deployment still points its RAGAS embedder at TEI', () => {
    expect(variable(nvidia, 'RAGAS_EMBED_BASE_URL')).toBe('http://tei:80');
    // The NVIDIA path keeps the TEI dialect: the shared default, unchanged.
    expect(variable(nvidia, 'RAGAS_EMBED_API')).toBe('tei');
  });

  // Both spellings of OFF, false and 0, for each reader: an equality probe
  // cannot see a reader that turned both spellings of one value on, so a
  // reader's OFF is asserted per value.
  test.each([
    ['rocm-local', 'false'],
    ['rocm-local', '0'],
    ['rocm-remote', 'false'],
    ['rocm-remote', '0']
  ])('%s / rocm_pooling=%s omits the vLLM embedding rows so dataprep falls back to TEI', (name, value) => {
    const text = renderCase(name, 'env', [`rocm_pooling=${value}`]);
    expect({
      name,
      value,
      backend: variable(text, 'EMBEDDING_BACKEND'),
      endpoint: variable(text, 'EMBEDDING_VLLM_ENDPOINT')
    }).toEqual({ name, value, backend: null, endpoint: null });
    expect(variable(text, 'RAGAS_EMBED_BASE_URL')).toMatch(/^https:\/\//);
  });

  test('every ROCm shape pairs the OpenAI RAGAS base URL with the openai dialect', () => {
    // ragas_engine.build_embeddings: the `tei` dialect posts {base}/embed and
    // `openai` posts {base}/embeddings. The ROCm base ends in /v1 and the
    // gpu-proxy answers 404 on /v1/embed, so a ROCm render that left the
    // shared `tei` default in place would 404 every RAGAS embed call. The
    // dialect is right in both pooling states: /v1/embeddings fronts vLLM
    // when pooling is on and TEI's OpenAI-compatible route when it is off.
    for (const [name, text] of [
      ['rocm-local', local],
      ['rocm-remote', remote],
      ['rocm-local-pooling-off', renderCase('rocm-local', 'env', ['rocm_pooling=false'])],
      ['rocm-remote-pooling-off', renderCase('rocm-remote', 'env', ['rocm_pooling=false'])]
    ]) {
      expect({ name, api: variable(text, 'RAGAS_EMBED_API'), base: variable(text, 'RAGAS_EMBED_BASE_URL') }).toEqual({
        name,
        api: 'openai',
        base: expect.stringMatching(/^https:\/\/.*\/v1$/)
      });
    }
  });

  test('the co-located ROCm node renders the embedding rows', () => {
    expect(variable(local, 'EMBEDDING_BACKEND')).toBe('vllm');
    // The co-located node's own address (the GPU node's TLS proxy), not
    // the app stack's local vllm service — that service does not run on a
    // ROCm host (GPU_MODEL_REPLICAS=0).
    expect(variable(local, 'EMBEDDING_VLLM_ENDPOINT')).toMatch(/^https:\/\/10\.0\.0\.5:\d+$/);
    expect(variable(local, 'RAGAS_EMBED_BASE_URL')).toMatch(/^https:\/\/10\.0\.0\.5:\d+\/v1$/);
  });

  test('the remote ROCm node renders the embedding rows against the node host', () => {
    expect(variable(remote, 'EMBEDDING_BACKEND')).toBe('vllm');
    expect(variable(remote, 'EMBEDDING_VLLM_ENDPOINT')).toMatch(/^https:\/\/gpu\.example\.org:\d+$/);
    expect(variable(remote, 'RAGAS_EMBED_BASE_URL')).toMatch(/^https:\/\/gpu\.example\.org:\d+\/v1$/);
  });

  test('the RAGAS embedder base URL is the last one written (dotenv is last-wins)', () => {
    // The shared block renders RAGAS_EMBED_BASE_URL=http://tei:80 first; the
    // ROCm block renders the GPU base URL after it. dotenv keeps the LAST
    // assignment, so the ROCm value is the effective one — but only if it
    // really comes later.
    for (const [name, text] of [
      ['co-located', local],
      ['remote', remote]
    ]) {
      const occurrences = [...text.matchAll(/^RAGAS_EMBED_BASE_URL=(.*)$/gm)].map((match) => match[1].trim());
      expect({ name, occurrences }).toEqual({
        name,
        occurrences: ['http://tei:80', expect.stringMatching(/^https:\/\//)]
      });
    }
  });

  test('the ROCm shapes force the TLS skip the self-signed node needs', () => {
    // Without it every model call to the node fails a certificate check.
    expect(variable(local, 'MODEL_SSL_SKIP_VERIFY')).toBe('1');
    expect(variable(remote, 'MODEL_SSL_SKIP_VERIFY')).toBe('1');
  });
});

describeRender('VictoriaLogs tenant split render gate', () => {
  // env.j2 splits VICTORIALOGS_TENANT_ID into the account/project rows the
  // collector sets as HTTP headers. Jinja's `default` filter substitutes
  // UNDEFINED values only, so an empty part (a trailing-colon copy-paste,
  // "42:") must still fall back to 0 — the backend client splits the same
  // combined value with `part || '0'` (victorialogs-client.js), and an empty
  // header on the writer side while the reader answers tenant 42:0 is a
  // silent write/read tenant mismatch. #3346.
  test.each([
    // The combined row passes a truthy tenant through untouched and falls
    // back to 0:0 on an empty one (default('0:0', true)).
    ['42:7', '42:7', '42', '7'],
    ['42:', '42:', '42', '0'],
    [':42', ':42', '0', '42'],
    ['7', '7', '7', '0'],
    ['', '0:0', '0', '0'],
    // A multi-colon tenant splits like the JS reader (split(':'), third
    // segment dropped by both): the writer must not carry "2:3" as the
    // project the reader computes as "2".
    ['1:2:3', '1:2:3', '1', '2']
  ])('tenant %s renders combined %s, account %s and project %s', (tenant, combined, account, project) => {
    const text = renderCase('nvidia', 'env', [`victorialogs_tenant_id="${tenant}"`]);
    expect({
      combined: variable(text, 'VICTORIALOGS_TENANT_ID'),
      account: variable(text, 'VICTORIALOGS_TENANT_ID_ACCOUNT_ID'),
      project: variable(text, 'VICTORIALOGS_TENANT_ID_PROJECT_ID')
    }).toEqual({ combined, account, project });
  });

  test('the unset tenant keeps the 0:0 default on both rows', () => {
    const text = renderCase('nvidia', 'env');
    expect(variable(text, 'VICTORIALOGS_TENANT_ID')).toBe('0:0');
    expect(variable(text, 'VICTORIALOGS_TENANT_ID_ACCOUNT_ID')).toBe('0');
    expect(variable(text, 'VICTORIALOGS_TENANT_ID_PROJECT_ID')).toBe('0');
  });
});

describeRender('VictoriaLogs scrape-host render gate', () => {
  // The scrape-host row follows the tenant family's empty-string rule
  // (default(..., true), #3346).
  test.each([
    [undefined, 'victorialogs'],
    ['monitoring', 'monitoring'],
    ['', 'victorialogs']
  ])('victorialogs_url_host %s renders VICTORIALOGS_URL_HOST %s', (host, rendered) => {
    const sets = host === undefined ? [] : [`victorialogs_url_host="${host}"`];
    const text = renderCase('nvidia', 'env', sets);
    expect(variable(text, 'VICTORIALOGS_URL_HOST')).toBe(rendered);
  });
});

describeRender('VictoriaLogs URL render gate', () => {
  // The URL row follows the VL value rows' empty-string rule
  // (default(..., true), #3356): an operator who clears victorialogs_url
  // ("") gets the in-stack Service URL back, not an empty env var. The
  // retention/timeout rows carry the same rule (#3357).
  test.each([
    [undefined, 'http://victorialogs:9428'],
    ['http://logs.example.internal:9428', 'http://logs.example.internal:9428'],
    ['', 'http://victorialogs:9428']
  ])('victorialogs_url %s renders VICTORIALOGS_URL %s', (url, rendered) => {
    const sets = url === undefined ? [] : [`victorialogs_url="${url}"`];
    const text = renderCase('nvidia', 'env', sets);
    expect(variable(text, 'VICTORIALOGS_URL')).toBe(rendered);
  });
});

describeRender('Observability retention render gate', () => {
  // The three retention rows follow the VL value rows' empty-string rule
  // (default(..., true), #3357): an operator who clears one ("") gets the
  // documented 30d default back, not an empty env var feeding the storage
  // container's --retentionPeriod flag. The rows live inside the
  // enable_observability conditional, so the render turns it on.
  test.each([
    ['victoriametrics_retention', 'VICTORIAMETRICS_RETENTION', undefined, '30d'],
    ['victoriametrics_retention', 'VICTORIAMETRICS_RETENTION', '45d', '45d'],
    ['victoriametrics_retention', 'VICTORIAMETRICS_RETENTION', '', '30d'],
    ['victorialogs_retention', 'VICTORIALOGS_RETENTION', undefined, '30d'],
    ['victorialogs_retention', 'VICTORIALOGS_RETENTION', '45d', '45d'],
    ['victorialogs_retention', 'VICTORIALOGS_RETENTION', '', '30d'],
    ['victoriatraces_retention', 'VICTORIATRACES_RETENTION', undefined, '30d'],
    ['victoriatraces_retention', 'VICTORIATRACES_RETENTION', '45d', '45d'],
    ['victoriatraces_retention', 'VICTORIATRACES_RETENTION', '', '30d']
  ])('%s %s renders %s', (key, row, value, rendered) => {
    const sets = value === undefined ? [] : [`${key}="${value}"`];
    const text = renderCase('nvidia', 'env', ['enable_observability=1', ...sets]);
    expect(variable(text, row)).toBe(rendered);
  });
});

describeRender('VL query timeout render gate', () => {
  // The timeout row follows the retention rows' empty-string rule
  // (default(..., true), #3357): an operator who clears vl_query_timeout_ms
  // ("") gets the documented 30000 ms default back, not an empty env var
  // handed to the backend's VL query client. Unconditional row — no
  // observability flag needed.
  test.each([
    [undefined, '30000'],
    ['60000', '60000'],
    ['', '30000']
  ])('vl_query_timeout_ms %s renders VL_QUERY_TIMEOUT_MS %s', (value, rendered) => {
    const sets = value === undefined ? [] : [`vl_query_timeout_ms="${value}"`];
    const text = renderCase('nvidia', 'env', sets);
    expect(variable(text, 'VL_QUERY_TIMEOUT_MS')).toBe(rendered);
  });
});

/**
 * The proxy_pass target of one nginx location block in a rendered
 * gpu-proxy.conf.
 *
 * @param {string} text - rendered nginx config
 * @param {string} location - exact location prefix, e.g. "/rerank/"
 * @returns {string} the proxy_pass URL without trailing semicolon
 */
function proxyPass(text, location) {
  const start = text.indexOf(`location ${location} {`);
  expect({ location, found: start >= 0 }).toEqual({ location, found: true });
  const block = text.slice(start, text.indexOf('}', start));
  const match = block.match(/proxy_pass\s+([^;]+);/);
  expect(match).not.toBeNull();
  return match[1];
}

describeRender('ROCm gpu-proxy.conf.j2 render gate', () => {
  let nvidiaProxy;
  let rocmProxy;

  beforeAll(() => {
    nvidiaProxy = renderCase('nvidia', 'gpu-proxy');
    rocmProxy = renderCase('rocm-local', 'gpu-proxy');
  });

  test('NVIDIA keeps every route on the TEI instances', () => {
    expect(proxyPass(nvidiaProxy, '/embed/')).toBe('http://tei-embedding:80/');
    expect(proxyPass(nvidiaProxy, '/rerank/')).toBe('http://tei-reranker:80/');
    expect(proxyPass(nvidiaProxy, '/v1/embeddings')).toBe('http://tei-embedding:80/v1/embeddings');
  });

  test('ROCm flips only /v1/embeddings to the vLLM pooling instance; /embed/ and /rerank/ stay TEI', () => {
    expect(proxyPass(rocmProxy, '/embed/')).toBe('http://tei-embedding:80/');
    expect(proxyPass(rocmProxy, '/rerank/')).toBe('http://tei-reranker:80/');
    expect(proxyPass(rocmProxy, '/v1/embeddings')).toBe('http://vllm-embedding:8000/v1/embeddings');
  });

  test.each(['false', '0'])('rocm_pooling=%s keeps /v1/embeddings on the TEI embedder', (value) => {
    const proxy = renderCase('rocm-local', 'gpu-proxy', [`rocm_pooling=${value}`]);
    expect(proxyPass(proxy, '/embed/')).toBe('http://tei-embedding:80/');
    expect(proxyPass(proxy, '/rerank/')).toBe('http://tei-reranker:80/');
    expect(proxyPass(proxy, '/v1/embeddings')).toBe('http://tei-embedding:80/v1/embeddings');
  });
});

describeRender('ROCm GPU-node compose template render gate', () => {
  test('rocm_pooling=true renders vllm-embedding with the rocm-models profile', () => {
    const parsed = YAML.parse(renderCase('rocm-local', 'gpu-compose'));
    expect(parsed.services['vllm-embedding']).toBeDefined();
    expect(parsed.services['vllm-embedding'].profiles).toEqual(['rocm-models']);
  });

  test.each(['false', '0'])('rocm_pooling=%s omits vllm-embedding while keeping the TEI services', (value) => {
    const parsed = YAML.parse(renderCase('rocm-local', 'gpu-compose', [`rocm_pooling=${value}`]));
    expect(parsed.services['vllm-embedding']).toBeUndefined();
    expect(parsed.services['tei-embedding']).toBeDefined();
    expect(parsed.services['tei-reranker']).toBeDefined();
  });

  test('the NVIDIA render carries no vllm-embedding', () => {
    // The shared group_vars leave the LLM model id undefined (the deployment
    // discovers it); the compose template names it as mandatory, so this
    // render states one.
    const parsed = YAML.parse(
      renderCase('nvidia', 'gpu-compose', ['vllm_llm_model_id=ibm-granite/granite-3.3-2b-instruct'])
    );
    expect(parsed.services['vllm-embedding']).toBeUndefined();
  });
});

describeRender('ROCm rocm_pooling spelling gate', () => {
  // The flag contract of the profile flags (tests/ansible-flags): a quoted
  // and an unquoted value must gate identically. A bare truthiness test
  // reads the string "false" as ON — the app .env would then keep the vLLM
  // pin against a node that renders no pooling instance, and every ingest
  // is refused at the embed-window probe.
  test.each([
    ['env', 'rocm-local'],
    ['env', 'rocm-remote'],
    ['gpu-proxy', 'rocm-local'],
    ['gpu-compose', 'rocm-local']
  ])('%s / %s: a quoted value renders exactly like the unquoted one', (template, name) => {
    for (const spelling of ['false', 'true', '0', '1']) {
      const quoted = renderCase(name, template, [`rocm_pooling="${spelling}"`]);
      const unquoted = renderCase(name, template, [`rocm_pooling=${spelling}`]);
      expect({ template, name, spelling, same: quoted === unquoted }).toEqual({
        template,
        name,
        spelling,
        same: true
      });
    }
  });
});
