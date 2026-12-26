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
# There are THREE stops, and they say different things:
#
#   * THE BUDGET — CHART_HISTORY_MAX_DEPTH, an ABSOLUTE ceiling on the
#     depth of the JUDGED chain (the one measured_depth() reads: the
#     chain the GATE judges — a checkout whose HEAD carries a second
#     parent judges the merge result's FIRST parent (the target tip
#     the result was built from); otherwise the release line under the
#     ref the job fetched the target branch under
#     (refs/remotes/origin/chart-target); and with no release line
#     carried under that ref (no target branch named, or the ref
#     absent), the measurement falls back to HEAD's first-parent chain.
#     The gate's THIRD carrier — the branch under its own name,
#     in the target project — is the STOP's test, not the budget's
#     measure). The budget is a CEILING, not a multiple of the step: the
#     step sequence doubles (50, 100, 200, ...) and the amount asked for
#     is clipped to the budget left, so the last round lands ON the
#     ceiling instead of overshooting it.
#
#   * NO PROGRESS — a round whose fetch brought NOTHING new. The ceiling
#     alone is not a stop (the measured chain's natural length sits
#     below it), so an exit 3 the deepening cannot mend would spin until
#     the job's timeout. The measure is a SIGNATURE of what the checkout
#     holds and of what the two chains the gate reads show: the object
#     count (history_objects) AND the release line's chain AND this
#     checkout's own chain (progress_signature). The loop deepens both
#     chains and the gate can be waiting on either, so no single one of
#     them says whether the round moved anything: a deepening that moves
#     the shared shallow boundary can grow a chain while the object
#     count stands still (the commits were in the pack already), and it
#     can shrink one chain's visible count while the other grows.
#
#   * THE RELEASE LINE UNREACHABLE — the line the gate compares with
#     cannot be read AND the fetch that brings it failed. No depth
#     brings a history that never arrives, so the loop stops at once
#     and names the ACCESS, not the depth. The stop asks whether the
#     line is CARRIED (the merge result's first parent, the ref the job
#     fetched the target branch under, or — in the target project —
#     the branch under its own name): a line the checkout carries is
#     reachable, and the stop must not red a pipeline the gate would
#     have judged.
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

report_fetch_failure() {
  # The one cause a raised knob cannot mend: the history never arrives.
  # Both stops say so when the fetch that should have brought it failed.
  [ -n "${TARGET_FETCH_FAILURE:-}" ] || return 0
  echo "  The release line's fetch FAILED: ${TARGET_FETCH_FAILURE}. The history never arrives, whatever the depth: this cause is not the depth's, and raising CHART_HISTORY_MAX_DEPTH cannot mend it." >&2
}

budget_exhausted() {
  echo "the chart version gate could not read this change's commit range within ${max} commits of history, nor the release line's own history (the deepening reached ${fetched_depth:-unknown} commits of ${measured_chain:-the judged chain})." >&2
  echo "  Either the range's bound (the merge request's diff base, the branch's fork point, or the pushed range's bound on a release-line pipeline) or the RELEASE LINE's own history (the version the change lands may already have been spent below the cut) sits deeper than this bound — raise CHART_HISTORY_MAX_DEPTH — or it does not lie on this change's line at all, and no depth of history puts it there: raising the knob cannot help for that cause." >&2
  echo "  The knob must cover the LONGEST release line (the gate reads a release line to its root when its history is cut), and the lines grow: raise it as they do." >&2
  report_fetch_failure
}

in_target_project() {
  # Whether this pipeline runs in the merge request's TARGET project —
  # so 'origin' IS the target project's remote. The gate reads it the
  # same way: an UNSET target project means the pipeline's own project
  # IS the target's (a local run has no fork), and a target project
  # named and a project that is not it is the fork case — whatever the
  # runner left unset.
  local target_project="${CI_MERGE_REQUEST_PROJECT_PATH:-}"
  if [ -z "$target_project" ]; then
    return 0
  fi
  local project="${CI_PROJECT_PATH:-}"
  [ -n "$project" ] && [ "$target_project" = "$project" ]
}

