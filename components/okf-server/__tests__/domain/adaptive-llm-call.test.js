// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The adaptive-llm-call DOMAIN factory — the negotiation/budget layers over
// an INJECTED axios-shaped transport. No jest.mock: `post` is a plain fake
// (resolve with {data} / reject with {response:{status,data}}) and the
// logger records into arrays, so the seam proves the layers themselves.
// The shim composes it with the real axios + logger.

const {
  createAdaptiveLlmCall,
  NO_THINK_PARAMS,
  MAX_TOKENS_CEILING
} = require('../../src/domain/model-config/adaptive-llm-call');

function makeSvc() {
  const calls = { info: [], warn: [] };
  const posts = [];
  const svc = createAdaptiveLlmCall({
    post: async (url, body, config) => {
      posts.push({ url, body, config });
      const step =
        posts.length <= globalThis.__nextResponses.length
          ? globalThis.__nextResponses[posts.length - 1]
          : globalThis.__nextResponses[globalThis.__nextResponses.length - 1];
      if (step.reject) throw step.err;
      return step.resp;
    },
    logger: {
      info: (...a) => calls.info.push(a),
      warn: (...a) => calls.warn.push(a)
    }
  });
  globalThis.__nextResponses = [];
  return { svc, posts, calls };
}

const ok = (content, extra = {}) => ({
  resp: { data: { choices: [{ message: { content }, finish_reason: 'stop' }], usage: {} }, ...extra }
});
const bad400 = (text) => ({
  reject: true,
  err: { response: { status: 400, data: typeof text === 'string' ? text : JSON.stringify(text) } }
});
const baseBody = () => ({ model: 'm', messages: [], max_tokens: 500, response_format: { type: 'json_object' } });

beforeEach(() => {
  globalThis.__nextResponses = [];
});

describe('adaptive-llm-call domain — layer 1, the no-think negotiation', () => {
  test('a 400 that NAMES a param drops exactly that param and retries', async () => {
    const { svc, posts, calls } = makeSvc();
    globalThis.__nextResponses = [bad400('invalid params: thinking.type unknown'), ok('{"a":1}')];
    const body = baseBody();
    Object.assign(body, NO_THINK_PARAMS);
    const resp = await svc.adaptiveChatCompletion({ url: 'http://x', body });
    expect(resp.data.choices[0].message.content).toBe('{"a":1}');
    expect(posts).toHaveLength(2);
    expect(body.thinking).toBeUndefined(); // the 400 NAMED thinking — dropped
    expect(body.enable_thinking).toBe(false); // never named — stays (named-only negotiation)
    expect(body.response_format).toBeDefined();
    expect(calls.info[0][0]).toBe('adaptive_llm.param_rejected');
    expect(calls.info[0][1].dropped).toBe('thinking');
  });

  test('a 400 naming BOTH conventions drops exactly those two', async () => {
    const { svc, posts } = makeSvc();
    globalThis.__nextResponses = [
      bad400('unknown parameter thinking; enable_thinking is not supported'),
      ok('{"a":1}')
    ];
    const body = baseBody();
    Object.assign(body, NO_THINK_PARAMS);
    await svc.adaptiveChatCompletion({ url: 'http://x', body });
    expect(posts).toHaveLength(2);
    expect(body.thinking).toBeUndefined();
    expect(body.enable_thinking).toBeUndefined();
    expect(body.response_format).toBeDefined(); // still never named
  });

  test('a generic 400 drops response_format ALONE first, then the optional pair', async () => {
    const { svc, posts } = makeSvc();
    globalThis.__nextResponses = [bad400('bad request'), bad400('bad request'), ok('{"a":1}')];
    const body = baseBody();
    const resp = await svc.adaptiveChatCompletion({ url: 'http://x', body, disableThinking: true });
    expect(resp.data.choices[0].message.content).toBe('{"a":1}');
    expect(posts).toHaveLength(3);
    expect(body.response_format).toBeUndefined(); // round 1: response_format ALONE
    expect(body.enable_thinking).toBeUndefined(); // round 2: the optional strip
    expect(body.thinking).toBeUndefined();
  });

  test('with only response_format left, a second generic 400 propagates (no bare strip)', async () => {
    const { svc, posts } = makeSvc();
    globalThis.__nextResponses = [bad400('bad request'), bad400('bad request'), ok('{"a":1}')];
    const body = baseBody();
    await expect(svc.adaptiveChatCompletion({ url: 'http://x', body })).rejects.toMatchObject({
      response: { status: 400 }
    });
    expect(posts).toHaveLength(2);
  });

  test('a bare 400 (nothing left to drop) propagates', async () => {
    const { svc } = makeSvc();
    globalThis.__nextResponses = [bad400('model does not exist')];
    const body = { model: 'm', messages: [], max_tokens: 5 };
    await expect(svc.adaptiveChatCompletion({ url: 'http://x', body })).rejects.toMatchObject({
      response: { status: 400 }
    });
  });

  test('the negotiation loop is bounded (never loops unbounded)', async () => {
    const { svc, posts } = makeSvc();
    const forever = bad400('bad request');
    globalThis.__nextResponses = Array(12).fill(forever);
    const body = { model: 'm', messages: [] };
    await expect(svc.adaptiveChatCompletion({ url: 'http://x', body })).rejects.toMatchObject({
      response: { status: 400 }
    });
    expect(posts.length).toBeLessThan(10);
  });

  test('non-400 errors propagate immediately (no negotiation)', async () => {
    const { svc, posts } = makeSvc();
    globalThis.__nextResponses = [{ reject: true, err: { response: { status: 429, data: 'slow down' } } }];
    await expect(svc.adaptiveChatCompletion({ url: 'http://x', body: baseBody() })).rejects.toMatchObject({
      response: { status: 429 }
    });
    expect(posts).toHaveLength(1);
  });
});

