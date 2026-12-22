#!/usr/bin/env bash
# The chart:lint adaptive deepen loop (#3125 moved it out of
# .gitlab-ci.yml so a test can drive it).
#
# The gate (chart-version-check.py) answers exit 3 — "this change's
# commit range starts beyond the fetched history" — while the checkout
# is too shallow to read the range, and 0 (verdict: pass) or 1 (verdict:
# fail) once it can. This script deepens the chains the job's fetch
# block fetched and asks again, until BOTH chart releases' gates answer,
# or the history budget is spent — then it fails loudly naming the knob
# (CHART_HISTORY_MAX_DEPTH, an ABSOLUTE ceiling on the depth of the
# JUDGED chain — the one measured_depth() reads, HEAD's first-parent
# chain; the other chains a round deepens are not part of the
# measurement), together with the cause a raised knob cannot fix: a
# bound that does not lie on this change's line at all.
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
#      1 = a gate failed or the budget ran out; other = the gate's own
#      failure exit code, propagated.

set -u

GATE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/chart-version-check.py"

# Name the base when the pipeline knows it: the fork-point scan cannot
# tell a CHILD branch forked from this one from this one's own PARENT
# (the local graph is the same shape seen from either side), so a child
# truncates the judged range (#3028). The PRD umbrella branch's own
# pipeline has no merge request naming its base (it is what merge
# requests target) and is cut from the default branch. Every other
# branch pipeline keeps the scan: its merge request's pipeline judges
# the authoritative diff-base range, and a stacked branch without one
# still needs the scan (#2396). (A push to the DEFAULT branch needs
# neither: the gate derives the pushed range itself — #3125.)
if [ -z "${CI_MERGE_REQUEST_DIFF_BASE_SHA:-}" ]; then
  case "${CI_COMMIT_BRANCH:-}" in
    */prd)
      # An operator-set CHART_BASE_REF (a project CI variable) wins: a
      # PRD branch cut from something other than the default branch
      # declares it there. Naming the default branch is an ASSUMPTION
      # (a PRD stacked on another PRD is over-included: its parent's
      # stack enters the range and the verdict can be about an older
      # pair) — a declared base (a project CI variable, or a
      # pipeline-level one) is the way to correct it.
      CHART_BASE_REF="${CHART_BASE_REF:-refs/remotes/origin/${CI_DEFAULT_BRANCH:-main}}"
      export CHART_BASE_REF
      ;;
  esac
fi

measured_depth() {
  # In the unit the deepening moves: `--deepen=N` adds N FIRST-PARENT
  # commits to a ref's chain, so the counter counts first-parent
  # commits. Counting every reachable commit would read a merge-heavy
  # history as far deeper than any deepen can explain (on this
  # repository: 205 first-parent at depth 200, 552 reachable) and spend
  # the bound before the loop starts.
  git rev-list --first-parent --count HEAD 2>/dev/null \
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
  if [ $((fetched_depth + step)) -gt "$max" ]; then
    echo "the chart version gate could not read this change's commit range within ${max} commits of history." >&2
    echo "  Either the range's bound (the merge request's diff base, the branch's fork point, or the pushed range's bound on a default-branch pipeline) sits deeper than this bound — raise CHART_HISTORY_MAX_DEPTH — or it does not lie on this change's line at all, and no depth of history puts it there: raising the knob cannot help for that cause." >&2
    exit 1
  fi
  # Deepen the chains the job's OWN fetch block fetched — the target
  # branch's chain (the diff base sits in it, and for a merge request
  # from a fork that chain lives in the TARGET project, not in origin)
  # and this checkout's own chain (the merge result's second parent, or
  # the pushed commit on a default-branch pipeline). Deepening a chain
  # the block never fetched would move no history the gate reads.
  target="${CI_MERGE_REQUEST_TARGET_BRANCH_NAME:-}"
  if [ -n "$target" ]; then
    refspec="+refs/heads/$target:refs/remotes/origin/chart-target"
    # The same order the fetch block used: the target project first when
    # the pipeline runs in a fork (origin is the fork there, and its
    # branch of the same name is a different branch), origin otherwise.
    if [ -n "${CI_MERGE_REQUEST_PROJECT_PATH:-}" ] && [ "${CI_MERGE_REQUEST_PROJECT_PATH}" != "${CI_PROJECT_PATH:-}" ]; then
      git fetch --quiet --deepen="$step" "${CI_SERVER_URL}/${CI_MERGE_REQUEST_PROJECT_PATH}.git" "$refspec" \
        || git fetch --quiet --deepen="$step" "https://gitlab-ci-token:${CI_JOB_TOKEN}@${CI_SERVER_HOST}/${CI_MERGE_REQUEST_PROJECT_PATH}.git" "$refspec" \
        || git fetch --quiet --deepen="$step" origin "$refspec" \
        || true
    else
      git fetch --quiet --deepen="$step" origin "$refspec" || true
    fi
  elif [ -z "${CHART_BASE_REF:-}" ] && [ -n "${CI_COMMIT_BRANCH:-}" ] \
      && [ "${CI_COMMIT_BRANCH}" = "${CI_DEFAULT_BRANCH:-}" ]; then
    # A push to the DEFAULT branch reads no remote branch tips: the
    # gate's pushed-range derivation skips the fork-point scan entirely,
    # so deepening every branch would run the job's biggest download for
    # nothing (#3125) — the checkout's own chain, deepened below, is the
    # only chain the judged range rides. The one exception is a
    # root-commit push (no parent to measure against): the gate then
    # falls through to the derivations below, whose scan reads the tips
    # — a shape a protected default branch never carries, and the miss
    # ends in the loop's loud budget message, never a wrong verdict.
    # (The skip avoids the wildcard REFSPEC; the transport may still
    # extend other shallow refs on the checkout's own deepen — git
    # < 2.42 drags them along, newer git does not. Verdict identical on
    # every version.) Every other branch pipeline keeps the wildcard:
    # its scan still reads the tips.
    :
  else
    git fetch --quiet --deepen="$step" origin "+refs/heads/*:refs/remotes/origin/*" || true
  fi
  git fetch --quiet --deepen="$step" origin "$CI_COMMIT_SHA" || true
  step=$((step * 2))
done
