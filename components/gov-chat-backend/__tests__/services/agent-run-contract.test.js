'use strict';

require('../setup-env');

jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

const {
  clientFacingMetadata,
  loggableUpstreamBody,
  upstreamFailureStatus
} = require('../../services/agent-run-contract');

// The client-facing projection's shape contract: the pause block's
// server-side pair (the signed continuation and the decided fact) never
// leaves the server, whatever shape the persisted pause has.

describe('clientFacingMetadata', () => {
  it('strips the continuation and the decided fact from an object pause', () => {
    const metadata = {
      agent_run: {
        run_id: 'run-1',
        pause: { pause_id: 'p-1', kind: 'choice', continuation: 'v1.signed', decided: false }
      }
    };
    const projected = clientFacingMetadata(metadata);
    expect(projected.agent_run.pause).toEqual({ pause_id: 'p-1', kind: 'choice' });
    // The input is not mutated.
    expect(metadata.agent_run.pause).toEqual({
      pause_id: 'p-1',
      kind: 'choice',
      continuation: 'v1.signed',
      decided: false
    });
  });

  it('fails closed: any non-object pause is dropped, never passed through', () => {
    // A persisted pause that is a bare string (a writer regression) has no
    // fields to strip the server-side pair from — passing it through would
    // carry it to the client verbatim. The key is dropped instead.
    const metadata = { agent_run: { run_id: 'run-1', pause: 'v1.signed-continuation' } };
    const projected = clientFacingMetadata(metadata);
    expect(projected.agent_run).toEqual({ run_id: 'run-1' });
    expect('pause' in projected.agent_run).toBe(false);
    // Same for an array (typeof 'object', no strippable fields).
    const arrayMetadata = { agent_run: { run_id: 'run-1', pause: [{ continuation: 'v1.signed' }] } };
    const arrayProjected = clientFacingMetadata(arrayMetadata);
    expect(arrayProjected.agent_run).toEqual({ run_id: 'run-1' });
    expect('pause' in arrayProjected.agent_run).toBe(false);
    // And for a FALSY non-object: 0/''/false are not "no pause" either.
    const falsyMetadata = { agent_run: { run_id: 'run-1', pause: '' } };
    const falsyProjected = clientFacingMetadata(falsyMetadata);
    expect(falsyProjected.agent_run).toEqual({ run_id: 'run-1' });
    expect('pause' in falsyProjected.agent_run).toBe(false);
  });

  it('rides a pause-less metadata back as the SAME reference', () => {
    const metadata = { agent_run: { run_id: 'run-1' } };
    expect(clientFacingMetadata(metadata)).toBe(metadata);
    expect(clientFacingMetadata(undefined)).toBeUndefined();
  });
});

// The logged upstream body: structured parses survive whole, everything else
// degrades to the bounded raw text (the operator's diagnostic).
describe('loggableUpstreamBody', () => {
  it('logs a structured parsed body whole', () => {
    expect(loggableUpstreamBody({ message: 'kaboom' }, '{"message":"kaboom"}')).toEqual({ message: 'kaboom' });
  });

  it('falls back to the raw text when the body did not parse, or parsed to a non-object value', () => {
    const html = '<html>upstream at 10.0.0.5:8000</html>';
    expect(loggableUpstreamBody(null, html)).toBe(html);
    // '' is what a JSON empty string parses to: the text is the diagnostic.
    expect(loggableUpstreamBody('', '""')).toBe('""');
    // A TRUTHY scalar takes the same path — the shape test is the passthrough's
    // object test, not a truthiness check.
    expect(loggableUpstreamBody('error', '"error"')).toBe('"error"');
    expect(loggableUpstreamBody(123, '123')).toBe('123');
  });

  it('treats a parsed array as garbage, not a structured answer', () => {
    // The passthrough's shape test rejects arrays; the logged body degrades
    // the same way, to the raw text's bounded head.
    const text = '[1,2,3]';
    expect(loggableUpstreamBody([1, 2, 3], text)).toBe(text);
  });

  it('bounds the text and never splits a surrogate pair at the cut', () => {
    expect(loggableUpstreamBody(null, 'a'.repeat(3000))).toHaveLength(2000);
    // The pair's high half would be the 2000th code unit: dropped, not logged.
    const straddling = 'a'.repeat(1999) + '\u{1F600}' + 'b'.repeat(100);
    const logged = loggableUpstreamBody(null, straddling);
    expect(logged).toHaveLength(1999);
    expect(/[\uD800-\uDBFF]$/.test(logged)).toBe(false);
  });

  it('bounds a structured body that stringifies past the limit', () => {
    // An unverified upstream cannot push its whole 64 KiB parse into the log:
    // past the bound the stringified form is logged, cut surrogate-safe.
    const parsed = { message: 'x'.repeat(3000) };
    const logged = loggableUpstreamBody(parsed, JSON.stringify(parsed));
    expect(typeof logged).toBe('string');
    expect(logged).toHaveLength(2000);
    expect(logged.startsWith('{"message":"xxx')).toBe(true);
  });
});

describe('upstreamFailureStatus', () => {
  it('answers 502 when the transport failed — the upstream owns the failure', () => {
    expect(upstreamFailureStatus(true)).toBe(502);
  });

  it('answers 504 when it did not — the BFF-attributed deadline or silent ending', () => {
    expect(upstreamFailureStatus(false)).toBe(504);
  });
});
