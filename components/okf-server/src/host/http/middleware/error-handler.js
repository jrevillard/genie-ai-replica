// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
const { logger } = require('../../../../shared-lib/logger');

// The pairing-class EvalContextErrors (#2275): a REFUSAL is an expected,
// structured outcome of the pairing contract, not a fault — it answers 409
// with the verdict the Testing Lab UI renders (machine reason, evaluated
// sets, pairing tier), before any run document exists. Logged at WARN with
// the structured fields; never an error-level stack.
const PAIRING_REASONS = {
  CARRIER_NOT_TRAVERSABLE: 'empty_carrier',
  POOL_EVAPORATED: 'pool_evaporated',
  SUBJECT_MISSING: 'subject_missing',
  PAIRING_BLOCKED: 'blocked'
};

// A cause may be an Error, a plain details object ({code}) or anything else a
// driver hands over. It never throws for driver-shaped causes (Errors, plain
// objects, primitives): this runs in the LAST middleware, so a coercion error
// would replace the real error and lose the response. A bare concatenation
// throws on a null-prototype object or a Symbol; String() still throws on the
// null-prototype one. A cause with hostile own getters is out of scope.
function describeCause(cause) {
  if (!cause) return '';
  const detail = cause.stack || cause.message || cause.code;
  if (detail) return String(detail);
  try {
    return String(cause);
  } catch {
    return Object.prototype.toString.call(cause);
  }
}

function errorHandler(err, req, res, next) {
  if (err && err.name === 'EvalContextError' && PAIRING_REASONS[err.code]) {
    const reason = PAIRING_REASONS[err.code];
    logger.warn('evaluation-context pairing refused', {
      reason,
      code: err.code,
      path: req.path,
      method: req.method,
      details: err.details || null
    });
    if (res.headersSent) return next(err);
    return res.status(409).json({
      error: 'pairing_blocked',
      reason,
      message: err.message,
      details: { tier: 'blocked', ...(err.details || {}) }
    });
  }
  const status = err.status || 500;
  // Interpolate into the message — the shared log format drops the meta object,
  // which hid a live 500's root cause ("db.query(...).all is not a function")
  // behind a bare "Unhandled OKF error" line for over an hour (2026-09-12).
  // #2173 — a 4xx is the CALLER's fault or an expected precondition (the
  // advisor auto-load's designed explain 404 probes a suite that may not
  // exist): WARN with the structured fields, NO stack, never error-level.
  // 5xx keeps the error-level stack — the root-cause hunt this file serves.
  if (status < 500) {
    logger.warn('OKF client error', {
      code: (err && err.code) || null,
      status,
      path: req.path,
      method: req.method,
      message: (err && err.message) || ''
    });
  } else {
    logger.error(
      'Unhandled OKF error: ' +
        (err && err.stack ? err.stack : String(err)) +
        // A typed wrapper's own stack stops at the wrapper: the driver detail
        // lives on `cause`, and Node's stack does not include it.
        (err && err.cause ? ' cause=' + describeCause(err.cause) : '') +
        ' path=' +
        req.path +
        ' method=' +
        req.method
    );
  }
  if (res.headersSent) {
    return next(err);
  }
  // Don't leak internal error detail on 500-class errors; only echo messages
  // for client errors. Exception: structured service errors (ExportError,
  // LifecycleError, ProducerError etc.) carry an explicit `code` and a
  // safe diagnostic message — they were thrown for the CALLER to read.
  const isClientError = status < 500;
  const isServiceError = !!err.code && /^[A-Z][A-Z0-9_]+$/.test(err.code);
  const exposeMessage = isClientError || isServiceError;
  const body = {
    error: err.code || 'INTERNAL_ERROR',
    message: exposeMessage ? err.message || 'Error' : 'Internal server error'
  };
  // Include structured details for client errors (e.g. joi validation failures).
  if (isClientError && err.details) {
    body.details = err.details;
  }
  res.status(status).json(body);
}

module.exports = errorHandler;
