'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The crawl-conversion domain (MR 4j of the hexagonal carry-over, #2711 —
// carried VERBATIM from services/crawl-conversion-service.js, assembled from
// byte-identical slices of the legacy file). Server-side, streaming
// crawl-to-OKF conversion jobs: stream-split on the Source markers, sanitize,
// rewrite cross-links, batch and import IN-PROCESS, with live progress on
// repo.conversion. The WHY (the 10 GB requirement, the memory bounds, the
// terminal-state sweep lesson, the #1684 reservation, David's citations)
// travels with the code below.
//
// MR 4j layering: the AQL record patches, the provenance stamp and the boot
// sweep live behind the crawl-conversion-store port; the doc-repo download
// stream, the temp-file machinery and the shared split iterator live in the
// crawl source-stream adapter (node builtins are adapter tools); the shared
// doc-repo metadata client is the MR 4a hexagon (injected built); ingest
// arrives as the sibling module (still legacy until its own slice); the
// in-process registry, the FIFO semaphore and the sweep latch live in the
// domain runtime module and arrive INJECTED (rawReserveSlot/
// releaseSlot/acquireSlot/releaseSlot/slotStats/claimSweep). The env knobs (dlog,
// maxSourceBytes) are injected for the same reason. Every op on the port
// THROWS — the keep-soft (non-fatal) semantics are carried HERE.

const { assertPort } = require('../port-check');
const {
  duplicateContentRefusal,
  refuseUnverifiableSource,
  guardSourceRecordWrite,
  readRestrictionSnapshot
} = require('../conversion-refusals');
const { PORT_MEMBERS } = require('../../ports/crawl-conversion-store');
const { PORT_MEMBERS: STREAM_PORT_MEMBERS } = require('../../ports/crawl-source-stream');

// The cross-replica lease vocabulary (#2482): the shared primitives name every
// rule once, so the shim's writer and the sweep's reader cannot drift.

/** Serialized-bytes budget per import flush (mirrors the old client logic). */
const BATCH_BYTES = 4 * 1024 * 1024;
/** Concept count per flush — the import service caps ONE request at 200; the
 * in-process call still funnels through the 200-cap helper, so respect it. */
const BATCH_CONCEPTS = 200;
/** Progress patch cadence while accumulating a page (bytes). */
const PROGRESS_BYTES = 8 * 1024 * 1024;
/** Progress patch cadence during the split loop (pages). */
const PROGRESS_PAGES = 50;
/** Mode A ceiling: the whole file must fit ONE import payload (50mb chain). */
const MODE_A_SOURCE_LIMIT_BYTES = 45 * 1024 * 1024;

/**
 * TERMINAL conversion states — a conversion in ANY OTHER state is, by definition,
 * stranded after a restart, because the in-process runner that would advance it
 * died with the process.
 *
 * TERMINAL-BASED ON PURPOSE (2026-10-12). This sweep used to enumerate the ACTIVE
 * states — ['queued', 'downloading', 'splitting', 'adding'] — and the DOCUMENT
 * import path writes four more that were never added to it: 'converting',
 * 'cross-linking', 'classifying' and 'linking-topics'
 * (src/domain/producer-documents/service.js — MR 4l moved the writes into the hexagon). An okf-server restart during any of
 * those left the repository non-terminal FOREVER: this sweep is the only thing
 * that resolves an interrupted conversion, and it did not match. The monthly
 * image rebuild guarantees the trigger, so this was a scheduled occurrence, not
 * an edge case.
 *
 * Enumerating ACTIVE states means the list must be edited every time a writer
 * adds one, and NOTHING enforces that — which is exactly how four were missed.
 * Enumerating TERMINAL states means a new intermediate status is swept the day it
 * is written, with no edit here at all.
 *
 * The invariant is enforced from the writers' side by
 * __tests__/conversion-terminal-states.test.js, which reads every writer's source
 * and asserts the two sets stay disjoint and complete.
 */
const TERMINAL_STATES = ['done', 'failed'];

/**
 * Baseline F-1 (security review, 2026-11-15): the crawl-seed url is
 * CALLER-SUPPLIED and the editor renders `source_document.url` as a raw
 * `:href` anchor — a `javascript:` (or any non-http) scheme stamped here
 * would be a stored-XSS payload against every steward who opens the repo.
 * Only a lowercase http(s) URL may ever be stamped; anything else is
 * stripped to null so the stored value cannot carry an executable scheme.
 * CASE-SENSITIVE on purpose: the frontend's isExternalUrl render gate is
 * case-sensitive too (startsWith 'http://'/'https://'), and two gates that
 * disagreed on case would let the stamp admit what the render then demotes
 * to plain text — one allow-list, one casing.
 */
function safeSourceUrl(url) {
  const s = typeof url === 'string' ? url.trim() : '';
  return /^https?:\/\//.test(s) ? s : null;
}

/**
 * Port of the frontend sanitizer (crawlerToOkfService.sanitizeConceptBody):
 * external images → plain links (the editor CSP is img-src 'self' data:),
 * multi-line "card" links unwrapped. Runs server-side now so the 10 GB
 * source never touches a browser.
 */
function sanitizeCrawlBody(body) {
  if (!body) return body;
  let out = String(body);
  // Alt text may contain ESCAPED brackets (wiki: "Naturalis \[2013\]") — a
  // plain [^\]]* class stops at the escaped bracket and silently leaves the
  // image as raw markdown (live: 7 pages in an 840-page crawl). Escaped
  // pairs are consumed atomically; emitted link text is unescaped.
  out = out.replace(/!\[((?:[^\\\]]|\\.)*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, alt, url) => {
    const text = (alt || '').replace(/\\(.)/g, '$1').trim() || 'image';
    return `[${text}](${url})`;
  });
  out = out.replace(/\[\s*\n+((?:[^\\\]]|\\.)*)\s*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, innerRaw, url) => {
    const inner = innerRaw.replace(/\\(.)/g, '$1');
    const lines = inner
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) return `[link](${url})`;
    const head = lines[0].replace(/^#+\s*/, '');
    const rest = lines.slice(1);
    const linkLine = `[${head}](${url})`;
    return rest.length > 0 ? `${linkLine}\n\n${rest.join('\n\n')}` : head ? linkLine : `[link](${url})`;
  });
  return out;
}

/**
 * Normalize a crawl URL to the cross-link map key (scheme/www/fragment/
 * trailing-slash insensitive) so links like
 * https://www.x.example/p/#sec still resolve to the crawled page.
 */
function crawlUrlKey(u) {
  try {
    const x = new URL(u);
    return (x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/+$/, '')).toLowerCase();
  } catch {
    return String(u).trim().toLowerCase();
  }
}

/**
 * Rewrite markdown links pointing at OTHER crawled pages into
 * concept-relative links (./path.md). Out-of-crawl links stay absolute —
 * and are NOT link material (David's rule 3: true externals stay plain
 * markdown, no link entries). When `collected` is passed, every RESOLVED
 * cross-link is recorded there as { target, label } (anchor text) EXCLUDING
 * self-references — the author-graph source the converter writes into the
 * page's frontmatter links[].
 */
