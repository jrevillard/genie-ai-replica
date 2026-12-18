'use strict';

// The wire contract of dataprep's task-liveness probe: endpoint, body field,
// bounded timeout, fail-open direction. Both consumers (okf-server's ingest
// worker, document-repository's degraded re-ingest) carry their own HTTP
// client and their own log line; everything else is this module's.

const fs = require('fs');
const path = require('path');
const { isDataprepTaskAlive, TASK_STATUS_PATH, DEFAULT_PROBE_TIMEOUT_MS } = require('../dataprep-task-status');

function clientReturning(response) {
  return { post: jest.fn(async () => response) };
}

describe('isDataprepTaskAlive', () => {
  it('pins the path to the route the dataprep producer registers', () => {
    // A shared constant both sides import proves nothing by itself: edit it
    // and every JS test follows. The literal is the pin, cross-checked
    // against the Python route it must reach.
    expect(TASK_STATUS_PATH).toBe('/v1/dataprep/task_status');
    const producer = fs.readFileSync(
      path.join(__dirname, '..', '..', '..', '..', 'genie-ai-overlay', 'dataprep', 'genieai_dataprep_microservice.py'),
      'utf8'
    );
    expect(producer).toContain(TASK_STATUS_PATH);
  });

  it('POSTs {fileId} to the task-status path and reports alive', async () => {
    const http = clientReturning({ data: { success: true, alive: true } });

    await expect(isDataprepTaskAlive(http, 'http://dataprep:5000', 'f1')).resolves.toBe(true);

    expect(http.post).toHaveBeenCalledWith(
      `http://dataprep:5000${TASK_STATUS_PATH}`,
      { fileId: 'f1' },
      { timeout: DEFAULT_PROBE_TIMEOUT_MS }
    );
  });

  it('joins the path without doubling the slash when the base URL ends with one', async () => {
    const http = clientReturning({ data: { alive: true } });

    await isDataprepTaskAlive(http, 'http://dataprep:5000/', 'f1');

    expect(http.post.mock.calls[0][0]).toBe(`http://dataprep:5000${TASK_STATUS_PATH}`);
  });

  it('reports not alive when dataprep says the task is dead', async () => {
    const http = clientReturning({ data: { success: true, alive: false } });

    await expect(isDataprepTaskAlive(http, 'http://dataprep:5000', 'f1')).resolves.toBe(false);
  });

  it('reports not alive when the answer carries no alive field', async () => {
    const http = clientReturning({ data: { success: true } });

    await expect(isDataprepTaskAlive(http, 'http://dataprep:5000', 'f1')).resolves.toBe(false);
  });

  it('fails open on any error: the probe never blocks the remedy', async () => {
    const err = new Error('dataprep down');
    const http = { post: jest.fn(async () => Promise.reject(err)) };
    const onError = jest.fn();

    await expect(isDataprepTaskAlive(http, 'http://dataprep:5000', 'f1', { onError })).resolves.toBe(false);

    expect(onError).toHaveBeenCalledWith(err, 'f1');
  });

  it('fails open without an onError callback too', async () => {
    const http = { post: jest.fn(async () => Promise.reject(new Error('ECONNREFUSED'))) };

    await expect(isDataprepTaskAlive(http, 'http://dataprep:5000', 'f1')).resolves.toBe(false);
  });

  it('honours a timeout override', async () => {
    const http = clientReturning({ data: { alive: true } });

    await isDataprepTaskAlive(http, 'http://dataprep:5000', 'f1', { timeoutMs: 250 });

    expect(http.post.mock.calls[0][2]).toEqual({ timeout: 250 });
  });
});
