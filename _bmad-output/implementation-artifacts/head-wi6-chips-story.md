# head-wi6-chips story — #2337 (WI-6): two-sided guard numbers on proposal chips

## The work

Every additions proposal chip carries `recovers: N` (victim positives re-won under
virtual application) and `silences: M` (rival positives suppressed), measured by
RE-SCORING (embed + cosine vs `ROUTE_FORBIDDEN_TAG_MAX`), never estimated. Triage
pinned: additions half ONLY (the removals half stays out of this dispatch);
`guardSuggestions` output extended; chips rendered in TestingLabDialog.vue.

## Design decisions

1. **`guardSuggestions` gains `opts.recoverQueries` + `opts.silenceQueries`** —
   both lists embed in ONE pass; each accepted tag gets
   `impacts[tag] = {recovers, silences}` counted at `knobs.ROUTE_FORBIDDEN_TAG_MAX`
   (the veto threshold, per-call — the same knob the veto sim uses). Back-compat:
   `accepted` stays an array of strings; `impacts` exists ONLY when a measurement
   list was provided. Absent list → that side reads 0 (nothing to recover/silence
   is a measurement). Present list with a FAILED embed → that side is OMITTED for
   every tag (a partial count understates danger — fail-closed, the honest gap;
   never a false 0).
2. **The veto-impact hard reject is UNTOUCHED** (`positiveQueries`). The 2026-10-09
   poisoning guard stays reject-shaped. The PAIR leg moves the rival's positives
   OUT of `positiveQueries` INTO `silenceQueries` — the #2303 "never forms a chip"
   contract becomes "forms a warn chip requiring confirm", which is this issue's
   explicit work item.
3. **The pair additions leg** stores `pair.impacts` (rival-authored → the
   fail-closed redaction strip list GROWS: `delete keep.impacts`).
4. **The self-side suggestions flow** passes `recoverQueries` = the failing
   (wrongly-claimed) queries — its chips show `recovers: N`; its `silences` is
   always 0 because any silencing proposal died at the veto. Both lists, honest
   numbers, the guard untouched.
5. **The Lab** renders the badge on BOTH chip surfaces
   (`batchAdvice.impacts` for self suggestions, `pair.impacts` for rival chips):
   `recovers N · silences M`; `silences > 0` → the chip flips to the `warning`
   variant and clicking opens a confirm dialog (the 1-8g-t delete-confirm idiom:
   Cancel / Apply anyway). `silences: 0` chips apply directly.

## Fixture (synthetic — regression targets, not deployment references)

One proposal on axis 4: two stolen queries on the SAME axis (recovers: 2), a rival
positive on an orthogonal axis (silences: 0) — clean. The dangerous fixture puts
the rival positive on the SAME axis (silences: 1) and asserts the chip SURVIVES.

## Tests (RED first — watched failing)

BE guard (5): clean numbers; dangerous carries silences instead of rejecting; the
`positiveQueries` veto untouched; partial-embed omits the side; legacy shape has
no impacts key.
BE legs (2): the pair row carries impacts and a silencing proposal forms a chip;
the redaction strip list covers `impacts`.
FE dialog (3): badges render when impacts present; silences>0 opens the confirm
(no save dispatched until Confirm); silences:0 applies directly.

## Out of scope (this dispatch)

The removals half (guardRemovals measuring recovers/silences + removal chips UI)
— triage pinned it out of this wave; the sharpening chips (claim tags are not
forbidden-tag vetoes — the measurement does not apply).
