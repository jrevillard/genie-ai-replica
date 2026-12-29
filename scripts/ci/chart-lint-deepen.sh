#!/usr/bin/env bash
# The chart:lint adaptive deepen loop (#3125 moved it out of
# .gitlab-ci.yml so a test can drive it).
#
# The gate (chart-version-check.py) answers exit 3 — "the gate read too
# little to judge" — while the checkout is too shallow: either this
# change's commit range starts beyond the fetched history, or the
# release line's history is cut where the change's version may already
# have been spent. It answers 0 (verdict: pass) or 1 (verdict: fail)
# once it can. This script owns the chart:lint job's WHOLE fetch
# plan (#3198): the initial fetches the job's script used to carry
# live at the top of this script, and the loop below reuses the same
# helpers — one refspec, one URL chain, one fork-vs-origin rule, one
# wildcard exemption. It deepens the chains the plan fetched and asks
# again, until BOTH chart releases' gates answer or the loop runs out
# of ways to grow the history — then it fails loudly. Every fetch's
# outcome is recorded, warned on immediately and summarized before
# every exit that can follow a fetch, and each stop names the failed
# fetch when one failed.
#
# There are THREE stops, and they say different things:
#
#   * THE BUDGET — CHART_HISTORY_MAX_DEPTH, an ABSOLUTE ceiling on the
#     depth of the JUDGED chain (the one measured_depth() reads: the
#     chain the GATE judges — a checkout whose HEAD carries a second
#     parent judges the merge result's FIRST parent (the target tip
#     the result was built from); otherwise the release line under the
#     ref the job fetched the target branch under
#     (refs/remotes/target/chart-target, CHART_TARGET_REF below); and
#     with no release line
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
#     count (history_objects) AND the chain the gate NAMED on its exit-3
#     answer (release-line: <ref>, #3199 — the release line it waits on,
#     its first parent on a merge result, or the pushed branch itself on
#     a release-line push) AND this checkout's own chain
#     (progress_signature). The loop deepens both
#     chains and the gate can be waiting on either, so no single one of
#     them says whether the round moved anything: a deepening that moves
#     the shared shallow boundary can grow a chain while the object
#     count stands still (the commits were in the pack already), and it
#     can shrink one chain's visible count while the other grows.
#
#   * THE RELEASE LINE UNREACHABLE — the line the gate compares with
#     cannot be read AND the fetch that brings it failed. No depth
#     brings a history that never arrives, so the loop stops at once
#     and names the ACCESS, not the depth. Whether the line is the
#     blocker is the GATE's published answer (`needs: line` with
#     `release-line: none`, #3199) — the loop does not re-derive the
#     carrier rule in shell: a line the gate resolves (the merge
#     result's first parent, the ref the job fetched the target branch
#     under, or the branch under its own name in the target project)
#     keeps this stop away, and a pipeline the gate would judge is
#     never red here.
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
# decimal, never octal: `08` is a valid digit string for the case above but
# not for bash arithmetic.
max=$((10#$max))
initial_depth=$((10#${CHART_HISTORY_DEPTH:-200}))

report_fetch_failure() {
  # The one cause a raised knob cannot mend: the history never arrives.
  # Both stops say so when the fetch that should have brought it failed.
  [ -n "${fetch_failure[target]:-}" ] || return 0
  echo "  The release line's fetch FAILED: ${fetch_failure[target]}. The history never arrives, whatever the depth: this cause is not the depth's, and raising CHART_HISTORY_MAX_DEPTH cannot mend it." >&2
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
  # Whether the LINE is carried — read from the GATE's published answer
  # (#3199), not re-derived in shell: the gate says `needs: line` (the
  # line is the wait) AND `release-line: none` (it resolved no line)
  # exactly when the line is not carried. Every other shape is carried:
  # a merge-result checkout makes the gate name HEAD^1, a
  # carried-but-cut line makes it name the ref — neither produces this
  # pair, so the merge-result carrier the shell used to re-derive here
  # is inherited from the gate's answer, and the two spellings of the
  # carrier rule (the drift #3199 records) cannot happen again. Before
  # any gate answer the line reads as carried: no answer is not a
  # verdict, and a pipeline the gate would judge must not be red here.
  if [ "${gate_needs_line:-0}" = 1 ] && [ -z "${gate_named_line:-}" ]; then
    return 1
  fi
  return 0
}

release_line_unreachable() {
  echo "the chart version gate could not read the release line, and the fetch that brings it failed: no depth of history will answer this change." >&2
  echo "  The line lives in the TARGET project, and this checkout cannot reach it; the gate needs the states that line holds to compare the version this change lands with the versions the line already spends." >&2
  echo "  The change's own range may be out of reach too, but the line is what the gate compares with, and no round can bring it." >&2
  echo "  The fix is the access, not the depth: raising CHART_HISTORY_MAX_DEPTH cannot mend a fetch that fails." >&2
  report_fetch_failure
  if fetch_failures_present; then
    echo "  A fetch FAILED during this run, so the history it carries never arrives whatever the depth: raising CHART_HISTORY_MAX_DEPTH cannot mend this cause either:" >&2
    report_fetch_failures
  fi
}

history_cannot_grow() {
  echo "the chart version gate could not read this change's commit range, and the deepening brought nothing new: the history cannot grow any more." >&2
  echo "  Neither the checkout's object count nor either chain the gate reads (the release line and this checkout's own) moved in the last round: the bound the gate waits for does not lie on this change's line at all, and no depth of history puts it there." >&2
  echo "  Raising CHART_HISTORY_MAX_DEPTH cannot help for that cause: it can only widen a deepening the budget already clips." >&2
  echo "  Check the fetch the job could make: the release line is fetched as $CHART_TARGET_REF from the target project, and this checkout's own chain from the commit the pipeline names." >&2
  report_fetch_failure
  if fetch_failures_present; then
    echo "  A fetch FAILED during this run, so the history it carries never arrives whatever the depth: raising CHART_HISTORY_MAX_DEPTH cannot mend this cause either:" >&2
    report_fetch_failures
  fi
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
# under — the release line the gate must have whole. OUTSIDE
# refs/remotes/origin/* on purpose (#3186): the origin namespace is what
# every wildcard fetch and runner checkout writes, so a fork's branch of
# the same name could occupy it and be read as the target's line. The
# gate reads the SAME name (TARGET_LINE_REF in chart-version-check.py) —
# keep the two literals identical.
CHART_TARGET_REF="refs/remotes/target/chart-target"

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
  # gate NAMED on its exit-3 answer (#3199) — no proxy chain the gate
  # never reads (the old fallback preferred the default branch's remote
  # tip, a chain the gate judged on no release-line push). Before any
  # gate answer the pre-answer default applies: the ref the job's fetch
  # block put the target branch under, else the default branch's remote
  # tip, else this checkout's own chain — the wildcard fetch grows the
  # default branch's tip (the feature-branch path's fetch brings every
  # branch tip), so a fetch that brought nothing shows up as a chain
  # that stands still.
  local ref
  if [ -n "${gate_named_line:-}" ]; then
    ref="$gate_named_line"
  elif ref_exists "$CHART_TARGET_REF"; then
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

answer_field() {
  # $1 = the field name (`needs` | `release-line`), $2 = the gate's
  # stdout. The value of the FIRST `field: value` line, or empty — a
  # gate that answered 0 or 1 printed no trailer (#3199).
  printf '%s\n' "$2" | awk -v field="$1" '$1 == field ":" { print $2; exit }'
}

# The gate's published answer for the CURRENT round (#3199): the ref it
# waits on (`release-line: <ref>`, empty here when it named none) and
# whether the line is the wait (`needs: line`). Consumed by
# judged_chain, release_chain_length and line_is_carried. Reset every
# round, before the gates run.
gate_named_line=""
gate_needs_line=0

# The lines releases are published from: the default branch, the PRD
# campaign line and the product release lines — ONE list, ONE owner
# (#3183, #3191): the chart:lint job's CHART_RELEASE_LINE_PATTERNS
# variable, which the gate (chart-version-check.py) reads for the
# JUDGMENT and this script reads for the FETCH PLAN:
#
#   * a line missing HERE costs the wildcard fetch on that line (a
#     download, never a verdict);
#   * a line missing in the GATE would be judged as a feature branch,
#     whose landing the gate cannot compare with anything — a MISSED
#     collision check.
# The fallback literal below (what runs when the knob is unset or
# empty) MUST equal the gate's DEFAULT_RELEASE_LINE_PATTERNS and the
# job's variable — test_the_release_line_lists_cannot_drift fails when
# the three drift. An EMPTY knob means the fallback, not an empty list:
# stripping the default lines would judge every push as a feature
# branch's. WHITESPACE-ONLY reads as empty too — the same reading the
# gate's release_line_patterns() applies, so a botched YAML block
# scalar cannot leave the two sides of the one-knob contract reading
# differently (the gate would keep the default lines while the fetch
# plan judged every push a feature branch's).
case "${CHART_RELEASE_LINE_PATTERNS:-}" in
  *[![:space:]]*)
    # At least one non-whitespace character: the knob is in effect.
    ;;
  *)
    CHART_RELEASE_LINE_PATTERNS="*/prd release/*"
    ;;
esac
# An ARRAY, not a word-split string: a word-split list is also
# pathname-expanded against the CURRENT directory, so a checkout holding
# a directory that matches '*/prd' or 'release/*' would silently replace
# the pattern with that directory's path and stop matching the branch.
# `read -a` performs no pathname expansion.
read -r -a RELEASE_LINE_GLOBS <<< "$CHART_RELEASE_LINE_PATTERNS"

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
  # The chain the gate must have WHOLE is the one it judges — the gate
  # NAMES it on every exit-3 answer (`release-line: <ref>`, #3199), and
  # the budget follows the published name: the budget and the gate's
  # refusal speak of the same history because it is the gate that named
  # it. The derivation below is only the PRE-ANSWER default (the first
  # budget check runs before any gate round): in a MERGED-RESULT
  # checkout the gate will name the merge result's FIRST parent — the
  # target tip the result was built from; on a merge-request pipeline,
  # the RELEASE LINE under the ref the job fetched it under. With the
  # repository's rebase merge method the checkout's HEAD is the rebased
  # SOURCE branch, and measuring that would let the budget run out while
  # the target's chain is still cut.
  #
  # The chain is NAMED HERE, in the parent shell: a command substitution
  # runs in a subshell, and a variable assigned inside one never
  # reaches the parent — the budget message then names the fallback
  # ("HEAD") while quoting the release line's depth.
  local ref="HEAD"
  if [ -n "${gate_named_line:-}" ]; then
    ref="$gate_named_line"
  elif is_merge_result; then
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
  #
  # The chain is $1 when named (the loop names the judged chain, and the
  # budget message quotes what it measured); bare, it is HEAD — the
  # shallow boundary every fetch of the plan shares: fetching a chain
  # connected to HEAD extends the count HEAD shows, so the budget cap in
  # fetch_within_budget reads the boundary the fetches move and a
  # round's fetches cannot overshoot the ceiling together.
  local chain="${1:-HEAD}"
  local count
  count="$(git rev-list --first-parent --count "$chain" 2>/dev/null)" || count=""
  case "$count" in
    '' | *[!0-9]*) echo "$initial_depth" ;;
    *) echo "$count" ;;
  esac
}

