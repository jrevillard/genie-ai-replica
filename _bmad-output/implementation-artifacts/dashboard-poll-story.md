# Story — #2193: the dashboard's list poll costs nothing when nothing changed

**Evidence (the issue, measured 2026-11-26):** "`StudioDashboard.vue:613`
polls `GET /okf/repos?lifecycle=all` every **5 s** (33 repos listed per
cycle). 304 responses still trigger list re-render work; the poll runs even
when the dashboard isn't visible (e.g. while the repo editor is open) and
interleaves into every trace."

## The gap

The dashboard polls the repository list so a card flips on its own when a
settle or a re-ingest lands. The poll paid the SAME price every five
seconds, whether or not anything had changed:

1. **The client never revalidated.** `repoOkfService.list()` sent no
   validator, so okf-server's explicit conditional GET (the one that
   actually answers 304 — express's own freshness check never fires in that
   service, measured 2026-11-26) could never fire. Every poll shipped the
   whole list.
2. **Every answer was committed.** `fetchRepos` upserted every repository
   and recomputed the lanes, so a quiet deployment still paid a full
   re-render every five seconds.
3. **The poll ran off-screen.** A hidden tab (the browser throttles the
   TIMER there, not the request it fires) and the editor open over the
   dashboard both paid the full price.

## What was delivered

- **The conditional read** — `repoOkfService.listConditional({ stage,
  validator })` sends `If-None-Match` and reads a 304 as an ANSWER (axios
  rejects anything outside 2xx by default, so `validateStatus` is explicit).
  The VALIDATOR is the server's own: the catalogue's VERSION — a hash over
  the WHOLE authorised set AND the per-repo concept counts the body
  carries — stamped as the response's ETag (the marker lands with #2200's
  wave, the pair this poll's contract completes; see that story's "The
  merge with #2193"). The same validator means the same catalogue, so the
  cards cannot have changed. The validator is WEAK (`W/"<marker>"`, RFC
  9110 §8.8.3.1) — it identifies the CATALOGUE, not one representation of
  it — and the server compares it with the RFC's WEAK comparison
  (§13.1.2), so a validator that arrives in the other strength still
  answers 304.
  The body unwrapping is ONE helper (`unwrapItems`) for both readers of
  the list — the first load and the poll.
- **The poll's own store path** — `fetchReposIfChanged` commits NOTHING on
  "not modified": no upsert, no lane recompute, no re-render. The
  ordinary `fetchRepos` is untouched — it is the FIRST load, and the load
  path must always have the body.
- **The dashboard's poll** — the interval is 20 s (not 5 s); no request
  while the tab is hidden; no request while the editor (the Testing Lab) is
  open over it; and the poll runs at once when the tab comes back, so
  nothing waits out the interval.

## The validator's owner

The validator lives in the STORE MODULE, not in the state: a persisted
validator would outlive the page, and a stale validator against an empty
store would answer 304 to a dashboard that has nothing to show. It is sent
only when the store already HAS the list — a 304 carries no body.

## The boundary with the "no clever gates" directive

David's 2026-09-08 directive ("no clever gates" — every frozen-card
complaint traced to gate starvation) is about gates keyed on the STALE
store objects. Nothing here is that: the poll still runs on every tick,
unconditionally, on a visible dashboard. The two states it skips are the
two where the answer cannot be SEEN (a hidden tab, an editor over it) —
and the freshness gate is gone entirely: the poll revalidates instead of
gating on what it already knows.

## The ship checklist

- [x] The conditional read sends the validator and reads a 304 as an
      answer (service test).
- [x] The catalogue's version: the same validator means "not modified" —
      and it covers the WHOLE catalogue (and its counts), not one page of
      it (service test; the marker itself is pinned in okf-server, and the
      pins are mutation-checked: 14 mutations, 14 killed).
- [x] A not-modified answer commits NOTHING (store test).
- [x] The validator is sent only when the store has the list (store test).
- [x] The interval is 20 s; no request while hidden; none while the editor
      is open; the poll resumes on visibility (dashboard test).
- [x] The existing poll pin (the editor suite) moved to the new contract.
- [x] Coverage at or above origin/main on all four metrics.
- [x] The live round: the local build carries the wave, and the poll's
      request carries a validator and answers 304.

**The live round, measured 2026-11-29.** The wave is deployed on the local
build — the store module AND its service file. (Deploying the store alone
left `repoOkfService.listConditional is not a function` throwing every
20 s; that was the first deploy's measurement, and it is what the service
file in the same deploy fixed.) The scripted proof sent
`If-None-Match: W/"e6b4-1gj0EZLGb2FdmKRT+W1iXvGgwi0"` and the server
answered **304** — a header round-trip, NO body. The browser proof
(`tests/e2e/okf/__smoke2193.spec.js`) watched the running dashboard do
the same: the poll's request carries the validator, and the answer is a
304 with no body to re-render.
