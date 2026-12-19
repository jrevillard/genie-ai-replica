'use strict';

/**
 * #2275 — the evaluation-context pairing refusal must surface as the
 * STRUCTURED pairing verdict, never an unhandled 500-class error log.
 *
 * The pairing contract: a refusal answers BEFORE any run document, as a
 * 409-class verdict the Testing Lab UI can render — machine reason
 * (empty_carrier / pool_evaporated / subject_missing), the evaluated sets,
 * the pairing tier. Today narrowCarrier's EvalContextError falls into the
 * generic handler: an error-level stack for an EXPECTED precondition and a
 * body that carries no verdict fields.
 */

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
}));

const errorHandler = require('../src/host/http/middleware/error-handler');
const { logger } = require('../shared-lib/logger');

function EvalContextError(code, message, status, details) {
  const err = new Error(message);
  err.name = 'EvalContextError';
  err.code = code;
  err.status = status;
  if (details) err.details = details;
  return err;
}

function run(err) {
  const res = {
    headersSent: false,
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis()
  };
  const next = jest.fn();
  errorHandler(err, { path: '/api/okf/repos/r1/routing-testsuite', method: 'POST' }, res, next);
  return { res, next };
}

describe('errorHandler — the pairing refusal verdict (#2275)', () => {
  afterEach(() => jest.clearAllMocks());

  test('a pairing-class EvalContextError answers 409 with the structured verdict and WARN level', () => {
    const err = EvalContextError(
      'CARRIER_NOT_TRAVERSABLE',
      'this caller may traverse no serving repository, so the evaluation context measures nothing it can read',
      403,
      { allowed_serving_count: 0, carrier_named_count: 2 }
    );
    const { res, next } = run(err);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'pairing_blocked',
        reason: 'empty_carrier',
        message: err.message,
        details: expect.objectContaining({ tier: 'blocked', allowed_serving_count: 0, carrier_named_count: 2 })
      })
    );
    expect(next).not.toHaveBeenCalled();
    // an expected refusal logs WARN with the structured fields — never an
    // error-level stack
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'evaluation-context pairing refused',
      expect.objectContaining({ reason: 'empty_carrier', path: '/api/okf/repos/r1/routing-testsuite' })
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('the pairing reason map covers the documented verdicts', () => {
    for (const [code, reason] of [
      ['CARRIER_NOT_TRAVERSABLE', 'empty_carrier'],
      ['POOL_EVAPORATED', 'pool_evaporated'],
      ['SUBJECT_MISSING', 'subject_missing']
    ]) {
      const { res } = run(EvalContextError(code, 'refusal', 403));
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ reason }));
    }
  });

  test('a NON-pairing EvalContextError keeps its designed status and body', () => {
    const { res } = run(EvalContextError('VALIDATION_ERROR', 'an evaluation context needs a name', 400));
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'VALIDATION_ERROR', message: 'an evaluation context needs a name' });
  });

  test('an unknown 500-class error still logs error and answers 500 without leaking', () => {
    const { res } = run(new Error('db.query(...).all is not a function'));
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'INTERNAL_ERROR', message: 'Internal server error' });
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

describe('#2173 — the designed client refusal is quiet', () => {
  afterEach(() => jest.clearAllMocks());

  test('a 4xx structured service error logs WARN with fields — no stack, no error level', () => {
    const err = new Error('suite s1 not found in repo r1');
    err.code = 'SUITE_NOT_FOUND';
    err.status = 404;
    const { res } = run(err);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'SUITE_NOT_FOUND', message: 'suite s1 not found in repo r1' });
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const [msg, fields] = logger.warn.mock.calls[0];
    expect(msg).not.toMatch(/stack|at /); // the warn carries fields, not a stack
    expect(fields).toMatchObject({ code: 'SUITE_NOT_FOUND', status: 404, path: '/api/okf/repos/r1/routing-testsuite' });
    expect(JSON.stringify(logger.warn.mock.calls[0])).not.toContain('Error'); // no stack trace inside
  });

  test('a 5xx keeps the error-level stack (the root-cause hunt this file serves)', () => {
    const err = new Error('db.query(...).all is not a function');
    err.status = 500;
    const { res } = run(err);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0][0]).toContain('db.query');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test('a cause with no usable string form never escapes the log line (the handler is the last middleware)', () => {
    const err = new Error('the job store is unreachable');
    err.status = 503;
    err.cause = Object.create(null); // a driver details object: no prototype
    const { res } = run(err);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(logger.error).toHaveBeenCalledTimes(1);
    // A plain object cause keeps its fields readable, not '[object Object]'.
    const err2 = new Error('wrapper');
    err2.status = 500;
    err2.cause = { code: 'ECONNREFUSED' };
    run(err2);
    expect(logger.error.mock.calls[1][0]).toContain('ECONNREFUSED');
  });

  test('a 5xx error carrying a cause logs the cause too (a typed wrapper hides the driver detail from its own stack)', () => {
    const err = new Error('the job store is unreachable');
    err.status = 503;
    err.cause = new Error('connect ECONNREFUSED 10.0.0.5:8529');
    const { res } = run(err);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0][0]).toContain('ECONNREFUSED');
    expect(logger.error.mock.calls[0][0]).toContain('the job store is unreachable');
  });
});
