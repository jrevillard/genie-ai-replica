'use strict';

const {
  AppError,
  NotFoundError,
  ForbiddenError,
  ValidationError,
  isClientError,
  isNotFound
} = require('../../src/domain/errors');

describe('isClientError / isNotFound', () => {
  it('grades a typed NotFoundError as a client outcome and a miss', () => {
    const error = new NotFoundError('gone');
    expect(error.statusCode).toBe(404);
    expect(isClientError(error)).toBe(true);
    expect(isNotFound(error)).toBe(true);
  });

  it('grades every other typed 4xx error as a client outcome, never a miss', () => {
    for (const error of [new ForbiddenError(), new ValidationError()]) {
      expect(isClientError(error)).toBe(true);
      expect(isNotFound(error)).toBe(false);
    }
  });

  it('does NOT grade a plain Error that merely carries a 404 statusCode', () => {
    // The documented negative: the AppError brand is the discriminator, not
    // the number. A bare 4xx status is not an expected outcome.
    const error = Object.assign(new Error('not found'), { statusCode: 404 });
    expect(isClientError(error)).toBe(false);
    expect(isNotFound(error)).toBe(false);
  });

  it('does not grade a 500 as a client outcome', () => {
    const error = Object.assign(new Error('boom'), { isAppError: true, statusCode: 500 });
    expect(isClientError(error)).toBe(false);
    expect(isNotFound(error)).toBe(false);
  });

  it('grades a 5xx AppError as a fault', () => {
    expect(isClientError(new AppError('boom', 500))).toBe(false);
  });

  it('reads the brand, not the class: a foreign-registry error still grades', () => {
    // A module boundary (an isolated test registry, a worker) breaks
    // instanceof while the brand survives.
    expect(isClientError({ isAppError: true, statusCode: 400 })).toBe(true);
  });

  it('treats nothing as an error', () => {
    expect(isClientError(undefined)).toBe(false);
    expect(isClientError(null)).toBe(false);
    expect(isNotFound(undefined)).toBe(false);
  });
});
