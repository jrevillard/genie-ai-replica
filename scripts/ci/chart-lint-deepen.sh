#!/usr/bin/env bash
# The chart:lint adaptive deepen loop (#3125 moved it out of
# .gitlab-ci.yml so a test can drive it).
#
# The gate (chart-version-check.py) answers exit 3 — "the gate read too
# little to judge" — while the checkout is too shallow: either this
# change's commit range starts beyond the fetched history, or the
# release line's history is cut where the change's version may already
# have been spent. It answers 0 (verdict: pass) or 1 (verdict: fail)
# once it can. This script deepens the chains the job's fetch
# block fetched and asks again, until BOTH chart releases' gates answer
# or the loop runs out of ways to grow the history — then it fails
# loudly.
#
# There are TWO stops, and they say different things:
#
#   * THE BUDGET — CHART_HISTORY_MAX_DEPTH, an ABSOLUTE ceiling on the
#     depth of the JUDGED chain (the one measured_depth() reads: the
#     release line the gate must have whole, which on a merge-request
#     pipeline is the target branch the job fetched as
#     refs/remotes/origin/chart-target, and elsewhere HEAD's first-parent
#     chain). The budget is a CEILING, not a multiple of the step: the
#     step sequence doubles (50, 100, 200, ...) and the amount asked for
#     is clipped to the budget left, so the last round lands ON the
#     ceiling instead of overshooting it.
#
#   * NO PROGRESS — a round whose fetch brought NOTHING new. The ceiling
#     alone is not a stop (the measured chain's natural length sits
#     below it), so an exit 3 the deepening cannot mend would spin until
#     the job's timeout. The measure is what the checkout GAINED
#     (history_objects), not one chain's depth: the loop deepens the
#     release line AND this checkout's own chain, and the gate can be
#     waiting on either.
#
# The knob has to cover the LONGEST RELEASE LINE, not just this
# change's range: a release line whose history is cut cannot be judged
# (a version number the unread states spent would be invisible), so the
# gate asks for the whole line and the loop reads it to its root. The
# lines grow — main's first-parent chain measured 1863 commits and the
# PRD line's 2179 (a FULL fetch; a shallow clone truncates both by the
# same 354) — so the ceiling has to be raised as they do, and the
# job's fetch grows with it (a line read to its root is most of the
# repository's history). That is the accepted cost of judging a release
# line honestly (the alternative — answering over the states the fetch
# reached — was proven to let a spent version through).
#
# The depth counter is MEASURED fresh every round — never accumulated.
# The first cut added BOTH of a round's deepens to the count, but on a
# branch pipeline only the $CI_COMMIT_SHA deepen advances the chain the
# counter reads (the branch-tips deepen lands on the OTHER refs), so
# the loop quit at roughly half the budget while the checkout held a
# fraction of the promised depth (#3125: five rounds, ~800 commits
# fetched of a 2000 budget, then red). Measuring after each round also
# stays honest when a fetch is a no-op — a deepen that adds nothing
# moves no counter.
#
# Usage (the chart:lint job, from the repository root):
#   bash scripts/ci/chart-lint-deepen.sh
# Env: CHART_HISTORY_DEPTH (the pre-loop fetch bound; the fallback
#      initial measure), CHART_HISTORY_MAX_DEPTH (the budget; numeric),
#      CI_* as the runner provides. Exit codes: 0 = both gates answered;
#      1 = a gate failed, the budget ran out, or a round brought
#      nothing new; other = the gate's own failure exit code,
#      propagated.

set -u

GATE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/chart-version-check.py"

# The gate names the release lines (the branches releases are published
# from — the default branch, the PRD campaign line, the product release
# lines) and judges a push to one as the push it is; the PRD umbrella
# branch therefore needs no named base any more. An operator-set
# CHART_BASE_REF (a project CI variable) still wins on any branch: the
# named base is authoritative.

