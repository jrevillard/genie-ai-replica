/**
 * src/domain/model-config/service.js — named remote-model configurations
 * (MR 4mc of the hexagonal carry-over, #2711; Story 8-7).
 *
 * Carried VERBATIM from services/model-config-service.js. Two provider
 * shapes: 'openai' (any OpenAI-compatible /v1 surface) and 'anthropic'
 * (the native Messages API). API keys live in Arango, server-side ONLY —
 * every read path returns a masked hint (last 4) and never the key. The
 * one active config (at most one) overrides the env-configured judge;
 * with none active, RAGAS_JUDGE_* behaves exactly as before.
 *
 * Injected: the model-config store port, the crypto uuid constructor
 * (R1 — the legacy GLOBAL crypto never enters the domain), the env object
 * (RAGAS_JUDGE_* read at call time), the llm-url + adaptive-llm-call
 * thunks (lazy requires in the legacy), the audit writer, the model cache
 * and the span wrapper. fetch/AbortController stay — pure globals. Absence is
 * the adapter's contract (getConfigDoc nulls a not-found doc).
 */
'use strict';

const { assertPort } = require('../port-check');
const { PORT_MEMBERS } = require('../../ports/model-config-store');

// The features a configuration can serve (David, 2026-10-19: "checkboxes for
// the various services that will be configured to use the selected model";
// 2026-10-20: benchmark answers became a live fourth). Every okf-server
// consumer speaks the OpenAI wire format ONLY — the RAGAS sidecar is the one
// consumer that can also drive an anthropic-provider config
// (langchain-anthropic). The UI disables the incompatible boxes.
const PROVIDERS = new Set(['openai', 'anthropic']);
const SERVICES = new Set(['ragas_judge', 'okf_curation', 'okf_tagging', 'ragas_answers']);
// Sentinel config_key the panel sends for "System default (environment)" —
// an explicit choice of the env/builtin judge that bypasses the active
// config. Never a real _key (they are mc<timestamp>-<hex>).
const ENV_PICK = '__env__';
const NAME_MAX = 120;
const LIST_TIMEOUT_MS = 15000;
const TEST_TIMEOUT_MS = 20000;

function httpErr(code, status, message, details) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  if (details) err.details = details;
  return err;
}

