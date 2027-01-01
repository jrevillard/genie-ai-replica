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

describeRender('Empty-string group-var fallback gate — core rows (#3359)', () => {
  // The #3359 sweep rule: a default() whose value is a count, duration,
  // enum, URL, name or flag carries the empty-string second argument
  // (default(..., true)), so an operator who sets the group var to ""
  // gets the documented default back, not an empty env var. One row per
  // changed default(); the rows live in Sections 1-15 of env.j2 and
  // render unconditionally on the NVIDIA shape.
  // BOOLEAN rows are the deliberate boundary: default(_, true) fires on
  // ANY falsy value, and the YAML boolean `false` is a documented off
  // spelling for several of these flags — flagging one would flip an
  // explicit false to the truthy default (rocm_pooling: false renders the
  // pooling rows again). Those rows keep the bare default() and are pinned
  // in the documented-empty table below.
  // One combined render serves the table: the swept rows are independent
  // passthroughs (the composed/derived rows live in their own blocks
  // below), and renderCase memoizes by args — one renderer spawn instead
  // of one per row. The render runs in beforeAll, not in the describe
  // body: jest still executes a skipped suite's body, and a machine
  // without the renderer must SKIP these suites, not fail them.
  const coreRows = [
    ['translation_cache', 'TRANSLATION_CACHE', 'on'],
    ['email_port', 'EMAIL_PORT', '587'],
    ['email_secure', 'EMAIL_SECURE', 'false'],
    ['keycloak_realm', 'KEYCLOAK_REALM', 'genie'],
    ['keycloak_client_id', 'KEYCLOAK_CLIENT_ID', 'genie-app'],
    ['genie_admin_username', 'GENIE_ADMIN_USERNAME', 'genie-admin'],
    ['okf_scope_mode', 'OKF_SCOPE_MODE', 'open'],
    ['okf_authz_rate_limit_max', 'OKF_AUTHZ_RATE_LIMIT_MAX', '20000'],
    ['kc_okf_access_client_id', 'KC_OKF_ACCESS_CLIENT_ID', 'genie-proxy-client'],
    ['kc_dataprep_client_id', 'KC_DATAPREP_CLIENT_ID', 'dataprep-service-client'],
    ['okf_ingest_worker_interval_ms', 'OKF_INGEST_WORKER_INTERVAL_MS', '15000'],
    ['okf_ingest_worker_sweep_interval_ms', 'OKF_INGEST_WORKER_SWEEP_INTERVAL_MS', '3600000'],
    ['dataprep_url', 'DATAPREP_URL', 'http://dataprep-arango-service:5000'],
    ['okf_max_crawl_source_mb', 'OKF_MAX_CRAWL_SOURCE_MB', '10240'],
    ['okf_ingest_concurrency', 'OKF_INGEST_CONCURRENCY', '1'],
    ['dataprep_ingest_concurrency', 'DATAPREP_INGEST_CONCURRENCY', '1'],
    ['okf_ingest_worker_reap_grace_ms', 'OKF_INGEST_WORKER_REAP_GRACE_MS', '3600000'],
    ['okf_ingest_worker_max_claims', 'OKF_INGEST_WORKER_MAX_CLAIMS', '8'],
    ['okf_delete_grace_hours', 'OKF_DELETE_GRACE_HOURS', '168'],
    ['okf_bundle_store_timeout_ms', 'OKF_BUNDLE_STORE_TIMEOUT_MS', '300000'],
    ['okf_kick_429_cooldown_ms', 'OKF_KICK_429_COOLDOWN_MS', '15000'],
    ['okf_import_concurrency', 'OKF_IMPORT_CONCURRENCY', '4'],
    ['okf_ingest_worker_job_poll_ms', 'OKF_INGEST_WORKER_JOB_POLL_MS', '5000'],
    ['okf_ingest_worker_job_timeout_ms', 'OKF_INGEST_WORKER_JOB_TIMEOUT_MS', '1800000'],
    ['okf_ingest_worker_cycle_timeout_ms', 'OKF_INGEST_WORKER_CYCLE_TIMEOUT_MS', '1800000'],
    ['okf_ingest_worker_sweep_grace_ms', 'OKF_INGEST_WORKER_SWEEP_GRACE_MS', '3600000'],
    ['okf_job_window_adaptive', 'OKF_JOB_WINDOW_ADAPTIVE', 'false'],
    ['okf_job_window_floor_ms', 'OKF_JOB_WINDOW_FLOOR_MS', '1800000'],
    ['okf_job_window_max_ms', 'OKF_JOB_WINDOW_MAX_MS', '21600000'],
    ['okf_job_window_sec_per_chunk_ms', 'OKF_JOB_WINDOW_SEC_PER_CHUNK_MS', '5000'],
    ['okf_claim_strategy', 'OKF_CLAIM_STRATEGY', 'fifo'],
    ['okf_repo_ingest_cap', 'OKF_REPO_INGEST_CAP', '0'],
    ['okf_kick_backoff_base_ms', 'OKF_KICK_BACKOFF_BASE_MS', '0'],
    ['okf_kick_backoff_max_ms', 'OKF_KICK_BACKOFF_MAX_MS', '900000'],
    ['okf_ingest_max_concepts', 'OKF_INGEST_MAX_CONCEPTS', '1000'],
    ['okf_ingest_max_zip_bytes', 'OKF_INGEST_MAX_ZIP_BYTES', '268435456'],
    ['okf_max_concurrent_conversions', 'OKF_MAX_CONCURRENT_CONVERSIONS', '2'],
    ['okf_xlsx_rows_per_concept', 'OKF_XLSX_ROWS_PER_CONCEPT', '200'],
    ['okf_csv_rows_per_concept', 'OKF_CSV_ROWS_PER_CONCEPT', '200'],
    ['okf_retrieval_mode', 'OKF_RETRIEVAL_MODE', 'legacy'],
    ['okf_retrieval_max_fanout_graphs', 'OKF_RETRIEVAL_MAX_FANOUT_GRAPHS', '5'],
    ['okf_retrieval_spine_max_hops', 'OKF_RETRIEVAL_SPINE_MAX_HOPS', '2'],
    ['okf_retrieval_extracted_hop_cap', 'OKF_RETRIEVAL_EXTRACTED_HOP_CAP', '1'],
    ['okf_retrieval_candidate_cap_per_graph', 'OKF_RETRIEVAL_CANDIDATE_CAP_PER_GRAPH', '50'],
    ['okf_retrieval_candidate_cap_global', 'OKF_RETRIEVAL_CANDIDATE_CAP_GLOBAL', '200'],
    ['okf_frontmatter_validate_batch_size', 'OKF_FRONTMATTER_VALIDATE_BATCH_SIZE', '4'],
    ['okf_settle_lease_ms', 'OKF_SETTLE_LEASE_MS', '600000'],
    ['pii_web_concurrency', 'PII_WEB_CONCURRENCY', '4'],
    ['pii_region_max_chars', 'PII_REGION_MAX_CHARS', '50000'],
    ['pii_concept_retry_pause_ms', 'PII_CONCEPT_RETRY_PAUSE_MS', '8000'],
    ['pii_service_url', 'PII_SERVICE_URL', 'http://pii-service:8000'],
    ['pii_timeout_ms', 'PII_TIMEOUT_MS', '10000'],
    ['pii_retries', 'PII_RETRIES', '2'],
    ['okf_tei_embed_host', 'TEI_EMBED_HOST', 'http://tei:80'],
    ['okf_guard_self_subject', 'OKF_GUARD_SELF_SUBJECT', '0.55'],
    ['okf_guard_duplicate_forbidden', 'OKF_GUARD_DUPLICATE_FORBIDDEN', '0.9'],
    ['okf_ragas_url', 'OKF_RAGAS_URL', 'http://ragas-service:8090'],
    ['ragas_model_discovery_ttl', 'RAGAS_MODEL_DISCOVERY_TTL', '60'],
    ['ragas_judge_context_tokens', 'RAGAS_JUDGE_CONTEXT_TOKENS', '65536'],
    ['ragas_embed_api', 'RAGAS_EMBED_API', 'tei'],
    ['okf_ragas_testset_size_default', 'OKF_RAGAS_TESTSET_SIZE_DEFAULT', '20'],
    ['okf_ragas_max_entries', 'OKF_RAGAS_MAX_ENTRIES', '200'],
    ['okf_ragas_run_concurrency', 'OKF_RAGAS_RUN_CONCURRENCY', '2'],
    ['okf_ragas_rerank_concurrency', 'OKF_RAGAS_RERANK_CONCURRENCY', '3'],
    ['okf_ragas_answer_max_tokens', 'OKF_RAGAS_ANSWER_MAX_TOKENS', '5000'],
    ['okf_ragas_long_timeout_ms', 'OKF_RAGAS_LONG_TIMEOUT_MS', '3600000'],
    ['okf_ragas_job_poll_ms', 'OKF_RAGAS_JOB_POLL_MS', '3000'],
    ['ragas_llm_cache_dir', 'RAGAS_LLM_CACHE_DIR', '/tmp/ragas-llm-cache'],
    ['ragas_llm_cache_legacy', 'RAGAS_LLM_CACHE_LEGACY', '0'],
    ['ragas_llm_max_concurrency', 'RAGAS_LLM_MAX_CONCURRENCY', '8'],
    ['ragas_llm_max_retries', 'RAGAS_LLM_MAX_RETRIES', '5'],
    ['ragas_eval_max_workers', 'RAGAS_EVAL_MAX_WORKERS', '8'],
    ['ragas_eval_batch_rows', 'RAGAS_EVAL_BATCH_ROWS', '1'],
    ['ragas_eval_timeout_seconds', 'RAGAS_EVAL_TIMEOUT_SECONDS', '600'],
    ['retriever_route_top_k', 'RETRIEVER_ROUTE_TOP_K', '40'],
    ['retriever_route_min_chunks', 'RETRIEVER_ROUTE_MIN_CHUNKS', '3'],
    ['retriever_route_probe_timeout_ms', 'RETRIEVER_ROUTE_PROBE_TIMEOUT_MS', '2000'],
    ['retriever_route_head_weight', 'RETRIEVER_ROUTE_HEAD_WEIGHT', '1.0'],
    ['retriever_route_head_margin', 'RETRIEVER_ROUTE_HEAD_MARGIN', '0.01'],
    ['retriever_route_head_floor', 'RETRIEVER_ROUTE_HEAD_FLOOR', '0.55'],
    ['retriever_route_forbidden_tag_max', 'RETRIEVER_ROUTE_FORBIDDEN_TAG_MAX', '0.55'],
    ['dataprep_contextual_doc_budget', 'DATAPREP_CONTEXTUAL_DOC_BUDGET', '0'],
    ['dataprep_max_model_len', 'DATAPREP_MAX_MODEL_LEN', '0'],
    ['dataprep_embed_max_input_length', 'DATAPREP_EMBED_MAX_INPUT_LENGTH', '0'],
    ['dataprep_contextual_doc_budget_doc_level', 'DATAPREP_CONTEXTUAL_DOC_BUDGET_DOC_LEVEL', '100000'],
    ['dataprep_contextual_max_tokens', 'DATAPREP_CONTEXTUAL_MAX_TOKENS', '512'],
    ['contextual_strategy', 'CONTEXTUAL_STRATEGY', 'per_chunk']
  ];
  let emptiedRender;
  beforeAll(() => {
    emptiedRender = renderCase(
      'nvidia',
      'env',
      coreRows.map(([key]) => `${key}=""`)
    );
  });
  test.each(coreRows)('%s="" renders %s=%s', (key, row, rendered) => {
    expect(variable(emptiedRender, row)).toBe(rendered);
  });
});