function rewriteCrossLinks(body, pageMap, ownPath, collected) {
  if (!body || !pageMap || pageMap.size === 0) return body;
  // TITLE-ATTR TOLERANCE (live audit 2026-09-08): the crawler's markdown puts
  // a title attribute on every link — `](url "title")` — and the old regex
  // demanded `)` right after the URL, so it resolved ZERO of 91,212 scanned
  // links (6,367 in-crawl targets blocked solely by the title attribute).
  return String(body).replace(/\]\((https?:\/\/[^)\s]+?)(?:\s+"[^"]*")?\)/g, (m, linkUrl) => {
    const target = pageMap.get(crawlUrlKey(String(linkUrl).replace(/\\([()])/g, '$1')));
    if (!target) return m;
    if (collected && target !== ownPath) {
      // The stored label is filled by the parser's body scan (collectLabel
      // walks the markdown tokens — nested images/headings included — so the
      // anchor text is REAL there). The frontmatter links[] entry carries the
      // target; the persist-time dedupe (concept-meta-service) merges the two
      // copies and prefers the labeled one.
      collected.push({ target: './' + target, label: '' });
    }
    return `](./${target})`;
  });
}

/** Dedupe collected links by target (first label wins) — the frontmatter
 * links[] is a CURATED list, not a clickstream. */
function dedupeLinks(collected) {
  const seen = new Set();
  const out = [];
  for (const l of collected || []) {
    if (seen.has(l.target)) continue;
    seen.add(l.target);
    out.push(l);
  }
  return out;
}