describe('adaptive-llm-call domain — layer 2, the budget ladder', () => {
  test('a starved answer climbs: max_tokens x4 per rung, clock doubles', async () => {
    const { svc, posts, calls } = makeSvc();
    const starved = () => ({
      resp: {
        data: {
          choices: [{ message: { content: '' }, finish_reason: 'length' }],
          usage: { completion_tokens_details: { reasoning_tokens: 1200 } }
        }
      }
    });
    globalThis.__nextResponses = [starved(), starved(), ok('done')];
    const body = baseBody();
    const resp = await svc.adaptiveChatCompletion({ url: 'http://x', body, timeoutMs: 1000 });
    expect(resp.data.choices[0].message.content).toBe('done');
    expect(posts).toHaveLength(3);
    expect(body.max_tokens).toBe(8000); // 500 -> 2000 -> 8000
    expect(posts[1].config.timeout).toBe(2000);
    expect(posts[2].config.timeout).toBe(4000);
    expect(calls.warn.some((w) => w[0] === 'adaptive_llm.budget_starved_retry')).toBe(true);
  });

  test('the ladder STOPS at MAX_TOKENS_CEILING', async () => {
    const { svc, posts } = makeSvc();
    const starved = () => ({
      resp: {
        data: {
          choices: [{ message: { content: '' }, finish_reason: 'length' }],
          usage: { completion_tokens_details: { reasoning_tokens: 5 } }
        }
      }
    });
    globalThis.__nextResponses = Array(12).fill(starved());
    const body = baseBody();
    body.max_tokens = 20000;
    await svc.adaptiveChatCompletion({ url: 'http://x', body });
    expect(body.max_tokens).toBe(MAX_TOKENS_CEILING);
    expect(body.max_tokens).toBe(32768);
    expect(posts.length).toBe(2); // 20000 -> 80000 capped to 32768, next loop check fails
  });

  test('a declared budget gates a rung the remaining clock cannot hold', async () => {
    const { svc, posts, calls } = makeSvc();
    const starved = () => ({
      resp: {
        data: {
          choices: [{ message: { content: '' }, finish_reason: 'length' }],
          usage: { completion_tokens_details: { reasoning_tokens: 5 } }
        }
      }
    });
    globalThis.__nextResponses = [starved()];
    const body = baseBody();
    // DETERMINISTIC CLOCK (CI flake 2026-12-29, !1799): a wall-clock budgetMs
    // of 1ms raced the first attempt's pre-flight — a loaded CI runner can
    // burn the whole budget minting the deadline, and the pre-flight throws
    // "exhausted its budget" before any post. The budget is now spent INSIDE
    // the transport: once the (mocked) first response is in, Date.now jumps
    // past the rung's floor, so the RUNG — not the first post — is what the
    // budget gates, on any machine, at any load.
    const realNow = Date.now.bind(Date);
    const clockSpy = jest
      .spyOn(Date, 'now')
      .mockImplementation(() => realNow() + (posts.length >= 1 ? 5000 : 0));
    let resp;
    try {
      resp = await svc.adaptiveChatCompletion({ url: 'http://x', body, timeoutMs: 5000, budgetMs: 5000 });
    } finally {
      clockSpy.mockRestore();
    }
    expect(posts).toHaveLength(1);
    expect(calls.warn.some((w) => w[0] === 'adaptive_llm.budget_blocked')).toBe(true);
    expect(resp.data.choices[0].finish_reason).toBe('length');
  });

  test('disableBudgetLadder keeps a ping a ping', async () => {
    const { svc, posts } = makeSvc();
    const starved = () => ({
      resp: {
        data: {
          choices: [{ message: { content: '' }, finish_reason: 'length' }],
          usage: { completion_tokens_details: { reasoning_tokens: 5 } }
        }
      }
    });
    globalThis.__nextResponses = [starved()];
    await svc.adaptiveChatCompletion({
      url: 'http://x',
      body: baseBody(),
      disableBudgetLadder: true
    });
    expect(posts).toHaveLength(1);
  });

  test('a healthy answer never climbs', async () => {
    const { svc, posts } = makeSvc();
    globalThis.__nextResponses = [ok('{"a":1}')];
    await svc.adaptiveChatCompletion({ url: 'http://x', body: baseBody() });
    expect(posts).toHaveLength(1);
  });
});

describe('adaptive-llm-call domain — surface', () => {
  test('disableThinking stamps BOTH wire conventions onto the body', async () => {
    const { svc, posts } = makeSvc();
    globalThis.__nextResponses = [ok('{"a":1}')];
    const body = baseBody();
    await svc.adaptiveChatCompletion({ url: 'http://x', body, disableThinking: true });
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.enable_thinking).toBe(false);
    expect(posts[0].config).toMatchObject({ timeout: 60000 });
  });

  test('NO_THINK_PARAMS is exported unchanged', () => {
    expect(NO_THINK_PARAMS).toEqual({ thinking: { type: 'disabled' }, enable_thinking: false });
  });
});
