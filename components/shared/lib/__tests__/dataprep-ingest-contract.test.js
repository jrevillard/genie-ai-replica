'use strict';

// The dataprep ingest-already-running classifier — the decision table of a
// SHARED predicate, owned here at its own boundary (precedent:
// arango-duplicate-name.test.js, same directory, same shape).
//
// Dataprep answers 409 {code: 'ingest_already_running'} when an ingest task
// for the SAME fileId is already in flight. Two consumers read this
// predicate (doc-repo's ingest path, okf-server's ingest worker), and each
// owns its own EFFECT; the CLASSIFICATION is decided once, here.
//
// Every rule below was unpinned before this file existed: dropping the
// 409-only guard, the code-precedence arm or the guard-meaning test left
// BOTH consumer suites green.

const { isIngestAlreadyRunning } = require('../dataprep-ingest-contract');

/** An axios-shaped error carrying a response body. */
const conflict = (data, status = 409) => ({
  response: { status, data }
});

describe('isIngestAlreadyRunning', () => {
  it('reads the machine-readable code', () => {
    expect(isIngestAlreadyRunning(conflict({ code: 'ingest_already_running' }), 'f1')).toBe(true);
  });

  it('is a 409 predicate — nothing else is the guard', () => {
    // A dataprep failure that happens to carry the guard's code (a 500 whose
    // body names the condition) is a FAILURE, not a live task: treating it
    // as one leaves the file Pending forever (doc-repo) or defers the concept
    // forever (okf-server).
    expect(isIngestAlreadyRunning(conflict({ code: 'ingest_already_running' }, 500), 'f1')).toBe(false);
    expect(isIngestAlreadyRunning(conflict({ code: 'ingest_already_running' }, 400), 'f1')).toBe(false);
    expect(isIngestAlreadyRunning(conflict({ code: 'ingest_already_running' }, 429), 'f1')).toBe(false);
    // No response at all (a transport failure) is not the guard either.
    expect(isIngestAlreadyRunning(new Error('dataprep down'), 'f1')).toBe(false);
    expect(isIngestAlreadyRunning(null, 'f1')).toBe(false);
    expect(isIngestAlreadyRunning({}, 'f1')).toBe(false);
  });

  it('an UNRECOGNIZED code suppresses the prose fallback entirely', () => {
    // The code arm returns early on purpose: a future refactor must not
    // fall through to the prose path and carve out a conflict that carries
    // a different meaning.
    expect(
      isIngestAlreadyRunning(
        conflict({ detail: "An ingest task for fileId 'f1' is already running", code: 'file_locked' }),
        'f1'
      )
    ).toBe(false);
    // Any other code is not the guard.
    expect(isIngestAlreadyRunning(conflict({ code: 'write_conflict' }), 'f1')).toBe(false);
  });

  it('falls back to the prose for producer images predating the code', () => {
    // The id must be the one submitted, compared EXACTLY, and the message
    // must carry the guard's meaning.
    expect(
      isIngestAlreadyRunning(conflict({ detail: "An ingest task for fileId 'f1' is already running" }), 'f1')
    ).toBe(true);
    // A different file's conflict is not ours.
    expect(
      isIngestAlreadyRunning(conflict({ detail: "An ingest task for fileId 'other-file' is already running" }), 'f1')
    ).toBe(false);
    // An id that merely CONTAINS ours is a different file.
    expect(
      isIngestAlreadyRunning(conflict({ detail: "An ingest task for fileId 'f12' is already running" }), 'f1')
    ).toBe(false);
    // The message must carry the guard's meaning.
    expect(isIngestAlreadyRunning(conflict({ detail: 'Conflict: fileId f1 is locked' }), 'f1')).toBe(false);
    expect(isIngestAlreadyRunning(conflict({ detail: 'schema version mismatch' }), 'f1')).toBe(false);
  });

  it('survives a body without a detail (and a detail that is not a string)', () => {
    expect(isIngestAlreadyRunning(conflict({}), 'f1')).toBe(false);
    expect(isIngestAlreadyRunning(conflict({ detail: null, message: null }), 'f1')).toBe(false);
    expect(isIngestAlreadyRunning(conflict({ detail: 42 }), 'f1')).toBe(false);
    // A missing fileId can never be matched exactly.
    expect(
      isIngestAlreadyRunning(conflict({ detail: "An ingest task for fileId 'f1' is already running" }), undefined)
    ).toBe(false);
  });
});
