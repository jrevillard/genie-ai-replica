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

// The logged upstream body: exactly one key on every refusal line — `body`
// carries a structured parse (ALWAYS an object), `body_text` a bounded cut
// string (the raw text, or the stringified prefix of an oversized parse).
// A field's type never depends on the body's size or parsability (#2967,
// #2969).
describe('loggableUpstreamBody', () => {
  it('logs a structured parsed body whole under body', () => {
    expect(loggableUpstreamBody({ message: 'kaboom' }, '{"message":"kaboom"}')).toEqual({
      body: { message: 'kaboom' }
    });
  });

  it('falls back to body_text when the body did not parse, or parsed to a non-object value', () => {
    const html = '<html>upstream at 10.0.0.5:8000</html>';
    expect(loggableUpstreamBody(null, html)).toEqual({ body_text: html });
    // '' is what a JSON empty string parses to: the text is the diagnostic.
    expect(loggableUpstreamBody('', '""')).toEqual({ body_text: '""' });
    // A TRUTHY scalar takes the same path — the shape test is the passthrough's
    // object test, not a truthiness check.
    expect(loggableUpstreamBody('error', '"error"')).toEqual({ body_text: '"error"' });
    expect(loggableUpstreamBody(123, '123')).toEqual({ body_text: '123' });
  });

  it('treats a parsed array as garbage, not a structured answer', () => {
    // The passthrough's shape test rejects arrays; the logged body degrades
    // the same way, to the raw text's bounded head.
    const text = '[1,2,3]';
    expect(loggableUpstreamBody([1, 2, 3], text)).toEqual({ body_text: text });
  });

  it('bounds the text and never splits a surrogate pair at the cut', () => {
    expect(loggableUpstreamBody(null, 'a'.repeat(3000)).body_text).toHaveLength(2000);
    // The pair's high half would be the 2000th code unit: dropped, not logged.
    const straddling = 'a'.repeat(1999) + '\u{1F600}' + 'b'.repeat(100);
    const logged = loggableUpstreamBody(null, straddling).body_text;
    expect(logged).toHaveLength(1999);
    expect(/[\uD800-\uDBFF]$/.test(logged)).toBe(false);
  });

  it('logs a structured body that stringifies past the limit as body_text — body never flips type', () => {
    // An unverified upstream cannot push its whole 64 KiB parse into the log:
    // past the bound the stringified form rides body_text (marked as a cut
    // string), so the oversized diagnostic stays findable while `body` stays
    // object-typed on every line (#2967, #2969).
    const parsed = { message: 'x'.repeat(3000) };
    const logged = loggableUpstreamBody(parsed, JSON.stringify(parsed));
    expect(Object.keys(logged)).toEqual(['body_text']);
    expect(logged.body_text).toHaveLength(2000);
    expect(logged.body_text.startsWith('{"message":"xxx')).toBe(true);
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