# --- The fetch plan: ONE owner for the job's fetches (#3198) -----------
#
# The chart:lint job's script used to carry its own copy of this
# recipe while the loop below carried another. The copies already
# differed (the job still ran the branch-tips wildcard on a push whose
# gate never reads the tips) and only the target fetch's failure was
# recorded, so a failed wildcard or $CI_COMMIT_SHA fetch was reported as
# "the history cannot grow". The initial phase and the loop now call
# the same helpers:
#
#   * the TARGET BRANCH (a merge request): deepened from its tip — the
#     diff base is an ancestor of that tip (it is the merge-base with
#     this change), so deepening the branch brings the base AND the
#     ancestry the diff-base range EXCLUDES. The branch is fetched BY
#     NAME because a fetch of a SHA walks that SHA's ancestry to the
#     REPOSITORY ROOT and brings the root's blobs with it (the largest
#     single blob is 33.5 MB; the bulk is history);
#   * every branch tip at the initial step (50, capped to the budget):
#     the fork-point scan's candidates — the branch path only needs
#     each candidate's fork point to resolve against the branch's own
#     (deepened) chain, and 50 covers that window;
#   * THIS checkout's own chain: the merge result is not one of
#     refs/heads/*, so the fetches above do not bring the merge result's
#     second-parent (source) chain. This fetch may legitimately fail (a
#     merge request from a fork: origin is the fork and CI_COMMIT_SHA is
#     the merge result minted in the target project — "not our ref"); it
#     is therefore allowed to fail, and the gate itself FAILS with the
#     remedy when the history it needs is missing.
#
# Every fetch records its own outcome in fetch_failure (keyed by chain):
# a fetch that FAILED is warned on immediately and summarized before every
# exit that can follow a fetch; at the budget stop it is named as a cause
# a raised knob cannot mend (the history never arrives).
declare -A fetch_failure=()

