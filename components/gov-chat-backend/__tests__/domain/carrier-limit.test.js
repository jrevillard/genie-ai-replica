'use strict';

const { resolveCarrierLimit, CARRIER_MAX_GRAPHS_DEFAULT } = require('../../src/domain/chat/carrier-limit');

describe('resolveCarrierLimit', () => {
  it('defaults to 4096 when the env is unset', () => {
    expect(resolveCarrierLimit(undefined)).toBe(4096);
    expect(CARRIER_MAX_GRAPHS_DEFAULT).toBe(4096);
  });

  it('honors a digits-only pin', () => {
    expect(resolveCarrierLimit('3')).toBe(3);
    expect(resolveCarrierLimit(' 12 ')).toBe(12);
  });

  it('falls back to the default on a non-numeric suffix (never prefix-parses)', () => {
    expect(resolveCarrierLimit('100abc')).toBe(4096);
  });

  it('rejects a zero or negative pin', () => {
    expect(resolveCarrierLimit('0')).toBe(4096);
    expect(resolveCarrierLimit('-5')).toBe(4096);
  });

  it('rejects a non-string value', () => {
    expect(resolveCarrierLimit(null)).toBe(4096);
    expect(resolveCarrierLimit(7)).toBe(4096);
  });
});
