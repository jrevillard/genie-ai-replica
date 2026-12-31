#!/usr/bin/env bash
# The chart:lint job's chart-version gate runner.
#
# The gate (chart-version-check.py) judges a chart change against the
# release line it lands on: a version number the line already spends must
# not name this change's chart content a second time. That judgment needs
# the release line WHOLE, so the job checks out the whole history
# (GIT_DEPTH: "0" in .gitlab-ci.yml): the lines grow with every commit on
# them, and no bounded depth holds them forever. The adaptive deepening
# this script used to own, and the depth knob it bounded, are gone — the
# deepen almost always reached the line's root, which is the whole
# history anyway.
#
# What is left is the ONE fetch the runner's checkout cannot make: in a
# FORK pipeline 'origin' is the fork, and the release line lives in the
# TARGET project. That branch is fetched whole into the job's own ref
# namespace (CHART_TARGET_REF below, outside refs/remotes/origin/* — a
# fork-owned branch of the same name must not be read as the target's
# line, #3186). In the SAME project no fetch happens: the checkout
# already carries the line whole — the merge result's first parent in a
# merged-result checkout, the branch under origin's own name otherwise
# (the gate's target_branch_tip) — so there is nothing to fetch.
#
# Then the gate runs once per chart release (the umbrella and the
# identity-assets chart, #3061) and the job fails when a release's gate
# answers anything but a pass. Each verdict is echoed in turn, so a
# machine-readable trailer (the GATE's last two stdout lines) ends that
# verdict — it need not end the job's output.
#
# The gate's fork-point scan (the branch pipeline's path) reads the
# checkout's refs/remotes/origin/* — the branches' tips — and a checkout
# WITHOUT them falls back to the last two chart-touching commits of HEAD,
# which may be the change's own commits rather than the parent's pair.
# The job's checkout carries them: GIT_DEPTH: "0" clones every branch of
# the project (the job's own variables block), and the suite pins the
# scan's dependence on those refs (the stacked-branch fixture fails
# without them).
#
# Usage (the chart:lint job, from the repository root):
#   bash scripts/ci/chart-lint-check.sh
# Env: CI_* as the runner provides. Exit codes: 0 = both gates passed;
#      the gate's own exit code otherwise — 1 = a failed verdict or a
#      history the gate could not read, 3 = the release line is not
#      carried by this checkout (a failed target fetch aborts here,
#      before any gate runs; the gate's own exit code otherwise).

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GATE="$SCRIPT_DIR/chart-version-check.py"

# The gate's pathspecs (the watched chart paths) are relative to the
# process CWD, and the verdict is about the tree THIS SCRIPT was taken
# from: run from an unrelated repository, the CWD's pathspecs would
# match nothing and the gate would answer "no chart history to compare —
# nothing to check" — a green verdict about a chart the gate never
# looked at. The script therefore anchors on its own tree, whatever the
# CWD it was invoked from.
ROOT="$(git -C "$SCRIPT_DIR/../.." rev-parse --show-toplevel 2>/dev/null || true)"
if [ -z "$ROOT" ]; then
  # Not a git checkout: the tree this script was taken from.
  ROOT="$SCRIPT_DIR/../.."
fi
cd "$ROOT"
# The ref the gate reads the release line under — the SAME name the gate
# carries (chart-version-check.py's TARGET_LINE_REF).
CHART_TARGET_REF="refs/remotes/target/chart-target"

# The chart releases the job asks the gate about — one per release: the
# umbrella and the identity-assets chart (#3061). Each is gated against
# its OWN watched paths (the identity release does not install what the
# umbrella installs, so its changes demand no umbrella bump); the GATE
# owns those paths (chart-version-check.py's WATCH_SETS), and the suite
# pins this list to the gate's.
CHARTS=(charts/genieai-umbrella charts/genieai-identity-assets)

# What the target fetch failed to bring, when it failed. A failed fetch
# is FATAL (#3319): the line never arrives, and no history mends that —
# the script aborts (exit 3, the release line is not carried) BEFORE the
# gates run, naming the cause. The gate's own answer never runs over a
# checkout that does not carry the line it judges over.
target_fetch_failure=""