target_fetch_needed() {
  [ -n "${CI_MERGE_REQUEST_TARGET_BRANCH_NAME:-}" ]
}

commit_fetch_needed() {
  [ -n "${CI_COMMIT_SHA:-}" ]
}

clear_fetch_failure() {
  fetch_failure["$1"]=""
}

fail_fetch() {
  # $1 = chain key, $2 = what failed (never carries a URL with the token)
  fetch_failure["$1"]="$2"
  echo "warning: $2" >&2
}

report_fetch_failures() {
  local chain
  for chain in target tips commit; do
    if [ -n "${fetch_failure[$chain]:-}" ]; then
      echo "    - ${fetch_failure[$chain]}" >&2
    fi
  done
}

fetch_failures_present() {
  local chain
  for chain in target tips commit; do
    if [ -n "${fetch_failure[$chain]:-}" ]; then
      return 0
    fi
  done
  return 1
}

warn_fetch_failures() {
  # $1 = why the script is exiting; print the recorded failures, if any.
  if fetch_failures_present; then
    echo "warning: a fetch FAILED during this run ($1):" >&2
    report_fetch_failures
  fi
}

# The fetch helpers below carry no applicability guard of their own: they
# are called only through fetch_within_budget (and fetch_plan), which
# checks the chain's predicate and caps the request to the remaining
# history budget before calling them.
fetch_target() {
  local depth="$1"
  local target="${CI_MERGE_REQUEST_TARGET_BRANCH_NAME:-}"
  # The refspec writes the TARGET branch under the job's OWN namespace
  # (CHART_TARGET_REF) — outside refs/remotes/origin/* (#3186), the
  # namespace every wildcard fetch and runner checkout writes, so no
  # fork-owned branch of the same name can be mistaken for the target.
  local refspec="+refs/heads/$target:$CHART_TARGET_REF"
  clear_fetch_failure target
  if [ -n "${CI_MERGE_REQUEST_PROJECT_PATH:-}" ] && [ "${CI_MERGE_REQUEST_PROJECT_PATH}" != "${CI_PROJECT_PATH:-}" ]; then
    # The MR's TARGET project, which is a DIFFERENT project exactly when
    # the pipeline RUNS in the fork (a detached MR pipeline) — the one
    # case where origin does not hold the diff base: the INVARIANT is
    # that CI_MERGE_REQUEST_PROJECT_PATH is the MR's TARGET project and
    # CI_PROJECT_PATH the project the pipeline RUNS in. When they are
    # equal (a same-project MR, or a fork MR whose pipelines run in the
    # target) origin already holds the base and the target project is
    # not consulted. The target is fetched anonymously first (a public
    # target needs no credential), then with the job token: that token's
    # reach is the target's inbound job-token allowlist, and it is the
    # FORK's token when the pipeline runs in the fork, so it only works
    # when the target allowlists the fork's project. A private target
    # that refuses both fetches leaves the line simply not carried: the
    # failure is recorded, and the gate keeps asking (the no-progress
    # stop reds the job naming the cause). There is NO origin fallback:
    # origin is the FORK in this branch, and a branch of the same name
    # in the fork is a DIFFERENT branch — a successful fallback would
    # put the fork's chain under the target ref, and this gate READS
    # that ref (the release-line comparison), so the verdict would be
    # over the fork's line (#3186 records the old fallback as the gap it
    # was; the fallback is removed now that a gate reads the ref).
    # The TARGET project is the authority for the target branch, and
    # it comes FIRST when the pipeline runs in a fork: origin is the fork
    # there, and a branch of the same name in the fork is a DIFFERENT
    # branch — fetching it from origin would put the fork's chain under
    # the target's ref, and the chain that holds the diff base would
    # never be the one deepened.
    #
    # Every expansion is guarded: under `set -u` an unset CI_SERVER_URL
    # would abort the script before the failure could be named, and the
    # message names the PROJECT, not the URLs (the token URL carries the
    # job token, and a token in a CI log is a leak).
    local target_url="${CI_SERVER_URL:-}/${CI_MERGE_REQUEST_PROJECT_PATH}.git"
    local target_url_token="https://gitlab-ci-token:${CI_JOB_TOKEN:-}@${CI_SERVER_HOST:-}/${CI_MERGE_REQUEST_PROJECT_PATH}.git"
    if git fetch --quiet "$depth" "$target_url" "$refspec" \
      || git fetch --quiet "$depth" "$target_url_token" "$refspec"; then
      return 0
    fi
    fail_fetch target "the target branch ${target} could not be fetched from the target project ${CI_MERGE_REQUEST_PROJECT_PATH}"
  else
    if ! git fetch --quiet "$depth" origin "$refspec"; then
      fail_fetch target "the target branch ${target} could not be fetched from origin"
    fi
  fi
}