describeRender('Zero-valued and cleared group vars on the guard rows (#3359)', () => {
  // default(_, true) fires on every falsy value — including the unquoted
  // YAML integer 0, which is a MEANINGFUL value on these rows (0 disables
  // the authz budget per the row's own ADR agentic-018 T13 comment, 0.0 is
  // sampling/tracing off, 0 retries / cool-down / margin are legitimate).
  // Those rows guard on an emptied value instead of carrying the flag:
  // an unquoted 0 reaches the .env as 0, and a cleared var (YAML null —
  // `pii_retries:` with nothing after it) falls back to the documented
  // default, like an empty string does. One combined render per spelling
  // serves the whole table; enable_observability=1 rides every render —
  // it gates only the two sampling/tracing rows and is inert for the rest.
  const GUARD_ROWS = [
    ['okf_authz_rate_limit_max', 'OKF_AUTHZ_RATE_LIMIT_MAX', '20000'],
    ['okf_kick_429_cooldown_ms', 'OKF_KICK_429_COOLDOWN_MS', '15000'],
    ['pii_retries', 'PII_RETRIES', '2'],
    ['ragas_llm_max_retries', 'RAGAS_LLM_MAX_RETRIES', '5'],
    ['otel_traces_sampler_rate', 'OTEL_TRACES_SAMPLER_RATE', '100.0'],
    ['kong_tracing_sampling_rate', 'KONG_TRACING_SAMPLING_RATE', '1.0'],
    ['retriever_route_head_margin', 'RETRIEVER_ROUTE_HEAD_MARGIN', '0.01']
  ];
  let zeroRender;
  let clearedRender;
  beforeAll(() => {
    zeroRender = renderCase('nvidia', 'env', GUARD_ROWS.map(([key]) => `${key}=0`).concat('enable_observability=1'));
    clearedRender = renderCase(
      'nvidia',
      'env',
      GUARD_ROWS.map(([key]) => `${key}=null`).concat('enable_observability=1')
    );
  });
  test.each(GUARD_ROWS)('%s: an unquoted 0 stays 0, a cleared var falls back to %s', (key, row, rendered) => {
    expect(variable(zeroRender, row)).toBe('0');
    expect(variable(clearedRender, row)).toBe(rendered);
  });
});

