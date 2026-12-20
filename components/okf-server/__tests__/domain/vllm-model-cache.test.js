'use strict';

// Seam suite for the DOMAIN vllm-model-cache factory (leaf wave L14,
// #2711). Requires the real factory directly and injects EVERYTHING the
// world owns: the axios-shaped transport, the sha256 hasher, the
// logger, a live env object, the clock, and the jitter source. The 45K
// legacy suite drives the composed instance through the shim with its
// axios auto-mock and Date.now spy; this suite pins the SAME contracts
// at the factory boundary with explicit fakes.

const {
  createVllmModelCache,
  coerceWindow,
  MAX_SANE_MODEL_WINDOW_TOKENS
} = require('../../src/domain/model-config/vllm-model-cache');

const MODEL_TTL_DEFAULT_SECONDS = 60;

function make({ responses, env, clockStart } = {}) {
  const calls = { gets: [], warns: [], randoms: 0 };
  let now = clockStart === undefined ? 1_000_000 : clockStart;
  const queue = (responses || []).slice();
  const get = async (url, cfg) => {
    calls.gets.push({ url, cfg });
    const next = queue.length ? queue.shift() : { ok: true, data: { data: [{ id: 'm' }] } };
    if (next instanceof Error) throw next;
    if (next && next.err) throw next.err;
    return next;
  };
  const logger = { warn: (...a) => calls.warns.push(a), info: () => {} };
  const svc = createVllmModelCache({
    get,
    sha256Hex: (key) => 'hash-' + (key || ''),
    logger,
    env: env || {},
    now: () => now,
    random: () => {
      calls.randoms += 1;
      return 0.5;
    }
  });
  return {
    svc,
    calls,
    queue,
    tick: (ms) => {
      now += ms;
    },
    env
  };
}

const OK = (data) => ({ ok: true, status: 200, data });
const serving = (id, window) => OK({ data: [{ id, max_model_len: window }] });