wildcard_fetch_needed() {
  # Every branch tip serves the fork-point scan, which only a branch
  # pipeline reads. A merge request pipeline works from the diff base
  # and HEAD^2; a push to a RELEASE LINE derives its range from the
  # push itself (#3125) and skips the scan. This fetch is the job's
  # biggest download (every branch of the repository), so it is skipped
  # wherever nothing reads the tips.
  if [ -n "${CI_MERGE_REQUEST_DIFF_BASE_SHA:-}" ] \
    || [ -n "${CI_MERGE_REQUEST_TARGET_BRANCH_NAME:-}" ]; then
    return 1
  fi
  if [ -z "${CHART_BASE_REF:-}" ] && [ -n "${CI_COMMIT_BRANCH:-}" ] \
    && is_release_line "${CI_COMMIT_BRANCH:-}"; then
    return 1
  fi
  return 0
}

fetch_branch_tips() {
  local depth="$1"
  clear_fetch_failure tips
  if ! git fetch --quiet "$depth" origin "+refs/heads/*:refs/remotes/origin/*"; then
    fail_fetch tips "the branch tips could not be fetched from origin"
  fi
}

fetch_commit() {
  local depth="$1"
  clear_fetch_failure commit
  if ! git fetch --quiet "$depth" origin "$CI_COMMIT_SHA"; then
    fail_fetch commit "this checkout's commit ${CI_COMMIT_SHA} could not be fetched from origin"
  fi
}

