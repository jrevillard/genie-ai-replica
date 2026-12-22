# Story — #2196: resumable topic-link passes + surface the fail-soft tally

**Status:** IN PROGRESS (2026-11-28)
**Issue:** #2196 (`feat(okf-server)`)
**Branch:** `feat/okf-topic-link-resume` (off main `b56ea4c1e`)
**Worktree:** `D:\ITU-Gitlab\.claude\worktrees\okf-topic-link-resume`

## Evidence (David's issue, measured 2026-11-26)

Step-7 whole-corpus topic-link runs take **1–3 hours** on an 8,014-concept
repository (1,002 assistant calls, 4 lanes × 15–30 s per call through the
remote vLLM). The job is well built — deterministic round-robin batching,
overlap-scored neighbour pre-filter, throttled progress writes, fail-soft per
batch — but two gaps:

1. **No resume.** The batching is deterministic ("a re-run batches
   identically") and already-linked pairs dedupe, so a re-run after an
   interruption is SAFE — but every LLM call is re-burned. A 2-hour run
   killed at batch 900/1,002 redoes all 900.
2. **Fail-soft is silent.** A failed or unparseable batch is skipped — those
   concepts get NO links and nothing surfaces it.

## The shape of the thing (mapped before it was built)

- **There is no job collection.** The topic-link "job doc" IS the
  `okf_repositories` document; the run state is its `topic_links` sub-object
  (`RUN_STATE_AQL`), written wholesale on every progress write.
- **`batches_done` is a COUNT of finished batches, not a position.** The lane
  pool completes batches out of order, and the worker never saw its own
  index — so there was no cursor to persist.
- **The file's own `runPool` was one of the four legacy duplicates** that
  `services/run-pool.js` names in its header ("existing copies migrate when
  their files are next touched"). The canonical pool passes the INDEX and
  preserves the result positions — exactly what a cursor needs.

## The design

1. **The cursor is CONTENT-ADDRESSED, PER BATCH.** A batch's identity is a
   hash of its concept ids, not its position: the batching depends on the
   WHOLE corpus (the source-document grouping), so if a concept was added or
   removed between the interrupted run and the restart, "batch 900" is a
   DIFFERENT set of concepts, and skipping it would drop a batch nobody ever
   asked about. Every done batch carries its own key, and a batch is skipped
   only when the REBUILT batch hashes to the same key — the affected batches
   are asked again, the rest are not.
2. **The cursor certifies WRITTEN batches, not ANSWERED ones.** This is the
   load-bearing correction of the review round (see *What the review round
   changed* below): the links used to be written ONCE, at the end of the
   pass, so a cursor that certified "the assistant answered this batch" would
   have lost EVERY skipped batch's links on a resume — the resume would have
   been a silent link-loss machine. The write therefore moved INSIDE the
   batch loop (the reduce is per-source, so a per-batch reduce yields
   exactly the plan the global reduce yielded), and the cursor advances only
   after a batch's own links are on disk. A batch whose write failed is not
   certified either — it is asked again, and the write dedupes what landed.
3. **The cursor shape is `{ through, batches }`.** `through` is the
   contiguous prefix of done batches (the pool dispatches in order, so the
   completed set is a prefix plus a narrow in-flight window) and it is
   DERIVED from the recorded batches, never trusted from the store;
   `batches` holds every done batch as `[index, key]`. The cursor rides
   inside the run state, so every progress write carries it — and the read
   path strips it, because the poll endpoint does not need it and it grows
   with the run.
4. **A FAILED batch is not "done".** It is retried on the restart — its
   concepts carry no links, so skipping it forever would be the opposite of
   the issue's intent.
5. **The resume.** A run left `running` by a process that died carries its
   cursor; so does a run that ended in an ERROR (the exception is the
   commonest interruption, and discarding its cursor re-burns every call the
   operator already paid for). The next start RESUMES it (same `started_at`,
   the cursor kept, the done batches not asked again). A run that reached a
   terminal state starts fresh, and a cursor in the OLD shape is ignored
   rather than half-trusted.
6. **The tally.** `failures` is renamed `batches_failed` (it counts BATCHES,
   and `applyLinkPlan` has a different `failed` for write failures), and
   `concepts_unlinked` counts the concepts in the failed batches. Both ride
   the job record, the progress payload, the completion audit row and the
   import path's own progress record.
7. **The completion audit row** (`repo.topic_links.complete`) is NEW: the
   existing `repo.topic_links.start` row is written before the run does any
   work, so it cannot carry the outcome. The row is written by the SERVICE
   (the run outlives the request), so the controller now passes the actor's
   name and IP with it. It carries the dry-run marker too — a dry run must
   not leave a false "completed" record in the governance trail.

## What the review round changed

The first implementation was wrong in ways that no unit test could see, and
the `/security-review` + `/code-review` rounds found them — two rounds, nine
findings, each traced against the code and each fixed here:

- **The done-prefix was skipped BY POSITION.** The first draft verified the
  content address of the narrow in-flight window only, and trusted the
  contiguous prefix by index. The batching depends on the whole corpus, so a
  corpus that moved under the run made the rebuilt prefix a DIFFERENT set of
  batches — and the run would have reported a clean success while dropping
  those concepts' links. The cursor now carries a content address for every
  done batch, and the affected ones are asked again.
- **The cursor certified ANSWERED batches.** The write happened once, at the
  end of the pass, so every skipped batch's links were still unwritten when
  the run died — and the resume skipped exactly those batches. The write
  moved inside the batch loop; the cursor now certifies batches whose links
  are ON DISK.
- **A DRY RUN certified batches it never wrote** — and the next REAL run
  resumed from that cursor, skipping them. A dry run certifies nothing now,
  and a dry run is never resumed.
- **The per-batch reduce was NOT the global reduce.** The catalogue's handles
  could be named as a proposal's SOURCE, so one concept could be proposed
  from SEVERAL batches: the per-source fan-out cap stopped being enforced
  (10 links where the cap says 6), and two lanes wrote the same concept (a
  read-modify-write race that loses a link). The source is now resolved
  against the batch's OWN documents — which is what the prompt already says
  ("from MUST be a D handle") — so one concept, one writer, and the cap
  holds.
- **A live run could be resumed into a second writer.** The in-process guard
  is a process-local Set; with more than one replica, a second process read
  the document's 'running' status, judged the run dead, and resumed it. The
  run now leaves a **lease** on the repository — refreshed while it lives,
  cleared when it ends — and a fresh lease held by ANOTHER instance means the
  run is alive and the start is refused. A lease held by THIS instance is
  VOID: the container runs one okf-server process, so it was taken by a
  process that is gone (the container restarted) and the run it left behind
  is resumable at once.
- **A vanished concept counted as written.** `patchConceptFields` answers
  null when the document is gone; the write treats that as a failure now, so
  the batch is not certified.
- **The cursor was published.** It grows with the run and it certifies what
  is on disk — it stays inside the server now (the poll, the start response
  and the repository document's response all strip it).
- Smaller ones: the in-flight claim is taken before the first await (two
  starts that land together no longer both pass the guard), the unlinked
  tally names the concepts whose links did NOT land, the "Resumed" note
  reports the batches the run INHERITED (not the live counter), and the
  batches the corpus moved out from under are reported instead of dropped.

Every one of them is the same shape of defect: a resume that reports success
while dropping links. The live proof is the `smoke-1-8g-p-resume.js`
harness, which kills the service mid-pass and asserts the resumed run
re-asks only what is missing.

### The SECOND review round — the lease as a protocol

The first round made the lease a liveness signal. The second round
(`/security-review` + `/code-review` again, on the whole diff) read it as
what it had become — a **protocol between two writers** — and found five
places where the protocol was not honoured:

- **The lease had no owner.** The first draft cleared the lease
  unconditionally, so a pass that finished (or woke up after a stall) erased
  the lease of the pass that had taken over from it — and the protection was
  gone. The lease now has three writes and three ownership rules: **TAKE**
  (free, ours, or stale), **REFRESH** (ours only — and a refresh that finds
  a foreign lease means the lease was taken over, so the pass is FENCED
  instead of writing over the new holder's run), **RELEASE** (ours only).
- **The state was published BEFORE the lease was taken.** The state says
  'running'; a second instance that read it in the window between the two
  writes found a running run with no lease beside it, judged it dead, and
  started a SECOND pass over the same corpus. The lease is taken first now.
- **A dry run published state.** The preview overwrote the interrupted REAL
  run's state — cursor included — so the next real run found a finished run,
  started fresh, and re-asked every batch the operator had already paid for.
  A dry run now publishes nothing and takes no lease.
- **The READ path could not see another instance's run.** The poll reads the
  repository document, which does not carry the lease, and the in-process
  flag cannot see another replica — so a LIVE run was reported as
  interrupted, and the operator was told to start a run that was already
  running. The read path now consults the lease from the store.
- **The IMPORT path ran the pass with NO guard at all.** The import runs the
  pass too, and it ran it with no in-process slot, no lease and no audit
  row — so an editor start could run a second pass over the same concepts
  while the import's pass was writing them, and (the write being per batch)
  the two passes could lose each other's links. The mechanism added to
  prevent a second writer did not cover the path that runs the pass in
  production. The import now calls the GUARDED pass.

Two more defects surfaced in the same round, both visible only in the
counters: a proposal whose SOURCE did not resolve was counted as `proposed`
before the reduce dropped it (the counter drifted from what the model
actually proposed), and the completion audit row did not carry the failure —
a run that died left a row reading like a clean success.

### What the LIVE proof caught that the unit suite could not

The harness is the only thing that can kill the service mid-pass, and it
caught three defects that no mock would have:

- **The heartbeat query was not valid AQL.** `UPDATE doc SET …` is not
  accepted there; the live log answered "syntax error, unexpected
  identifier" on every heartbeat write. The query uses `WITH`, like the run
  state's own.
- **Stripping the cursor from the repository response also hid it from the
  RESUME.** The controller reads the repository through `getById`, which
  projects the document — so the service was handed a document whose cursor
  had already been stripped, and every start began fresh. The service now
  reads the run state it owns FROM THE STORE (a bound-parameter projection)
  instead of from the projected document it is given.
- **The run-state READ called `.all()` on the PROMISE.** `db.query()` is
  async — it resolves to a cursor — so `db.query(...).all()` is a TypeError
  at runtime ("db.query(...).all is not a function"), and the start answered
  500 instead of 202. The unit suite could not see it: every query mock in
  the file returned the cursor SYNCHRONOUSLY, and a synchronous cursor cannot
  tell `db.query(...).all()` from `(await db.query(...)).all()`. The mocks now
  return the driver's real shape (async), so the file's own suite fails on
  that mistake — the same live-500 shape the okf-server suite already
  documents for `concept-meta-service` (2026-09-12).

The SECOND round's live proof (the lease harness) caught a fourth one, and
the sharpest of the four — the unit suite could not have seen it, because no
mock parses AQL:

- **The lease's staleness test used a date function the database does not
  have.** `DATE_PARSE()` does not exist in ArangoDB 3.12.4 — the live log
  answered "usage of unknown function 'DATE_PARSE()'", so every start that
  reached the lease threw and the editor answered **500** (the lease harness's
  first half passed — a foreign lease is refused BEFORE the lease is taken —
  and the second half, which reaches it, failed with a 500). The statement
  now uses `DATE_TIMESTAMP()`, the function the repository's own settle lease
  uses (`lifecycle-service`); `DATE_TIMESTAMP` on an unreadable timestamp
  answers `null`, which is the same "unreadable = stale" rule the first
  draft meant. The lesson is recorded in the service's own comment: a date
  function must not be introduced on the assumption that a newer database
  has it.

## Known limits (stated, not hidden)

- **The lease's freshness is measured against the local clock.** A replica
  whose clock runs slow would make its own live lease look stale, and the
  start would resume a run that is still going. The compose and Swarm
  deployments share one host's clock; Kubernetes nodes are NTP-synced.
- **A lease with no holder is refused.** Only this build writes leases, and
  it always names the holder; a holder-less lease can only come from a
  corrupted document, and an unidentified live holder is treated as foreign
  (the two mistakes are not symmetric: a refusal costs one lease window, a
  mistaken resume costs a second pass over the same concepts). A lease whose
  TIMESTAMP cannot be read is the other way round: it cannot be shown to be
  fresh, and the statement treats it as stale — the same rule the
  `DATE_TIMESTAMP(...) == null` disjunct expresses.
- **The cursor's premise is "those links are still on disk".** A re-import
  REBUILDS the concepts from the source documents (the author's links are
  resolved into the concept on the way in), so the authored links are gone
  while a stored cursor still certifies them. The sequence needs an
  INTERRUPTED pass, a re-import and a new start; the panel shows the skipped
  count, and the start after the resumed run (a finished run is never
  resumed) writes the links. There is no simple fix: the batch key cannot
  include the links, because the pass's own writes change them.

### The simplify pass — what was cleaned up, and what was left alone

The standing workflow's simplify pass (four review agents over the whole
branch diff — reuse, simplification, efficiency, altitude) read the branch
for quality, not for bugs. Two findings were cheap and worth taking; the
rest are deliberate, and saying so is the point.

- **The poll fetched the whole run state to read the lease.** The editor
  polls every 3 s for the whole pass, and the cursor it never uses grows to
  ~20 KB over a long pass — so the poll transferred and parsed it ~1,000-
  2,500 times over a pass. The poll now asks the store for the lease alone;
  the start path keeps the full read, because it genuinely needs the cursor.
- **A FINISHED run left its cursor in the repository document for good.** A
  terminal run is never resumed, so the cursor was dead weight that every
  read of that document carried. It is cleared on the terminal state; a run
  that FAILED keeps its cursor, because that one IS resumed.

Both are RED-verified against the pre-cleanup service (the two new tests
fail there; the rest of the file stays green).

And the findings that were left alone, with the reason:

- **The cursor lives in the repository document.** Its own collection would
  keep the document small and make the progress writes O(1) instead of
  O(N) — but it is a new collection, a new read path and a migration, far
  outside this wave. The cursor is ~20 KB on a 1,002-batch pass and every
  write of it is throttled to one per 2 s: the cost is bounded, and visible.
- **`advanceCursor` rebuilds the whole done-list per batch.** O(N log N) per
  batch, ~2 M allocations over a 1,002-batch pass — seconds spread over one
  to three hours. Not worth the churn.
- **The per-batch write reads each concept three times.** The reads are
  pre-existing; what the diff changed is that the write now happens PER
  BATCH — which is what lets the cursor certify a batch whose links are ON
  DISK. Writing once at the end would put the certification back on sand.
- **The import's pass never resumes.** The import is the path that runs in
  production, so an interrupted import re-asks every batch. It cannot
  simply be given the editor's cursor: the import REBUILDS the corpus from
  the source documents, so "those links are still on disk" — the premise
  the cursor certifies — does not hold after a re-import (see the known
  limits above). Answering that wrong would skip batches whose links were
  just wiped.

### The cleanup round — the shared primitives, and the numbers that lied

The simplify pass ran again over the finished branch (reuse, altitude and
simplification agents over the whole diff). The reuse and altitude angles
found real copies of mechanisms the repo already owns, and three numbers
that did not say what their names claimed. What was taken:

- **The in-process slot is the repo's `AsyncJobGate` now.** This file's own
  `Set` was a fresh copy of the check-then-set reservation the gate module's
  header names — and the gate re-checks SYNCHRONOUSLY after the caller's
  awaited pre-checks, which is exactly what a second start must not slip
  through. The gate owns the map AND the reservation.
- **The 409 refusal is built in ONE place.** It was pasted at five sites, and
  one of them drifting turns a "run already executing" refusal into a 500.
- **The reduce stage reuses the one index builder.** The "already linked"
  authority existed in two copies; if the target-id extraction is corrected
  in one, the reduce stage and the index stage disagree about what counts as
  already-linked, and the idempotency guarantee silently weakens.
- **The WRITE hook states `certified`.** The cursor's contract — certify only
  the batches whose links are ON DISK — was INFERRED by the caller from a
  failure count, on an optional field the writer never set. The writer is the
  party that knows which concepts landed; it now says so.
- **`batches_asked` is derived.** It counted the SKIPPED batches too, so it
  reported the whole corpus as "asked" and a resumed pass was
  indistinguishable from a full one. It now reads
  `batches_total - batches_skipped` — the batches this attempt actually
  paid for.
- **The two lease knobs cannot express an incoherent state.** The freshness
  window must outlive the renewal interval, or the lease expires BETWEEN two
  refreshes and the cross-process protection silently becomes a no-op, with
  no error anywhere. The window is floored at two beats, and an operator who
  asks for less is told which value is in force.
- **The import's completion row names the pass it belongs to.** The import
  runs no run state of its own, so its row carried `run_started_at: null` —
  a reader could not tell an import's row from a run's.

And the findings that were left alone, with the reason:

- **The three lease statements are not one shared helper.** They are the same
  conditional-write idiom with three DIFFERENT ownership predicates (the
  settle lease's timestamp, the conversion's started-at, the topic-link
  heartbeat), in three domains. The risk the review named — the date-function
  vocabulary decided in three files — is what the live catch of 2026-11-29
  was, and it is now pinned by a test in this branch.
- **The query mock is not the shared Arango mock.** The shared one is a
  generic default for suites that do not route; this file's helper is a
  router over an INJECTED handler (the lease writes need a row, the run
  state needs the projected document). Both produce the driver's real shape
  — a promise that resolves to a cursor — which is the contract the live
  catch of 2026-11-28 was about.
- **The two entry points keep their own guarded-pass shapes.** The editor's
  path must decide "resume or refuse" BEFORE the lease is taken (the resume
  decision reads the previous run's cursor); the import's takes the lease up
  front. The cursor and the run state are the editor's by contract — see the
  known limits above for why the import cannot carry them. The parts that
  must not drift — the slot, the lease statements, the refusal — are now in
  one place each.
- **The run state keeps the repository document as its home.** Its own
  collection would keep the projection generic and stop the repository
  service from knowing two field names of another service — but it is a new
  collection, a new read path and a migration, far outside this wave.
- **The lease holder stays the hostname.** A deployment-owned instance id
  would make "ours" survive a reschedule, but the id it names is
  per-DEPLOYMENT: a second replica would then treat the first replica's live
  lease as void and take it over. That trades a delay of at most one lease
  window after a recreate for a two-writer hazard in a multi-replica
  deployment. The per-process hostname is the safe side of that trade.

### The simplification round — one shape per contract

The third review angle (simplification) read the same diff and found the
same class of thing the other two had found: a contract written more than
once. What was taken:

- **The three lease writes share one helper.** Each of them re-typed the
  async-cursor shape — `db.query()` resolves to a cursor, and `.all()` must
  be called on the AWAITED one. That is the exact footgun the file's own
  comment names (the live 500 of 2026-11-28), and it was written three
  times. One helper owns it now.
- **`certified` has ONE meaning.** The write hook states it ("every concept
  of this batch landed"), and a hook that does not say so certifies nothing:
  the cursor's contract is fail-closed, because a batch wrongly certified is
  a batch the resume skips and whose links are then never written. The
  previous fallback (`undefined` meaning "no failure") gave the same field
  name a second, opposite meaning.
- **The done batches are ONE structure.** The set of completed indices and
  the map of content keys carried the same fact and were updated in
  lockstep; the map's keys ARE the done set, so one structure now owns it.
- **The reduce's counters have one shape.** The per-batch reduce and the
  pass's accumulator were two literals of the same eight keys, and the merge
  loop sums the ACCUMULATOR's keys — so a counter added to one and not the
  other was silently dropped from the summary. One factory now builds both.
- **The progress payload is emitted by one closure.** The skip branch and
  the batch's own completion emitted the same nine fields, and a field added
  to one of them would be missing from the other.
- **The write hook derives its failure count from its failure list.** Two
  representations of one set, incremented in lockstep: a divergence would
  mark a batch certified while also counting its concepts unlinked.
- **The "too few subjects" answer carries the same fields as the finished
  pass.** The two shapes had drifted: one answered `undefined` where the
  other answered `0`, so a consumer reading `result.self_loops` got a
  different answer depending on which path produced the result.

And the findings that were left alone, with the reason:

- **The refresh and the release stay two statements.** They differ only in
  the payload, and merging them would bind a null into a value-shaped
  parameter — leaning on ArangoDB's `keepNull` default for the release to
  remove the attribute. The explicit "clear the lease" statement is clearer
  than a parameter that means "or null".
- **The two entry points keep their own guarded-pass shapes** (see the
  cleanup round above): the editor decides "resume or refuse" BEFORE the
  lease is taken, the import takes it up front, and a shared primitive would
  have to take the decision point as a parameter — which moves the risk
  rather than removing it. What the two share (the slot, the lease
  statements, the refusal) is in one place each.
- **The batch hash is still computed twice on a resume.** Two SHA-1s per
  batch against a pass that spends one to three hours in the assistant —
  milliseconds for a signature change that ripples through an exported
  contract and its tests.
- **The two new harnesses now share ONE harness**
  (`scripts/okf-testing-lab/lib/harness.js`). The ROPC enable/revert dance
  is a SECURITY-RELEVANT sequence — the realm's password grant is switched
  on for one token and switched off again immediately after — and a copy
  that forgets the revert leaves the realm open (the repo already carries a
  one-shot verifier for exactly that gap,
  `scripts/okf-testing-lab/ropc-verify-revert.js`). The dance lives in one
  place now; each script keeps its own constants and its harness-specific
  helpers (the lease planting, the container kill). Both proofs were re-run
  on the local build after the extraction.
- **`progressState` stays.** No caller passes it, so the spreads are no-ops
  — but it predates this wave, and it is the pass's option surface.

## The visible delta

The Validate panel's completion line was one sentence — "Added 42 link(s)
across 30 page(s)." — and it said that whether or not batches had been
skipped. It now carries the tally: "**3 batch(es) failed — 24 concept(s)
carry no link from this run.**" A resumed run says it resumed and shows the
counter continuing from the interrupted run's position, and a pass whose
corpus moved under it says how many batches were asked again.

## Verification

- okf-server: the topic-link suite 90/90, the full suite 2682/2682 green
  with coverage ABOVE origin/main on all four metrics
  (88.95 / 76.30 / 89.97 / 90.40 against 88.66 / 76 / 89.68 / 90.14) — and
  above the wave's own first commit on all four (88.85 / 76.20 / 89.85 /
  90.32, measured on the same tree with the same command).
- The cleanup round's new tests are RED-verified against the pre-cleanup
  service: the honest `batches_asked`, the lease window's floor and the
  import's row identity all fail there, and the rest of the file stays
  green.
- frontend: the Validate panel suite, the locale-consistency contract and
  the OKF-surface i18n contract all green; the full suite 4690/4690 with
  coverage equal to origin/main on all four metrics
  (89.88 / 78.01 / 70.33 / 90.19).
- The three new i18n keys in all 14 locales.
- ESLint and Prettier clean on every changed file; `npm audit` unchanged
  (the wave adds no dependency).
- The live proof (`smoke-1-8g-p-resume.js`, 2026-11-28 and again on
  2026-11-29 after the second round, GREEN both times): the pass armed
  (202), reached 2 batches, the service was KILLED, the read path reported
  the dead run as failed, the next start RESUMED it (202, `resumed: true`,
  the ORIGINAL start time), the resumed pass finished (19/19) with
  `batches_skipped: 2` — the two batches done before the kill were not asked
  again — and the completion audit row carried the tally
  (`batches_skipped: 2`, `dry_run: false`).
- The LEASE, live (`smoke-1-8g-p-lease.js`, 2026-11-29, GREEN): a lease
  held by ANOTHER instance refuses the start (409 `RUN_IN_FLIGHT`), and a
  lease held by THIS instance is void — the start is ACCEPTED (202). The
  first run of this harness FAILED (the second half, 500) and caught the
  `DATE_PARSE` defect above; the second run is green.
- The write path, live (`smoke-1-8g-p.js` against a disposable clone whose
  links were cleared so the pass met an EMPTY graph, 2026-11-28 and again on
  2026-11-29, GREEN both times): `written=81 of proposed=188` — the
  per-batch write landed its links ✓ — the editor projection rose from 0 to
  81 edges over 46 pages, the links are born in `frontmatter.links[]`, the
  second pass wrote no duplicate edge (the idempotency check), and the job
  record and the completion audit row agreed on the tally and on the written
  count.
- **After the review rounds**, the wave was rebuilt on the local build and
  BOTH live proofs were re-run against it (2026-11-29, GREEN — twice: once
  after the cleanup round, once after the simplification round, the FINAL
  build): the LEASE (`smoke-1-8g-p-lease.js`) — a lease held by another
  instance refused the start (409 `RUN_IN_FLIGHT`, the refusal the one
  construction site builds), a lease held by this instance was void (202);
  and the RESUME (`smoke-1-8g-p-resume.js`) — the pass armed, the service was
  KILLED mid-pass (3 batches done), the read path reported the dead run as
  failed, the next start RESUMED it (the ORIGINAL start time), the 3 batches
  done before the kill were not asked again (`batches_skipped: 3`), the
  counter continued 3 → 18 of 18, and the completion row carried the tally
  (`batches_skipped=3`, `dry_run=false`).
