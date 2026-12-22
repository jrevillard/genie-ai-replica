# Issue Status — Agent Instructions

**The state of a work item is its NATIVE STATUS** (GitLab's work-item status
field), not a label. The `status::*` labels are the LEGACY carrier and are
being retired — see *The retirement* below.

**One status per work item at a time** — the issue comments carry the
reasoning, the status carries the state. This is the whole team's convention
(the team's board); every agent follows it.

## The native status lifecycle

The `GENIE` lifecycle (attached to the **Issue** and **Task** types) defines
these statuses. Their **category** is what makes them safe: `done` and
`canceled` CLOSE a work item; `triage`, `to_do` and `in_progress` leave it
open. **Assigning a non-closing status to a CLOSED issue REOPENS it** — the
status and the open/closed state are one thing, never two.

| Status | Category | Meaning |
|---|---|---|
| `Backlog` | triage | Filed, triaged, not scheduled. Workers set it ONCE, at creation of an extracted-finding issue — after that, never touched by workers again. |
| `Ready for dev` | to_do | Triaged, validated, dispatchable. The queue the orchestrator picks from when a seat frees. |
| `Awaiting operator` | to_do | A question blocking the worker's ACTIVE work right now — needs an operator decision. Never used for filed findings. While parked, the seat is freed (work preserved, resumable). |
| `Deferred` | to_do | Won't do now. |
| `Optional` | to_do | Nice-to-have. |
| `In progress` | in_progress | A worker owns it (dispatched, working). Set at dispatch. |
| `In review` | in_progress | Every automated gate is green (CI success on the MR head, MR mergeable, body has `Closes #iid`, branch rebased) and the only remaining action is the human's: review + merge decision. Set at sweep time, **never before the gates pass** — a status that says "your turn" too early trains the human to ignore it. |
| `Done` | done | The merge landed and actually closed the issue (`Closes #iid` in the MR body → auto-close on merge). Verified by the chain check: issue closed + status `Done`. |
| `Won't do` | canceled | Rejected with a written reason, or an administrative close. |
| `Duplicate` | canceled | Closed as a duplicate of another issue — the ticket was redundant, the work was never done. |

**`Won't do` and `Duplicate` are both `canceled`**: they close the work item,
they are not "in progress in disguise".

## How to READ and WRITE the status

**Read** — GraphQL. The REST API **cannot filter by status**: `GET
/issues?status=X` and `GET /issues?labels=…&status=…` both return HTTP 200 and
**silently ignore** the `status` parameter (a 400 would at least be loud — a
200 that filters by nothing is a wrong list with no error anywhere), and
`PUT /issues/:iid` rejects a `status` parameter outright.

```graphql
query($p: ID!, $cursor: String) {
  project(fullPath: $p) {
    workItems(first: 100, after: $cursor, types: [ISSUE, TASK]) {
      pageInfo { endCursor hasNextPage }
      nodes { id iid state workItemType { name }
              widgets { ... on WorkItemWidgetStatus { status { id name category } }
                        ... on WorkItemWidgetLabels { labels { nodes { title } } } } } } } }
```

Three things the query must carry, because a copy that omits them fails
quietly:

- **`id`** — the work item's GLOBAL id (`gid://gitlab/WorkItem/<id>`). The
  mutation takes this id, **not the iid**: sending the iid answers "the
  resource that you are attempting to access does not exist".
- **`$cursor` + `pageInfo`** — the project holds 3,078 work items over ~31
  pages. Page until `hasNextPage` is false; a single page returns the newest
  100 and truncates the census that feeds the dispatch queue.
- **`types: [ISSUE, TASK]`** — the project carries seven work-item types
  (Issue, Task, Epic, Incident, Requirement, Test Case, Ticket). The census
  covers Issue + Task; a type you did not name enters the queue unannounced.

Filter with `issues(status: {name: "Ready for dev"})` (issues only) or
`workItems` (issues + tasks).

**Write** — GraphQL `workItemUpdate`:

```graphql
mutation($input: WorkItemUpdateInput!) {
  workItemUpdate(input: $input) {
    errors
    workItem { iid state widgets { ... on WorkItemWidgetStatus { status { name category } } } }
  }
}
```

```json
{"input": {"id": "gid://gitlab/WorkItem/<id>",
           "statusWidget": {"status": "gid://gitlab/WorkItems::Statuses::Custom::Status/<id>"}}}
```

The input carries ONE widget per concern: `statusWidget` moves the status, and
`labelsWidget` (`{"addLabelIds": [...], "removeLabelIds": [...]}`) edits the
LEGACY labels — the pair is what the retirement used to strip a label and set
the status in a single call. Setting the status alone is the normal case.

The payload's `errors` is a list of **strings** (`NON_NULL LIST of String`) —
`errors { code message }` is a schema error, not a selection.

**Read the payload back**: it returns the item's new `state` and status. Check
them — a status write that landed a non-closing status on a closed item
reopened it, and the payload says so.

## Who touches the status

- **Workers**: set `Backlog` ONCE at issue creation (extracted findings).
  After that, never touch the status — status changes are
  orchestrator/operator territory. A worker's only other status move is
  `Awaiting operator`, and only for a live blocker.
- **Orchestrator**: flips Backlog→In progress (dispatch), In progress→In
  review (sweep, gates green), In progress→Done (the merge's auto-close is
  completed by the status check), In progress→Awaiting operator reverts when a
  parking is stale.
- **Operator**: the human decisions — `Won't do`, scope changes, judgment
  closes, resolving parked issues.
- **Sweep**: `Duplicate` (a confirmed duplicate) and the mechanical closes
  (shipped-with-evidence) are sweep-executable after adversarial verification
  — carve-out defined in [TRIAGE-POLICY.md](TRIAGE-POLICY.md). `Duplicate` is
  the only status the sweep writes.

## Agent application rules

1. **One status per work item at a time.** The status field is SINGLE-VALUED:
   setting it replaces the previous one, atomically — there is no removal step
   and no "remove the old one" call to make, so a work item can never carry two
   statuses.
2. **Claiming**: a queued issue sits at `Ready for dev`; the moment work
   starts it flips to `In progress` — and only one issue at a time is
   in-progress per worker.
3. **Claim notes**: claim before starting (a short note on the issue naming
   the MR/branch and the approach) so the team sees what is in flight. The
   comment carries the reasoning; the status carries the state.
4. **Collision discipline**: before claiming, sweep the items at
   `In progress` (and the reviewer's authored issues). If the area is
   someone's active wave, hand back, withdraw the claim note, pick
   non-colliding work.
5. **Close-keyword discipline**: issues are closed by the merge —
   `Closes #iid` goes in the MR **description**, never in a commit message
   (GitLab folds commit-message keywords into the squash close list and
   bypasses body-based gates).
6. **No status on merge requests** — MR state is signaled by the draft flag +
   comments.
7. **Sweep → In review**: when an MR's gates are all green (CI success on
   head, mergeable, rebased, `Closes #iid` in the body), set the issue to
   `In review` and prepare the merge GO for the operator.

## The retirement of the `status::*` labels

The labels `status::backlog`, `status::ready-for-dev`, `status::in-progress`,
`status::review`, `status::done`, `status::awaiting-operator`,
`status::deferred`, `status::closed`, `status::wont-fix` and
`status::optional` were the carrier before the native status existed. They
were migrated to native statuses on 2026-12-22 and are being removed.

**The mapping that was applied** (label → status):

| Label | Status | Label | Status |
|---|---|---|---|
| `status::backlog` | `Backlog` | `status::done` | `Done` |
| `status::ready-for-dev` | `Ready for dev` | `status::closed` | `Won't do` |
| `status::in-progress` | `In progress` | `status::wont-fix` | `Won't do` |
| `status::review` | `In review` | `status::deferred` | `Deferred` |
| `status::awaiting-operator` | `Awaiting operator` | `status::optional` | `Optional` |

Two forks the label alone cannot resolve, and how they were settled:

- a CLOSED item that carried a stale non-closing label (287 of them: closed
  while still labelled `status::review` or `status::in-progress`) → `Done`.
  The work landed; the label was older than the outcome.
- a CLOSED item labelled `status::closed` / `status::wont-fix` → `Won't do`,
  unless the issue was closed AS A DUPLICATE (35 of them) → `Duplicate`.

**Until the retirement completes, both carriers exist and the native status
wins.** An agent that finds a `status::*` label on an item reads the NATIVE
status, not the label — the label may be stale, and on 310 of the 2,342
labelled items it was. The label is removed from an item by the migration,
never by hand.

**The one deliberate disagreement**: #3081 was filed with `status::done` but is
OPEN. Giving it `Done` would CLOSE it — a state change, not a label
migration — so it keeps `Ready for dev` and its label is left in place for the
operator to decide. Every other disagreement is on a CLOSED item, where the
native status is the record of the outcome.

Out-of-canon spellings — `status:done`, `status:new`, `status::ready-for-review`
and the bare `in-progress` — are NOT statuses of this GitLab project and are
deleted outright. (Scope that to the `status::` namespace on GitLab: the
SINGLE-colon spelling `status:done` is the **GitHub** carrier, and a GitHub
project has no native status to fall back on — stripping it there would leave
its issues with no state at all.)

**Coordination surfaces** (the board #1216, the work plan #1367) are NOT work
items: they are never closed, and a sweep skips them. They carry the
`Backlog` status — triage, open, and out of every dispatch queue — and no
agent writes a status to them (a `Done` status would close the board titled
"do not close").

Reference: the coordination board is #1216; the post-train work plan is
#1367. Triage policy — label axes, the backlog→ready-for-dev bridge, closing
rules and the sweep protocol: [TRIAGE-POLICY.md](TRIAGE-POLICY.md).
