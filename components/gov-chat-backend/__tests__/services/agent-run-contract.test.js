'use strict';

require('../setup-env');

jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

const { clientFacingMetadata } = require('../../services/agent-run-contract');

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
