'use strict';

const { NotFoundError, isClientError, isNotFound } = require('../../src/domain/errors');

describe('isClientError / isNotFound', () => {
  it('grades a typed NotFoundError as a client outcome and a miss', () => {
    const error = new NotFoundError('gone');
    expect(error.statusCode).toBe(404);
    expect(isClientError(error)).toBe(true);
    expect(isNotFound(error)).toBe(true);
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
});
