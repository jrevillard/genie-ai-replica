# Coordination board retention (#2723)

**Read when**: about to prune, archive or edit notes on the orchestration
coordination board (#1216), or changing what the merge gates read from it.

The board is the append-only, cross-home record of dispatch claims, wave
notes, merge-GO grants/revokes and waivers. It is shared by every
orchestrator home on this machine, so a retention scheme is a cross-home
convention: it is written down here BEFORE anyone prunes. The claim and
merge-GO record formats that the issue-orchestrator skill defines
(`reference/claim-protocol.md`) are owned there; this file owns only what
may leave the board. Condition 1 is the one place that names the archivable
markers, including the ones the protocol file does not define
(`merge-go`, `merged`, `merge-execution`, `wave-note`, ...).

## The rule (decided 2026-12-16, option C of #2723)

One invariant: a note is **archivable** (copied verbatim to the archive
target, then deleted from the board) only when ALL of these hold:

1. It is a **merge-go-family marker** (`merge-go`, `merge-go-grant`,
   `merge-go-head-advance`, `merge-go-amendment`, `merged`,
   `merge-execution`) or a **wave-note / dispatch-wave** marker. Anything
   else, including an unknown marker, is kept.
2. It is **older than 30 days** (by `created_at`).
3. **Every** MR and issue it names is resolved: MR `merged` or `closed`,
   issue `closed` — read live, never cached.
4. Nothing can still resolve it **by id**:
   - it is not the newest merge-go marker of any MR it names, newest by
     note id OR by `created_at` (the two orders disagree on 3 MRs today:
     697, 948, 1213, so the check keeps both);
   - no other board note cites it (`supersedes=` / `winner=` / `note <id>`);
   - no orchestrator state file references its id. Scan `~/.claude/state/`
     for the id as a TEXT match, EXCLUDING the board snapshot caches
     `~/.claude/state/board-2723/` (a cache carries every note's own
     `"id": <id>`, which is not a reference). The text match is the primary
     rule because it catches every shape: a JSON value under ANY key name
     (`go_note`, `board_note`, `go`, `waiver_note`, `decision_note`, a
     future one) and prose in state `.md` files. A hit is a reference to
     verify by eye, not a verdict. Today, for the record: 18
     `landings[].go_note` in `genie-ai-orchestration.json` and
     `board_note` in `triage/<date>/go-<MR>.json`;
   - it is not inside the gate's page, the newest 100 notes by note id
     (order by id, not `created_at`; the page precedes the system-note
     filter, see below).

State is part of the audit trail: a note a state record points at stays.

The archive runs in batches of at most 50 notes per pass, after a dry run
that only lists and counts the candidates. The board is shared and live:
each note is re-checked against the conditions above and deleted in the same
pass, never a batch verified once and deleted later. Group the live reads
within a pass: resolve each distinct MR/issue once (never cached ACROSS
passes), and build the citation and state-reference sets from one board
snapshot, re-reading only the notes newer than that snapshot before each
delete.

## Additional never-touch (beyond the invariant)

- `dispatch-claim` / `dispatch-retract` / `dispatch-correction` /
  `dispatch-resume` / `reap-intent` markers. Claims resolve by lowest
  unretracted id (the protocol's rule), and a retract names its claim by
  uuid: removing either half of the pair re-opens a settled claim.
- `merge-go-revoke` and any note carrying a `supersedes=` field.
- Operator notes: rulings, decisions, waivers, freezes, anything authored by
  the operator rather than a machine marker.

## The archive target

Issue **#2806** (`Coordination board archive (do not reopen)`), created
closed on purpose; its description carries the sink contract. What the rule
adds to it: restoring a marker means copying its note back to #1216, and the
restored note gets a NEW id, so references held by id (board citations,
state `go_note`/`board_note`) must be updated by hand. The restore posts a
board note carrying the old-id → new-id mapping.

## Why these bounds

Measured 2026-12-16 (989 notes, board born 2026-11-05, 41 days old, ~18
notes/day over the last 30 days, ~940 of them one author's machine markers):

- Under the strict rule as written, **10 notes** qualify today. The scheme
  bounds the future, it does not shrink the board now. The 90-day variant
  archives nothing.
- A looser 30-day rule yielded 397 candidates of which many were
  per-MR dispatch tables, triage plans or waivers: readable decisions, not
  markers. They stay.

## The gates' read path (verified)

- `gate_go.py` reads **one page** of the board,
  `notes?sort=desc&order_by=created_at&per_page=100`, and looks for
  `merge-go-revoke` markers and for notes naming its MR/issue with an id
  above its anchor. The anchor is a fixed literal id
  (`4412242398`), not the note id of the current dispatch: for a dispatch
  posted after that literal, the gate is over-inclusive (it also flags
  notes older than the dispatch), never under-inclusive.
- The API pages in **descending note id** while the gate filters by
  `created_at`: ids and dates disagree in 104 places on the legacy region.
  Measured 2026-12-16: no note younger than the window's oldest entry was
  hidden by that inversion, but it is a property nobody checks.
- The page spans ~5 days at today's traffic, so the 30-day retention keeps
  six times the machine window out of reach.
- **The bound**: the single-page window is sound only while fewer than 100
  notes arrive between a dispatch and its merge check. Traffic growth eats
  that margin silently. Pagination in the gate is tracked separately
  (#2807, filed from #2723).

## The write side (context, not this rule)

Most of the volume is merge-go re-postings (398 MRs, 275 grant markers).
Trimming what gets posted is the cheapest long-term fix, but it changes the
GO protocol and is deliberately out of scope here.