describeRender('Empty-string group-var fallback gate — composed values (#3359)', () => {
  // The rows whose default is a COMPOSED value (a URL built by
  // concatenation, a registry ref, a chained image tag) fall back on an
  // empty inner part too: an emptied nginx_public_domain or
  // frontend_port must not render a malformed URL.
  test('an emptied nginx_public_domain keeps the composed URLs well-formed', () => {
    const text = renderCase('nvidia', 'env', ['nginx_public_domain=""']);
    expect(variable(text, 'KEYCLOAK_URL')).toBe('https://localhost/auth');
    expect(variable(text, 'KEYCLOAK_VALID_REDIRECT_URIS')).toBe('http://localhost:8090/*');
    expect(variable(text, 'KEYCLOAK_WEB_ORIGINS')).toBe('http://localhost:8090');
  });
  test('an emptied frontend_port keeps the redirect URIs well-formed', () => {
    const text = renderCase('nvidia', 'env', ['frontend_port=""']);
    expect(variable(text, 'KEYCLOAK_VALID_REDIRECT_URIS')).toBe('http://localhost:8090/*');
    expect(variable(text, 'KEYCLOAK_WEB_ORIGINS')).toBe('http://localhost:8090');
  });
  test('an emptied swarm_registry_url keeps the registry ref', () => {
    const text = renderCase('nvidia', 'env', ['swarm_registry_url=""']);
    expect(variable(text, 'GENIE_AI_REGISTRY')).toBe(
      'registry.gitlab.com/international-telecommunications-union/genie-ai'
    );
  });
  test('an emptied genie_ai_image_tag falls through the chain to main', () => {
    const text = renderCase('nvidia', 'env', ['genie_ai_image_tag=""']);
    expect(variable(text, 'GENIE_AI_IMAGE_TAG')).toBe('main');
    expect(variable(text, 'GENIE_AI_GLOBAL_TAG')).toBe('main');
  });
  test('an emptied ragas_embed_model inherits the embedding model id', () => {
    const text = renderCase('nvidia', 'env', ['ragas_embed_model=""', 'embedding_model_id="bge-m3"']);
    expect(variable(text, 'RAGAS_EMBED_MODEL')).toBe('bge-m3');
  });
});