line_is_carried() {
  # Whether the checkout carries the line the GATE judges — the gate's
  # own rule, in the gate's own order: a checkout whose HEAD carries a
  # second parent judges the merge result's FIRST parent (the target
  # tip the result was built from), which the checkout carries and the
  # deepening grows; otherwise the line is read under the ref the job's
  # fetch block writes, or — in the TARGET project — under its own
  # name. A fork's same-named branch is a DIFFERENT branch, and the
  # gate refuses it.
  #
  # The rule lives in the GATE (chart-version-check.py: target_branch_tip
  # () and the merged_result test) and is restated here, in shell: the
  # two copies are the drift this change's own review found (they read
  # the name and the merge result differently). A gate that PUBLISHED
  # the line it reads would settle it once — that is #3199.
  if is_merge_result; then
    return 0
  fi
  if [ -z "$target" ]; then
    return 1
  fi
  ref_exists "$CHART_TARGET_REF" && return 0
  if in_target_project && ref_exists "refs/remotes/origin/$target"; then
    return 0
  fi
  return 1
}

release_line_unreachable() {
  echo "the chart version gate could not read the release line, and the fetch that brings it failed: no depth of history will answer this change." >&2
  echo "  The line lives in the TARGET project, and this checkout cannot reach it; the gate needs the states that line holds to compare the version this change lands with the versions the line already spends." >&2
  echo "  The change's own range may be out of reach too, but the line is what the gate compares with, and no round can bring it." >&2
  echo "  The fix is the access, not the depth: raising CHART_HISTORY_MAX_DEPTH cannot mend a fetch that fails." >&2
  report_fetch_failure
}

history_cannot_grow() {
  echo "the chart version gate could not read this change's commit range, and the deepening brought nothing new: the history cannot grow any more." >&2
  echo "  Neither the checkout's object count nor either chain the gate reads (the release line and this checkout's own) moved in the last round: the bound the gate waits for does not lie on this change's line at all, and no depth of history puts it there." >&2
  echo "  Raising CHART_HISTORY_MAX_DEPTH cannot help for that cause: it can only widen a deepening the budget already clips." >&2
  echo "  Check the fetch the job could make: the release line is fetched as refs/remotes/origin/chart-target from the target project, and this checkout's own chain from the commit the pipeline names." >&2
  report_fetch_failure
}

history_objects() {
  # The objects the checkout HOLDS — the loose and the packed ones.
  # -1 when the count cannot be read: the caller then compares nothing
  # (a measurement it does not have is not a measurement), and the stop
  # stays with the budget — the safe direction.
  # This is ONE of the loop's three progress measures (see
  # progress_signature): it grows exactly when a fetch brought objects
  # the gate can now read, and it never shrinks within a job. It cannot
  # serve ALONE: the deepening moves the SHARED shallow boundary, so a
  # chain's visible count can SHRINK (1863 -> 607 -> 307 on this
  # repository's real history) while the chain the gate waits for grows,
  # and a deepening can grow a chain while this count stands still (the
  # commits it brings were in the pack already, through the other
  # chain's ancestry).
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

# The merge request's TARGET branch name — the line the change is
# released on. Declared ONCE, here: the stop's carrier test reads it
# before the loop's fetch block would assign it, and a value assigned
# later reads as empty (the own-name carrier dropping out of the test
# without a word).
target="${CI_MERGE_REQUEST_TARGET_BRANCH_NAME:-}"

ref_exists() {
  # Whether the checkout carries a ref. The gate has the same probe
  # (chart-version-check.py's ref_exists).
  git rev-parse --verify --quiet "$1" >/dev/null 2>&1
}

is_merge_result() {
  # Whether HEAD carries a second parent — the merge-result shape the
  # gate reads the release line from (the merge result's FIRST parent).
  ref_exists "HEAD^2"
}

chain_length() {
  # The first-parent commits a ref's chain shows — the length the
  # deepening moves. -1 when the ref cannot be read: a measurement that
  # is missing is not a measurement, and the caller then compares
  # nothing (the stop stays with the budget — the safe direction).
  local count
  count="$(git rev-list --first-parent --count "$1" 2>/dev/null)" || count=""
  case "$count" in
    '' | *[!0-9]*) echo "-1" ;;
    *) echo "$count" ;;
  esac
}