function fmtBytes(n) {
  if (!Number.isFinite(n)) return String(n);
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

/** Terminal-state predicate used by polling UIs. */
function isTerminal(conversion) {
  // The ONE terminal-state vocabulary (the writer-coverage test asserts the
  // invariant against TERMINAL_STATES — two literals would drift apart).
  return !!conversion && TERMINAL_STATES.includes(conversion.status);
}

/**
 * The ONE failed-conversion record vocabulary. Three writers spell it out —
 * the crawl failure, the documents failure, a refused start — and the copies
 * drift: the change that added `stage`/`summary` had to touch two of them in
 * lockstep, and the web client renders whichever copy wrote last. The
 * path-specific counters ride along in `extra`. They CANNOT override the
 * record's own fields: the failed record is ONE vocabulary, and a caller that
 * passed `{ status: 'x' }` would silently defeat it — so `extra` is spread
 * first and the vocabulary last.
 *
 * @param {Error} err the failure
 * @param {object} [extra] path-specific fields (counters, per-file list, …)
 */
function failedConversionRecord(err, extra = {}) {
  return {
    ...extra,
    status: 'failed',
    stage: 'failed',
    error: err.message,
    code: err.code || 'CONVERSION_FAILED',
    // The record is MERGED into the repository's conversion slot — the
    // previous run's summary must not survive a failure.
    summary: null,
    finished_at: new Date().toISOString()
  };
}

/**
 * @param {{store: object, stream: object, docRepo: object, ingest: object,
 *   identity: object, logger: object, withSpan: Function, dlog: Function,
 *   rawReserveSlot: Function, rawReleaseSlot: Function,
 *   acquireSlot: Function, releaseSlot: Function, slotStats: Function,
 *   claimSweep: Function, releaseSweep: Function, heldRuns: Function,
 *   sourceHttp: object, maxSourceBytes: Function, config: object}} deps
 */
function createCrawlConversionService(deps) {
  const {
    store,
    stream,
    docRepo,
    // The per-file doc-repo PATCH client (issue #1791): the okf_repo_id (+ the
    // D4 restriction snapshot) stamp the documents path makes on its sources.
    sourceHttp,
    // The #1744 content-claim registry (#3400): the same per-process registry
    // the documents path claims through — see startConversion.
    claims,
    ingest,
    identity,
    logger,
    withSpan,
    dlog,
    reserveConversion: rawReserveSlot,
    releaseConversion: rawReleaseSlot,
    acquireSlot,
    releaseSlot,
    slotStats,
    claimSweep,
    releaseSweep,
    heldRuns,
    // The lease vocabulary (#2482): the shared AQL/predicate helpers of
    // lib/run-lease.js, injected by the composition root - domain/ imports
    // no legacy module (architecture gate C1).
    runLease,
    maxSourceBytes,
    config
  } = deps;

  // The repositories this process is converting (the reservation registry —
  // the crawl, documents and zip paths all hold the ONE reservation).
  function leasedRepoIds() {
    return heldRuns();
  }
  assertPort(store, 'crawl-conversion-store', PORT_MEMBERS);
  assertPort(stream, 'crawl-source-stream', STREAM_PORT_MEMBERS);

  // ── the conversion lease and the stranded-close chain ───────────────────
  //
  // #2482: the cross-replica lease on a running conversion (the head-suite
  // shape, from the shared vocabulary in lib/run-lease.js). THE CARRIER:
  // the conversion record lives INSIDE the repo doc and the documents path
  // writes that object wholesale, so the lease rides the repo doc as a
  // SIBLING (`conversion_liveness`), which every writer of the record leaves
  // alone. THE SCOPE: the lease is the CONVERSION SLOT's, not a run's. THE
  // RULE: the sweep reaps a non-terminal record only when it carries no lease
  // or a STALE foreign one; a record whose lease is fresh belongs to a live
  // holder.
  const LEASE_HEARTBEAT_MS = runLease.leaseHeartbeatMs();
  const LEASE_FRESH_MS = runLease.leaseFreshMs();
  /** The carrier the conversion slot's lease rides on (the vocabulary's
   * name for it - the writer and the reader cannot drift). */
  const CONVERSION_LEASE_FIELD = runLease.LEASE_FIELD.CONVERSION;

  /**
   * The lease write chains, ONE PER REPOSITORY (#2633).
   *
   * WHY PER REPOSITORY: the chain was PROCESS-GLOBAL, so one slow or hung
   * write suspended the renewal of EVERY lease in the pod. With the shipped
   * defaults (a 10 s beat, a 60 s window) a stall that begins just after a
   * refresh lets the leases expire, and a peer replica reaps live work - the
   * failure the lease exists to prevent. The ORDERING IS KEPT, PER
   * REPOSITORY: a repository's stamp, release and renewal keep their order.
   */
  const leaseWriteChains = new Map();

  function queueLeaseWrite(repoId, write) {
    const previous = leaseWriteChains.get(repoId) || Promise.resolve();
    const next = previous.then(write).catch(() => {});
    leaseWriteChains.set(repoId, next);
    next.then(() => {
      if (leaseWriteChains.get(repoId) === next) leaseWriteChains.delete(repoId);
    });
    return next;
  }

  function stampConversionLease(repoId) {
    if (!repoId) return;
    queueLeaseWrite(repoId, () =>
      store
        .leaseClaim(repoId, CONVERSION_LEASE_FIELD, {
          aql: runLease.leaseClaimAql,
          instance: runLease.LEASE_INSTANCE,
          at: new Date().toISOString(),
          staleBefore: runLease.leaseStaleBefore(LEASE_FRESH_MS)
        })
        .catch((err) =>
          logger.warn('Conversion lease stamp failed (non-fatal)', { repo_id: repoId, error: err.message })
        )
    );
    // The beat keeps the claim fresh; armed here, where a lease first exists.
    ensureLeaseHeartbeat();
  }

  function releaseConversionLease(repoId) {
    if (!repoId) return;
    if (leasedRepoIds().includes(repoId)) return; // a sibling run still holds the slot
    queueLeaseWrite(repoId, () =>
      store
        .leaseRelease(repoId, CONVERSION_LEASE_FIELD, {
          aql: runLease.leaseDocReleaseAql,
          instance: runLease.LEASE_INSTANCE
        })
        .catch((err) =>
          logger.warn('Conversion lease release failed (non-fatal)', { repo_id: repoId, error: err.message })
        )
    );
  }

  let leaseTimer = null;
  const renewalPending = new Set();

  function ensureLeaseHeartbeat() {
    if (leaseTimer) return;
    leaseTimer = setInterval(() => {
      for (const repoId of leasedRepoIds()) {
        if (renewalPending.has(repoId)) continue;
        renewalPending.add(repoId);
        queueLeaseWrite(repoId, () =>
          store
            .leaseRenew([repoId], CONVERSION_LEASE_FIELD, {
              aql: runLease.leaseRenewAql,
              instance: runLease.LEASE_INSTANCE,
              at: new Date().toISOString(),
              staleBefore: runLease.leaseStaleBefore(LEASE_FRESH_MS)
            })
            .catch(() => {})
        ).then(() => renewalPending.delete(repoId));
      }
    }, LEASE_HEARTBEAT_MS);
    leaseTimer.unref();
  }

  function stopLeaseHeartbeatIfIdle() {
    if (leaseTimer && leasedRepoIds().length === 0) {
      clearInterval(leaseTimer);
      leaseTimer = null;
    }
  }

  // THE #2482 RESERVATION CONTRACT (review round #3072 — hoisted from the
  // wiring): a claim is what makes this process the owner of the conversion
  // (the lease stamps at claim time), and the claim's end is the lease's end
  // (release + the idle-stop of the renewal beat). The raw runtime fns
  // arrive injected; the wrap is the domain's own, so EVERY consumer — the
  // internal start paths and the surface — gets the leased reservation and
  // a second wiring cannot un-lease a conversion by passing raw fns.
  const reserveConversion = (repoId) => {
    const reservation = rawReserveSlot(repoId);
    stampConversionLease(repoId);
    return reservation;
  };
  const releaseConversion = (repoId, reservation) => {
    rawReleaseSlot(repoId, reservation);
    releaseConversionLease(repoId);
    stopLeaseHeartbeatIfIdle();
  };

  // ── the zip import's slot ownership (issue #1795) ───────────────────────
  //
  // The zip import holds the SAME shared conversion reservation the crawl
  // and documents paths take (#1684): one owner of the record at a time in
  // this process — a concurrent crawl/documents/zip start on the repository
  // is refused 409 CONVERSION_IN_FLIGHT, and no writer's progress record can
  // be overwritten by another's. The claim's end is the lease's end (the
  // wrapped pair stamps and releases the #2482 lease), so the sweep's idle
  // gate and the read-path heal see a live zip import through the SAME
  // registry every other writer uses — the #2523 side registry (zipRuns) is
  // gone with the model that needed it. The handle IS the release: a
  // repeated release is a no-op, and a release without a matching begin
  // cannot steal another import's entry (the settle rides the handle).
  function beginZipRun(repoId) {
    if (!repoId) {
      throw new Error('beginZipRun requires a repo_id — the reservation names a repository');
    }
    return { repo_id: repoId, reservation: reserveConversion(repoId) };
  }
  function endZipRun(handle) {
    if (!handle) return;
    releaseConversion(handle.repo_id, handle.reservation);
  }

  // ── the durable arm registry (#2525) ────────────────────────────────────
  //
  // The strands THIS process armed - a run whose terminal record could not
  // be written. The DURABLE copy lives in the database (okf_conversion_arms):
  // okf-server runs replicas>=2, so an arm raised on one pod must be
  // closable by any other pod's sweep. This map holds ONLY the arms whose
  // database write failed - the database is usually WHY the close failed.
  const armedStrands = new Map();

  /** The identity of an armed strand: the repository AND the run that owns
   * it (the record's started_at names the run that owns the slot). */
  function armKey(repoId, startedAt) {
    return `${repoId}:${startedAt}`;
  }

  async function persistArm(key, arm) {
    try {
      await store.saveArm(key, arm);
      return true;
    } catch (err) {
      try {
        await store.saveArm(key, arm);
        return true;
      } catch (retryErr) {
        logger.warn('Conversion arm could not be persisted - this process holds the strand', {
          repo_id: arm.repo_id,
          error: retryErr.message,
          first_error: err.message
        });
        return false;
      }
    }
  }

  async function readArms() {
    try {
      return await store.readArms();
    } catch (err) {
      try {
        return await store.readArms();
      } catch (retryErr) {
        logger.warn('Conversion arms could not be read (non-fatal)', {
          error: retryErr.message,
          first_error: err.message
        });
        return [];
      }
    }
  }

  async function removeArm(key) {
    try {
      await store.removeArm(key);
    } catch (err) {
      logger.warn('Conversion arm could not be removed (non-fatal)', { arm_key: key, error: err.message });
    }
  }

  async function armInterruptedSweep(repoId, startedAt, patch, replace = false) {
    const arm = { repo_id: repoId, started_at: startedAt, patch, replace: !!replace };
    const key = armKey(repoId, startedAt);
    const persisted = await persistArm(key, arm);
    if (!persisted) armedStrands.set(key, arm);
  }

  async function closeOneArm(key, arm) {
    try {
      await store.closeConversionOwned(arm.repo_id, arm.started_at, arm.patch, arm.replace === true);
    } catch (err) {
      logger.warn('Armed conversion close failed (non-fatal) - the strand stays armed', {
        repo_id: arm.repo_id,
        error: err.message
      });
      return;
    }
    armedStrands.delete(key);
    await removeArm(key);
  }

  /**
   * Close the strands the conversion paths armed. The arms are read from the
   * DATABASE, so a strand armed by ANY replica is closed here (#2525); the
   * close is OWNERSHIP-scoped, so a live conversion in the same slot
   * survives (#2523).
   */
  async function closeArmedStrands() {
    for (const [key, arm] of armedStrands) {
      if (await persistArm(key, arm)) armedStrands.delete(key);
    }
    const arms = new Map(armedStrands);
    for (const arm of await readArms()) {
      if (arm && arm.repo_id && arm._key) arms.set(arm._key, arm);
    }
    await Promise.all([...arms].map(([key, arm]) => closeOneArm(key, arm)));
  }

  /** The ONE log line for a terminal close that landed on a record this run
   * no longer owns (the slot moved on - #2533). */
  function warnForeignClose(repoId, path, outcome) {
    logger.warn(
      `${path} conversion record is no longer this run's - ${outcome} is in this log, not on the repository card`,
      { repo_id: repoId }
    );
  }

  /**
   * THE REFUSED-START CLOSE — the ONE orchestration both writers run on a
   * refused start (#3399; the documents path consumes it through its
   * injected crawlConversion). The record as it stood BEFORE the run wrote
   * anything (`previous`, handed back by the queued write) decides: a prior
   * TERMINAL record is RESTORED (a healthy 'done' with its summary, or an
   * earlier 'failed' with its error, survives the refusal — the web client
   * renders a failed record as "import failed — delete the repository",
   * which would be a lie about a healthy repository); with no prior terminal
   * record the record is closed as failed — the interrupted-conversion sweep
   * is one-shot per process and has already run, so nothing else would ever
   * close a queued record with no worker (#1775's visible owner). The close
   * is COMPARE-AND-SET (ownership-scoped to this run's token): the record is
   * written only while it is still THIS run's, so the zip-ingest path (which
   * does not take the conversion reservation and MERGEs into the same
   * attribute) cannot be clobbered. A write that fails twice ARMS the strand
   * (#2524/#2525 — the arm is persisted, so any replica's sweep closes it).
   * The caller's `release` (its content claims + its reservation) runs only
   * AFTER the record is settled — a release racing ahead would let a
   * concurrent start's own record write land first and be clobbered.
   * RETHROWS the refusal.
   * @param {{repoId: string, previous: object|null, err: Error,
   *   startedAt: string, extra: object, release: Function}} p — `extra`
   *   carries the writer's path-specific failed-record fields (without
   *   `started_at`, which rides the CAS token); `release` settles the
   *   writer's claims + reservation.
   * @returns {Promise<void>} never — always rethrows `err`
   */
  async function refuseConversionStart({ repoId, previous, err, startedAt, extra, release }) {
    const restore = previous && isTerminal(previous);
    // `started_at` rides the failed record from the SAME value as the CAS
    // token — one spelling, never an inconsistent pair.
    const close = restore ? previous : failedConversionRecord(err, { ...extra, started_at: startedAt });
    const closed = await closeConversionDurably(repoId, startedAt, close, { replace: restore });
    if (!closed.written) {
      if (closed.armed) {
        // The write failed twice and the strand is armed: an operator reading
        // "not this run's" would debug a concurrency story instead of the
        // outage that happened.
        logger.warn('Failed-start record could not be written — the strand is armed for a sweep to close', {
          repo_id: repoId
        });
      } else {
        logger.warn("Conversion record is not this run's — left untouched", { repo_id: repoId });
      }
    }
    release();
    throw err;
  }

  /**
   * The DURABLE terminal close - ONE attempt, ONE retry, and, when the write
   * fails twice, the strand is ARMED so that a sweep closes it (#2524).
   * @returns {Promise<{written: boolean, armed: boolean}>}
   */
  async function closeConversionDurably(repoId, startedAt, patch, { replace = false } = {}) {
    try {
      return { written: await store.closeConversionOwned(repoId, startedAt, patch, replace), armed: false };
    } catch (err) {
      logger.warn('Conversion close failed once - retrying', { repo_id: repoId, error: err.message });
      try {
        return { written: await store.closeConversionOwned(repoId, startedAt, patch, replace), armed: false };
      } catch (retryErr) {
        logger.error('Conversion close failed twice - the strand is armed for a sweep to close', {
          repo_id: repoId,
          first_error: err.message,
          retry_error: retryErr.message
        });
        await armInterruptedSweep(repoId, startedAt, patch, replace);
        return { written: false, armed: true };
      }
    }
  }

  /** The INTERRUPTED-record vocabulary - ONE, TWO writers (the sweep and the
   * read-path self-heal). */
  function interruptedRecord() {
    return failedConversionRecord(
      new Error(
        'interrupted - the holder stopped renewing its lease (a restart or a crash) - start the conversion again'
      )
    );
  }

  /** The strands sweep: every non-terminal record whose lease is NOT fresh.
   * Safe at any time - a live peer's record carries a fresh lease. */
  async function sweepStrands() {
    await store.sweepInterrupted(TERMINAL_STATES, {
      leaseClauses: [`FILTER ${runLease.leaseReapPredicate('r', CONVERSION_LEASE_FIELD)}`],
      bindVars: { staleBefore: runLease.leaseStaleBefore(LEASE_FRESH_MS) },
      failure: interruptedRecord()
    });
  }

  /** When the last read-path heal pass ran (0 = never). */
  let lastHealAt = 0;

  /**
   * The READ-PATH self-heal (#2554) - close the conversion records whose
   * holder stopped renewing its lease. Self-sufficient (it does not read the
   * caller's documents: the dashboard poll may answer 304 before any body),
   * BOUNDED (one successful pass per freshness window per process; a failed
   * pass releases the window), and narrower than the sweep: only a PRESENT,
   * AGED lease whose instant is not older than the record's own started_at.
   */
  async function healStrandedConversions() {
    const now = Date.now();
    if (lastHealAt && now - lastHealAt < LEASE_FRESH_MS) return;
    lastHealAt = now;
    try {
      await store.sweepInterrupted(TERMINAL_STATES, {
        leaseClauses: [
          'FILTER r._key NOT IN @held',
          `FILTER ${runLease.leaseStalePredicate('r', CONVERSION_LEASE_FIELD)} && r.${CONVERSION_LEASE_FIELD}.at >= r.conversion.started_at`
        ],
        bindVars: {
          staleBefore: runLease.leaseStaleBefore(LEASE_FRESH_MS),
          held: leasedRepoIds()
        },
        failure: interruptedRecord()
      });
    } catch (err) {
      lastHealAt = 0;
      logger.warn('Stranded conversion close failed (non-fatal) - the next read retries it', { error: err.message });
    }
  }

  let resweepTimer = null;

  /** The RE-SWEEP: a holder that dies leaves a fresh-lease record stranded;
   * once the window passed it is swept again. */
  function scheduleStrandResweep() {
    if (resweepTimer) return;
    resweepTimer = setTimeout(() => {
      resweepTimer = null;
      // The idle gate: the reservation registry — the crawl, documents and
      // zip paths all hold the ONE reservation (issue #1795).
      if (heldRuns().length > 0) {
        scheduleStrandResweep(); // the gate DEFERS, it never consumes the re-sweep
        return;
      }
      closeArmedStrands()
        .then(() => sweepStrands())
        .then(() => scheduleStrandResweep())
        .catch((err) => {
          logger.warn('Conversion strand re-sweep failed (non-fatal)', { error: err.message });
          scheduleStrandResweep();
        });
    }, LEASE_FRESH_MS);
    resweepTimer.unref();
  }

  /**
   * The sweep: the strands a run ARMED, then the restart-interrupted ones
   * (whole collection, at boot). The armed strands close FIRST - they carry
   * the run's own failure, so the whole-collection form would close them with
   * the generic message instead. The whole-collection form is safe only
   * while NO conversion runs in this process, and it is ONE-SHOT: a sweep
   * that FAILED must not consume the latch, or the stranded repositories
   * wait for the next restart (#2520). The latch is the shim's claimSweep.
   */
  async function sweepInterruptedOnce() {
    await closeArmedStrands();
    if (!claimSweep()) return;
    if (heldRuns().length > 0) {
      releaseSweep(); // nothing swept - the next start still gets its try
      return;
    }
    try {
      await sweepStrands();
    } catch (err) {
      // The latch must NOT be consumed by a sweep that did not run: the
      // strands are still there, and the NEXT start retries it (#2520).
      releaseSweep();
      logger.warn('Conversion sweep failed (non-fatal) - the next start retries it', { error: err.message });
    } finally {
      // The RE-SWEEP is armed whatever the boot sweep did: it is the only
      // mechanism that closes a strand whose holder died LATER.
      scheduleStrandResweep();
    }
  }

  /**
   * Patch conversion fields on the repo doc. Keep-soft: progress writes are
   * best-effort — a failed progress patch must never kill the conversion.
   */
  async function patchConversion(repoId, patch) {
    try {
      await store.patchConversionRecord(repoId, { ...patch, updated_at: new Date().toISOString() });
    } catch (err) {
      logger.warn('Conversion progress patch failed (non-fatal)', { repo_id: repoId, error: err.message });
    }
  }

  /**
   * SOURCE PROVENANCE (David, 2026-09-02): a repo created from a doc-repo
   * document must SHOW that document in the editor — stamp its details on the
   * repo doc at conversion start. The editor renders
   * repo.source_document as the "Source document" panel.
   *
   * EXTENDED (#1791): the crawl now enters the SAME source model the
   * documents import uses. The durable source_documents[] entry carries the
   * content hash the DUPLICATE_CONTENT gate reads (so a crawled corpus and a
   * document corpus can no longer hold the same content, in BOTH orders),
   * and the doc-repo file is stamped okf_repo_id (+ the restriction
   * snapshot) so the per-file DOCUMENT_IN_ANOTHER_REPO check and the UI
   * badge see the crawl too. Failure classification mirrors the documents
   * path's: the provenance row is fail-soft (a lookup failure leaves the id
   * only, never blocks the conversion); the source_documents[] write is
   * FATAL (the repository must own its sources as far as every gate is
   * concerned — the producer's SOURCE_STAMP_FAILED doctrine); the per-file
   * doc-repo stamps are fail-soft (the conversion completes).
   *
   * The metadata was fetched by the START (one fetch, one unwrap — #1686)
   * and arrives here coerced: `fields` is the #1743 shared coercion, whose
   * `file_size` doubles as the cap/mode-A guard + progress total for the
   * run.
   *
   * @param {string} repoId
   * @param {{file_id: string, url: string|null, crawl_job_id: string|null,
   *   fields: object, file_hash: string|null}} p
   * The size authority travels with `fields` (the caller derived it from the
   * one metadata fetch) — this function returns nothing; it either stamps or
   * throws through the FATAL source_documents[] vocabulary.
   */
  async function stampSourceDocument(repoId, { file_id, url, crawl_job_id, fields, file_hash }) {
    // The editor panel's provenance row is FAIL-SOFT (W-A364 review F1): a
    // failure costs the panel and the warn — NEVER the durable
    // source_documents[] record or the per-file stamps below, which an early
    // return used to skip, leaving the crawled corpus invisible to the
    // DUPLICATE_CONTENT and SOURCES-BUSY gates in both directions. The size
    // verdict still returns: the metadata fetch already succeeded, so the
    // cap/mode-A guards stay armed even with a blank panel.
    try {
      await store.stampSourceRow(repoId, {
        repo_id: repoId,
        file_id,
        ...fields,
        url: safeSourceUrl(url),
        crawl_job_id: crawl_job_id || null,
        generated_at: new Date().toISOString()
      });
    } catch (err) {
      logger.warn('Source-document stamp failed (non-fatal)', { repo_id: repoId, file_id, error: err.message });
    }
    // THE DURABLE SOURCE RECORD (fatal): the DUPLICATE_CONTENT gate and the
    // SOURCES-BUSY lifecycle gate read this list, so a FAILED write means
    // the repository does not own its content as far as every other guard
    // is concerned — the import must not report success (the producer's
    // doctrine, one shape for both writers — the shared fatal wrapper,
    // #3399).
    await guardSourceRecordWrite({
      repoId,
      logger,
      refusedWhile: 'the conversion was not started',
      write: async () => {
        const now = new Date().toISOString();
        return store.upsertSourceDocuments(
          repoId,
          [file_id],
          [
            {
              kind: 'crawl',
              file_id,
              file_name: fields.file_name,
              file_type: fields.file_type,
              size_bytes: fields.size_bytes,
              uploaded_date: fields.uploaded_date,
              file_hash: file_hash || null, // the DUPLICATE_CONTENT gate's content key
              import_state: 'imported',
              retracted_at: null,
              imported_at: now // which import brought this file (the SOURCES-BUSY refusal names it)
            }
          ],
          now
        );
      }
    });
    // THE PER-FILE DOC-REPO STAMPS (fail-soft): okf_repo_id + the D4
    // restriction snapshot — the "already in an OKF repo" guard and doc-repo's
    // local serve-path refusal read them. One source file per crawl, so a
    // failure is the whole guard going dark for this repository: ERROR,
    // never a warn that reads as noise. (The snapshot read is the shared
    // readRestrictionSnapshot, #3399 — its ERROR naming the repair is the
    // ONE level both writers log, W-A364 review F4.)
    const restricted = await readRestrictionSnapshot({ fetchRepoDoc: store.fetchRepoDoc, repoId, logger });
    try {
      await sourceHttp.patchFileMeta(file_id, { okf_repo_id: repoId, okf_restricted: restricted });
    } catch (err) {
      logger.error(
        'okf_repo_id stamp: the crawl source file was NOT stamped — this repository is not protected ' +
          'against a duplicate import through the per-file guard. Check that doc-repo PATCH /api/files/:id ' +
          'permits the okf-service role AND its update schema accepts okf_repo_id.',
        { repo_id: repoId, file_id, error: err.message }
      );
    }
  }

  async function runConversion(job) {
    const { repo_id, file_id, url, split_mode, requested_name, classification, actor } = job;
    dlog(
      `job start repo=${repo_id} file=${file_id} url=${url || '-'} mode=${split_mode} name=${requested_name || '-'}`
    );
    // The token the start minted - the run must not mint a second one (a
    // changed token makes the record look like another run's).
    const startedAt = job.started_at || new Date().toISOString();
    // Every write of this run carries the run's token: the record's started_at
    // names the run that owns the slot, and the LAST writer owns it. A patch
    // without the token would leave the slot owned by whichever writer (a zip
    // import takes it with its own) overwrote it last - and this run's
    // ownership-scoped close would then match nothing, with the run's final
    // patch able to flip a closed record back to in-flight (the strand the
    // token exists to prevent).
    const patch = (fields) => patchConversion(repo_id, { ...fields, started_at: startedAt });
    await patch({
      status: 'downloading',
      stage: 'downloading',
      requested_name,
      bytes_done: 0,
      bytes_total: null,
      pages_done: 0,
      batches_done: 0,
      // The record is SHARED with the zip import, which carries
      // `concepts_total` for as long as the MERGE keeps it — a repo that was
      // zip-imported once would otherwise keep that marker through every later
      // crawl, and the mint's zip-import-in-flight check (version-service)
      // would misread this crawl as one (#1709 review round 2). Nulling it
      // here hands the record over to the crawl cleanly.
      concepts_total: null,
      error: null,
      finished_at: null
    });

    let bytesTotal = null;
    let bytesDone = 0;
    let pagesDone = 0;
    let batchesDone = 0;
    let nextProgressBytes = PROGRESS_BYTES;
    let nextProgressPages = PROGRESS_PAGES;
    let tmpPath = null;
    const pagePaths = [];
    // B1 (audit 2026-09-29): the wizard's per-source merge accounting needs
    // WHAT THE INGEST DID (created vs slug-updated), not just a page count.
    // ingestRepoConcepts already computes it per flush — accumulate it here and
    // write it on the terminal record. The index concept is deliberately NOT
    // folded in: it is a meta row, not a produced topic (the frontend counts
    // exclude it too).
    const ingestSummary = { created: 0, updated: 0, skipped_dedup: 0 };

    // (b) REPO-GONE GUARD (David, 2026-09-04): if the repository is deleted
    // mid-conversion (or was never committed), the run must self-terminate to
    // 'failed' with the reason — never linger as an active conversion patching
    // a nonexistent doc (patchConversion silently no-ops). Checked per flush:
    // the cheapest reliable point (Document read per batch, not per page).
    const assertRepoAlive = async () => {
      const repo = await store.fetchRepoDoc(repo_id);
      if (!repo || repo.deleted_at) {
        const e = new Error('repository ' + repo_id + ' was deleted mid-conversion — terminating the import');
        e.code = 'REPO_GONE';
        throw e;
      }
    };

    const flushBatch = async (concepts) => {
      if (concepts.length === 0) return;
      await assertRepoAlive();
      const t0 = Date.now();
      dlog(
        `flush repo=${repo_id} batch=${batchesDone + 1} concepts=${concepts.length} bytes≈${pendingApprox(concepts)} started=${t0 % 100000}`
      );
      // skipCuration: the curation PASS runs once at conversion end (below) —
      // per-flush it would re-run over the ever-growing row set (O(n²) LLM
      // calls). The classification still rides for per-page TYPE inference in
      // the import pipeline (_importOneConcept → classifyConcept).
      await ingest
        .ingestRepoConcepts(repo_id, { concepts, classification, skipCuration: true }, actor) // IMPORT (not RAG)
        .then((s) => {
          if (s) {
            ingestSummary.created += s.created || 0;
            ingestSummary.updated += s.updated || 0;
            ingestSummary.skipped_dedup += s.skipped_dedup || 0;
          }
          return s;
        });
      batchesDone += 1;
      dlog(`flush done repo=${repo_id} batch=${batchesDone} concepts=${concepts.length} ms=${Date.now() - t0}`);
      await patch({
        status: 'adding',
        stage: 'adding',
        bytes_done: bytesDone,
        pages_done: pagesDone,
        batches_done: batchesDone
      });
    };

    // Rough serialized size for the debug line (no stringify of big bodies).
    function pendingApprox(list) {
      return list.reduce((n, c) => n + (c.body ? c.body.length : 0), 0);
    }

    try {
      // Size authority, in order: doc-repo metadata (fetched at start), then
      // the response content-length. /download often streams chunked with no
      // content-length — without the metadata size, the cap + mode-A guard
      // and the progress bar would silently never fire.
      const metaSize = Number(job.source_size);
      const res = await stream.open(file_id);
      dlog(
        `stream open file=${file_id} status=${res.status} len=${res.headers && res.headers['content-length']} metaSize=${Number.isFinite(metaSize) ? metaSize : '-'}`
      );
      const lenHeader = parseInt(
        res.headers && (res.headers['content-length'] || res.headers['x-original-content-length']),
        10
      );
      if (Number.isFinite(metaSize) && metaSize > 0) bytesTotal = metaSize;
      else if (Number.isFinite(lenHeader) && lenHeader > 0) bytesTotal = lenHeader;
      const sourceBytes = bytesTotal;

      // Per-file cap + mode A body limit — fail BEFORE any ingest work.
      const cap = maxSourceBytes();
      if (Number.isFinite(sourceBytes) && sourceBytes > cap) {
        const e = new Error(
          `The crawled file is too large to convert (${fmtBytes(sourceBytes)} > limit ${fmtBytes(cap)}). Raise OKF_MAX_CRAWL_SOURCE_MB to allow it.`
        );
        e.code = 'CRAWL_SOURCE_TOO_LARGE';
        throw e;
      }
      if (split_mode === 'A' && Number.isFinite(sourceBytes) && sourceBytes > MODE_A_SOURCE_LIMIT_BYTES) {
        const e = new Error(
          `Whole-crawl mode needs the file to fit a single ingest payload (limit ${fmtBytes(MODE_A_SOURCE_LIMIT_BYTES)}); this file is ${fmtBytes(sourceBytes)}. Use "One concept per page" — it scales to the deployment cap.`
        );
        e.code = 'MODE_A_TOO_LARGE';
        throw e;
      }

      // DOWNLOAD phase — stream to a temp file first. The in-process ingest of
      // a batch can take minutes (PII/LLM retries); doing it while the source
      // socket idles gets the stream ABORTED upstream (live: attempt 3 died
      // with 'aborted' at 4.6 MB). A local temp file decouples them completely.
      const effectiveCap = split_mode === 'A' ? Math.min(cap, MODE_A_SOURCE_LIMIT_BYTES) : cap;
      const dl = await stream.downloadToTempFile(repo_id, res, effectiveCap, (b) => {
        if (b >= nextProgressBytes) {
          nextProgressBytes += PROGRESS_BYTES;
          patch({
            status: 'downloading',
            bytes_done: b,
            bytes_total: bytesTotal,
            pages_done: 0,
            batches_done: 0
          });
        }
      });
      tmpPath = dl.tmpPath;
      bytesDone = dl.bytes;
      bytesTotal = bytesTotal || bytesDone; // no length source → real download size

      // SPLIT + ADD phases read from the local temp file — no upstream socket.
      if (split_mode === 'A') {
        await patch({ status: 'splitting', bytes_done: bytesDone, bytes_total: bytesTotal });
        const raw = await stream.readFile(tmpPath);
        const mega = ingest.buildMegaConcept(raw, file_id);
        if (mega.length > 0) {
          // Mode B pushes {path, title}; keep the same shape so the index
          // block below can render entries for both modes.
          pagePaths.push({ path: mega[0].path, title: mega[0].frontmatter && mega[0].frontmatter.title });
          await flushBatch(mega);
        }
        pagesDone = mega.length;
      } else {
        // CROSS-LINKING (David, 2026-09-02): "topics must be cross-linked where
        // appropriate across files". The OKF graph derives direct page-to-page
        // edges from concept-relative markdown links, so we rewrite links that
        // point at OTHER crawled pages from absolute URLs to ./path.md. A page
        // may link forward, so the map must be complete BEFORE any rewrite:
        // PASS 1 splits and collects the map (bodies discarded), PASS 2 splits
        // identically, rewrites links and ingests. ONE shared iterator keeps
        // the two passes bit-identical — no split divergence, ever.
        await patch({ status: 'splitting', bytes_done: bytesDone, bytes_total: bytesTotal });

        const pageMap = new Map(); // normalized crawl url -> concept path
        let mapIndex = 0;
        await stream.iteratePages(tmpPath, ({ url }) => {
          mapIndex += 1;
          if (url) pageMap.set(crawlUrlKey(url), identity.conceptPathForUrl(url, mapIndex));
        });

        let pending = []; // concepts awaiting a batch flush
        let pendingBytes = 0;
        let addIndex = 0;
        await stream.iteratePages(tmpPath, async ({ url, body }) => {
          addIndex += 1;
          pagesDone += 1;
          const conceptPath = identity.conceptPathForUrl(url, addIndex);
          // AUTHOR LINKS (David's link-resolution spec, 2026-09-05): resolved
          // in-crawl hyperlinks become the page's frontmatter links[] — the
          // author graph the editor graph + serving graph both build on.
          // Self-references and externals never enter the list.
          const resolvedLinks = [];
          const rewritten = rewriteCrossLinks(body, pageMap, conceptPath, resolvedLinks);
          // TITLE PRIORITY (David, 2026-09-06): URL name -> first heading ->
          // concept path. Never raw link text or arbitrary markdown.
          const title =
            identity.deriveTitleFromUrl(url) ||
            identity.deriveTitleFromBody(rewritten) ||
            identity.cleanTitle(conceptPath.replace(/\.md$/, ''));
          pagePaths.push({ path: conceptPath, title });
          if (pagesDone >= nextProgressPages) {
            nextProgressPages += PROGRESS_PAGES;
            await patch({
              status: 'splitting',
              bytes_done: bytesDone,
              bytes_total: bytesTotal,
              pages_done: pagesDone,
              batches_done: batchesDone
            });
          }
          pending.push({
            path: conceptPath,
            frontmatter: {
              type: 'topic',
              title,
              ...(resolvedLinks.length > 0 ? { links: dedupeLinks(resolvedLinks) } : {}),
              sources: url
                ? [{ kind: 'crawl', resource: url, file_id, crawl_job_id: job.crawl_job_id || null }]
                : [{ kind: 'crawl', file_id, crawl_job_id: job.crawl_job_id || null }]
            },
            body: sanitizeCrawlBody(rewritten)
          });
          pendingBytes += body.length;
          if (pending.length >= BATCH_CONCEPTS || pendingBytes >= BATCH_BYTES) {
            const batch = pending;
            pending = [];
            pendingBytes = 0;
            await flushBatch(batch);
          }
        });
        if (pending.length > 0) {
          const batch = pending;
          pending = [];
          await flushBatch(batch);
        }
      }
      // Rooted-graph index concept (ingested LAST; links resolve per-path).
      if (pagePaths.length > 0) {
        const indexTitle = requested_name || 'Crawled knowledge base';
        const contents = pagePaths.map((p) => `- [${p.title || p.path.replace(/\.md$/, '')}](./${p.path})`).join('\n');
        const index = [
          {
            path: 'index.md',
            frontmatter: {
              type: 'index',
              title: indexTitle,
              // Born-right (#1651): the index's source entry carries its
              // doc-repo file URL — the per-page entries above already do.
              sources: [
                {
                  kind: 'crawl',
                  resource: `${config.documentRepository.url}/api/files/${file_id}`,
                  file_id,
                  crawl_job_id: job.crawl_job_id || null
                }
              ]
            },
            body: `# ${indexTitle}\n\nThis repository was created from a website crawl. The concepts below are the crawled pages, one per page.\n\n## Contents\n\n${contents}\n`
          }
        ];
        await ingest.ingestRepoConcepts(repo_id, { concepts: index, classification, skipCuration: true }, actor);
        batchesDone += 1;
      }

      // CURATION PASS ONCE PER CONVERSION (live audit 2026-09-08): labels,
      // descriptions and the type taxonomy through the SAME shared finalize the
      // zip flow uses (multi-format end goal — one curation entry, every
      // adapter). Visible on the card: the conversion stage reads 'curating'
      // while the pass runs, then the record closes 'done'. Fail-soft: the
      // conversion completes even when the pass fails; repo.curation carries
      // the honest counters.
      if (classification) {
        await patch({ status: 'adding', stage: 'curating' });
        try {
          const cRepo = await store.fetchRepoDoc(repo_id);
          await ingest.runImportCuration(repo_id, cRepo, classification);
        } catch (err) {
          logger.warn('Crawl curation pass failed (non-fatal)', { repo_id: repo_id, error: err.message });
        }
      }

      // The terminal close is DURABLE and OWNERSHIP-scoped: it lands only on
      // THIS run's record (the token every write of the run carries), and a
      // write that fails twice arms the strand instead of losing it (#2524).
      const closed = await closeConversionDurably(repo_id, startedAt, {
        status: 'done',
        stage: 'done',
        bytes_done: bytesDone,
        bytes_total: bytesTotal,
        pages_done: pagesDone,
        batches_done: batchesDone,
        // B1: per-source merge accounting (created vs exact-slug auto-merged) —
        // the wizard's Produce step renders this instead of a bare count delta.
        summary: { ...ingestSummary },
        // A stale failure from a foreign flip must not survive a completed
        // run - the same clearing the run's start write does.
        error: null,
        finished_at: new Date().toISOString()
      });
      if (!closed.written && !closed.armed) {
        warnForeignClose(repo_id, 'Crawl', "the run's outcome");
      }
      logger.info(
        `Crawl conversion DONE repo=${repo_id} pages=${pagesDone} batches=${batchesDone} bytes=${bytesDone} (values in message — winston strips metadata)`
      );
    } catch (err) {
      logger.error(
        `Crawl conversion FAILED repo=${repo_id} code=${err.code || '-'} at_bytes=${bytesDone} pages=${pagesDone} error=${err.message}`
      );
      // A failed run must RECORD the failure: a keep-soft write left the
      // repository reading 'running' with no worker - the exact strand #1770
      // eliminates. The durable close retries once and, if the database is
      // still down, arms the strand for a sweep to close (#2524).
      const closed = await closeConversionDurably(
        repo_id,
        startedAt,
        failedConversionRecord(err, {
          bytes_done: bytesDone,
          pages_done: pagesDone,
          batches_done: batchesDone
        })
      );
      if (!closed.written && !closed.armed) {
        warnForeignClose(repo_id, 'Crawl', 'the failure');
      }
      throw err;
    } finally {
      if (tmpPath) {
        // AWAITED (live-caught 2026-09-09): a fire-and-forget unlink outlived the
        // runner — the next conversion of the same repo downloaded a fresh temp
        // file while the previous run's unlink deleted it mid-read (ENOENT).
        await stream.unlinkQuiet(tmpPath);
      }
    }
  }

  /**
   * Register + start a conversion for an ALREADY-CREATED repo. Returns the
   * initial conversion record immediately; the job runs in the background.
   * @param {Object} p
   * @param {string} p.repo_id    existing repo (the controller created it)
   * @param {string} p.file_id    doc-repo file_id of the crawled .md
   * @param {string} [p.url]      crawl seed URL
   * @param {string} [p.crawl_job_id] audit provenance
   * @param {'A'|'B'} p.split_mode
   * @param {string} [p.requested_name]
   * @param {Object} [p.actor]
   * @returns {Promise<Object>} the conversion record written to the repo doc
   */
  async function startConversion({
    repo_id,
    file_id,
    url,
    crawl_job_id,
    split_mode,
    requested_name,
    classification,
    actor
  }) {
    if (!repo_id || !file_id) {
      const e = new Error('startConversion requires repo_id and file_id');
      e.code = 'VALIDATION_ERROR';
      e.status = 400;
      throw e;
    }
    if (!['A', 'B'].includes(split_mode)) {
      const e = new Error(`split_mode must be 'A' or 'B' (got ${JSON.stringify(split_mode)})`);
      e.code = 'VALIDATION_ERROR';
      e.status = 400;
      throw e;
    }
    await sweepInterruptedOnce();

    // ONE conversion per repo at a time (live-caught via test flake 2026-09-09):
    // concurrent conversions of one repo would interleave batch flushes +
    // conversion-record patches and corrupt the progress record. The RESERVATION
    // is the guard — claimed synchronously by the one shared implementation, so
    // the repo is invisible to a second start (either path) for the whole of
    // the awaited window below (issue #1684).
    const reservation = reserveConversion(repo_id);

    // ONE token per run: the `started_at` every write of this run carries. It
    // identifies the run that owns the conversion slot, which is what the
    // terminal close is scoped to (#2524) and what the armed sweep matches
    // (#2523). The run must not mint a second one when the runner starts.
    const startedAt = new Date().toISOString();
    const queued = {
      status: 'queued',
      stage: 'queued',
      file_id,
      url: url || null,
      split_mode,
      classification: classification || null, // TYPE INFERENCE provenance
      error: null,
      started_at: startedAt
    };
    // THE REFUSED-START SHAPE (both writers', one identity since #3399 —
    // refuseConversionStart closes it): the record as it stood BEFORE this
    // run writes anything — a refusal restores a prior TERMINAL record
    // rather than overwriting it. The conversion record is written FIRST so
    // the repository SHOWS the run while the pre-flight works (#1775: a
    // lock with no visible owner is a lock nobody can explain).
    let previous = null;
    let sourceSize;
    // The content claims (#3400 — the documents path's own shape): claimed
    // below, released on the refused-start path and once the durable source
    // record has landed.
    let claimed = [];
    try {
      previous = await store.patchConversionReturningOld(repo_id, queued, new Date().toISOString());

      // The source file is claimed right after the queued write (the
      // documents path claims its files before its pre-flight): a concurrent
      // documents import of the SAME file into another repository is refused
      // DUPLICATE_CONTENT_IN_FLIGHT instead of racing this crawl's stamp.
      claimed = claims.claimContent(repo_id, 'file', [file_id]);

      // ONE metadata fetch per start (#1686): the stamp's doc-repo read (the
      // editor panel), the size authority (the cap/mode-A guard + progress
      // total) and the duplicate gate's content hash all ride on it.
      // FAIL-CLOSED (#1791): a source whose metadata cannot be verified
      // cannot be checked against the other live repositories — the same
      // refusal, the same code, as the documents path.
      let meta;
      try {
        meta = await docRepo.fetchDocMeta(file_id);
      } catch (err) {
        // The helper always throws; the throw here is the backstop that keeps
        // this catch from falling through if the helper's shape ever moves.
        throw refuseUnverifiableSource({ repoId: repo_id, fileId: file_id, noun: 'Crawl source', logger, cause: err });
      }
      // One SHARED coercion for both consumers (#1743): the stamp's fields
      // AND the size must agree with the importer's. Deriving the size from
      // the raw doc instead of from the coercion misses `file_size` — the
      // field doc-repo WRITES — so the caps never fire.
      const fields = docRepo.docRepoFileFields(meta);

      // The CONTENT is claimed too, now that the hash is known (#3400): the
      // duplicate gate below reads the OTHER repositories' stamped sources,
      // and this crawl's own stamp only lands inside stampSourceDocument —
      // so without the claim a concurrent documents import into a DIFFERENT
      // repository passes the same gate and the same content ends up in two
      // live repositories.
      claimed = claimed.concat(claims.claimContent(repo_id, 'hash', meta && meta.file_hash ? [meta.file_hash] : []));

      // THE DUPLICATE-CONTENT GATE (issue #1791): a crawl of content another
      // LIVE repository already backs is refused — the same query, the same
      // refusal, both orders now that the crawl stamps the hash into
      // source_documents[]. (W-A364 review F3: a source with NO content
      // hash — a legacy doc-repo file — cannot be covered by the gate in
      // EITHER direction; the fetch itself succeeded, so the fail-closed
      // SOURCE_UNVERIFIABLE refusal does not apply and the gap is made
      // VISIBLE instead of silent.)
      if (meta && meta.file_hash) {
        const dup = await store.fetchDuplicateContentRow(repo_id, [meta.file_hash]);
        if (dup) {
          throw duplicateContentRefusal(dup);
        }
      } else {
        logger.error(
          'crawl source has no content hash in doc-repo — the DUPLICATE_CONTENT gate cannot cover this ' +
            "corpus in either direction (the durable entry stores file_hash: null, which the gate's " +
            's.file_hash != null filter can never match). Stamp or re-upload the source in doc-repo so it ' +
            'carries file_hash.',
          { repo_id, file_id }
        );
      }

      // Provenance first (fail-soft row) so the editor can show the source
      // document even while the conversion is still queued — and its size
      // doubles as the cap/mode-A guard + progress total for the run. The
      // durable source_documents[] entry inside is FATAL (see there).
      await stampSourceDocument(repo_id, {
        file_id,
        url,
        crawl_job_id,
        fields,
        file_hash: (meta && meta.file_hash) || null
      });
      // The size authority rides `fields` (the #1743 coercion of the ONE
      // metadata fetch) — the stamp either landed or threw.
      sourceSize = Number.isFinite(fields.size_bytes) ? fields.size_bytes : null;
    } catch (err) {
      // THE REFUSED-START CLOSE (the shared orchestration, #3399): restore a
      // prior TERMINAL record, else close failed; the claims + the
      // reservation release only after the record is settled — the repo is
      // free again.
      await refuseConversionStart({
        repoId: repo_id,
        previous,
        err,
        startedAt: queued.started_at,
        extra: {
          file_id,
          url: url || null,
          split_mode,
          classification: classification || null
        },
        release: () => {
          claims.releaseContent(repo_id, claimed);
          releaseConversion(repo_id, reservation);
        }
      });
    }
    // The sources are stamped: from here on the DUPLICATE_CONTENT gate reads
    // this repository's own content, so the claim has done its job.
    claims.releaseContent(repo_id, claimed);
    const job = {
      repo_id,
      file_id,
      url,
      crawl_job_id,
      split_mode,
      requested_name,
      // TYPE INFERENCE + curation provenance. Was DROPPED here (live audit
      // 2026-09-08: crawl imports ran with no classification — zero type
      // inference, zero curation, zero LLM calls; the queued record showed
      // the mode while the import never saw it).
      classification,
      // The run's token - the runner stamps it on every write, so the record
      // keeps naming the run that owns it.
      started_at: startedAt,
      source_size: sourceSize,
      actor: actor || null
    };
    // The background runner: it settles the registry's value and releases the
    // reservation in its finally.
    const runner = (async () => {
      let acquired = false;
      try {
        const st = slotStats();
        dlog(`runner queued repo=${repo_id} running=${st.running}/${st.max} waiting=${st.waiting}`);
        // The slot acquire is INSIDE the try: a rejection there must still
        // release the reservation, or the repo stays 409-locked forever.
        await acquireSlot();
        acquired = true;
        dlog(`runner START repo=${repo_id}`);
        await withSpan('okf.crawl.conversion', async (span) => {
          span.setAttribute('okf.repo_id', repo_id);
          span.setAttribute('okf.file_id', file_id);
          span.setAttribute('okf.split_mode', split_mode);
          await runConversion(job);
        });
      } catch {
        // Terminal state already recorded by runConversion; swallow so the
        // background promise never surfaces as an unhandled rejection.
      } finally {
        if (acquired) releaseSlot();
        releaseConversion(repo_id, reservation);
      }
    })();
    // The runner swallows its own errors (the terminal state is recorded by
    // runConversion); this guard keeps a rejection raised in its finally from
    // surfacing as an unhandled rejection — Node 22 treats those as fatal.
    runner.catch(() => {});
    return queued;
  }

  return {
    startConversion,
    sweepInterruptedOnce,
    // The read-path self-heal (#2554): the repository read path closes the
    // conversion records whose holder is gone, on the read that finds them.
    healStrandedConversions,
    // The zip import's slot ownership (issue #1795): the import holds the
    // ONE shared conversion reservation, through the same wrapped pair the
    // crawl and documents paths use.
    beginZipRun,
    endZipRun,
    // The durable terminal close (#2524) and its arm (#2525): the documents
    // path and a refused start close through the same primitives.
    closeConversionDurably,
    armInterruptedSweep,
    warnForeignClose,
    // The refused-start close (#3399): the ONE orchestration both writers
    // run — the documents path consumes it through its injected
    // crawlConversion.
    refuseConversionStart,
    // The lease delegates (#2482): the wrapped reservation drives them, and
    // the documents path shares the slot through the same instance.
    reserveConversion,
    releaseConversion,
    stampConversionLease,
    releaseConversionLease,
    stopLeaseHeartbeatIfIdle,
    isTerminal,
    failedConversionRecord,
    sanitizeCrawlBody,
    safeSourceUrl
  };
}

module.exports = {
  createCrawlConversionService,
  TERMINAL_STATES,
  MODE_A_SOURCE_LIMIT_BYTES,
  sanitizeCrawlBody,
  safeSourceUrl,
  crawlUrlKey,
  rewriteCrossLinks,
  failedConversionRecord,
  isTerminal
};
