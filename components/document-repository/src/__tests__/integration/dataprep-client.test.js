'use strict';

/**
 * Real-service integration suite for the document-repository dataprep client
 * (#2919). The MOCK-based suites in this directory jest.mock every external
 * service, so nothing here proves the WIRE: this suite drives the real
 * controller over real HTTP against a STRICT stub that speaks dataprep's
 * producer contract — the shapes are pinned by the producer itself
 * (genie-ai-overlay/dataprep/genieai_dataprep_microservice.py, the 409
 * CONTRACT block of TestDocRepoIngestPayload) and by the two shared
 * contracts the client consumes (shared/lib/dataprep-task-status.js for the
 * liveness probe, shared/lib/dataprep-ingest-contract.js for the 409
 * classifier).
 *
 * GATE: the suite runs only when DATAPREP_TEST_URL is set, and self-skips
 * otherwise — a default `npm test` run on a machine without the variable
 * runs nothing here (the same self-skipping idiom the backend's ArangoDB
 * integration suites use, helpers/arango.js). The URL is the address the
 * strict stub binds: the CI job passes http://127.0.0.1:0 (port 0 = an
 * ephemeral loopback port); a local run may pass a fixed port. The stub is
 * IN-PROCESS on purpose — its per-test scripted answers (429 twice then
 * 200, a 409 idempotency guard, an alive/dead liveness probe) are the
 * behavior under test, and a containerized one-shot could not be
 * re-programmed per test.
 *
 * Boundary: the component's OWN storage legs (metadataService,
 * fileService.addIngestionLog) are stood in for at the module boundary —
 * they are ArangoDB-backed and have suites of their own. Everything on the
 * wire to dataprep here is real: real axios, real TCP, strict request
 * validation on both sides.
 */

const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');

const { createMockFileRecord } = require('../mocks/files');

// The component's OWN storage legs stand in at the module boundary (they
// are ArangoDB-backed and have suites of their own); the wire to dataprep
// stays real. The factories survive jest.resetModules() in beforeAll — the
// suite re-requires the modules there and holds the fresh instances.
jest.mock('../../services/metadataService', () => ({
  getMetadataById: jest.fn(),
  updateMetadata: jest.fn()
}));
jest.mock('../../services/fileService', () => ({
  addIngestionLog: jest.fn()
}));

const GATE_URL = process.env.DATAPREP_TEST_URL || '';
// Parsed ONCE here — the beforeAll bind reuses this object. Fail LOUD on an
// unparseable gate: a typo'd value must not silently skip the suite in a run
// whose operator believes it executed.
const GATE = GATE_URL ? new URL(GATE_URL) : null;
if (GATE_URL && GATE.protocol !== 'http:') {
  throw new Error(`DATAPREP_TEST_URL must be an http:// URL, got ${GATE_URL}`);
}

const describeReal = GATE_URL ? describe : describe.skip;

// --- the strict stub -------------------------------------------------------

const INGEST_PATH = '/v1/dataprep/ingest_file';
const TASK_STATUS_PATH = '/v1/dataprep/task_status';
const RETRACT_PATH = '/v1/dataprep/retract_file';

/**
 * A strict dataprep stand-in. Strictness is the point:
 *   - an unknown path/method answers 404 with a body that names the stub —
 *     a client drift onto a path the producer does not serve fails the test,
 *     never a silent pass;
 *   - a known path whose required body fields are missing answers 422 —
 *     the request SHAPE is part of the contract under test;
 *   - a known path with NO programmed answer answers 500 naming the route —
 *     a test that forgot to program a behavior fails deterministically
 *     instead of reading a canned 200 as success.
 * Every accepted request is recorded (method, path, body) — the request
 * shape the client sends is the suite's first assertion surface.
 */
class DataprepStub {
  constructor() {
    this.calls = [];
    this.programmed = {};
    this.server = null;
  }

  /** program({'POST /v1/dataprep/ingest_file': (body) => ({status, body})}) */
  program(routes = {}) {
    this.programmed = routes;
  }