release_chain_length() {
  # A chain the gate WAITS ON, for the PROGRESS measure: the ref the
  # job's fetch block put the target branch under, else the default
  # branch's remote tip, else this checkout's own chain. Not the
  # budget's chain (judged_chain, below): the budget bounds the depth
  # of the chain the gate must have WHOLE, while this asks what can
  # GROW in a round. The default branch's tip is here because the
  # wildcard fetch grows it — the feature-branch path's fetch brings
  # every branch tip — so a fetch that brought nothing shows up as a
  # chain that stands still.
  local ref
  if ref_exists "$CHART_TARGET_REF"; then
    ref="$CHART_TARGET_REF"
  elif [ -n "${CI_DEFAULT_BRANCH:-}" ] \
      && ref_exists "refs/remotes/origin/$CI_DEFAULT_BRANCH"; then
    ref="refs/remotes/origin/$CI_DEFAULT_BRANCH"
  else
    ref="HEAD"
  fi
  chain_length "$ref"
}

source_chain_length() {
  # This checkout's own chain: the merge result's second parent (the
  # source branch) when the checkout is a merge result, else HEAD.
  local ref="HEAD"
  if is_merge_result; then
    ref="HEAD^2"
  fi
  chain_length "$ref"
}

progress_signature() {
  # What the last round moved: the objects the checkout holds and the
  # two chains the gate reads. Any of the three changing is progress —
  # a chain's count that SHRINKS is progress too, because the shared
  # shallow boundary moved. A round that changes NONE of them brought
  # nothing the gate can now read.
  echo "$(history_objects)/$(release_chain_length)/$(source_chain_length)"
}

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
# An ARRAY, not a word-split string: a word-split list is also
# pathname-expanded against the CURRENT directory, so a checkout holding
# a directory that matches '*/prd' or 'release/*' would silently replace
# the pattern with that directory's path and stop matching the branch.
RELEASE_LINE_GLOBS=('*/prd' 'release/*')