fetch_within_budget() {
  # One fetch of a phase (initial OR loop round), capped to what is LEFT
  # of CHART_HISTORY_MAX_DEPTH. `--deepen=N` ADDS N commits, it does not
  # cap the total at N, and the fetches of one phase can share a shallow
  # boundary (a merge request's target branch is an ancestor of HEAD;
  # target and commit fetches both advance it), so fetching each chain
  # with the full depth could overshoot the ceiling. Measure before each
  # fetch and ask for no more than the remaining budget; no remaining
  # budget (or a zero request) skips the fetch.
  # $1 = fetch function, $2 = requested depth, $3 = applicability
  # predicate, $4 = the chain the cap measures (default HEAD — the
  # boundary the fetches share; a loop round names the judged chain for
  # the TARGET fetch: the line is the ceiling's subject, and a disjoint
  # target boundary is not covered by the HEAD cap).
  local fetch_fn="$1"
  local requested="$2"
  local needed="$3"
  local cap_chain="${4:-HEAD}"
  "$needed" || return 0
  if [ "$requested" -le 0 ]; then
    return 0
  fi
  local remaining
  remaining=$((max - $(measured_depth "$cap_chain")))
  if [ "$remaining" -le 0 ]; then
    return 0
  fi
  if [ "$requested" -gt "$remaining" ]; then
    requested="$remaining"
  fi
  "$fetch_fn" "--deepen=$requested"
}