  _answer(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  async _dispatch(method, pathname, body, res) {
    const route = `${method} ${pathname}`;
    if (![INGEST_PATH, TASK_STATUS_PATH, RETRACT_PATH].includes(pathname)) {
      return this._answer(res, 404, { detail: `dataprep-stub: unknown path ${pathname}` });
    }
    if (method !== 'POST') {
      return this._answer(res, 404, { detail: `dataprep-stub: ${pathname} answers POST only, got ${method}` });
    }
    // Request-shape validation against the producer's payload models
    // (DocRepoIngestPayload / DocRepoRetractPayload): the required fields
    // are required HERE too — a client that stops sending one fails loud.
    if (pathname === INGEST_PATH) {
      const required = ['fileId', 'fileName', 'fileBase64', 'fileType'];
      const missing = required.filter(
        (field) => body[field] === undefined || body[field] === null || body[field] === ''
      );
      if (missing.length) {
        return this._answer(res, 422, {
          detail: `dataprep-stub: ingest_file missing required field(s) ${missing.join(', ')}`
        });
      }
    } else if (!body || body.fileId === undefined) {
      return this._answer(res, 422, { detail: `dataprep-stub: ${pathname} requires body {fileId}` });
    }
    this.calls.push({ method, path: pathname, body });
    const handler = this.programmed[route];
    if (!handler) {
      return this._answer(res, 500, { detail: `dataprep-stub: no answer programmed for ${route}` });
    }
    const { status, body: responseBody } = await handler(body);
    return this._answer(res, status, responseBody);
  }

  // #2948 — the bind host is a parameter defaulting to the loopback literal:
  // the suite passes GATE.hostname so the gate's host AND port ARE the
  // stub's bind address (a `localhost` gate on an IPv6-first resolver no
  // longer points the client at ::1 while the stub listens on 127.0.0.1).
  listen(port, host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          let body;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          } catch (err) {
            return this._answer(res, 400, { detail: `dataprep-stub: unparseable JSON body: ${err.message}` });
          }
          this._dispatch(req.method, req.url.split('?')[0], body, res).catch((err) =>
            this._answer(res, 500, { detail: `dataprep-stub: dispatch failed: ${err.message}` })
          );
        });
      });
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        resolve({ port: this.server.address().port });
      });
    });
  }

  close() {
    // THE canonical statement of the afterAll-stays-harmless invariant
    // (#2951): beforeAll can die before listen() ever runs (the temp-dir
    // setup above it throws first), and afterAll must still tear down and
    // restore the env. The invariant's other two legs: the afterAll's
    // tmpDir guard, and the DataprepStub lifecycle test below.
    if (!this.server) return;
    return new Promise((resolve) => this.server.close(resolve));
  }

  callsTo(pathname) {
    return this.calls.filter((call) => call.path === pathname);
  }
}

// Pins the close() leg of the afterAll-stays-harmless invariant (#2951 —
// canonical statement on the close() guard). Ungated: no wire involved.
describe('DataprepStub lifecycle', () => {
  test('close() before listen() resolves instead of throwing', async () => {
    await new DataprepStub().close();
  });
});

// --- the suite -------------------------------------------------------------