# Whether this pipeline runs in the merge request's TARGET project — so
# 'origin' IS the target project's remote. The GATE owns this rule
# (chart-version-check.py's in_target_project); the copy here is the
# same rule, and the suite pins the two together.
in_target_project() {
  local target_project="${CI_MERGE_REQUEST_PROJECT_PATH:-}"
  if [ -z "$target_project" ]; then
    # No target project named: the pipeline's own project is the
    # target's.
    return 0
  fi
  local project="${CI_PROJECT_PATH:-}"
  # Fail CLOSED, like the gate does: a target project named and a
  # project that is not it is the fork case, whatever the runner left
  # unset.
  [ -n "$project" ] && [ "$target_project" = "$project" ]
}

fetch_target() {
  local target="${CI_MERGE_REQUEST_TARGET_BRANCH_NAME:-}"
  [ -n "$target" ] || return 0
  # The SAME project needs NO fetch: the checkout already carries the
  # line whole (GIT_DEPTH: "0") — the merge result's first parent in a
  # merged-result checkout, the branch under origin's own name
  # otherwise (chart-version-check.py's target_branch_tip).
  if in_target_project; then
    return 0
  fi
  # The MR's TARGET project, which is a DIFFERENT project exactly when
  # the pipeline RUNS in the fork (a detached MR pipeline) — the one
  # case where origin does not hold the release line. The target is
  # fetched anonymously first (a public target needs no credential),
  # then with the job token: that token's reach is the target's inbound
  # job-token allowlist, and it is the FORK's token when the pipeline
  # runs in the fork, so it only works when the target allowlists the
  # fork's project. A private target that refuses both fetches leaves
  # the line simply not carried: the script aborts before the gates
  # (exit 3), naming the cause (#3319). There is NO origin fallback here:
  # origin is the FORK in this branch, and a branch of the same name in
  # the fork is a DIFFERENT branch — a successful fallback would put
  # the fork's chain under the target ref, and the gate READS that ref
  # (the release-line comparison), so the verdict would be over the
  # fork's line (#3186).
  #
  # The refspec writes the TARGET branch under the job's OWN namespace —
  # outside refs/remotes/origin/* (#3186), the namespace the runner's
  # checkout writes, so no fork-owned branch of the same name can be
  # mistaken for the target's line.
  #
  # Every expansion is guarded: under `set -u` an unset CI_SERVER_URL
  # would abort the script before the failure could be named, and the
  # message names the PROJECT, not the URLs (the token URL carries the
  # job token, and a token in a CI log is a leak).
  local refspec="+refs/heads/$target:$CHART_TARGET_REF"
  local target_url="${CI_SERVER_URL:-}/${CI_MERGE_REQUEST_PROJECT_PATH}.git"
  local target_url_token="https://gitlab-ci-token:${CI_JOB_TOKEN:-}@${CI_SERVER_HOST:-}/${CI_MERGE_REQUEST_PROJECT_PATH}.git"
  if git fetch --quiet "$target_url" "$refspec" \
    || git fetch --quiet "$target_url_token" "$refspec"; then
    return 0
  fi
  target_fetch_failure="the target branch ${target} could not be fetched from the target project ${CI_MERGE_REQUEST_PROJECT_PATH}"
  echo "warning: ${target_fetch_failure}" >&2
}

fetch_target

# A failed target fetch is fatal (#3319): the release line is not
# carried and no history mends it, so the gates would judge — or refuse
# — over a checkout that does not carry what they judge over. Abort
# BEFORE invoking the gate, naming the cause; the gate never runs.
if [ -n "$target_fetch_failure" ]; then
  echo "the release line is not carried by this checkout: a fetch FAILED during this run:" >&2
  echo "    - ${target_fetch_failure}" >&2
  exit 3
fi

# The gate is asked once per chart release (CHARTS above) and the job
# fails on the first answer that is not a pass.
status=0
for chart in "${CHARTS[@]}"; do
  st=0
  gate_out="$(python3 "$GATE" "$chart")" || st=$?
  echo "$gate_out"
  if [ "$st" -ne 0 ] && [ "$status" -eq 0 ]; then
    status="$st"
  fi
done

if [ "$status" -ne 0 ]; then
  exit "$status"
fi
exit 0
