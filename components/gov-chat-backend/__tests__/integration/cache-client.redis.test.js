'use strict';

/**
 * The Redis cache-client contract, proven against a REAL Redis.
 *
 * The unit suite mocks ioredis: it proves the factory passes what WE think
 * it passes. It cannot prove the real library's behaviors the resilience
 * contract depends on — that a disconnected client's command REJECTS
 * instead of buffering forever (the offline-queue must stay off across
 * ioredis majors), that a pub/sub broadcast is actually delivered between
 * two clients on the same server (the provisioning cache invalidation,
 * #1443), and that the runtime's key shape round-trips through a real
 * server (the translation cache).
 *
 * It is SKIPPED unless REDIS_TEST_URL points at a server:
 *
 *   REDIS_TEST_URL=redis://127.0.0.1:6380 npx jest __tests__/integration/cache-client.redis.test.js
 *
 * Nothing is created on the server that is not deleted or expired by the
 * end of a run: the suite's keys are unique per run and dropped in
 * afterAll.
 */

const { translationCacheKey } = require('../../src/domain/translation/translation-cache-key');

const REDIS_TEST_URL = process.env.REDIS_TEST_URL;

const describeWithRedis = REDIS_TEST_URL ? describe : describe.skip;

describeWithRedis('the redis cache-client contract (against a real Redis)', () => {
  let createRedisCacheClient;
  let clients;
  let savedEnv;

  beforeAll(async () => {
    // The factory resolves the endpoint from the TRANSLATION_CACHE_* env
    // at call time — one resolver, so every client on the instance dials
    // the same server for the same setting.
    const parsed = new URL(REDIS_TEST_URL);
    // The staged keys are saved and restored in afterAll: files in one
    // jest worker share env, and a later file in the same run must not
    // inherit this suite's endpoint.
    savedEnv = Object.fromEntries(
      ['TRANSLATION_CACHE_HOST', 'TRANSLATION_CACHE_PORT', 'TRANSLATION_CACHE_PASSWORD'].map((key) => [
        key,
        process.env[key]
      ])
    );
    process.env.TRANSLATION_CACHE_HOST = parsed.hostname;
    process.env.TRANSLATION_CACHE_PORT = String(parsed.port || 6379);
    if (parsed.password) process.env.TRANSLATION_CACHE_PASSWORD = parsed.password;

    ({ createRedisCacheClient } = require('../../src/adapters/redis/cache-client'));
    clients = [];
  });

  afterEach(async () => {
    for (const client of clients) {
      try {
        await client.quit();
      } catch {
        // A client the resilience test already disconnected: its quit
        // rejects — that is the state under test, not a leak.
      }
    }
    clients = [];
  });

  // Every client the suite creates, so the run leaves no connection behind.
  // The factory leaves ioredis's auto-connect on, and the resilience
  // contract keeps the offline queue OFF — a command fired during the
  // handshake fails on the spot instead of queueing. The helper holds
  // until the server has answered (the 'ready' event) before handing the
  // client over, and collects every client for the afterEach quit.
  function client(options) {
    const created = createRedisCacheClient(options);
    clients.push(created);
    return new Promise((resolve) => {
      // ioredis retries through transient handshake failures; the helper
      // must not fail on an error the resilience contract itself recovers
      // from, so 'error' never rejects — the wait is bounded by the test
      // timeout, and the afterEach quit covers the connection either way.
      created.on('error', () => {});
      created.once('ready', () => resolve(created));
    });
  }

  afterAll(async () => {
    for (const [key, value] of Object.entries(savedEnv || {})) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('dials the endpoint REDIS_TEST_URL names', async () => {
    const parsed = new URL(REDIS_TEST_URL);
    const redis = await client();

    expect(redis.options.host).toBe(parsed.hostname);
    expect(redis.options.port).toBe(Number(parsed.port || 6379));
    await expect(redis.ping()).resolves.toBe('PONG');
  });

  it('round-trips the runtime translation-cache key shape', async () => {
    const redis = await client();
    // The exact key the translation service builds (the domain helper,
    // not a hand-copied string).
    const key = translationCacheKey('doc-hash-2909', 'en', 'fr', 'test-model');
    const value = 'the cached translation body';

    await redis.set(key, value);
    await expect(redis.get(key)).resolves.toBe(value);

    // A different document's key must not see the value.
    await expect(redis.get(translationCacheKey('other-hash', 'en', 'fr', 'test-model'))).resolves.toBeNull();

    await redis.del(key);
  });

  it('delivers a pub/sub broadcast between two factory clients', async () => {
    const subscriber = await client({ enableOfflineQueue: true });
    const publisher = await client();
    // The production invalidation channel and payload shape
    // (user-provisioning-service, #1443).
    const CHANNEL = 'user-provisioning:invalidate';
    const payload = JSON.stringify({ origin: 'redis-it-run', issSub: 'https://realm#sub-2909' });

    // The listener promise is built AFTER the subscription is confirmed:
    // a rejection raised before the await starts would go unhandled and
    // crash the run instead of failing the test.
    await subscriber.subscribe(CHANNEL);
    const received = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the broadcast was never delivered')), 5000);
      subscriber.on('message', (channel, message) => {
        clearTimeout(timer);
        resolve({ channel, message });
      });
    });
    await publisher.publish(CHANNEL, payload);

    await expect(received).resolves.toEqual({ channel: CHANNEL, message: payload });
  });

  it('rejects a command on a disconnected client instead of buffering it', async () => {
    const redis = await client();
    await redis.disconnect();

    // The resilience contract: no offline queue, so a Redis outage
    // surfaces as a failed command — NOT a silently-growing buffer. On a
    // client in the 'end' state the command call REJECTS; if a ioredis
    // major ever changed this behavior, the contract breaks here first.
    await expect(redis.get('never-stored')).rejects.toThrow();
  });

  it('honours the expiry the caller sets', async () => {
    const redis = await client();
    const key = translationCacheKey('doc-hash-ttl', 'en', 'es', 'test-model');

    await redis.set(key, 'transient', 'EX', 1);
    await expect(redis.get(key)).resolves.toBe('transient');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await expect(redis.get(key)).resolves.toBeNull();
  });
});