budget_exhausted() {
  echo "the chart version gate could not read this change's commit range within ${max} commits of history, nor the release line's own history (the deepening reached ${fetched_depth:-unknown} commits of ${measured_chain:-the judged chain})." >&2
  echo "  Either the range's bound (the merge request's diff base, the branch's fork point, or the pushed range's bound on a release-line pipeline) or the RELEASE LINE's own history (the version the change lands may already have been spent below the cut) sits deeper than this bound — raise CHART_HISTORY_MAX_DEPTH — or it does not lie on this change's line at all, and no depth of history puts it there: raising the knob cannot help for that cause." >&2
  echo "  The knob must cover the LONGEST release line (the gate reads a release line to its root when its history is cut), and the lines grow: raise it as they do." >&2
}

history_cannot_grow() {
  echo "the chart version gate could not read this change's commit range, and the deepening brought nothing new: the history cannot grow any more." >&2
  echo "  The release line and this checkout's own chain were deepened, and the checkout gained no object: the bound the gate waits for does not lie on this change's line at all, and no depth of history puts it there." >&2
  echo "  Raising CHART_HISTORY_MAX_DEPTH cannot help for that cause: it can only widen a deepening the budget already clips." >&2
  echo "  Check the fetch the job could make: the release line is fetched as refs/remotes/origin/chart-target from the target project, and this checkout's own chain from the commit the pipeline names." >&2
}

history_objects() {
  # The objects the checkout HOLDS — the loose and the packed ones.
  # -1 when the count cannot be read: the caller then compares nothing
  # (a measurement it does not have is not a measurement), and the stop
  # stays with the budget — the safe direction.
  # This is the loop's progress measure, and it is the right one: it
  # grows exactly when a fetch brought something the gate can now read,
  # and it never shrinks within a job. A chain's own first-parent count
  # cannot serve here: the deepening moves the SHARED shallow boundary,
  # so one chain's visible count can SHRINK (1863 -> 607 -> 307 on this
  # repository's real history) while the chain the gate waits for grows —
  # and the loop deepens two chains at once (the release line and this
  # checkout's own), so a count that stands still says nothing about the
  # other one.
  local counts objects
  counts="$(git count-objects -v 2>/dev/null)" || counts=""
  objects="$(printf '%s\n' "$counts" \
    | awk '$1 == "count:" { loose = $2 } $1 == "in-pack:" { packed = $2 }
           END { print (loose + 0) + (packed + 0) }')"
  case "$objects" in
    '' | *[!0-9]*) echo "-1" ;;
    *) echo "$objects" ;;
  esac
}

# The ref the job's fetch block puts the merge request's TARGET branch
# under — the release line the gate must have whole.
CHART_TARGET_REF="refs/remotes/origin/chart-target"

# The lines releases are published from: the default branch, the PRD
# campaign line and the product release lines — the gate's own list
# (RELEASE_LINE_PATTERNS in chart-version-check.py). The gate OWNS the
# judgment; this copy drives only the FETCH PLAN below, and the two
# lists travel together:
#
#   * a line missing HERE costs the wildcard fetch on that line (a
#     download, never a verdict);
#   * a line missing in the GATE would be judged as a feature branch,
#     whose landing the gate cannot compare with anything — a MISSED
#     collision check.
RELEASE_LINE_GLOBS='*/prd release/*'

is_release_line() {
  local branch="${1:-}"
  [ -n "$branch" ] || return 1
  [ "$branch" = "${CI_DEFAULT_BRANCH:-}" ] && return 0
  local glob
  for glob in $RELEASE_LINE_GLOBS; do
    # A shell glob: '*' stands for any characters, '/' included.
    case "$branch" in
      $glob) return 0 ;;
    esac
  done
  return 1
}

# The chain the measurement is about, named in the budget message: when
# the release line is not carried (a fork pipeline whose target fetch
# failed), the measurement falls back to HEAD — the SOURCE chain — and
# the message says so instead of quoting a depth of the wrong chain.
measured_chain="HEAD"