fetch_plan() {
  # The fetch plan, in order: the target branch, the branch tips, this
  # checkout's own commit. Both the initial phase and every loop round
  # call this one function so the chain set, order, applicability and
  # budget cap cannot drift between them. $4 = the judged chain: when
  # named, the TARGET fetch's cap measures it (see fetch_within_budget).
  local target_depth="$1"
  local tips_depth="$2"
  local commit_depth="$3"
  local cap_chain="${4:-}"
  fetch_within_budget fetch_target "$target_depth" target_fetch_needed "${cap_chain:-HEAD}"
  fetch_within_budget fetch_branch_tips "$tips_depth" wildcard_fetch_needed
  fetch_within_budget fetch_commit "$commit_depth" commit_fetch_needed
}

# Before any fetch: the line the gate waits on may already be deeper
# than the whole budget (a checkout carrying the release line whole, on
# a knob sized for a smaller line). No deepen can mend that — the loop
# says so before the initial phase moves anything.
measured_chain="$(judged_chain)"
fetched_depth="$(measured_depth "$measured_chain")"
if [ $((fetched_depth + step)) -gt "$max" ]; then
  budget_exhausted
  exit 1
fi

# The initial fetch phase: what the job's script used to fetch.
# The base's presence comes from the UNION of these fetches, not from
# any one of them: each covers a different window, and the gate's range
# needs the base AND the ancestry it excludes.
fetch_plan "$initial_depth" "$step" "$initial_depth"

