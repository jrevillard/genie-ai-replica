'use strict';

require('../setup-env');

// Mock ioredis BEFORE requiring service — constructor creates Redis client
const mockRedis = {
  get: jest.fn().mockResolvedValue(null),
  set: jest.fn().mockResolvedValue('OK'),
  del: jest.fn().mockResolvedValue(1),
  quit: jest.fn().mockResolvedValue('OK'),
  on: jest.fn()
};

// The constructor options are kept so a test can pin the connection
// contract the client was created with (host, port, resilience options)
jest.mock('ioredis', () =>
  jest.fn().mockImplementation((options) => {
    mockRedis.options = options;
    return mockRedis;
  })
);

jest.mock('crypto', () => ({
  createHash: jest.fn().mockReturnValue({
    update: jest.fn().mockReturnThis(),
    digest: jest.fn().mockReturnValue('abc123')
  })
}));

jest.mock(
  '../../shared-lib',
  () => ({
    // parsePositiveInt comes from the shared mock (the real pure function):
    // the service destructures it from the barrel for the #2666 knob.
    ...require('../mocks/shared-lib'),
    logger: {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn()
    },
    // Re-export the real one (pure, no deps): the service reads its env
    // policy at load time. The knob's parse is a deep real import — it
    // re-reads env at each isolated registry, which the #2666 suite pins.
    parsePositiveInt: require('../../../shared/lib/validation-utils').parsePositiveInt
  }),
  { virtual: true }
);

// Shared mock functions for backends — allows tests to configure
// behavior of instances created internally by the service
const mockCpuTranslate = jest.fn().mockResolvedValue(['translated text']);
const mockGpuTranslate = jest.fn().mockResolvedValue(['gpu translated text']);

jest.mock('../../src/adapters/cpu-translation/translation', () =>
  jest.fn().mockImplementation(() => ({
    translate: mockCpuTranslate,
    getSupportedLanguages: jest.fn().mockReturnValue({ en: 'English', fr: 'French', es: 'Spanish' }),
    getLanguageCode: jest.fn().mockImplementation((lang) => lang),
    getBackendInfo: jest.fn(() => ({ model: 'stub-model' })),
    init: jest.fn().mockResolvedValue(undefined)
  }))
);

jest.mock('../../src/adapters/vllm/translation', () => {
  const mock = jest.fn().mockImplementation(() => ({
    translate: mockGpuTranslate,
    getSupportedLanguages: jest.fn().mockReturnValue({ en: 'English', fr: 'French', es: 'Spanish' }),
    getLanguageCode: jest.fn().mockImplementation((lang) => lang),
    getBackendInfo: jest.fn(() => ({ model: 'stub-model' })),
    init: jest.fn().mockResolvedValue(undefined)
  }));
  // Stands for "the deployment named no endpoint of its own". The service
  // reads this to tell a configured GPU API from the in-cluster worker, so a
  // mock without it would silently take the configured path in every test.
  mock.isEndpointExplicit = jest.fn(() => false);
  return mock;
});

jest.mock('unified', () => ({ unified: jest.fn() }), { virtual: true });
jest.mock('remark-parse', () => ({ default: jest.fn() }), { virtual: true });
jest.mock('remark-stringify', () => ({ default: jest.fn() }), { virtual: true });
jest.mock('unist-util-visit', () => ({ visit: jest.fn() }), { virtual: true });

// TODO: translateMarkdown tests are blocked by ESM dynamic imports.
// The service loads unified/remark-parse/remark-stringify via `await import()`
// in init(), which jest.mock() cannot intercept. To test properly:
// 1. Run integration tests in a Docker container with real ESM support, or
// 2. Refactor the service to accept a markdown processor via dependency injection.

const CpuTranslateBackend = require('../../src/adapters/cpu-translation/translation');
const GpuTranslateBackend = require('../../src/adapters/vllm/translation');

let translationService;
let savedEnvVars;

beforeEach(() => {
  jest.clearAllMocks();
  mockRedis.get.mockResolvedValue(null);
  savedEnvVars = {};

  jest.isolateModules(() => {
    translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
      createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
      CpuTranslateBackend,
      GpuTranslateBackend
    });
  });
  translationService.initialized = false;
});