describeRender('Empty-string group-var fallback gate — flag rows (#3359)', () => {
  // The feature FLAGS (enable_observability, okf_enabled,
  // agent_web_search_enabled) render their 0 default on an empty value:
  // the row states the value instead of emitting an empty assignment the
  // consumer's spelling test would have to absorb.
  test('emptied flags render their 0 defaults and keep the derivation at 0', () => {
    const text = renderCase('nvidia', 'env', [
      'enable_observability=""',
      'okf_enabled=""',
      'agent_web_search_enabled=""'
    ]);
    expect(variable(text, 'ENABLE_OBSERVABILITY')).toBe('0');
    expect(variable(text, 'OKF_ENABLED')).toBe('0');
    expect(variable(text, 'AGENT_WEB_SEARCH_ENABLED')).toBe('0');
    expect(variable(text, 'PII_SERVICE_ENABLED')).toBe('0');
  });
});

describeRender('Boolean flag spelling gate (#3362)', () => {
  // An operator writing the YAML-idiomatic boolean (okf_enabled: true)
  // hands the template a BOOLEAN, and Jinja renders it "True" — a spelling
  // no consumer reads as on (the backend's `=== '1'`, the frontend's strict
  // '1', the compose replica count). The rows must emit the canonical 1/0
  // whatever the operator wrote, and the DERIVED PII flag must read the
  // same spelling as the row it derives from — a flag and its derivation
  // that disagree are the defect (#3362).
  const ON = ['true', '"true"', '1', '"True"'];
  const OFF = ['false', '"false"', '0', '"False"'];

  test.each(ON)('okf_enabled=%s renders the canonical on and drags the PII sidecar up', (spelling) => {
    const text = renderCase('nvidia', 'env', [`okf_enabled=${spelling}`]);
    expect(variable(text, 'OKF_ENABLED')).toBe('1');
    expect(variable(text, 'PII_SERVICE_ENABLED')).toBe('1');
  });

  test.each(OFF)('okf_enabled=%s renders the canonical off and parks the PII sidecar', (spelling) => {
    const text = renderCase('nvidia', 'env', [`okf_enabled=${spelling}`]);
    expect(variable(text, 'OKF_ENABLED')).toBe('0');
    expect(variable(text, 'PII_SERVICE_ENABLED')).toBe('0');
  });

  test.each(ON)('enable_observability=%s renders the canonical on', (spelling) => {
    const text = renderCase('nvidia', 'env', [`enable_observability=${spelling}`]);
    expect(variable(text, 'ENABLE_OBSERVABILITY')).toBe('1');
  });

  test.each(OFF)('enable_observability=%s renders the canonical off', (spelling) => {
    const text = renderCase('nvidia', 'env', [`enable_observability=${spelling}`]);
    expect(variable(text, 'ENABLE_OBSERVABILITY')).toBe('0');
  });

  test.each(ON)('agent_web_search_enabled=%s renders the canonical on and drags the PII sidecar up', (spelling) => {
    const text = renderCase('nvidia', 'env', [`agent_web_search_enabled=${spelling}`]);
    expect(variable(text, 'AGENT_WEB_SEARCH_ENABLED')).toBe('1');
    expect(variable(text, 'PII_SERVICE_ENABLED')).toBe('1');
  });

  test.each(OFF)('agent_web_search_enabled=%s renders the canonical off', (spelling) => {
    const text = renderCase('nvidia', 'env', [`agent_web_search_enabled=${spelling}`]);
    expect(variable(text, 'AGENT_WEB_SEARCH_ENABLED')).toBe('0');
    expect(variable(text, 'PII_SERVICE_ENABLED')).toBe('0');
  });

  test('the PII derivation follows EITHER consumer, and the flag rows never split', () => {
    // The derivation reads the OKF flag and the web-search flag: one of
    // them on is enough for the sidecar.
    const okf = renderCase('nvidia', 'env', ['okf_enabled=true']);
    const web = renderCase('nvidia', 'env', ['agent_web_search_enabled=true']);
    expect(variable(okf, 'PII_SERVICE_ENABLED')).toBe('1');
    expect(variable(web, 'PII_SERVICE_ENABLED')).toBe('1');
    expect(variable(okf, 'OKF_ENABLED')).toBe(variable(okf, 'PII_SERVICE_ENABLED'));
    expect(variable(web, 'AGENT_WEB_SEARCH_ENABLED')).toBe(variable(web, 'PII_SERVICE_ENABLED'));
  });

  test('email_secure renders the lowercase spelling the realm reads', () => {
    // The Keycloak realm's `ssl:` and the compose SMTP pin read a lowercase
    // spelling; "True" is a spelling neither compares against.
    expect(variable(renderCase('nvidia', 'env', ['email_secure=true']), 'EMAIL_SECURE')).toBe('true');
    expect(variable(renderCase('nvidia', 'env', ['email_secure=false']), 'EMAIL_SECURE')).toBe('false');
  });

  test('a NULL flag reads as off — the rows and the observability block alike', () => {
    // A YAML null is DEFINED, so a reader that only tests the value's
    // spelling sees "none" — which is not in any off-list. The rows fall
    // back on their documented default (0) and so must the block that
    // guards the Grafana/OTel rows, or the .env carries the block while
    // ENABLE_OBSERVABILITY says 0.
    const nulls = renderCase('nvidia', 'env', [
      'enable_observability=null',
      'okf_enabled=null',
      'agent_web_search_enabled=null'
    ]);
    expect(variable(nulls, 'ENABLE_OBSERVABILITY')).toBe('0');
    expect(variable(nulls, 'OKF_ENABLED')).toBe('0');
    expect(variable(nulls, 'AGENT_WEB_SEARCH_ENABLED')).toBe('0');
    expect(variable(nulls, 'PII_SERVICE_ENABLED')).toBe('0');
    expect(variable(nulls, 'GRAFANA_ADMIN_USER')).toBeNull();
  });

  test('the observability block follows its flag: on renders it, off does not', () => {
    // The block is a second reader of the same flag (the Grafana and OTel
    // rows). It must render exactly when the flag row says 1.
    const on = renderCase('nvidia', 'env', ['enable_observability=true']);
    const off = renderCase('nvidia', 'env', ['enable_observability=false']);
    expect(variable(on, 'ENABLE_OBSERVABILITY')).toBe('1');
    expect(variable(on, 'GRAFANA_ADMIN_USER')).toBe('admin');
    expect(variable(off, 'ENABLE_OBSERVABILITY')).toBe('0');
    expect(variable(off, 'GRAFANA_ADMIN_USER')).toBeNull();
  });
});