describe('vllm-model-cache domain factory (L14)', () => {
  test('coerceWindow drops every unusable payload and keeps only sane integers', () => {
    expect(coerceWindow(65536)).toBe(65536);
    expect(coerceWindow('2048')).toBe(2048); // digit strings coerce
    expect(coerceWindow('1e15')).toBeNull(); // NOT parseInt-truncated
    expect(coerceWindow('3.5')).toBeNull();
    expect(coerceWindow(3.5)).toBeNull();
    expect(coerceWindow(-1)).toBeNull(); // the "unknown" sentinels
    expect(coerceWindow(0)).toBeNull();
    expect(coerceWindow(MAX_SANE_MODEL_WINDOW_TOKENS + 1)).toBeNull();
    expect(coerceWindow(undefined)).toBeNull();
    expect(MAX_SANE_MODEL_WINDOW_TOKENS).toBe(10000000);
  });

  test('ttlSeconds: whole seconds only — fractional or garbage keeps the default', () => {
    const mk = (MODEL_DETECT_TTL) => make({ env: { MODEL_DETECT_TTL } }).svc.ttlSeconds();
    expect(mk('120')).toBe(120);
    expect(mk('0.5')).toBe(MODEL_TTL_DEFAULT_SECONDS); // NOT silently 0
    expect(mk('-3')).toBe(MODEL_TTL_DEFAULT_SECONDS);
    expect(mk('')).toBe(MODEL_TTL_DEFAULT_SECONDS);
    expect(mk('abc')).toBe(MODEL_TTL_DEFAULT_SECONDS);
    expect(mk(undefined)).toBe(MODEL_TTL_DEFAULT_SECONDS);
  });

  test('probe: one call serves id AND window; ambiguity is visible; the timeout travels', async () => {
    const { svc, calls } = make({ responses: [serving('granite', 65536)] });
    const out = await svc.getServedModelId('http://vllm:8000', { apiKey: 'k1' });
    expect(out).toBe('granite');
    expect(calls.gets).toHaveLength(1);
    expect(calls.gets[0].url).toContain('/v1/models');
    expect(calls.gets[0].cfg.headers.Authorization).toBe('Bearer k1');
    const win = await svc.getServedWindow('http://vllm:8000', { apiKey: 'k1' });
    expect(win).toMatchObject({ window: 65536, stale: false, error: null });
    expect(calls.gets).toHaveLength(1); // served from the SAME probe (cache hit)

    const amb = make({ responses: [OK({ data: [{ id: 'a' }, { id: 'b' }] })] });
    await amb.svc.getServedModelId('http://x:8000');
    expect(amb.calls.warns.some((w) => w[0] === 'vllm_model_cache.multi_model_endpoint')).toBe(true);
  });

  test('probe retry: a transient blip retries within the deadline, then succeeds', async () => {
    const blip = Object.assign(new Error('bad gateway'), { response: { status: 502 } });
    const { svc, calls } = make({ responses: [{ err: blip }, serving('m2')] });
    const out = await svc.getServedModelId('http://vllm:8000', { apiKey: 'k', timeoutMs: 9000 });
    expect(out).toBe('m2');
    expect(calls.gets).toHaveLength(2);
    expect(calls.randoms).toBeGreaterThan(0); // the jitter fired
  });

  test('fresh hit skips the network; expiry re-probes; the stale fallback beats broken', async () => {
    const { svc, calls, tick } = make({ responses: [serving('first')] });
    await svc.getServedModelId('http://v:8000', { apiKey: 'k' });
    tick(59_000); // inside the 60s window
    await svc.getServedModelId('http://v:8000', { apiKey: 'k' });
    expect(calls.gets).toHaveLength(1);
    tick(2_000); // past the TTL
    await svc.getServedModelId('http://v:8000', { apiKey: 'k' });
    expect(calls.gets).toHaveLength(2); // re-probed

    // Now the endpoint DIES with a last-known id: the failure is remembered
    // (cool-down), the stale id is served, and the degradation is LOUD.
    // The clock moves past the TTL first — a fresh entry would hit the
    // cache and never reach the probe at all.
    const dead = make({ responses: [serving('known')] });
    await dead.svc.getServedModelId('http://v:8000', { apiKey: 'k' });
    dead.tick(61_000);
    dead.queue.length = 0;
    // ALL THREE attempts must fail — the probe retries the transient class,
    // and one failure followed by a default success would heal the probe.
    for (let i = 0; i < 3; i++) {
      dead.queue.push({ err: Object.assign(new Error('conn refused'), { code: 'ECONNREFUSED' }) });
    }
    const stale = await dead.svc.getServedModelId('http://v:8000', { apiKey: 'k' });
    expect(stale).toBe('known');
    // 1 successful probe + ALL 3 attempts of the failed one (the transient
    // class retries within the deadline before giving up).
    expect(dead.calls.gets).toHaveLength(4);
    expect(dead.calls.warns.some((w) => w[0] === 'vllm_model_cache.serving_stale')).toBe(true);
    // The cool-down: the next call does NOT touch the network.
    const again = await dead.svc.getServedModelId('http://v:8000', { apiKey: 'k' });
    expect(again).toBe('known');
    expect(dead.calls.gets).toHaveLength(4); // the cool-down: no further attempts
  });

  test('nothing ever known + loud caller: the actionable failure THROWS (a copy per caller)', async () => {
    const boom = Object.assign(new Error('HTTP 401'), { response: { status: 401 } });
    const { svc } = make({ responses: [{ err: boom }, { err: boom }, { err: boom }] });
    await expect(svc.getServedModelId('http://v:8000', { apiKey: 'k' })).rejects.toMatchObject({
      name: 'ModelDiscoveryError',
      code: 'MODEL_DISCOVERY_FAILED',
      status: 503
    });
    // The cool-down window: the SECOND caller gets its own error instance
    // (the stored stub is never handed out shared) — pin the copy contract:
    // two errors, two instances.
    let first;
    try {
      await svc.getServedModelId('http://v:8000', { apiKey: 'k' });
    } catch (e) {
      first = e;
    }
    let second;
    try {
      await svc.getServedModelId('http://v:8000', { apiKey: 'k' });
    } catch (e) {
      second = e;
    }
    expect(first).toBeInstanceOf(Error);
    expect(second).toBeInstanceOf(Error);
    expect(second).not.toBe(first);
    expect(second.message).toContain('401');
  });

  test('sameOrigin is endpoint identity, not host identity; malformed pairs warn once', () => {
    const { svc, calls } = make();
    const dep = 'http://vllm:8000';
    expect(svc.sameOrigin(dep, 'http://vllm:8000')).toBe(true);
    expect(svc.sameOrigin(dep, 'http://vllm:8000/v1')).toBe(true); // version prefix
    expect(svc.sameOrigin(dep, 'http://vllm:8000/llm')).toBe(false); // path prefix ≠ endpoint
    expect(svc.sameOrigin('http://h:8000/llm', 'http://h:8000/llm/tenant-b')).toBe(false);
    expect(svc.sameOrigin('http://h:8000', 'http://h:8000/tenant-b')).toBe(false);
    expect(svc.sameOrigin('not a url', dep)).toBe(false);
    expect(calls.warns.filter((w) => w[0] === 'vllm_model_cache.malformed_base')).toHaveLength(1);
    expect(svc.sameOrigin('not a url', dep)).toBe(false);
    expect(calls.warns.filter((w) => w[0] === 'vllm_model_cache.malformed_base')).toHaveLength(1); // once per pair
  });

  test('credentialForBase: own key wins; the deployment bearer never leaves the deployment endpoint', () => {
    const { svc } = make({ env: { VLLM_ENDPOINT: 'http://vllm:8000', VLLM_API_KEY: 'dep-secret' } });
    expect(svc.credentialForBase('http://vllm:8000', '')).toBe('dep-secret');
    expect(svc.credentialForBase('http://vllm:8000', 'own')).toBe('own');
    expect(svc.credentialForBase('http://judge:9000', '')).toBe('');
    expect(svc.credentialForBase('http://vllm:8000/llm', '')).toBe(''); // path prefix ≠ the endpoint
  });

  test('resolveVllmModelId: the pin wins; nothing configured throws the typed error', async () => {
    const pinned = make({ env: { VLLM_LLM_MODEL_ID: ' pinned ', VLLM_ENDPOINT: 'http://v:8000' } });
    await expect(pinned.svc.resolveVllmModelId('http://v:8000')).resolves.toBe('pinned'); // trimmed

    const none = make({ env: {} });
    await expect(none.svc.resolveVllmModelId('')).rejects.toMatchObject({
      code: 'MODEL_DISCOVERY_FAILED'
    });

    const gated = make({ env: {} });
    // requireOptedInBase throws SYNCHRONOUSLY (it is not async) — the
    // throw would escape a rejects wrapper, so catch it directly.
    let gatedErr;
    try {
      gated.svc.requireOptedInBase();
    } catch (e) {
      gatedErr = e;
    }
    expect(gatedErr).toMatchObject({ code: 'llm-not-configured' });
    const open = make({ env: { VLLM_ENDPOINT: 'http://opted:8000' } });
    expect(open.svc.requireOptedInBase()).toBe('http://opted:8000'); // sync
  });

  test('clearModelCache drops every map — the next call re-probes', async () => {
    const { svc, calls } = make({ responses: [serving('a'), serving('b')] });
    await svc.getServedModelId('http://v:8000', { apiKey: 'k' });
    svc.clearModelCache();
    const out = await svc.getServedModelId('http://v:8000', { apiKey: 'k' });
    expect(out).toBe('b');
    expect(calls.gets).toHaveLength(2);
  });
});
