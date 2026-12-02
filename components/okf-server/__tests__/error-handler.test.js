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

const errorHandler = require('../middleware/error-handler');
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