measured_depth() {
  # In the unit the deepening moves: `--deepen=N` adds N FIRST-PARENT
  # commits to a ref's chain, so the counter counts first-parent
  # commits. Counting every reachable commit would read a merge-heavy
  # history as far deeper than any deepen can explain (on this
  # repository: 205 first-parent at depth 200, 552 reachable) and spend
  # the bound before the loop starts.
  #
  # The chain the gate must have WHOLE is the one it judges: on a
  # merge-request pipeline that is the RELEASE LINE — the target branch
  # the job fetched as refs/remotes/origin/chart-target. With the
  # repository's rebase merge method the checkout's HEAD is the rebased
  # SOURCE branch, and measuring that would let the budget run out while
  # the target's chain is still cut.
  #
  # This is the BUDGET's measure (how deep the judged chain may grow),
  # not the loop's progress measure: the boundary the deepening moves
  # is shared, so this count can shrink while the checkout grows (see
  # history_objects).
  local ref="HEAD"
  if [ -n "${CI_MERGE_REQUEST_TARGET_BRANCH_NAME:-}" ] \
      && git rev-parse --verify --quiet "$CHART_TARGET_REF" >/dev/null 2>&1; then
    ref="$CHART_TARGET_REF"
  fi
  measured_chain="$ref"
  git rev-list --first-parent --count "$ref" 2>/dev/null \
    || echo "${CHART_HISTORY_DEPTH:-200}"
}

step=50
max="${CHART_HISTORY_MAX_DEPTH:-}"
case "$max" in
  '' | *[!0-9]*)
    echo "CHART_HISTORY_MAX_DEPTH must be a number of commits (got '$max')" >&2
    exit 1
    ;;
esac
case "${CHART_HISTORY_DEPTH:-200}" in
  '' | *[!0-9]*)
    echo "CHART_HISTORY_DEPTH must be a number of commits (got '${CHART_HISTORY_DEPTH:-200}')" >&2
    exit 1
    ;;
esac

