/**
 * Custom error classes with HTTP status codes.
 * Services throw these instead of generic Error — route handlers
 * pass them to next(error) and the global middleware sends the
 * correct response.
 */
class AppError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.statusCode = statusCode;
    this.name = this.constructor.name;
  }
}

class NotFoundError extends AppError {
  constructor(message = 'Resource not found') {
    super(message, 404);
  }
}

class ForbiddenError extends AppError {
  constructor(message = 'Access denied') {
    super(message, 403);
  }
}

class ValidationError extends AppError {
  constructor(message = 'Invalid input') {
    super(message, 400);
  }
}

/**
 * True when the error is a typed client outcome (an AppError below 500 —
 * the 404 of an unknown id, the 400 of a malformed payload, the 403 of a
 * denied access): an expected outcome, not a fault.
 *
 * The discriminator is a 4xx `statusCode`, read structurally rather than by
 * `instanceof`: an error can cross a module registry (an isolated test, a
 * worker) where the class identity no longer holds. The trade is deliberate:
 * a driver error that carries a 4xx `statusCode` would be graded as an
 * expected outcome -- ArangoDB uses `code`, not `statusCode`, so it does not.
 * Every layer that has to tell an expected outcome from a fault grades with
 * this one function, so the layers cannot drift apart.
 *
 * @param {Error|Object} error - The caught error.
 * @returns {Boolean} True when the error is an expected client outcome.
 */
function isClientError(error) {
  // Structural on purpose: an error can cross a module registry (an
  // isolated test, a worker) where instanceof no longer holds, while its
  // status code still identifies a client error.
  return typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500;
}

module.exports = { AppError, NotFoundError, ForbiddenError, ValidationError, isClientError };
