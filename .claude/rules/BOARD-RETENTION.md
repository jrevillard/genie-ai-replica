# Coordination board retention (#2723)

**Read when**: about to prune, archive or edit notes on the orchestration
coordination board (#1216), or changing what the merge gates read from it.

The board is the append-only, cross-home record of dispatch claims, wave
notes, merge-GO grants/revokes and waivers. It is shared by every
orchestrator home on this machine, so a retention scheme is a cross-home
convention: it is written down here BEFORE anyone prunes.

## The rule (decided 2026-12-16, option C of #2723)

A board note may be **archived** (copied verbatim to the archive target,
then deleted from the board) only when ALL of these hold:

1. It is a **merge-go-family marker** (`merge-go`, `merge-go-grant`,
   `merge-go-head-advance`, `merge-go-amendment`, `merged`,
   `merge-execution`) or a **wave-note / dispatch-wave** marker.
2. It is **older than 30 days** (by `created_at`).
3. **Every** MR and issue it names is resolved at archive time: MR
   `merged` or `closed`, issue `closed` — read live, never cached.
4. It is **not the newest merge-go marker** of any MR it names. Newest =
   highest note id (the claim protocol's "highest comment id wins"); a note
   that is newest by *either* id or `created_at` is kept. The two orders
   disagree on 3 MRs today (697, 948, 1213), so the check keeps both.
5. It is **not referenced** by any `supersedes=` / `winner=` / `note <id>`
   citation in any other note on the board (scan the whole board).
6. It is **not inside the newest 100 non-system notes** (the gates' read
   window, see below).

The archive runs in batches of at most 50 notes per pass, each batch
verified against the rule before deletion, and the procedure starts with a
dry run that only lists and counts the candidates.

## Never touched (any age)

- `dispatch-claim` / `dispatch-retract` / `dispatch-correction` /
  `dispatch-resume` / `reap-intent` markers: claims resolve by **lowest
  unretracted comment id**, and a retract names its claim by uuid. Removing
  either half of the pair re-opens a settled claim.
- `merge-go-revoke` and any note carrying a `supersedes=` field.
- The **newest** merge-go marker of each MR (the grant of record).
- Any marker naming an **open** MR or an **open** issue.
- Operator notes: rulings, decisions, waivers, freezes, anything authored by
  the operator rather than a machine marker.

## The archive target

Issue **#2806** (`Coordination board archive (do not reopen)`): created
closed on purpose, holds archived markers VERBATIM (original id, author,
timestamp, full body), one note per archived marker. Never edited, never
deleted. No machine reads it. Restoring a marker = copy its note back to
#1216 unchanged.

## Why these bounds

Measured on 2026-12-16 (989 notes, board born 2026-11-05, ~18 notes/day
over the last 30 days, ~940 of them one author's machine markers):

- Under the strict rule as written, **10 notes** qualify today. The scheme
  bounds the future, it does not shrink the board now. The 90-day variant
  archives nothing (the board is 41 days old).
- A looser 30-day rule yielded 397 candidates of which many were
  per-MR dispatch tables, triage plans or waivers: readable decisions, not
  markers. They stay.

## The gates' read path (verified)

- `gate_go.py` reads **one page** of the board,
  `notes?sort=desc&order_by=created_at&per_page=100`, and looks for
  `merge-go-revoke` markers and for notes naming its MR/issue that are
  newer than its dispatch anchor.
- The API pages in **descending note id** while the gate filters by
  `created_at`: on the legacy region ids and dates disagree in 104 places,
  so the window is the newest 100 *by id*, not by date. Measured 2026-12-16:
  no note younger than the window's oldest entry was hidden by that
  inversion, but it is a property nobody checks.
- At 2026-12-16 traffic those 100 non-system notes span ~5 days, so the
  30-day retention keeps six times the machine window out of reach.
- **The bound**: the single-page window is sound only while fewer than 100
  notes arrive between a dispatch and its merge check. Traffic growth eats
  that margin silently. Pagination in the gate is tracked separately
  (filed from #2723).

## The write side (context, not this rule)

The board grows ~18 notes/day, mostly merge-go re-postings (398 MRs, 275
grant markers). Trimming what gets posted is the cheapest long-term fix,
but it changes the GO protocol (the issue-orchestrator skill's
`reference/claim-protocol.md`) and is deliberately out of scope here.