while :; do
  # Two chart releases ship their own HelmRelease now: the umbrella and
  # the identity-assets chart (#3061). Each is gated against its OWN
  # watched paths (the identity release does not install what the
  # umbrella installs, so its changes demand no umbrella bump), and the
  # loop deepens while EITHER range is out of reach.
  status_u=0
  python3 "$GATE" charts/genieai-umbrella || status_u=$?
  status_i=0
  python3 "$GATE" charts/genieai-identity-assets || status_i=$?
  for st in "$status_u" "$status_i"; do
    if [ "$st" -ne 3 ] && [ "$st" -ne 0 ]; then
      exit "$st"
    fi
  done
  if [ "$status_u" -ne 3 ] && [ "$status_i" -ne 3 ]; then
    exit 0
  fi
  # The counter follows what the fetches APPLIED — measured, not
  # accumulated (see the header). A counter that read less than the job
  # fetched would let the bound pass while the history grew past it; one
  # that read more quits while the budget is unspent.
  fetched_depth="$(measured_depth)"
  # A round that added NOTHING cannot add anything next time either: the
  # history cannot grow, so the answer the gate asked for will never
  # come. The ceiling alone is not a stop — the measured chain's natural
  # length (main 1863, PRD 2179) sits BELOW it, so an exit 3 the
  # deepening cannot mend would spin until the job's timeout.
  #
  # The measure is what the checkout GAINED (history_objects), not one
  # chain's depth: the loop deepens the release line AND this
  # checkout's own chain, and the gate can be waiting on either — a
  # release line that is already whole (main at 1863 commits, below the
  # ceiling) while the source chain still grows is the ordinary shape of
  # a merge request from a long-lived branch, and a guard that watched
  # only the release line called it "no progress" and failed a green
  # pipeline.
  objects="$(history_objects)"
  if [ "$objects" -ge 0 ] && [ -n "${previous_objects:-}" ] \
      && [ "$objects" -le "$previous_objects" ]; then
    history_cannot_grow
    exit 1
  fi
  previous_objects="$objects"
  # The step SEQUENCE doubles (50, 100, 200, ...); the amount asked for
  # is that step, clipped to the budget left. The budget's CEILING is
  # not a multiple of the step: the last step before the ceiling can
  # overshoot it by far more than the remaining budget — and a step
  # refused for overshooting would leave the budget UNSPENT at the depth
  # the gate needs (the PRD line sits at 2179 first-parent commits, the
  # ceiling at 4000).
  deepen="$step"
  if [ $((fetched_depth + deepen)) -gt "$max" ]; then
    deepen=$((max - fetched_depth))
    if [ "$deepen" -le 0 ]; then
      budget_exhausted
      exit 1
    fi
  fi
  # Deepen the chains the job's OWN fetch block fetched — the target
  # branch's chain (the diff base sits in it, and for a merge request
  # from a fork that chain lives in the TARGET project, not in origin)
  # and this checkout's own chain (the merge result's second parent, or
  # the pushed commit on a default-branch pipeline). Deepening a chain
  # the block never fetched would move no history the gate reads.
  target="${CI_MERGE_REQUEST_TARGET_BRANCH_NAME:-}"
  if [ -n "$target" ]; then
    refspec="+refs/heads/$target:$CHART_TARGET_REF"
    # The same order the fetch block used: the target project first when
    # the pipeline runs in a fork (origin is the fork there, and its
    # branch of the same name is a different branch), origin otherwise.
    if [ -n "${CI_MERGE_REQUEST_PROJECT_PATH:-}" ] && [ "${CI_MERGE_REQUEST_PROJECT_PATH}" != "${CI_PROJECT_PATH:-}" ]; then
      # NO origin fallback here: origin is the FORK in this branch, and a
      # branch of the same name in the fork is a DIFFERENT branch — it
      # would put the fork's chain under the ref the gate reads FIRST, and
      # the gate would answer a verdict over the fork's line. The line
      # stays uncarried: the gate keeps asking, and the no-progress stop
      # reds the job naming the cause.
      git fetch --quiet --deepen="$deepen" "${CI_SERVER_URL}/${CI_MERGE_REQUEST_PROJECT_PATH}.git" "$refspec" \
        || git fetch --quiet --deepen="$deepen" "https://gitlab-ci-token:${CI_JOB_TOKEN}@${CI_SERVER_HOST}/${CI_MERGE_REQUEST_PROJECT_PATH}.git" "$refspec" \
        || true
    else
      git fetch --quiet --deepen="$deepen" origin "$refspec" || true
    fi
  elif [ -z "${CHART_BASE_REF:-}" ] && is_release_line "${CI_COMMIT_BRANCH:-}"; then
    # A push to a RELEASE LINE reads no remote branch tips: the gate's
    # pushed-range derivation skips the fork-point scan entirely, so
    # deepening every branch would run the job's biggest download for
    # nothing (#3125) — the checkout's own chain, deepened below, is the
    # only chain the judged range rides. The one exception is a
    # root-commit push (no parent to measure against): the gate then
    # falls through to the derivations below, whose scan reads the tips
    # — a shape a protected default branch never carries, and the miss
    # ends in the loop's loud budget message, never a wrong verdict.
    # (The skip avoids the wildcard REFSPEC; the transport may still
    # extend other shallow refs on the checkout's own deepen — git
    # < 2.42 drags them along, newer git does not. Verdict identical on
    # every version.) Every other branch pipeline keeps the wildcard: it
    # is the fetch that carries the branch tips, and a feature branch's
    # fork-point scan reads them.
    :
  else
    git fetch --quiet --deepen="$deepen" origin "+refs/heads/*:refs/remotes/origin/*" || true
  fi
  git fetch --quiet --deepen="$deepen" origin "$CI_COMMIT_SHA" || true
  step=$((step * 2))
done
