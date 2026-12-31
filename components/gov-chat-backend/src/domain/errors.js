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
    // A stable brand: it survives a module registry boundary, where
    // instanceof does not.
    this.isAppError = true;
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
 * A dependency the process depends on at runtime is not answering (a 503:
 * the request is fine, the capability is down — try later). The service
 * that throws it stays up; the class exists so the status code travels
 * with the refusal the way the 4xx ones do.
 */
class UnavailableError extends AppError {
  constructor(message = 'Service unavailable') {
    super(message, 503);
  }
}

/**
 * An ordinary miss: a 404 the callers answer without an error-grade log.
 * @param {Error|Object} error
 * @returns {Boolean}
 */
function isNotFound(error) {
  return isClientError(error) && error.statusCode === 404;
}

/**
 * True when the error is a typed client outcome (an AppError below 500 —
 * the 404 of an unknown id, the 400 of a malformed payload, the 403 of a
 * denied access): an expected outcome, not a fault.
 *
 * The discriminator is the AppError brand plus a 4xx `statusCode`, not
 * `instanceof`: an error can cross a module registry (an isolated test, a
 * worker) where the class identity no longer holds, while the brand survives.
 * An error that merely carries a 4xx `statusCode` is NOT an expected outcome.
 * Every layer that has to tell an expected outcome from a fault grades with
 * this one function, so the layers cannot drift apart.
 *
 * @param {Error|Object} error - The caught error.
 * @returns {Boolean} True when the error is an expected client outcome.
 */
function isClientError(error) {
  return (
    error?.isAppError === true &&
    typeof error.statusCode === 'number' &&
    error.statusCode >= 400 &&
    error.statusCode < 500
  );
}

module.exports = {
  AppError,
  NotFoundError,
  ForbiddenError,
  ValidationError,
  UnavailableError,
  isClientError,
  isNotFound
};