function createModelConfigService(deps) {
  const {
    store,
    randomUUID,
    auditService,
    modelCache,
    openAiModelsUrl,
    openAiChatUrl,
    adaptiveChatCompletion,
    withSpan,
    env,
    // The HTTP leg is injected like every other effect (the BFF pattern):
    // the default is the platform fetch, an adapter can replace it. A null
    // (not undefined) must not become a 'fetchImpl is not a function' that
    // reads like a transport error.
    fetchImpl
  } = deps;
  const httpFetch = typeof fetchImpl === 'function' ? fetchImpl : (...args) => fetch(...args);
  assertPort(store, 'model-config-store', PORT_MEMBERS);

  /** Strip the key for ANY read path — the UI sees a hint, never the secret.
   *
   * The HINT (the last four characters) is admin-only: the list is readable
   * by every OKF user (the RAGAS judge picker needs it — David 2026-10-25),
   * and a fragment of a deployment-wide provider credential has no business
   * in a curator's session. `includeKeyHint: false` drops it entirely. */
  function mask(doc, { includeKeyHint = true } = {}) {
    const key = String(doc.api_key || '');
    return {
      _key: doc._key,
      name: doc.name,
      provider: doc.provider,
      base_url: doc.base_url,
      default_model: doc.default_model || null,
      services: Array.isArray(doc.services) ? doc.services : [],
      active: doc.active === true,
      has_api_key: !!key,
      api_key_hint: key && includeKeyHint ? `••••${key.slice(-4)}` : null,
      created_at: doc.created_at,
      updated_at: doc.updated_at,
      created_by: doc.created_by || null,
      updated_by: doc.updated_by || null
    };
  }
  function cleanServices(raw) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw httpErr('VALIDATION_ERROR', 400, 'services must be an array of service keys');
    const out = [];
    for (const s of raw) {
      if (!SERVICES.has(s)) {
        throw httpErr('VALIDATION_ERROR', 400, `unknown service "${s}" — must be one of: ${[...SERVICES].join(', ')}`);
      }
      if (!out.includes(s)) out.push(s);
    }
    return out;
  }
  function validate({ name, provider, base_url, api_key, services }, { partial = false } = {}) {
    const out = {};
    if (!partial || name !== undefined) {
      const n = String(name || '').trim();
      if (!n) throw httpErr('VALIDATION_ERROR', 400, 'name is required');
      if (n.length > NAME_MAX) throw httpErr('VALIDATION_ERROR', 400, `name must be at most ${NAME_MAX} characters`);
      out.name = n;
    }
    if (!partial || provider !== undefined) {
      if (!PROVIDERS.has(provider)) {
        throw httpErr('VALIDATION_ERROR', 400, `provider must be one of: ${[...PROVIDERS].join(', ')}`);
      }
      out.provider = provider;
    }
    if (!partial || base_url !== undefined) {
      const u = String(base_url || '').trim();
      let parsed;
      try {
        parsed = new URL(u);
      } catch {
        /* caught below */
      }
      if (!parsed || !/^https?:$/.test(parsed.protocol)) {
        throw httpErr('VALIDATION_ERROR', 400, 'base_url must be an http(s) URL (e.g. https://api.openai.com/v1)');
      }
      out.base_url = u.replace(/\/+$/, '');
    }
    // Key: required whole on create; on update, absent/empty means KEEP the old
    // one (the UI never echoes it back) — only a non-empty string replaces it.
    if (api_key !== undefined && String(api_key).length > 0) out.api_key = String(api_key);
    else if (!partial) throw httpErr('VALIDATION_ERROR', 400, 'api_key is required');
    out.services = cleanServices(services);
    return out;
  }
  // The actor is the SHARED controller shape {sub, name, source_ip} from
  // controllers/actor-from.js — the shape the actorFrom helper produces for
  // every OKF controller. The stored field names are unchanged.
  function audit(action, doc, opts, description) {
    return auditService.writeAudit({
      actor: (opts.actor && opts.actor.sub) || 'system',
      actor_name: (opts.actor && opts.actor.name) || null,
      action: `model_config.${action}`,
      repo_id: 'model-configs',
      description,
      details: { config_key: doc && doc._key, name: doc && doc.name },
      source_ip: (opts.actor && opts.actor.source_ip) || null
    });
  }
  async function listConfigs(opts = {}) {
    return withSpan('okf.model_config.list', async () => {
      const rows = await store.listConfigs();
      // The env judge rides along so the panel's "System default (environment)"
      // option can NAME the model it resolves to (David 2026-10-24: the default
      // LLM config — the .env RAGAS_JUDGE_* pair — must be selectable, and a
      // default control must never be the only statement of what is in use).
      // base_url + model only — the env key never crosses the wire.
      const envJudge = env.RAGAS_JUDGE_BASE_URL ? { base_url: env.RAGAS_JUDGE_BASE_URL, model: envJudgeModel() } : null;
      // The list is readable by every OKF user (the RAGAS judge picker needs
      // it); `opts.includeKeyHint` is false for a caller without tools-admin,
      // so a fragment of a provider credential never reaches a curator.
      // The deployment opt-in rides along: a named configuration does NOT
      // enable the legs that follow the opt-in (topic links, CSV topics,
      // manifest summary) — those need VLLM_ENDPOINT. The panel warns when a
      // configuration is active while the gate is closed.
      const deploymentOptIn = !!modelCache.optedInVllmBase();
      return {
        configs: rows.map((d) => mask(d, opts)),
        env_judge: envJudge,
        env_pick: ENV_PICK,
        deployment_opt_in: deploymentOptIn
      };
    });
  }
  async function createConfig(payload = {}, opts = {}) {
    return withSpan('okf.model_config.create', async (span) => {
      const clean = validate(payload);
      if ((await store.nameTaken(clean.name)).length > 0)
        throw httpErr('NAME_TAKEN', 409, `a model configuration named "${clean.name}" already exists`);
      const now = new Date().toISOString();
      const doc = {
        _key: `mc${Date.now()}-${randomUUID().slice(0, 6)}`,
        name: clean.name,
        provider: clean.provider,
        base_url: clean.base_url,
        api_key: clean.api_key,
        default_model:
          typeof payload.default_model === 'string' && payload.default_model.trim()
            ? payload.default_model.trim()
            : null,
        // Unchecked boxes = a dormant config nothing routes to ([] serves no
        // service — what an empty checkbox row shows). New configs default to
        // the flagship consumer so create-activate-judge "just works"; an
        // explicit empty array on create means "I will pick later".
        services: clean.services.length ? clean.services : ['ragas_judge'],
        active: false, // created INACTIVE — activation is an explicit act
        created_at: now,
        updated_at: now,
        created_by: (opts.actor && opts.actor.sub) || 'system',
        updated_by: (opts.actor && opts.actor.sub) || 'system'
      };
      await store.saveConfig(doc);
      span.setAttribute('okf.model_config.name', doc.name);
      await audit('create', doc, opts, `model configuration "${doc.name}" created`);
      return mask(doc);
    });
  }
  async function loadDoc(key) {
    const doc = await store.getConfigDoc(key);
    if (!doc) throw httpErr('MODEL_CONFIG_NOT_FOUND', 404, `model configuration ${key} not found`);
    return doc;
  }
  async function updateConfig(key, payload = {}, opts = {}) {
    return withSpan('okf.model_config.update', async (span) => {
      const doc = await loadDoc(key);
      // Validate against the MERGED shape so partial patches type-check; the
      // key is only in the merge when the caller actually sent one (absent →
      // keep the stored key; empty string → also keep, the UI never echoes it).
      const merged = {
        name: payload.name !== undefined ? payload.name : doc.name,
        provider: payload.provider !== undefined ? payload.provider : doc.provider,
        base_url: payload.base_url !== undefined ? payload.base_url : doc.base_url,
        services: payload.services !== undefined ? payload.services : doc.services
      };
      if (payload.api_key !== undefined && String(payload.api_key).length > 0) merged.api_key = payload.api_key;
      const clean = validate(merged, { partial: true });
      if ((await store.nameTaken(clean.name)).some((k) => k !== key))
        throw httpErr('NAME_TAKEN', 409, `a model configuration named "${clean.name}" already exists`);
      const patch = {
        ...clean,
        updated_at: new Date().toISOString(),
        updated_by: (opts.actor && opts.actor.sub) || 'system'
      };
      if (payload.default_model !== undefined) {
        patch.default_model =
          typeof payload.default_model === 'string' && payload.default_model.trim()
            ? payload.default_model.trim()
            : null;
      }
      await store.updateConfigDoc(key, patch);
      span.setAttribute('okf.model_config.name', clean.name);
      await audit('update', { _key: key, name: clean.name }, opts, `model configuration "${clean.name}" modified`);
      return mask(await loadDoc(key));
    });
  }
  async function copyConfig(key, opts = {}) {
    return withSpan('okf.model_config.copy', async (span) => {
      const src = await loadDoc(key);
      let name = `Copy of ${src.name}`.slice(0, NAME_MAX);
      let n = 2;
      while ((await store.nameTaken(name)).length > 0) {
        name = `Copy of ${src.name} ${n}`.slice(0, NAME_MAX);
        n += 1;
        if (n > 99) throw httpErr('NAME_TAKEN', 409, 'too many copies of this configuration — rename first');
      }
      const now = new Date().toISOString();
      const doc = {
        _key: `mc${Date.now()}-${randomUUID().slice(0, 6)}`,
        name,
        provider: src.provider,
        base_url: src.base_url,
        api_key: src.api_key,
        default_model: src.default_model,
        services: Array.isArray(src.services) ? src.services : [],
        active: false,
        created_at: now,
        updated_at: now,
        created_by: (opts.actor && opts.actor.sub) || 'system',
        updated_by: (opts.actor && opts.actor.sub) || 'system'
      };
      await store.saveConfig(doc);
      span.setAttribute('okf.model_config.name', name);
      await audit('copy', doc, opts, `model configuration "${src.name}" copied as "${name}"`);
      return mask(doc);
    });
  }
  async function activateConfig(key, opts = {}) {
    return withSpan('okf.model_config.activate', async (span) => {
      const doc = await loadDoc(key);
      await store.deactivateAll();
      await store.updateConfigDoc(key, { active: true, updated_at: new Date().toISOString() });
      span.setAttribute('okf.model_config.name', doc.name);
      await audit('activate', doc, opts, `model configuration "${doc.name}" activated (all others deactivated)`);
      return mask(await loadDoc(key));
    });
  }
  async function deactivateConfig(key, opts = {}) {
    return withSpan('okf.model_config.deactivate', async (span) => {
      const doc = await loadDoc(key);
      await store.updateConfigDoc(key, { active: false, updated_at: new Date().toISOString() });
      span.setAttribute('okf.model_config.name', doc.name);
      await audit('deactivate', doc, opts, `model configuration "${doc.name}" deactivated`);
      return mask(await loadDoc(key));
    });
  }
  async function deleteConfig(key, opts = {}) {
    return withSpan('okf.model_config.delete', async (span) => {
      const doc = await loadDoc(key);
      await store.removeConfig(key);
      span.setAttribute('okf.model_config.name', doc.name);
      await audit(
        'delete',
        doc,
        opts,
        `model configuration "${doc.name}" deleted${doc.active ? ' (was active — env default now applies)' : ''}`
      );
      return { deleted: key };
    });
  }
  async function fetchModelList({ provider, base_url, api_key }) {
    const base = String(base_url || '').replace(/\/+$/, '');
    const url = provider === 'anthropic' ? `${base.replace(/\/v1$/, '')}/v1/models` : openAiModelsUrl(base);
    const headers =
      provider === 'anthropic'
        ? { 'x-api-key': api_key, 'anthropic-version': '2023-06-01' }
        : { Authorization: `Bearer ${api_key}` };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), LIST_TIMEOUT_MS);
    let resp;
    try {
      resp = await httpFetch(url, { headers, signal: ctrl.signal });
    } catch (e) {
      throw httpErr('MODEL_LIST_FAILED', 502, `could not reach ${url}: ${e.message}`);
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      let hint = '';
      // The one mismatch users actually hit (live, 2026-10-19: MiniMax's
      // /anthropic base saved under the openai provider): the OpenAI wire
      // does not match that base — it publishes no OpenAI model list (404),
      // or it wants x-api-key instead of a bearer (401; a wrong key must not
      // read like a missing listing, hence the extra hint clause). Either
      // way the base speaks Anthropic and the provider is wrong.
      if ((resp.status === 404 || resp.status === 401) && provider === 'openai' && /\/anthropic\/?$/.test(base)) {
        hint =
          ' — this base URL looks like an Anthropic-compatible endpoint: switch the provider to Anthropic' +
          (resp.status === 401 ? ' (or check the API key)' : '');
      }
      throw httpErr('MODEL_LIST_FAILED', 502, `model listing returned ${resp.status}: ${body.slice(0, 200)}${hint}`);
    }
    const j = await resp.json().catch(() => null);
    const data = j && (Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : null);
    if (!data) throw httpErr('MODEL_LIST_FAILED', 502, 'endpoint did not return a model list');
    return data
      .map((m) => (typeof m === 'string' ? m : m && (m.id || m.model || m.name)))
      .filter((s) => typeof s === 'string' && s.trim())
      .sort((a, b) => a.localeCompare(b));
  }
  async function pingModel({ provider, base_url, api_key, model }) {
    const base = String(base_url || '').replace(/\/+$/, '');
    // The shared URL rule (src/domain/model-config/llm-url.js) — the ping and the real calls
    // must never disagree on the path (2026-10-21: a versioned base pinged OK
    // while the benchmark answer leg force-appended /v1 and 404'd every row).
    const url = provider === 'anthropic' ? `${base.replace(/\/v1$/, '')}/v1/messages` : openAiChatUrl(base);
    const headers =
      provider === 'anthropic'
        ? { 'x-api-key': api_key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }
        : { Authorization: `Bearer ${api_key}`, 'content-type': 'application/json' };
    if (provider !== 'anthropic') {
      // The REAL wire, not a minimal ping (David 2026-10-21: "the connection
      // test works... no 404" while every real call failed): send the same
      // optional params the answer/curation legs send, through the same
      // adaptive negotiation — a passing test now proves the exact shape
      // production uses, and a param the endpoint rejects gets dropped here
      // exactly as it would mid-run.
      try {
        const resp = await adaptiveChatCompletion({
          url,
          headers,
          body: {
            model,
            max_tokens: 16,
            temperature: 0,
            messages: [{ role: 'user', content: 'Reply with the single word: pong' }],
            response_format: { type: 'json_object' }
          },
          timeoutMs: TEST_TIMEOUT_MS,
          disableThinking: true,
          // A ping must stay a ping: no budget ladder (a thinking model would
          // climb ~7 rungs for tens of minutes with the UI hung). A starved
          // 16-token answer is reported honestly instead.
          disableBudgetLadder: true
        });
        const starved =
          resp &&
          resp.data &&
          resp.data.choices &&
          resp.data.choices[0] &&
          (!resp.data.choices[0].message || !resp.data.choices[0].message.content) &&
          resp.data.usage &&
          resp.data.usage.completion_tokens_details &&
          Number(resp.data.usage.completion_tokens_details.reasoning_tokens) > 0;
        if (starved) {
          return {
            ok: false,
            error:
              'the model spent all 16 ping tokens thinking and wrote nothing — it will starve strict-JSON calls; raise call budgets or pick a model that can answer'
          };
        }
        return { ok: true };
      } catch (e) {
        // Preserve the transport-vs-HTTP distinction testConnection keys on:
        // "could not reach" means the endpoint was never reached (endpoint_ok
        // false); any HTTP status proves it WAS reached.
        if (!e.response) return { ok: false, error: `could not reach ${url}: ${e.message}` };
        const data = e.response.data;
        const text = data ? (typeof data === 'string' ? data : JSON.stringify(data)) : e.message;
        return { ok: false, error: `generation returned ${e.response.status}: ${String(text).slice(0, 200)}` };
      }
    }
    const body = JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TEST_TIMEOUT_MS);
    let resp;
    try {
      resp = await httpFetch(url, { method: 'POST', headers, body, signal: ctrl.signal });
    } catch (e) {
      return { ok: false, error: `could not reach ${url}: ${e.message}` };
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      return { ok: false, error: `generation returned ${resp.status}: ${text.slice(0, 200)}` };
    }
    return { ok: true };
  }
  async function listModels(key) {
    return withSpan('okf.model_config.list_models', async (span) => {
      const doc = await loadDoc(key);
      const models = await fetchModelList(doc);
      span.setAttribute('okf.model_config.models_n', models.length);
      return { models };
    });
  }
  async function listModelsPreview(payload = {}) {
    return withSpan('okf.model_config.list_models_preview', async (span) => {
      const provider = payload.provider;
      if (!PROVIDERS.has(provider)) {
        throw httpErr('VALIDATION_ERROR', 400, `provider must be one of: ${[...PROVIDERS].join(', ')}`);
      }
      const u = String(payload.base_url || '').trim();
      let parsed;
      try {
        parsed = new URL(u);
      } catch {
        /* caught below */
      }
      if (!parsed || !/^https?:$/.test(parsed.protocol)) {
        throw httpErr('VALIDATION_ERROR', 400, 'base_url must be an http(s) URL');
      }
      const api_key = String(payload.api_key || '');
      if (!api_key) throw httpErr('VALIDATION_ERROR', 400, 'api_key is required for a preview listing');
      const models = await fetchModelList({ provider, base_url: u, api_key });
      span.setAttribute('okf.model_config.models_n', models.length);
      return { models };
    });
  }
  async function testConnection(payload = {}) {
    return withSpan('okf.model_config.test', async (span) => {
      let provider = payload.provider;
      let base_url = payload.base_url;
      let api_key = payload.api_key;
      let model = typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : null;
      if (payload.key) {
        const doc = await loadDoc(payload.key);
        if (provider === undefined) provider = doc.provider;
        if (base_url === undefined) base_url = doc.base_url;
        if (!api_key) api_key = doc.api_key;
        if (!model) model = doc.default_model || null;
      }
      if (!PROVIDERS.has(provider) || !base_url || !api_key) {
        throw httpErr('VALIDATION_ERROR', 400, 'provider, base_url and api_key (typed or via key) are required');
      }
      if (!model) {
        span.setAttribute('okf.model_config.test_ok', false);
        return {
          ok: false,
          endpoint_ok: null,
          model: null,
          generation_ok: null,
          latency_ms: 0,
          error: 'no model to test — type or pick a model first'
        };
      }
      const t0 = Date.now();
      const ping = await pingModel({ provider, base_url, api_key, model });
      const out = {
        ok: ping.ok,
        // A real HTTP answer (even 401/404) proves the endpoint was REACHED —
        // only transport failures mean "could not reach".
        endpoint_ok: ping.ok || !/could not reach/.test(ping.error || ''),
        model,
        generation_ok: ping.ok,
        latency_ms: Date.now() - t0
      };
      if (!ping.ok) out.error = ping.error;
      span.setAttribute('okf.model_config.test_ok', out.ok);
      span.setAttribute('okf.model_config.test_generation_ok', out.generation_ok === true);
      return out;
    });
  }
  async function resolveModelOverride(pick = {}) {
    let doc;
    // ENV_PICK (David 2026-10-24: "RAGAS generation/benchmark must allow the
    // user to choose the default LLM configuration for the system"): the UI's
    // explicit "System default (environment)" choice. Without it, an empty pick
    // means the ACTIVE config — on this deployment GLM-5.3-flash (rate-limited)
    // — and the env-configured judge is unreachable whenever an active config
    // exists. Returning null here sends the sidecar to the env/builtin judge.
    if (pick.config_key === ENV_PICK) return null;
    if (pick.config_key) {
      doc = await loadDoc(pick.config_key).catch(() => null);
      if (!doc) throw httpErr('MODEL_CONFIG_NOT_FOUND', 404, `model configuration ${pick.config_key} not found`);
    } else {
      doc = await store.getActiveConfig();
      // Service scoping (the checkboxes): an active config only serves the
      // features on its list; [] is dormant. Explicit picks skip this — the
      // operator named the config on purpose.
      if (doc && pick.service && Array.isArray(doc.services) && !doc.services.includes(pick.service)) return null;
    }
    if (!doc) return null;
    return {
      provider: doc.provider,
      base_url: doc.base_url,
      model: (typeof pick.model === 'string' && pick.model.trim()) || doc.default_model || null,
      api_key: doc.api_key,
      source: pick.config_key ? 'picked' : 'active',
      config_key: doc._key,
      config_name: doc.name
    };
  }
  function envJudgeModel(effectiveModel) {
    // The SIDECAR's own answer: the model it judged with, read back from
    // the sidecar's run record.
    if (effectiveModel) return effectiveModel;
    // The PRE-ANSWER guess — this process's own pin.
    const named = (env.RAGAS_JUDGE_MODEL || '').trim();
    if (named) return named;
    // The deployment's spelling — the SIDECAR's spelling only: the
    // VLLM_LLM_MODEL_ID pin. A raw VLLM_MODEL_ID (okf-server's own escape
    // hatch) never reaches it, so naming it here would describe a judge
    // that does not exist.
    return modelCache.envPinLLMSpelling() || null;
  }
  function judgeFidelity(override, effectiveModel) {
    if (!override) {
      return {
        source: env.RAGAS_JUDGE_BASE_URL ? 'env' : 'builtin-default',
        config: null,
        model: envJudgeModel(effectiveModel)
      };
    }
    return { source: override.source, config: override.config_name, model: override.model };
  }
  // the ensureCollection legacy export took the db — the composition root
  // owns the connection now, so the wrapper drops the arg.
  async function ensureCollection() {
    return store.ensureCollection();
  }

  return {
    mask,
    cleanServices,
    validate,
    fetchModelList,
    pingModel,
    envJudgeModel,
    judgeFidelity,
    ensureCollection,
    listConfigs,
    createConfig,
    updateConfig,
    copyConfig,
    activateConfig,
    deactivateConfig,
    deleteConfig,
    listModels,
    listModelsPreview,
    testConnection,
    resolveModelOverride
  };
}

module.exports = { PROVIDERS, SERVICES, ENV_PICK, NAME_MAX, httpErr, createModelConfigService };