describeRender('Empty-string group-var fallback gate — observability block (#3359)', () => {
  // The enable_observability-block rows (#3359 review census) fall back
  // on an empty group var like the retention/timeout rows already do.
  test('emptied observability group vars render their documented defaults', () => {
    const text = renderCase('nvidia', 'env', [
      'enable_observability=1',
      'grafana_admin_user=""',
      'grafana_port=""',
      'otel_traces_sampler_rate=""',
      'kong_tracing_instrumentations=""',
      'kong_tracing_sampling_rate=""',
      'otel_exporter_otlp_endpoint=""',
      'grafana_client_id=""'
    ]);
    expect(variable(text, 'GRAFANA_ADMIN_USER')).toBe('admin');
    expect(variable(text, 'GRAFANA_PORT')).toBe('3002');
    expect(variable(text, 'OTEL_TRACES_SAMPLER_RATE')).toBe('100.0');
    expect(variable(text, 'KONG_TRACING_INSTRUMENTATIONS')).toBe('request');
    expect(variable(text, 'KONG_TRACING_SAMPLING_RATE')).toBe('1.0');
    expect(variable(text, 'OTEL_EXPORTER_OTLP_ENDPOINT')).toBe('http://otel-collector:4318');
    expect(variable(text, 'KC_GRAFANA_CLIENT_ID')).toBe('grafana');
  });
  test('an emptied grafana_alert_webhook_url stays empty (empty = no webhook)', () => {
    const text = renderCase('nvidia', 'env', ['enable_observability=1', 'grafana_alert_webhook_url=""']);
    expect(variable(text, 'GRAFANA_ALERT_WEBHOOK_URL')).toBe('');
  });
});