is_release_line() {
  local branch="${1:-}"
  [ -n "$branch" ] || return 1
  [ "$branch" = "${CI_DEFAULT_BRANCH:-}" ] && return 0
  local glob
  for glob in "${RELEASE_LINE_GLOBS[@]}"; do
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
# The variable is set by the loop, before any stop can read it.
judged_chain() {
  # The chain the gate must have WHOLE is the one it judges, and the
  # gate names it: in a MERGED-RESULT checkout that is the merge
  # result's FIRST parent — the target tip the result was built from
  # (the gate reads the same way, and measures this chain so the budget
  # and the gate's refusal speak of the same history). Otherwise, on a
  # merge-request pipeline, it is the RELEASE LINE — the target branch
  # the job fetched as refs/remotes/origin/chart-target. With the
  # repository's rebase merge method the checkout's HEAD is the rebased
  # SOURCE branch, and measuring that would let the budget run out while
  # the target's chain is still cut.
  #
  # The chain is NAMED HERE, in the parent shell: a command substitution
  # runs in a subshell, and a variable assigned inside one never
  # reaches the parent — the budget message then names the fallback
  # ("HEAD") while quoting the release line's depth.
  local ref="HEAD"
  if is_merge_result; then
    ref="HEAD^1"
  elif [ -n "$target" ] && ref_exists "$CHART_TARGET_REF"; then
    ref="$CHART_TARGET_REF"
  fi
  echo "$ref"
}

measured_depth() {
  # The BUDGET's measure: how deep the judged chain may grow. It counts
  # the same first-parent commits chain_length counts — in the unit the
  # deepening moves: `--deepen=N` adds N FIRST-PARENT commits to a
  # ref's chain. Counting every reachable commit would read a merge-heavy
  # history as far deeper than any deepen can explain (on this
  # repository: 205 first-parent at depth 200, 552 reachable) and spend
  # the bound before the loop starts.
  #
  # It is NOT the loop's progress measure: the boundary the deepening
  # moves is shared, so this count can shrink while the checkout grows
  # (see history_objects).
  local depth
  depth="$(chain_length "$1")"
  if [ "$depth" = "-1" ]; then
    echo "${CHART_HISTORY_DEPTH:-200}"
  else
    echo "$depth"
  fi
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
  # The release line cannot be read AND the fetch that brings it failed:
  # the gate's verdict needs the line's states, and no round can bring
  # them (the source's own history stops at the fork point). Every
  # further round would deepen the source and download history that
  # cannot answer the question — the budget's whole depth, in a case
  # the loop already knows the cause of since round one.
  #
  # The stop asks whether the line is CARRIED, not whether one ref
  # exists: a checkout whose HEAD carries a second parent carries the
  # line in its first parent, and the gate judges that (see
  # line_is_carried).
  if [ -n "${TARGET_FETCH_FAILURE:-}" ] && ! line_is_carried; then
    release_line_unreachable
    exit 1
  fi
  # The counter follows what the fetches APPLIED — measured, not
  # accumulated (see the header). A counter that read less than the job
  # fetched would let the bound pass while the history grew past it; one
  # that read more quits while the budget is unspent.
  measured_chain="$(judged_chain)"
  fetched_depth="$(measured_depth "$measured_chain")"
  # A round that added NOTHING cannot add anything next time either: the
  # history cannot grow, so the answer the gate asked for will never
  # come. The ceiling alone is not a stop — the measured chain's natural
  # length (main 1863, PRD 2179) sits BELOW it, so an exit 3 the
  # deepening cannot mend would spin until the job's timeout.
  #
  # The measure is what the last round MOVED (progress_signature): the
  # objects the checkout gained AND the two chains the gate reads. One
  # of them alone says nothing — the loop deepens the release line AND
  # this checkout's own chain, and the gate can be waiting on either; a
  # release line that is already whole (main at 1863 commits, below the
  # ceiling) while the source chain still grows is the ordinary shape of
  # a merge request from a long-lived branch, and a guard that watched
  # only the release line called it "no progress" and failed a green
  # pipeline. The other way round, a deepening that moves the shared
  # shallow boundary can grow a chain while the object count stands
  # still (the commits were in the pack already), and a guard that
  # watched only the object count called that "no progress" too.
  #
  # A missing measurement is not a measurement: when any of the three
  # cannot be read, nothing is compared and the stop stays with the
  # budget — the safe direction.
  signature="$(progress_signature)"
  case "$signature" in
    *-1*) ;;
    *)
      if [ -n "${previous_signature:-}" ] \
          && [ "$signature" = "$previous_signature" ]; then
        history_cannot_grow
        exit 1
      fi
      ;;
  esac
  previous_signature="$signature"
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
  if [ -n "$target" ]; then
    refspec="+refs/heads/$target:$CHART_TARGET_REF"
    # The same order the fetch block used: the target project first when
    # the pipeline runs in a fork (origin is the fork there, and its
    # branch of the same name is a different branch), origin otherwise.
    TARGET_FETCH_FAILURE=""
    if ! in_target_project; then
      # NO origin fallback here: origin is the FORK in this branch, and a
      # branch of the same name in the fork is a DIFFERENT branch — it
      # would put the fork's chain under the ref the gate reads FIRST, and
      # the gate would answer a verdict over the fork's line. The FORK's
      # line stays uncarried under the ref the gate reads FIRST; the
      # TARGET line is carried there only by the fetch above, and when
      # that fetch fails the gate keeps asking for it and the stop below
      # reds the job naming the cause. (A merge-result checkout is the
      # one shape that still carries the line: its first parent is the
      # target tip, and the gate judges that.)
      #
      # A FAILED fetch is remembered: the stop would otherwise blame the
      # depth for a history that never arrives, and the operator would
      # raise a knob that cannot help.
      # The two URL variants are built HERE, and every expansion is
      # guarded: under `set -u` an unset CI_SERVER_URL aborts the
      # script, and an abort before the message is exactly the failure
      # this message exists to name. The message names the PROJECT and
      # not the URLs — the token URL carries the job token, and a token
      # in a CI log is a leak.
      target_url="${CI_SERVER_URL:-}/${CI_MERGE_REQUEST_PROJECT_PATH}.git"
      target_url_token="https://gitlab-ci-token:${CI_JOB_TOKEN:-}@${CI_SERVER_HOST:-}/${CI_MERGE_REQUEST_PROJECT_PATH}.git"
      if ! git fetch --quiet --deepen="$deepen" "$target_url" "$refspec" \
        && ! git fetch --quiet --deepen="$deepen" "$target_url_token" "$refspec"; then
        TARGET_FETCH_FAILURE="the target project's branch ${target} could not be fetched from ${CI_MERGE_REQUEST_PROJECT_PATH} (the project URL and the job-token URL both failed)"
      fi
    else
      if ! git fetch --quiet --deepen="$deepen" origin "$refspec"; then
        TARGET_FETCH_FAILURE="the branch ${target} could not be fetched from origin"
      fi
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