afterEach(() => {
  jest.useRealTimers();
  Object.keys(savedEnvVars).forEach((key) => {
    if (savedEnvVars[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnvVars[key];
    }
  });
});

function setEnv(key, value) {
  savedEnvVars[key] = process.env[key];
  // Assigning `undefined` to process.env stores the string "undefined", which
  // is truthy — an unset knob would then read as a set one. Delete instead.
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

describe('TranslationService', () => {
  // A fresh instance per case — `translationBackend` and `gpuNodeHost` are
  // read at module load, so changing env after the require proves nothing.
  const serviceWithEnv = (env) => {
    setEnv('TRANSLATION_BACKEND', env.backend);
    setEnv('GPU_NODE_HOST', env.gpuNodeHost);
    jest.isolateModules(() => {
      translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
        createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
        CpuTranslateBackend,
        GpuTranslateBackend
      });
    });
    translationService.initialized = false;
    translationService.backend = null;
    translationService.backendType = null;
    return translationService;
  };

  // A service whose bound is read from the env at load: the deadline knob is
  // read at module load, so changing it means re-requiring under isolation.
  // Shared by the plain-text bound tests and the in-flight waiter tests.
  const svcWithBound = (timeoutMs) => {
    setEnv('TRANSLATION_TIMEOUT_MS', timeoutMs);
    jest.isolateModules(() => {
      translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
        createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
        CpuTranslateBackend,
        GpuTranslateBackend
      });
    });
    translationService.initialized = true;
    translationService.backend = new CpuTranslateBackend();
    return translationService;
  };
  // The markdown pipeline is injected: the service loads unified and remark
  // through a dynamic import, which Jest cannot intercept (see the TODO at
  // the top). ONE injection the markdown-path suites share, so a service
  // shape change updates one stub instead of leaving a stale copy behind.
  const withInjectedMarkdownPipeline = (svc) => {
    svc.unified = () => ({
      use: () => ({
        parse: () => ({ type: 'root' }),
        stringify: () => 'TRANSLATED'
      })
    });
    svc.remarkParse = {};
    svc.remarkStringify = {};
    svc.visit = (tree, type, callback) => callback({ value: 'hello' });
    return svc;
  };
  describe('constructor', () => {
    it('should create instance with correct defaults', () => {
      expect(translationService.backend).toBeNull();
      expect(translationService.initialized).toBe(false);
      expect(translationService.inFlightTranslations).toBeInstanceOf(Map);
    });
  });

  describe('translation timeout bound (#2666)', () => {
    // The outer race that bounds one translation reads its bound at module
    // load; the suite re-requires the module under isolation to see it.
    // translateMarkdown itself is not drivable here (the unified/remark
    // dynamic imports cannot be intercepted — see the TODO at the top), so
    // the bound's value is pinned at the module boundary, like the backend
    // bound is pinned through `_internals`.
    it('defaults to one hour when TRANSLATION_TIMEOUT_MS is unset', () => {
      setEnv('TRANSLATION_TIMEOUT_MS', undefined);
      jest.isolateModules(() => {
        translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
          createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
          CpuTranslateBackend,
          GpuTranslateBackend
        });
      });
      expect(translationService._internals.TRANSLATION_TIMEOUT_MS).toBe(3600000);
    });

    it('honors TRANSLATION_TIMEOUT_MS from the environment', () => {
      setEnv('TRANSLATION_TIMEOUT_MS', '7000');
      jest.isolateModules(() => {
        translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
          createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
          CpuTranslateBackend,
          GpuTranslateBackend
        });
      });
      expect(translationService._internals.TRANSLATION_TIMEOUT_MS).toBe(7000);
    });

    it('falls back to the default when TRANSLATION_TIMEOUT_MS is not a positive integer', () => {
      // Garbage, zero and negatives must not reach setTimeout: a NaN or a
      // sub-millisecond bound would fire immediately and refuse every
      // translation. Scientific notation and decimals are refused too:
      // parseInt('5e9') is 5 — a 5 ms bound nobody asked for — so only the
      // plain decimal integer spelling honors the knob.
      const { logger } = require('../../shared-lib');
      for (const bad of ['abc', '0', '-5', '5e9', '1e10', '60.5']) {
        logger.warn.mockClear();
        logger.info.mockClear();
        setEnv('TRANSLATION_TIMEOUT_MS', bad);
        jest.isolateModules(() => {
          translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
            createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
            CpuTranslateBackend,
            GpuTranslateBackend
          });
        });
        expect(translationService._internals.TRANSLATION_TIMEOUT_MS).toBe(3600000);
        // The refused value says so: a misconfigured knob must not silently
        // become a different bound than the operator set.
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`TRANSLATION_TIMEOUT_MS=${bad}`));
        // The applied line is absent — an inverted branch would otherwise
        // slip through on the substring alone.
        expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('TRANSLATION_TIMEOUT_MS='));
      }
    });

    it('pins TRANSLATION_TIMEOUT_MS above the setTimeout ceiling to the ceiling', () => {
      // Node clamps a setTimeout delay above 2147483647 to 1 ms, so an
      // "effectively unbounded" value would refuse every translation ~1 ms
      // after it starts (all that announces it is a per-call stderr
      // TimeoutOverflowWarning). The knob saturates at the ceiling
      // instead — the largest bound setTimeout can actually arm. The
      // 400-digit string is the true Infinity path: parseInt of a value
      // too large for a double rounds to Infinity, and the max clamp
      // catches it like any other over-ceiling value.
      for (const huge of ['5000000000', '9'.repeat(400)]) {
        setEnv('TRANSLATION_TIMEOUT_MS', huge);
        jest.isolateModules(() => {
          translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
            createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
            CpuTranslateBackend,
            GpuTranslateBackend
          });
        });
        expect(translationService._internals.TRANSLATION_TIMEOUT_MS).toBe(2147483647);
      }
    });

    it('says at load what the knob resolved to when it is set and honored', () => {
      // The applied spelling is logged too: an operator reading the boot
      // log can tell the knob took effect without guessing.
      const { logger } = require('../../shared-lib');
      logger.info.mockClear();
      logger.warn.mockClear();
      setEnv('TRANSLATION_TIMEOUT_MS', '7000');
      jest.isolateModules(() => {
        translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
          createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
          CpuTranslateBackend,
          GpuTranslateBackend
        });
      });
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('TRANSLATION_TIMEOUT_MS=7000'));
      // Nothing refused: the honored value draws no knob warn (scoped to
      // the knob name so an unrelated module-load warn elsewhere cannot
      // false-fail this assertion).
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('TRANSLATION_TIMEOUT_MS'));
    });

    it('treats a set-but-empty TRANSLATION_TIMEOUT_MS as unset', () => {
      // The .env convention: an operator line left empty (`VAR=`) must not
      // produce a spurious boot warn — empty means unset, silently.
      const { logger } = require('../../shared-lib');
      logger.warn.mockClear();
      logger.info.mockClear();
      setEnv('TRANSLATION_TIMEOUT_MS', '');
      jest.isolateModules(() => {
        translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
          createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
          CpuTranslateBackend,
          GpuTranslateBackend
        });
      });
      expect(translationService._internals.TRANSLATION_TIMEOUT_MS).toBe(3600000);
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('TRANSLATION_TIMEOUT_MS='));
    });
  });

  describe('selectBackend', () => {
    it('should force CPU backend when TRANSLATION_BACKEND=cpu', async () => {
      setEnv('TRANSLATION_BACKEND', 'cpu');
      jest.isolateModules(() => {
        translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
          createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
          CpuTranslateBackend,
          GpuTranslateBackend
        });
      });
      translationService.initialized = false;
      translationService.backend = null;
      await translationService.selectBackend();
      expect(translationService.backendType).toBe('cpu');
    });

    it('should force GPU backend when TRANSLATION_BACKEND=gpu', async () => {
      setEnv('TRANSLATION_BACKEND', 'gpu');
      jest.isolateModules(() => {
        translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
          createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
          CpuTranslateBackend,
          GpuTranslateBackend
        });
      });
      translationService.initialized = false;
      translationService.backend = null;
      await translationService.selectBackend();
      expect(translationService.backendType).toBe('gpu');
    });

    it('should return existing backend if already selected', async () => {
      setEnv('TRANSLATION_BACKEND', 'cpu');
      jest.isolateModules(() => {
        translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
          createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
          CpuTranslateBackend,
          GpuTranslateBackend
        });
      });
      translationService.initialized = false;
      translationService.backend = new CpuTranslateBackend();
      translationService.backendType = 'cpu';
      const result = await translationService.selectBackend();
      expect(result).toBe(translationService.backend);
      expect(result.translate).toBe(mockCpuTranslate);
    });

    it('should throw on invalid backend value', async () => {
      setEnv('TRANSLATION_BACKEND', 'invalid');
      jest.isolateModules(() => {
        translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
          createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
          CpuTranslateBackend,
          GpuTranslateBackend
        });
      });
      translationService.initialized = false;
      translationService.backend = null;
      await expect(translationService.selectBackend()).rejects.toThrow('Invalid TRANSLATION_BACKEND');
    });
  });

  describe('configured GPU API', () => {
    // A deployment that named a GPU API with an explicit knob (or no knob at
    // all in the strict corner) gets it, always. CPU is not a degraded mode
    // to slide into: on a remote-GPU deployment it silently moves the
    // deployer's content onto a local model, with nothing in the output to
    // say so. The #3296 carve-out is `auto`/unset, which now starts DEGRADED
    // instead of refusing to boot — covered by the degraded-start describe
    // below. When no GPU API is configured the choice is legitimate and
    // TRANSLATION_BACKEND decides.

    // A fresh instance per case — `translationBackend` and `gpuNodeHost` are
    // read at module load, so changing env after the require proves nothing.
    const serviceWithEnv = (env) => {
      setEnv('TRANSLATION_BACKEND', env.backend);
      setEnv('GPU_NODE_HOST', env.gpuNodeHost);
      jest.isolateModules(() => {
        translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
          createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
          CpuTranslateBackend,
          GpuTranslateBackend
        });
      });
      translationService.initialized = false;
      translationService.backend = null;
      translationService.backendType = null;
      return translationService;
    };

    // An endpoint of its own says "GPU API configured" even with no GPU node
    // host — a deployment may route through a proxy that sets only this.
    const gpuApi = (overrides = {}) => ({
      endpointExplicit: true,
      init: jest.fn().mockResolvedValue(undefined),
      getLanguageCode: (l) => l,
      getSupportedLanguages: jest.fn(() => ({})),
      getBackendInfo: jest.fn(() => ({ model: 'stub-model' })),
      translate: mockGpuTranslate,
      ...overrides
    });

    it.each(['cpu', 'gpu'])(
      'uses the GPU and ignores TRANSLATION_BACKEND=%s when a GPU API is configured',
      async (backend) => {
        const svc = serviceWithEnv({ backend, gpuNodeHost: 'gpu-node.internal' });

        await svc.selectBackend();

        expect(svc.backendType).toBe('gpu');
        expect(CpuTranslateBackend).not.toHaveBeenCalled();
      }
    );

    it.each(['cpu', 'gpu'])(
      'uses the GPU when only an explicit endpoint says one is configured (TRANSLATION_BACKEND=%s)',
      async (backend) => {
        const svc = serviceWithEnv({ backend, gpuNodeHost: '' });
        GpuTranslateBackend.isEndpointExplicit.mockReturnValueOnce(true);
        GpuTranslateBackend.mockImplementationOnce(() => gpuApi());

        await svc.selectBackend();

        expect(svc.backendType).toBe('gpu');
        expect(CpuTranslateBackend).not.toHaveBeenCalled();
      }
    );

    it.each(['cpu', 'gpu'])(
      'refuses to start when the configured GPU API does not answer (TRANSLATION_BACKEND=%s — strict)',
      async (backend) => {
        const svc = serviceWithEnv({ backend, gpuNodeHost: 'gpu-node.internal' });
        GpuTranslateBackend.mockImplementationOnce(() =>
          gpuApi({ init: jest.fn().mockRejectedValue(new Error('vLLM service health check timeout')) })
        );

        await expect(svc.selectBackend()).rejects.toThrow('health check timeout');

        // The point of the rule: no CPU, not even an initialised one.
        expect(CpuTranslateBackend).not.toHaveBeenCalled();
        expect(mockCpuTranslate).not.toHaveBeenCalled();
        expect(svc.backend).toBeNull();
      }
    );

    it('still honours TRANSLATION_BACKEND=cpu when no GPU API is configured', async () => {
      const svc = serviceWithEnv({ backend: 'cpu', gpuNodeHost: '' });

      await svc.selectBackend();

      expect(svc.backendType).toBe('cpu');
    });
  });

  describe('degraded start — a configured GPU API that did not answer (#3296)', () => {
    // TRANSLATION_BACKEND auto/unset with a named GPU API used to be a
    // boot-time hard dependency: an unreachable remote turned a PARTIAL
    // outage (translation down) into a TOTAL one (the whole BFF
    // crash-looping, every route lost). Now the process starts degraded:
    // translation refuses with a typed 503 while a background re-probe
    // picks the GPU up when it answers — no restart, no redeploy. An
    // explicit gpu (or cpu) request keeps the strict semantics, covered by
    // the describe above.
    const serviceInAuto = () => serviceWithEnv({ backend: undefined, gpuNodeHost: 'gpu-node.internal' });

    // The degraded boot schedules the background re-probe; fake timers keep
    // those timeouts off the real clock (and countable for the assertions).
    beforeEach(() => {
      jest.useFakeTimers();
    });
    const gpuApi = (overrides = {}) => ({
      endpointExplicit: true,
      init: jest.fn().mockRejectedValue(new Error('vLLM service health check timeout')),
      getLanguageCode: (l) => l,
      getSupportedLanguages: jest.fn(() => ({})),
      getBackendInfo: jest.fn(() => ({ model: 'stub-model' })),
      translate: mockGpuTranslate,
      ...overrides
    });

    it('boots DEGRADED — no backend, no throw, and never a CPU', async () => {
      const svc = serviceInAuto();
      GpuTranslateBackend.mockImplementationOnce(() => gpuApi());

      await expect(svc.selectBackend()).resolves.toBeDefined();

      expect(svc.backend).toBeNull();
      expect(svc.backendType).toBeNull();
      expect(svc.degraded).toBe(true);
      // The point of the rule: the CPU is not a degraded mode to slide into
      // — the deployment named a GPU and gets nothing else meanwhile.
      expect(CpuTranslateBackend).not.toHaveBeenCalled();
    });

    it('is idempotent while degraded — a second call schedules no second probe loop', async () => {
      const svc = serviceInAuto();
      GpuTranslateBackend.mockImplementationOnce(() => gpuApi());
      await svc.selectBackend();
      const timersBefore = jest.getTimerCount();

      await svc.selectBackend();

      expect(jest.getTimerCount()).toBe(timersBefore);
      expect(svc.degraded).toBe(true);
    });

    it('ensureReady refuses with the typed 503 (GPU_UNAVAILABLE) while degraded', async () => {
      const svc = serviceInAuto();
      GpuTranslateBackend.mockImplementationOnce(() => gpuApi());
      await svc.selectBackend();

      let caught;
      try {
        svc.ensureReady();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeTruthy();
      expect(caught.code).toBe('GPU_UNAVAILABLE');
      expect(caught.statusCode).toBe(503);
    });

    it('the background re-probe flips to the GPU once it answers — no restart', async () => {
      const svc = serviceInAuto();
      // Down at boot, up on the first background probe.
      const init = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(undefined);
      GpuTranslateBackend.mockImplementationOnce(() => gpuApi({ init }));

      await svc.selectBackend();
      expect(svc.degraded).toBe(true);

      // The loop: first probe after the 5s start delay, the next after the
      // doubled backoff (10s). One advance past that must have settled both.
      await jest.advanceTimersByTimeAsync(5000);
      expect(init).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(10000);
      expect(init).toHaveBeenCalledTimes(2);

      expect(svc.backendType).toBe('gpu');
      expect(svc.degraded).toBe(false);
      // The loop stopped: no probe timer left behind.
      expect(jest.getTimerCount()).toBe(0);
    });

    it('a wiring defect (TypeError) stops the re-probe loudly and stays degraded', async () => {
      const svc = serviceInAuto();
      const init = jest.fn().mockRejectedValue(new TypeError('not a port member'));
      GpuTranslateBackend.mockImplementationOnce(() => gpuApi({ init }));

      await svc.selectBackend();
      await jest.advanceTimersByTimeAsync(60000);

      expect(svc.degraded).toBe(true);
      expect(svc.backend).toBeNull();
      // No unbounded retrying of a code defect.
      expect(jest.getTimerCount()).toBe(0);
    });

    it('getBackendInfo reports the degraded state for the health endpoint', async () => {
      const svc = serviceInAuto();
      GpuTranslateBackend.mockImplementationOnce(() => gpuApi());
      await svc.selectBackend();
      // init() completes after selectBackend (it only loads the markdown
      // libraries afterwards — untestable under jest's ESM blocker, see the
      // file-head TODO), so a degraded BOOT reports initialized: true.
      svc.initialized = true;

      expect(svc.getBackendInfo()).toEqual(
        expect.objectContaining({ type: 'degraded', initialized: true, pendingBackend: 'gpu' })
      );
    });
  });

  describe('auto mode GPU readiness window', () => {
    // With the strict health gate a vLLM that is still loading answers its
    // boot probe non-2xx. The `auto` branch therefore retries the probe with
    // backoff inside a bounded readiness window before settling on CPU, so a
    // GPU that becomes usable seconds after start-up is picked up — while a
    // GPU that is genuinely absent still ends the boot on CPU at a bounded
    // cost. The window lives only in this branch: the configured-GPU path
    // refuses to start instead of retrying.
    const serviceInAuto = () => serviceWithEnv({ backend: 'auto', gpuNodeHost: '' });
    // Local to the readiness-window cases: `configured GPU API` declares its
    // own copy, and a helper leaking across describes is how a test starts
    // proving the wrong block. Every member the port check reads is present
    // unless a case overrides it away.
    const gpuApi = (overrides = {}) => ({
      endpointExplicit: false,
      init: jest.fn().mockResolvedValue(undefined),
      getLanguageCode: (l) => l,
      getSupportedLanguages: jest.fn(() => ({})),
      getBackendInfo: jest.fn(() => ({ model: 'stub-model' })),
      translate: mockGpuTranslate,
      ...overrides
    });

    it('never constructs the GPU backend on the CPU branch', async () => {
      // The constructor loads the GPU model's language map: constructing it
      // for a decision that resolves to CPU can refuse to start a deployment
      // that would never use it.
      const svc = serviceWithEnv({ backend: 'cpu', gpuNodeHost: '' });

      await svc.selectBackend();

      expect(svc.backendType).toBe('cpu');
      expect(GpuTranslateBackend).not.toHaveBeenCalled();
    });

    it('propagates a backend that does not implement the port instead of falling back to CPU', async () => {
      // A missing port member is a wiring defect, not "the GPU did not
      // answer": the auto probe must not swallow it.
      const svc = serviceWithEnv({ backend: 'auto', gpuNodeHost: '' });
      GpuTranslateBackend.mockImplementationOnce(() => ({
        endpointExplicit: false,
        init: jest.fn().mockResolvedValue(undefined),
        getLanguageCode: (l) => l,
        getSupportedLanguages: jest.fn(() => ({})),
        // getBackendInfo is deliberately missing.
        translate: mockGpuTranslate
      }));

      await expect(svc.selectBackend()).rejects.toThrow('does not implement the port');
      expect(CpuTranslateBackend).not.toHaveBeenCalled();
      expect(svc.backend).toBeNull();
    });

    it('still falls back to CPU in auto mode when no GPU API is configured', async () => {
      // The one branch where CPU is a legitimate outcome rather than a silent
      // substitution: nothing was configured to be mandatory. The probe
      // retries inside the readiness window first, so the timers run.
      const svc = serviceWithEnv({ backend: 'auto', gpuNodeHost: '' });
      GpuTranslateBackend.mockImplementationOnce(() =>
        gpuApi({ endpointExplicit: false, init: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) })
      );
      jest.useFakeTimers();

      const selection = svc.selectBackend();
      await jest.advanceTimersByTimeAsync(30000);
      await selection;

      expect(svc.backendType).toBe('cpu');
    });

    it('selects the GPU when it becomes ready within the readiness window', async () => {
      const svc = serviceInAuto();
      const gpu = gpuApi({ endpointExplicit: false });
      gpu.init.mockRejectedValueOnce(new Error('vLLM service unhealthy: status 503')).mockResolvedValueOnce(undefined);
      GpuTranslateBackend.mockImplementationOnce(() => gpu);
      jest.useFakeTimers();

      const selection = svc.selectBackend();
      await jest.advanceTimersByTimeAsync(30000);
      await selection;

      expect(svc.backendType).toBe('gpu');
      expect(svc.backend).toBe(gpu);
      // The failed boot probe was retried, not accepted as final.
      expect(gpu.init).toHaveBeenCalledTimes(2);
      expect(CpuTranslateBackend).not.toHaveBeenCalled();
    });

    it('falls back to CPU only after the readiness window has elapsed', async () => {
      const svc = serviceInAuto();
      const gpu = gpuApi({
        endpointExplicit: false,
        init: jest.fn().mockRejectedValue(new Error('vLLM service unreachable: ECONNREFUSED'))
      });
      GpuTranslateBackend.mockImplementationOnce(() => gpu);
      jest.useFakeTimers();

      const selection = svc.selectBackend();
      // Inside the 30s window: the GPU probe is still being retried.
      await jest.advanceTimersByTimeAsync(20000);
      expect(gpu.init.mock.calls.length).toBeGreaterThan(1);
      expect(CpuTranslateBackend).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(120000);
      await selection;

      expect(svc.backendType).toBe('cpu');
      expect(svc.backend.translate).toBe(mockCpuTranslate);
    });

    it('settles on CPU by 30s so the boot stays inside the container healthcheck budget', async () => {
      // Backend init runs before the server listens: every probing second is
      // boot time against the compose healthcheck start_period (90s) and the
      // chart startupProbe (~120s). A window that grew past that envelope
      // would restart-loop the task on slow hosts — the bound is part of the
      // contract.
      const svc = serviceInAuto();
      const gpu = gpuApi({
        endpointExplicit: false,
        init: jest.fn().mockRejectedValue(new Error('vLLM service unreachable: ECONNREFUSED'))
      });
      GpuTranslateBackend.mockImplementationOnce(() => gpu);
      jest.useFakeTimers();

      const selection = svc.selectBackend();
      await jest.advanceTimersByTimeAsync(30000);
      await selection;

      expect(svc.backendType).toBe('cpu');
    });

    it.each(['gpu', 'cpu'])(
      'does not retry on the configured-GPU path — the refusal stays immediate (TRANSLATION_BACKEND=%s)',
      async (backend) => {
        // The readiness window is the `auto` branch's only. An EXPLICIT knob
        // under a named GPU API keeps the pre-#3296 strictness: no answer, no
        // start — the supervisor restart is its retry.
        const svc = serviceWithEnv({ backend, gpuNodeHost: 'gpu-node.internal' });
        const gpu = gpuApi({ init: jest.fn().mockRejectedValue(new Error('vLLM service health check timeout')) });
        GpuTranslateBackend.mockImplementationOnce(() => gpu);

        await expect(svc.selectBackend()).rejects.toThrow('health check timeout');

        expect(gpu.init).toHaveBeenCalledTimes(1);
        expect(CpuTranslateBackend).not.toHaveBeenCalled();
      }
    );

    it('does not run the readiness window on the degraded path either — the boot never waits on the GPU', async () => {
      // auto + a named GPU API starts DEGRADED immediately (#3296): one
      // construction, no init, no window — the background re-probe owns the
      // retrying (covered by the degraded-start describe).
      const svc = serviceWithEnv({ backend: 'auto', gpuNodeHost: 'gpu-node.internal' });
      const gpu = gpuApi({ init: jest.fn().mockRejectedValue(new Error('vLLM service health check timeout')) });
      GpuTranslateBackend.mockImplementationOnce(() => gpu);

      await svc.selectBackend();

      expect(gpu.init).not.toHaveBeenCalled();
      expect(svc.degraded).toBe(true);
      expect(CpuTranslateBackend).not.toHaveBeenCalled();
    });
  });

  describe('getSupportedLanguages', () => {
    it('should return languages from backend', () => {
      setEnv('TRANSLATION_BACKEND', 'cpu');
      jest.isolateModules(() => {
        translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
          createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
          CpuTranslateBackend,
          GpuTranslateBackend
        });
      });
      translationService.initialized = false;
      translationService.backend = new CpuTranslateBackend();
      translationService.backendType = 'cpu';
      const langs = translationService.getSupportedLanguages();
      expect(langs).toEqual({ en: 'English', fr: 'French', es: 'Spanish' });
    });
  });

  describe('getBackendInfo', () => {
    it('should return none type when no backend selected', () => {
      const info = translationService.getBackendInfo();
      expect(info.type).toBe('none');
      expect(info.initialized).toBe(false);
    });
  });

  describe('createMarkdownTranslator', () => {
    it('carries the selected backend type — the caller can ask before it schedules a translation', () => {
      // The agentic path's contract is GPU-only (AD-14): it must be able to
      // ASK which backend would do the work before it commits to a
      // translation, and the answer travels with the translator.
      translationService.initialized = true;
      translationService.backend = new CpuTranslateBackend();
      translationService.backendType = 'cpu';
      const cpuTranslator = translationService.createMarkdownTranslator('en', 'fr');
      expect(cpuTranslator.backendType).toBe('cpu');
      expect(typeof cpuTranslator.translate).toBe('function');

      translationService.backendType = 'gpu';
      expect(translationService.createMarkdownTranslator('en', 'fr').backendType).toBe('gpu');
    });
  });

  describe('translate', () => {
    it('should throw when not initialized', async () => {
      translationService.initialized = false;
      translationService.backend = null;
      await expect(translationService.translate(['hello'], 'en', 'fr')).rejects.toThrow('not ready');
    });

    it('should return empty array for empty texts', async () => {
      translationService.initialized = true;
      translationService.backend = new CpuTranslateBackend();
      const result = await translationService.translate([], 'en', 'fr');
      expect(result).toEqual([]);
    });

    it('should throw for unsupported source language', async () => {
      translationService.initialized = true;
      const backend = new CpuTranslateBackend();
      backend.getLanguageCode.mockReturnValueOnce(null);
      translationService.backend = backend;
      await expect(translationService.translate(['hello'], 'invalid', 'fr')).rejects.toThrow(
        'Unsupported source language'
      );
    });

    it('should refuse an unsupported language even when there is nothing to translate', async () => {
      // The languages are resolved before the empty-texts shortcut: an
      // unsupported language is a bad request whether or not there was text to
      // translate. Resolving after the shortcut would let a request with an
      // unsupported language and no text through unnoticed.
      translationService.initialized = true;
      const backend = new CpuTranslateBackend();
      backend.getLanguageCode.mockReturnValueOnce(null);
      translationService.backend = backend;
      await expect(translationService.translate([], 'invalid', 'fr')).rejects.toThrow('Unsupported source language');
    });

    it('should translate texts via backend', async () => {
      translationService.initialized = true;
      translationService.backend = new CpuTranslateBackend();
      const result = await translationService.translate(['hello', 'world'], 'en', 'fr');
      // The call carries the deadline's options carrier (the #2878 signal
      // rides in it) as the fourth argument
      expect(translationService.backend.translate).toHaveBeenCalledWith(
        ['hello', 'world'],
        'en',
        'fr',
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      );
      expect(result).toEqual(['translated text']);
    });
  });

  describe('the plain-text translation bound (#2797)', () => {
    // translate() had no deadline of its own: the #2666 knob bounded only the
    // markdown pipeline, so a POST /api/translate against a backend that never
    // answered pended forever (on the GPU backend, for N×30s across the
    // sequential per-text loop). The plain-text path now races the SAME knob.

    it('refuses a plain-text translation that runs past TRANSLATION_TIMEOUT_MS', async () => {
      // The bound is wired to the KNOB, not to a constant: 50 ms is far inside
      // the shipped one-hour default, so a rejection this early proves the env
      // value armed the timer. The catch is attached before the clock moves,
      // so a rejection never surfaces as an unhandled rejection.
      const svc = svcWithBound('50');
      svc.backend.translate.mockImplementation(() => new Promise(() => {}));
      jest.useFakeTimers();
      const settled = svc.translate(['hello'], 'en', 'fr').catch((error) => error);
      // The advance is ASYNC on purpose: the rejection travels through the
      // race's internals and the async method's own await before it reaches
      // `settled`, and a sync advance leaves that chain queued behind the
      // PENDING sentinel below. Flushing the microtasks inside the advance
      // lets the sentinel mean what it claims — "nothing settled at all".
      await jest.advanceTimersByTimeAsync(51);
      const error = await Promise.race([settled, Promise.resolve('PENDING')]);
      expect(error).not.toBe('PENDING');
      expect(error.message).toMatch(/Translation timeout after 50ms/);
    });

    it('resolves a plain-text translation that finishes within the bound', async () => {
      jest.useFakeTimers();
      const svc = svcWithBound('5000');
      svc.backend.translate.mockResolvedValue(['translated text']);
      const result = await svc.translate(['hello'], 'en', 'fr');
      expect(result).toEqual(['translated text']);
    });

    it('clears the deadline timer once the plain-text translation settles', async () => {
      // Left pending, every translation would keep the bound's timer alive and
      // the process could not exit while one was outstanding — the same
      // discipline the markdown race follows.
      jest.useFakeTimers();
      const timersBefore = jest.getTimerCount();
      const svc = svcWithBound('5000');
      svc.backend.translate.mockResolvedValue(['translated text']);
      await svc.translate(['hello'], 'en', 'fr');
      expect(jest.getTimerCount()).toBe(timersBefore);
    });

    it('the deadline that refuses the caller also ABORTS the work (#2878)', async () => {
      // The raced promise is stopped, not abandoned: the signal the backend
      // received is aborted when the bound elapses, so the GPU loop destroys
      // its in-flight request and never starts the next text — instead of
      // issuing calls for minutes after the caller saw the refusal.
      const svc = svcWithBound('50');
      let capturedSignal = null;
      svc.backend.translate.mockImplementation((_texts, _src, _tgt, options) => {
        capturedSignal = options && options.signal;
        return new Promise(() => {});
      });
      jest.useFakeTimers();
      const settled = svc.translate(['hello'], 'en', 'fr').catch((error) => error);
      await jest.advanceTimersByTimeAsync(51);
      const error = await Promise.race([settled, Promise.resolve('PENDING')]);
      expect(error).not.toBe('PENDING');
      expect(error.message).toMatch(/Translation timeout after 50ms/);
      expect(capturedSignal).toBeTruthy();
      expect(capturedSignal.aborted).toBe(true);
    });

    it('passes a signal down to the backend on the plain-text path (#2878)', async () => {
      const svc = svcWithBound('5000');
      let capturedOptions = null;
      svc.backend.translate.mockImplementation((_texts, _src, _tgt, options) => {
        capturedOptions = options;
        return Promise.resolve(['translated text']);
      });
      await svc.translate(['hello'], 'en', 'fr');
      expect(capturedOptions).toBeTruthy();
      expect(capturedOptions.signal).toBeInstanceOf(AbortSignal);
      expect(capturedOptions.signal.aborted).toBe(false);
    });
  });

  describe('the markdown in-flight waiter bound (#2797)', () => {
    // A second request for the same document waits on the in-flight promise.
    // It used to take that promise RAW: only the request that created the
    // entry carried the deadline, so every waiter could outlive the knob
    // (the exact failure class #2797 fixes for the plain-text route).
    const svcWithHangingMarkdown = (timeoutMs) => {
      const svc = svcWithBound(timeoutMs);
      svc.backendType = 'stub';
      svc.backend.translate.mockImplementation(() => new Promise(() => {}));
      return withInjectedMarkdownPipeline(svc);
    };

    it('bounds a waiter on an in-flight translation at the deadline too', async () => {
      const svc = svcWithHangingMarkdown('50');
      jest.useFakeTimers();
      const creator = svc.translateMarkdown('hello', 'en', 'fr').catch((error) => error);
      const waiter = svc.translateMarkdown('hello', 'en', 'fr').catch((error) => error);
      // Same flush discipline as the plain-text bound test above: the sync
      // advance would leave the rejection chain queued behind the sentinel.
      await jest.advanceTimersByTimeAsync(51);
      const creatorError = await Promise.race([creator, Promise.resolve('PENDING')]);
      expect(creatorError).not.toBe('PENDING');
      const waiterError = await Promise.race([waiter, Promise.resolve('PENDING')]);
      expect(waiterError).not.toBe('PENDING');
      expect(waiterError.message).toMatch(/Translation timeout after 50ms/);
    });
  });

  describe('the markdown path caller abort (#2940)', () => {
    // The streaming relay hands the leg's abort signal to its translator
    // (#2940). The markdown pipeline already honors the DEADLINE's own signal
    // (#2878); the caller's signal joins it — either stops every batch.
    const svcWithCapturingMarkdown = (timeoutMs) => {
      const svc = svcWithBound(timeoutMs);
      svc.backendType = 'stub';
      // The hanging capture both tests share: the signal the batch call
      // received, and a work promise that never settles on its own — the
      // caller's abort is what must stop it.
      const signalRef = { current: null };
      svc.backend.translate.mockImplementation((_texts, _src, _tgt, options) => {
        signalRef.current = options && options.signal;
        return new Promise(() => {});
      });
      return { svc: withInjectedMarkdownPipeline(svc), signalRef };
    };

    it('joins the caller abort into the signal the backend receives', async () => {
      const { svc, signalRef } = svcWithCapturingMarkdown('5000');
      jest.useFakeTimers();
      const controller = new AbortController();
      const translator = svc.createMarkdownTranslator('en', 'fr');
      const settled = translator.translate('hello', { signal: controller.signal }).catch((error) => error);
      // Let the pipeline reach its first batch call.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(signalRef.current).toBeTruthy();
      expect(signalRef.current.aborted).toBe(false);
      controller.abort();
      expect(signalRef.current.aborted).toBe(true);
      // Keep the rejection attached: the hanging work never settles, and the
      // deadline rejection must never surface as an unhandled rejection.
      void settled;
    });

    it('a waiter abort does not stop the shared translation', async () => {
      // The in-flight waiter does not own the work (the same rule its
      // deadline already follows): its abort must not stop a translation
      // another live caller still waits for — only the creator's abort (the
      // deadline, the leg signal) stops the shared work.
      const { svc, signalRef } = svcWithCapturingMarkdown('5000');
      jest.useFakeTimers();
      const creator = svc.translateMarkdown('hello', 'en', 'fr').catch((error) => error);
      const waiterController = new AbortController();
      const waiter = svc.createMarkdownTranslator('en', 'fr');
      const settled = waiter.translate('hello', { signal: waiterController.signal }).catch((error) => error);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(signalRef.current).toBeTruthy();
      waiterController.abort();
      expect(signalRef.current.aborted).toBe(false);
      void creator;
      void settled;
    });
  });

  describe('auto mode backend commitment', () => {
    // `auto` settles once at startup — after the bounded readiness window —
    // and commits to whichever backend answered. A request that fails
    // afterwards is reported, not rerouted: switching models mid-answer would
    // serve a different, lower-quality translation of the same content with
    // nothing in the output to say so.
    const withGpuBackend = () => {
      setEnv('TRANSLATION_BACKEND', 'auto');
      jest.isolateModules(() => {
        translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
          createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
          CpuTranslateBackend,
          GpuTranslateBackend
        });
      });
      translationService.initialized = true;
      translationService.backendType = 'gpu';
      const badGpu = new GpuTranslateBackend();
      badGpu.translate.mockRejectedValue(new Error('GPU OOM'));
      translationService.backend = badGpu;
    };

    it('propagates a GPU failure instead of translating on CPU', async () => {
      withGpuBackend();
      await expect(translationService.translate(['hello'], 'en', 'fr')).rejects.toThrow('GPU OOM');
      // The harm was the construction, not just the call: a CpuTranslateBackend
      // spawns a worker thread and loads the NLLB model at construction time.
      expect(CpuTranslateBackend).not.toHaveBeenCalled();
      expect(mockCpuTranslate).not.toHaveBeenCalled();
    });

    it('does not leave a CPU backend behind when selectBackend fails to start one', async () => {
      // `selectBackend` short-circuits on `this.backend`, so an instance
      // assigned before its init rejects would be reused for the life of the
      // process while the service reported itself ready on a dead backend.
      setEnv('TRANSLATION_BACKEND', 'auto');
      jest.isolateModules(() => {
        translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
          createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
          CpuTranslateBackend,
          GpuTranslateBackend
        });
      });
      // selectBackend constructs its own instances, so the failures have to be
      // queued on the constructors rather than on an instance held here.
      GpuTranslateBackend.mockImplementationOnce(() => ({
        init: jest.fn().mockRejectedValue(new Error('GPU OOM')),
        getLanguageCode: (l) => l,
        getSupportedLanguages: jest.fn(() => ({})),
        getBackendInfo: jest.fn(() => ({ model: 'stub-model' })),
        translate: mockGpuTranslate
      }));
      CpuTranslateBackend.mockImplementationOnce(() => ({
        init: jest.fn().mockRejectedValue(new Error('NLLB worker failed to start')),
        getLanguageCode: (l) => l,
        getSupportedLanguages: jest.fn(() => ({})),
        getBackendInfo: jest.fn(() => ({ model: 'stub-model' })),
        translate: mockCpuTranslate
      }));
      // The GPU probe is retried inside the readiness window before the CPU
      // fallback even starts, so the timers must run for the CPU attempt to
      // happen within the test. The expectation is attached before the timer
      // run: the rejection fires while it advances, and a promise held with
      // no handler would surface as an unhandled rejection.
      jest.useFakeTimers();
      const selection = translationService.selectBackend();
      const expectation = expect(selection).rejects.toThrow('NLLB worker failed to start');
      await jest.advanceTimersByTimeAsync(120000);

      await expectation;
      expect(translationService.backend).toBeNull();
    });
  });

  describe('the markdown translation cache key', () => {
    // The cache is permanent, so the key has to say everything that makes two
    // translations different: the content, the language pair as the MODEL sees
    // it, the model, and the version of the translation logic.
    const serviceWithCache = (backend) => {
      setEnv('TRANSLATION_CACHE', 'on');
      jest.isolateModules(() => {
        translationService = require('../../src/host/chat/translation-service').setAdapterDeps({
          createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
          CpuTranslateBackend,
          GpuTranslateBackend
        });
      });
      translationService._initCache();
      translationService.initialized = true;
      translationService.backend = backend;
      translationService.backendType = 'stub';
      return withInjectedMarkdownPipeline(translationService);
    };

    // A backend whose map sends two languages to the same model code — the
    // NLLB map does that for "man" and "mnk" (both "dyu_Latn").
    const stubBackendWithModelCodes = (codes) => ({
      getLanguageCode: jest.fn((code) => (Object.prototype.hasOwnProperty.call(codes, code) ? codes[code] : null)),
      translate: jest.fn().mockResolvedValue(['translated']),
      getBackendInfo: jest.fn(() => ({ model: 'stub-model' }))
    });

    const lastCacheKey = () => mockRedis.get.mock.calls[mockRedis.get.mock.calls.length - 1][0];

    it('keys the cache on the codes the model is asked for', async () => {
      const svc = serviceWithCache(stubBackendWithModelCodes({ en: 'eng_Latn', fr: 'fra_Latn' }));

      await svc.translateMarkdown('hello', 'en', 'fr');

      const key = lastCacheKey();
      expect(key).toContain('eng_Latn');
      expect(key).toContain('fra_Latn');
      // The canonical codes would name a language the model was never asked
      // for: the key has to say what the model was asked.
      expect(key).not.toContain(':en:');
      expect(key).not.toContain(':fr:');
    });

    it('gives two languages the model answers alike one cache entry', async () => {
      // The shipped NLLB map sends two languages to the same model code
      // ("man" and "mnk" are both "dyu_Latn"), so they are the same request
      // to the model and belong in the same cache entry.
      const nllbMap = require('../../src/domain/translation/language-maps/nllb-200-map.js');
      const svc = serviceWithCache(stubBackendWithModelCodes(nllbMap.languageMap));

      await svc.translateMarkdown('hello', 'en', 'man');
      const keyForMan = lastCacheKey();
      await svc.translateMarkdown('hello', 'en', 'mnk');
      const keyForMnk = lastCacheKey();

      // Same request to the model, same translation, one entry.
      expect(keyForMnk).toBe(keyForMan);
    });

    it('refuses a batch that answers a different count than it was given', async () => {
      // One text node is one batch of one. A backend answering two items for
      // it would shift every later translation onto the wrong node - and the
      // TOTAL can still match when one batch is short and another long, so
      // the check has to be per batch.
      const svc = serviceWithCache({
        getLanguageCode: jest.fn(() => 'eng_Latn'),
        translate: jest.fn().mockResolvedValue(['one', 'two']),
        getBackendInfo: jest.fn(() => ({ model: 'stub-model' }))
      });

      await expect(svc.translateMarkdown('hello', 'en', 'fr')).rejects.toThrow('text count mismatch');
    });
  });
  describe('the cache client', () => {
    it('is created with the shared Redis contract', () => {
      // #1477 — the translation cache and the provisioning invalidation
      // clients share one factory; this pins the translation call site to
      // it (the provisioning suite pins its own two call sites).
      setEnv('TRANSLATION_CACHE', 'on');
      // The endpoint comes from the env vars — a developer with them
      // exported (or a compose stack running) would otherwise make this
      // suite assert on their host/port instead of the defaults
      setEnv('TRANSLATION_CACHE_HOST', undefined);
      setEnv('TRANSLATION_CACHE_PORT', undefined);
      setEnv('TRANSLATION_CACHE_PASSWORD', undefined);
      // Clear what an earlier test captured: the assertion below must read
      // the options THIS service created, not a leftover
      mockRedis.options = undefined;
      jest.isolateModules(() => {
        const svc = require('../../src/host/chat/translation-service').setAdapterDeps({
          createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
          CpuTranslateBackend,
          GpuTranslateBackend
        });
        svc._initCache();
      });

      const options = mockRedis.options;
      expect(options).toBeDefined();
      // The endpoint comes from the env vars at this call site (the factory
      // pins the values themselves), and the resilience contract is the
      // shared one — the full contract is pinned by the factory's own suite
      expect(options.host).toBe('localhost');
      expect(options.port).toBe(6379);
      expect(options.enableOfflineQueue).toBe(false);
      expect(options.maxRetriesPerRequest).toBe(3);
    });
  });
});