describeRender('Empty-string group-var fallback gate — GPU rows (#3359)', () => {
  // The gpu_https_port defaults feed COMPOSED URLs (Sections 18/18B): an
  // emptied port must keep the documented 443, not render a URL without
  // a port.
  test('an emptied gpu_https_port keeps the composed endpoint URLs on :443', () => {
    const local = renderCase('rocm-local', 'env', ['gpu_https_port=""']);
    expect(variable(local, 'VLLM_ENDPOINT')).toBe('https://10.0.0.5:443/llm');
    const remote = renderCase('rocm-remote', 'env', ['gpu_https_port=""']);
    expect(variable(remote, 'VLLM_ENDPOINT')).toBe('https://gpu.example.org:443/llm');
  });
});

describeRender('Documented-empty rows keep an explicitly empty value (#3359)', () => {
  // The other half of the #3359 sweep rule: rows where empty IS the
  // meaningful value keep the BARE default(). An explicitly empty value
  // must reach the .env — a feature-off flag, a secret's graceful empty,
  // or the agent budget block's compose-filled reference
  // (${VAR:-reference} fills it back; the reader refuses empty
  // fail-closed). Flagging one of these would break the documented
  // contract, so the gate pins the empty value.
  // One combined render serves the table: these rows are independent
  // (each documents its own empty contract) and no row's value feeds
  // another's.
  const emptyRows = [
    ['email_host', 'EMAIL_HOST'],
    ['hugging_face_hub_token', 'HUGGING_FACE_HUB_TOKEN'],
    ['backend_arango_password', 'BACKEND_ARANGO_PASSWORD'],
    ['kc_okf_server_client_secret', 'KC_OKF_SERVER_CLIENT_SECRET'],
    ['okf_internal_secret', 'OKF_INTERNAL_SECRET'],
    ['okf_conversion_debug', 'OKF_CONVERSION_DEBUG'],
    ['pii_scan_hit_ratio_clamp', 'PII_SCAN_HIT_RATIO_CLAMP'],
    ['okf_rerank_endpoint', 'OKF_RERANK_ENDPOINT'],
    ['ragas_judge_model', 'RAGAS_JUDGE_MODEL'],
    ['ragas_judge_api_key', 'RAGAS_JUDGE_API_KEY'],
    ['agent_runtime_id', 'AGENT_RUNTIME_ID'],
    ['agent_run_max_steps', 'AGENT_RUN_MAX_STEPS'],
    ['agent_run_retention_days', 'AGENT_RUN_RETENTION_DAYS'],
    ['agent_run_system_prompt', 'AGENT_RUN_SYSTEM_PROMPT'],
    ['agent_pause_secret', 'AGENT_PAUSE_SECRET'],
    ['agent_audit_key', 'AGENT_AUDIT_KEY'],
    ['agent_docrepo_url', 'AGENT_DOCREPO_URL'],
    ['agent_okf_url', 'AGENT_OKF_URL'],
    ['agent_mcp_server_scheduler_url', 'AGENT_MCP_SERVER_SCHEDULER_URL'],
    ['agent_searxng_url', 'AGENT_SEARXNG_URL'],
    ['okf_max_concept_doc_chars', 'OKF_MAX_CONCEPT_DOC_CHARS'],
    ['okf_llm_call_budget_ms', 'OKF_LLM_CALL_BUDGET_MS'],
    ['okf_ingest_worker_enabled', 'OKF_INGEST_WORKER_ENABLED'],
    ['ragas_llm_cache', 'RAGAS_LLM_CACHE'],
    ['retriever_route_enabled', 'RETRIEVER_ROUTE_ENABLED'],
    ['retriever_route_retry', 'RETRIEVER_ROUTE_RETRY'],
    ['retriever_route_heads_supersede', 'RETRIEVER_ROUTE_HEADS_SUPERSEDE'],
    ['ragas_do_not_track', 'RAGAS_DO_NOT_TRACK'],
    ['contextual_retrieval_enabled', 'CONTEXTUAL_RETRIEVAL_ENABLED'],
    ['contextual_label_raw', 'CONTEXTUAL_LABEL_RAW'],
    ['genie_ai_opea_image_tag_suffix', 'GENIE_AI_OPEA_IMAGE_TAG_SUFFIX']
  ];
  let clearedRender;
  beforeAll(() => {
    clearedRender = renderCase(
      'nvidia',
      'env',
      emptyRows.map(([key]) => `${key}=""`)
    );
  });
  test.each(emptyRows)('%s="" renders %s empty', (key, row) => {
    expect(variable(clearedRender, row)).toBe('');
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