while :; do
  # Two chart releases ship their own HelmRelease now: the umbrella and
  # the identity-assets chart (#3061). Each is gated against its OWN
  # watched paths (the identity release does not install what the
  # umbrella installs, so its changes demand no umbrella bump), and the
  # loop deepens while EITHER range is out of reach.
  #
  # The outputs are CAPTURED and echoed, so the trailer the gate prints
  # on exit 3 (#3199) can be parsed while the operator still reads the
  # verdicts in order.
  gate_named_line=""
  gate_needs_line=0
  status_u=0
  gate_out_u="$(python3 "$GATE" charts/genieai-umbrella)" || status_u=$?
  echo "$gate_out_u"
  status_i=0
  gate_out_i="$(python3 "$GATE" charts/genieai-identity-assets)" || status_i=$?
  echo "$gate_out_i"
  # The published answer, per release: `needs: range|line` and
  # `release-line: <ref>|none`. Either gate naming a line publishes the
  # line for the whole round; either gate waiting on the line makes the
  # line the round's need.
  for out in "$gate_out_u" "$gate_out_i"; do
    line_named="$(answer_field release-line "$out")"
    if [ -n "$line_named" ] && [ "$line_named" != none ] && [ -z "$gate_named_line" ]; then
      gate_named_line="$line_named"
    fi
    if [ "$(answer_field needs "$out")" = line ]; then
      gate_needs_line=1
    fi
  done
  for st in "$status_u" "$status_i"; do
    if [ "$st" -ne 3 ] && [ "$st" -ne 0 ]; then
      warn_fetch_failures "the gate returned exit $st"
      exit "$st"
    fi
  done
  if [ "$status_u" -ne 3 ] && [ "$status_i" -ne 3 ]; then
    warn_fetch_failures "the gates still answered"
    exit 0
  fi
  # The counter follows what the fetches APPLIED — measured, not
  # accumulated (see the header). A counter that read less than the job
  # fetched would let the bound pass while the history grew past it; one
  # that read more quits while the budget is unspent. TWO measures, two
  # questions: the shared boundary (HEAD) is the one the fetches move —
  # the stop asks it whether the next step still fits the ceiling; the
  # judged chain is the one the gate waits on — the stop asks it too, so
  # a line the ceiling cannot cover stops at once instead of spending
  # rounds on a checkout whose own boundary still has room. The message
  # quotes the judged chain: it names the depth the GATE needs.
  measured_chain="$(judged_chain)"
  fetched_depth="$(measured_depth "$measured_chain")"
  head_depth="$(measured_depth)"
  # A release line that lives in ANOTHER project (a fork pipeline) and
  # whose fetch failed cannot be brought by any round: the origin here
  # is the fork, and the line's own project is what holds it — no depth
  # of history will answer this change, and every further round would
  # download history that cannot mend the cause. Two refinements:
  # a same-project fetch is another matter (origin IS that project, and
  # a later round may repair it — its failure is named at the stop the
  # budget reaches); and when the budget BINDS (the next step no longer
  # fits the ceiling) the budget stop is the more complete answer — it
  # names the depth AND the failed fetch. The stop asks whether the line
  # is CARRIED, not whether one ref exists: a checkout whose HEAD
  # carries a second parent carries the line in its first parent, and
  # the gate judges that (see line_is_carried).
  if [ -n "${fetch_failure[target]:-}" ] && ! line_is_carried \
      && ! in_target_project && [ $((head_depth + step)) -le "$max" ]; then
    release_line_unreachable
    exit 1
  fi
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
  # is that step, clipped to the budget left — by either measure (the
  # shared boundary the fetches move, and the judged chain the gate
  # waits on; the ceiling's subject is the line, and a round clipped to
  # the boundary's room alone could still leave the line's root inside
  # an unspent budget). The budget's CEILING is not a multiple of the
  # step: the last step before the ceiling can overshoot it by far more
  # than the remaining budget — and a step refused for overshooting
  # would leave the budget UNSPENT at the depth the gate needs (the PRD
  # line sits at 2179 first-parent commits, the ceiling at 4000). The
  # clipped round lands ON the ceiling; a zero remainder is the stop —
  # the budget is spent, and the fetches that did run are the account.
  deepen="$step"
  if [ $((head_depth + deepen)) -gt "$max" ]; then
    deepen=$((max - head_depth))
  fi
  if [ $((fetched_depth + deepen)) -gt "$max" ]; then
    deepen=$((max - fetched_depth))
  fi
  if [ "$deepen" -le 0 ]; then
    budget_exhausted
    if fetch_failures_present; then
      echo "  A fetch FAILED during this run, so the history it carries never arrives whatever the depth: raising CHART_HISTORY_MAX_DEPTH cannot mend this cause either:" >&2
      report_fetch_failures
    fi
    exit 1
  fi
  # Deepen the chains the fetch plan fetched — the target branch's chain
  # (the diff base sits in it, and for a merge request from a fork that
  # chain lives in the TARGET project, not in origin), the branch tips
  # when the fork-point scan reads them (skip rules in
  # wildcard_fetch_needed), and this checkout's own chain (the merge
  # result's second parent, or the pushed commit on a default-branch
  # pipeline). Deepening a chain the plan never fetched would move no
  # history the gate reads. Each fetch is capped to the remaining budget
  # (fetch_within_budget): the fetches of a round can share HEAD's shallow
  # boundary, and two full steps would overshoot CHART_HISTORY_MAX_DEPTH.
  # The target fetch's cap measures the judged chain — the ceiling's
  # subject (see fetch_within_budget).
  fetch_plan "$deepen" "$deepen" "$deepen" "$measured_chain"
  step=$((step * 2))
done