describeReal('the dataprep client over real HTTP (#2919)', () => {
  const stub = new DataprepStub();
  const FILE_ID = '4242';
  const FILE_CONTENT = 'hello dataprep, this is the integration suite';
  let tmpDir;
  let controller;
  let metadataService;
  let fileService;
  let savedEnv = {}; // assigned in beforeAll; {} keeps afterAll harmless if beforeAll dies early

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docrepo-dataprep-int-'));
    fs.writeFileSync(path.join(tmpDir, `${FILE_ID}.txt`), FILE_CONTENT);
    // The client's config is read once at module load: point it at the stub
    // and at the temp upload dir BEFORE the controller modules load. The
    // gate's host/port ARE the stub's bind address (port 0 = ephemeral).
    // #2948 — the HOST too: binding GATE.hostname keeps the client (which
    // dials GATE.hostname) and the stub on the same address family.
    const { port } = await stub.listen(parseInt(GATE.port, 10) || 0, GATE.hostname);
    // Small, fast busy-wait knobs — the batch retry test runs real backoff
    // sleeps, and the production defaults (2s base, 45s budget) would turn
    // it into a 30s test. Every value this suite sets (the three config
    // rows below AND the knobs) is restored after the suite, so a leaked
    // value cannot reach another suite in the same worker: a suite loading
    // appConfig after this one must not read a dead stub address, a deleted
    // tmpdir, or test-sized knobs.
    savedEnv = {
      DATAPREP_HOST: process.env.DATAPREP_HOST,
      DATAPREP_PORT: process.env.DATAPREP_PORT,
      UPLOAD_DIR: process.env.UPLOAD_DIR,
      DOC_REPO_INGEST_BUSY_RETRIES: process.env.DOC_REPO_INGEST_BUSY_RETRIES,
      DOC_REPO_INGEST_BUSY_BASE_MS: process.env.DOC_REPO_INGEST_BUSY_BASE_MS
    };
    process.env.DATAPREP_HOST = `${GATE.protocol}//${GATE.hostname}`;
    process.env.DATAPREP_PORT = String(port);
    process.env.UPLOAD_DIR = tmpDir;
    process.env.DOC_REPO_INGEST_BUSY_RETRIES = '3';
    process.env.DOC_REPO_INGEST_BUSY_BASE_MS = '5';
    jest.resetModules();
    controller = require('../../controllers/fileController');
    metadataService = require('../../services/metadataService');
    fileService = require('../../services/fileService');
  }, 20000);

  afterAll(async () => {
    await stub.close();
    // Same invariant as close() (#2951): tmpDir is undefined when beforeAll
    // died before mkdtempSync returned.
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    stub.calls = [];
    stub.program({});
    metadataService.getMetadataById.mockResolvedValue(fileFixture());
    metadataService.updateMetadata.mockResolvedValue({});
    fileService.addIngestionLog.mockResolvedValue({});
  });

  // The record shape rides the component's CANONICAL factory
  // (createMockFileRecord, src/__tests__/mocks/files.js — deep-merges the
  // dataprep block); the suite overrides only what THIS suite's wire
  // assertions read. A field the controller starts reading gets added to
  // the shared factory, not to a private copy.
  function fileFixture(overrides = {}) {
    return createMockFileRecord({
      file_id: FILE_ID,
      file_name: 'integration-notice.txt',
      file_type: 'txt',
      labels: ['integration'],
      storage_path: path.join(tmpDir, `${FILE_ID}.txt`),
      graph_name: 'kb_integration',
      repo_id: null,
      bundle_version: 7,
      chunk_count: 0,
      is_bundle: false,
      dataprep: { status: 'Pending', ingest_date: null, retract_date: null },
      ...overrides
    });
  }

  // The degraded re-ingest's premise: the file indexed but incomplete, its
  // chunks still in the graph — the state whose remedy the three degraded
  // tests exercise.
  function degradedFixture() {
    return fileFixture({
      dataprep: { status: 'Ingested with Warnings', ingest_date: null, retract_date: null },
      chunk_count: 3
    });
  }

  // The producer's own success shape (genieai_dataprep_microservice.py,
  // ingest_file_from_repo: {"success": True, "status": 200, "message":
  // "Ingestion started in background."}).
  const kickAccepted = () => ({
    status: 200,
    body: { success: true, status: 200, message: 'Ingestion started in background.' }
  });
  // The producer's own 429 slot-gate body (raise HTTPException(429, detail=...)).
  const kickBusy = () => ({
    status: 429,
    body: {
      detail: 'System is currently processing other documents. All 1 ingestion slot(s) are in use.'
    }
  });
  // The producer's own 409 idempotency-guard body (the 409 CONTRACT block).
  const kickAlreadyRunning = () => ({
    status: 409,
    body: {
      detail: `An ingest task for fileId '${FILE_ID}' is already running`,
      code: 'ingest_already_running'
    }
  });

  test('the ingest kick sends the producer payload model and marks the file Ingesting', async () => {
    stub.program({ [`POST ${INGEST_PATH}`]: () => kickAccepted() });

    const result = await controller._ingestFileById(FILE_ID);

    expect(result).toEqual({ success: true });
    const kicks = stub.callsTo(INGEST_PATH);
    expect(kicks).toHaveLength(1);
    const body = kicks[0].body;
    // The required four of DocRepoIngestPayload...
    expect(body.fileId).toBe(FILE_ID);
    expect(body.fileName).toBe('integration-notice.txt');
    expect(body.fileType).toBe('txt');
    expect(body.fileBase64).toBe(Buffer.from(FILE_CONTENT).toString('base64'));
    // ...and the optional fields the client does send (undefined is
    // dropped by JSON serialization — the wire carries no chunkOverlap key).
    expect(body.fileLabels).toEqual(['integration']);
    expect(body.storagePath).toBe(path.join(tmpDir, `${FILE_ID}.txt`));
    expect(body.graphName).toBe('kb_integration');
    expect(body.repoId).toBeNull();
    expect(body.bundleVersion).toBe(7);
    expect(body).not.toHaveProperty('chunkOverlap');
    // The state machine: a kicked file is Ingesting, not 'Ingestion Error'.
    expect(metadataService.updateMetadata).toHaveBeenCalledWith(
      FILE_ID,
      expect.objectContaining({
        dataprep: expect.objectContaining({ status: 'Ingesting' })
      })
    );
  });

  test('a busy 429 on the single-file path rethrows and leaves the file Pending', async () => {
    stub.program({ [`POST ${INGEST_PATH}`]: () => kickBusy() });

    await expect(controller._ingestFileById(FILE_ID)).rejects.toMatchObject({
      response: { status: 429 }
    });

    // TRANSIENT, not a file failure: no 'Ingestion Error' write may poison
    // the file (the single-flight 429 is the machine being busy).
    const writes = metadataService.updateMetadata.mock.calls;
    expect(writes).toHaveLength(0);
  });

  test('the batch busy-retry backs off through 429s and succeeds, carrying busyRetries (#1019)', async () => {
    let kicksSeen = 0;
    stub.program({
      [`POST ${INGEST_PATH}`]: () => {
        kicksSeen += 1;
        return kicksSeen <= 2 ? kickBusy() : kickAccepted();
      }
    });

    const result = await controller._ingestFileByIdWithBusyRetry(FILE_ID, undefined, {
      deadline: Date.now() + 30000
    });

    expect(result.success).toBe(true);
    expect(result.busyRetries).toBe(2);
    expect(stub.callsTo(INGEST_PATH)).toHaveLength(3);
    // Each retry is recorded in the ingestion log (the operator's surface).
    const retryRows = fileService.addIngestionLog.mock.calls.filter(([, row]) =>
      String(row.message).includes('dataprep busy (429)')
    );
    expect(retryRows).toHaveLength(2);
  });

  test('the batch busy-retry exhausts its retry budget and reports the 429 with its count', async () => {
    stub.program({ [`POST ${INGEST_PATH}`]: () => kickBusy() });

    await expect(
      controller._ingestFileByIdWithBusyRetry(FILE_ID, undefined, { deadline: Date.now() + 30000 })
    ).rejects.toMatchObject({ response: { status: 429 }, busyRetries: 3 });

    // Retries (3) + the first attempt.
    expect(stub.callsTo(INGEST_PATH)).toHaveLength(4);
  });

  test('the batch busy-retry stops at its wall-clock budget after the first 429', async () => {
    stub.program({ [`POST ${INGEST_PATH}`]: () => kickBusy() });

    // The budget mechanism is the busyState.deadline the route computes
    // from DOC_REPO_INGEST_BUSY_BUDGET_MS (fileController.js) — the helper
    // reads the deadline, never the env. A 1ms deadline makes attempt 0's
    // very first delay already overrun: the 429 rethrows immediately, no
    // retry attempt is paid.
    await expect(
      controller._ingestFileByIdWithBusyRetry(FILE_ID, undefined, { deadline: Date.now() + 1 })
    ).rejects.toMatchObject({ response: { status: 429 }, busyRetries: 0 });
    expect(stub.callsTo(INGEST_PATH)).toHaveLength(1);
  });

  test('a 409 ingest-already-running is carved out of the failure path, never marked an error', async () => {
    stub.program({ [`POST ${INGEST_PATH}`]: () => kickAlreadyRunning() });

    const err = await controller._ingestFileById(FILE_ID).catch((e) => e);

    expect(err.response.status).toBe(409);
    // The carve-out flag the route maps to a 409 for its client.
    expect(err.ingestAlreadyRunning).toBe(true);
    // The live task owns the file: the status stays untouched (a second
    // writer would race it), and the diagnosis lands in the ingestion log.
    expect(metadataService.updateMetadata).not.toHaveBeenCalled();
    const infoRows = fileService.addIngestionLog.mock.calls.filter(([, row]) => row.level === 'INFO');
    expect(infoRows.length).toBeGreaterThanOrEqual(1);
    expect(infoRows[0][1].message).toContain('Duplicate ingest request ignored');
  });

  test('the degraded re-ingest probes task_status and refuses while the task is alive', async () => {
    metadataService.getMetadataById.mockResolvedValue(degradedFixture());
    stub.program({ [`POST ${TASK_STATUS_PATH}`]: () => ({ status: 200, body: { alive: true } }) });

    const err = await controller._ingestFileById(FILE_ID).catch((e) => e);

    // The live task owns the file: the exact duplicate surface the normal
    // path's 409 carve-out uses.
    expect(err.ingestAlreadyRunning).toBe(true);
    expect(String(err.message)).toContain('already running');
    // The probe is the ONLY wire call — no retract, no kick behind a live task.
    expect(stub.calls.map((call) => call.path)).toEqual([TASK_STATUS_PATH]);
    expect(stub.calls[0]).toMatchObject({ method: 'POST', body: { fileId: FILE_ID } });
  });

  test('the degraded re-ingest retracts and re-kicks once the probe reports the task dead', async () => {
    metadataService.getMetadataById.mockResolvedValue(degradedFixture());
    stub.program({
      [`POST ${TASK_STATUS_PATH}`]: () => ({ status: 200, body: { alive: false } }),
      [`POST ${RETRACT_PATH}`]: () => ({ status: 200, body: { success: true } }),
      [`POST ${INGEST_PATH}`]: () => kickAccepted()
    });

    const result = await controller._ingestFileById(FILE_ID);

    expect(result.success).toBe(true);
    // Probe → retract → kick: the terminal probe state unlocks the remedy.
    expect(stub.calls.map((call) => call.path)).toEqual([TASK_STATUS_PATH, RETRACT_PATH, INGEST_PATH]);
    expect(stub.callsTo(RETRACT_PATH)[0].body).toEqual({ fileId: FILE_ID });
    // The clear zeroed the count, and the kick reports Ingesting over it.
    const writes = metadataService.updateMetadata.mock.calls.map(([, patch]) => patch);
    expect(writes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ chunk_count: 0 }),
        expect.objectContaining({ dataprep: expect.objectContaining({ status: 'Ingesting' }) })
      ])
    );
  });

  test('a failing task_status probe fails OPEN — an unreachable dataprep never blocks the remedy', async () => {
    metadataService.getMetadataById.mockResolvedValue(degradedFixture());
    stub.program({
      [`POST ${TASK_STATUS_PATH}`]: () => ({ status: 500, body: { detail: 'dataprep-stub: programmed outage' } }),
      [`POST ${RETRACT_PATH}`]: () => ({ status: 200, body: { success: true } }),
      [`POST ${INGEST_PATH}`]: () => kickAccepted()
    });

    const result = await controller._ingestFileById(FILE_ID);

    // #1262's fail-open direction: dead/unknown/transport all answer false
    // = safe to proceed. The probe must have RUN and failed — a guard that
    // never probes at all would answer the same success for a different,
    // unguarded reason.
    expect(result.success).toBe(true);
    expect(stub.callsTo(TASK_STATUS_PATH)).toHaveLength(1);
    expect(stub.callsTo(INGEST_PATH)).toHaveLength(1);
  });
});
