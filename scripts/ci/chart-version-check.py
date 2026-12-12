#!/usr/bin/env python3
"""The chart's version must move with the chart's content.

Why this exists
---------------
The deploy repo's overlay names the chart it installs
(`spec.chart.spec.version`), and that name is the deploy repo's LABEL of
what the cluster runs: a reader of the overlay sees which chart release is
deployed. A chart change that leaves the label behind names a release the
cluster is not running.

What the version is NOT, for this deployment: Flux does not reconcile on
it. The HelmRelease CRD says the field is "ignored for charts from
v1.GitRepository and v1beta2.Bucket sources" (helm-controller v1.1.0),
and the install decision is the SOURCE's artifact digest — the chart's
GitRepository tracks the branch tip, so a push reaches the cluster with
or without a bump. The rule is a convention this gate makes enforceable,
not a mechanism Flux enforces.

140 of the branch's ~310 chart-touching commits changed the chart's
content without moving the version before this gate existed (adjacent
pairs, measured 2026-10-28).

What is checked
---------------
The last two commits of THIS CHANGE that touched the charts. If the
content changed between them, the umbrella's Chart.yaml version must have
moved too. Two derivations matter:

  * WHICH commits. An MR pipeline checks out the merge result, whose
    history interleaves the target branch's commits with this change's:
    "the two most recent by date" can then be one from each side, and an
    unrelated bump on the other side launders an unbumped change here.
    The diff base (CI_MERGE_REQUEST_DIFF_BASE_SHA, set in every MR
    pipeline) pins the comparison to this change's own commits.
  * WHICH paths. The library chart charts/genieai-common renders INTO the
    umbrella's output, so a library-only fix changes what the umbrella
    installs while leaving the umbrella's version where it was — the
    overlay would name a release whose content is not the one in the
    cluster. The assets chart charts/genieai-assets rides along the same
    way: it is a CARGO dependency whose files/ (the realm, the Keycloak
    theme tarball, the Grafana dashboards) are rendered by the umbrella
    through .Subcharts.genieai-assets.Files and travel with the release,
    so an assets-only change is also a change to what the umbrella
    installs. All three chart directories are watched; only the
    umbrella's Chart.yaml is exempt (it is the version itself).

Usage: scripts/ci/chart-version-check.py [chart-path]
       CHART=charts/genieai-umbrella scripts/ci/chart-version-check.py
"""

import os
import subprocess
import sys

import yaml

DEFAULT_CHART = "charts/genieai-umbrella"
# The library chart renders into the umbrella's output; a change here is
# a change to what the umbrella installs. The assets chart rides with the
# release (its files/ are rendered by the umbrella), so it counts too.
WATCHED = (DEFAULT_CHART, "charts/genieai-common", "charts/genieai-assets")

# The gate's own "I could not read the history" answer. It is NOT the
# definitive "this change carries no chart commit" (None): a gate that
# knows it checked nothing must not answer PASS, because the job that
# owns the contract would launder a missing version bump into a green
# pipeline.
UNREADABLE = object()


def git(*args):
    """(returncode, stdout) for one git invocation.

    The output is decoded leniently: git echoes a malformed byte on
    stderr (a corrupt .git/shallow: "fatal: bad shallow line"), and a
    strict decode would raise out of this helper — killing the gate
    with a traceback instead of a verdict.
    """
    proc = subprocess.run(["git"] + list(args), capture_output=True)
    return proc.returncode, proc.stdout.decode("utf-8", "replace").strip()


def history_bound():
    """The depth the job's history fetch reached, named with its knob.

    The CI job exports it (CHART_HISTORY_DEPTH) because the bound is the
    operator's sizing knob; naming the variable AND its value in the
    failure makes the remedy self-sufficient — the reader knows which
    knob to raise without opening the job config.
    """
    depth = os.environ.get("CHART_HISTORY_DEPTH")
    return f"CHART_HISTORY_DEPTH={depth}" if depth else "the job's fetch bound"


def chart_version(ref, chart):
    """The version declared in <ref>:<chart>/Chart.yaml, or None."""
    rc, out = git("show", f"{ref}:{chart}/Chart.yaml")
    if rc != 0:
        return None
    return (yaml.safe_load(out) or {}).get("version")


def branch_fork_point():
    """The merge-base of HEAD with the branch it was forked from.

    A branch pipeline carries no MR context, so no CI variable names the
    parent branch. The checkout does carry the remote branches' tips, and
    the parent is the one whose fork point is the CLOSEST: its merge-base
    with HEAD is the candidate commit no other candidate is newer than
    (every other candidate is an ancestor of it — a branch stacked on a
    non-default parent, a hotfix off a release branch, has its default-
    branch fork point BELOW the parent's tip). Merging against
    `origin/main` instead resolves to the DEFAULT branch's fork point
    (#2396), and the range then swallows the whole parent stack: the gate
    judges chart pairs this change never made.

    Candidates whose merge-base is HEAD itself (the branch pushed to its
    own remote ref) are skipped before the merge-base is computed — the
    tip is read from for-each-ref directly. Incomparable candidates (a
    lineage merged in sideways, a sibling that forked mid-history)
    prefer the one on HEAD's FIRST-parent chain: a fork point is where
    the branch's own line diverges, and a merged-in lineage enters
    through a second parent — its tip is not a fork point. Candidates
    still tied after that break on the newest commit date. When no
    remote ref yields a usable base — a checkout without remote refs —
    `origin/main` is the fallback: for every branch it actually fits,
    it IS the parent.

    Returns None when even the fallback has no usable base (the caller's
    last-resort path).
    """
    _, head = git("rev-parse", "HEAD")
    candidates = set()
    rc, refs = git(
        "for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes/origin/"
    )
    if rc == 0:
        for line in refs.split("\n"):
            tip, _, ref = line.partition(" ")
            if not ref or ref.endswith("/HEAD") or tip == head:
                continue
            rc, base = git("merge-base", "HEAD", ref)
            if rc == 0 and base and base != head:
                candidates.add(base)
    if not candidates:
        rc, base = git("merge-base", "HEAD", "origin/main")
        if rc == 0 and base and base != head:
            candidates.add(base)
    if not candidates:
        return None
    maximal = [
        sha
        for sha in candidates
        if not any(
            other != sha and git("merge-base", "--is-ancestor", sha, other)[0] == 0
            for other in candidates
        )
    ]
    if len(maximal) > 1:
        # The chain walk is bounded; a candidate that sits deeper past
        # the bound is invisible to it, and selection then falls to the
        # on-chain filter — and to the date tie-break below when no
        # candidate is on the chain.
        rc, chain = git("rev-list", "--first-parent", "--max-count=200", "HEAD")
        if rc == 0 and chain:
            chain_set = set(chain.split("\n"))
            on_chain = [sha for sha in maximal if sha in chain_set]
            if on_chain:
                maximal = on_chain
    if len(maximal) > 1:
        maximal.sort(
            key=lambda sha: git("show", "-s", "--format=%ct", sha)[1] or "0",
            reverse=True,
        )
    return maximal[0]


def ancestry_cut(sha):
    """True when the commit's own ancestry is cut short (a shallow root).

    The diff-base range EXCLUDES the base's ancestors. When that set is
    cut, the exclusion the range assumes is not the one the checkout can
    prove: git treats a shallow root as parentless, so what the range
    really contains depends on the fetch window rather than on the
    history. The gate cannot certify such a range and refuses it.

    This is a NET, not a verdict on a measured leak: in the fetch
    shapes measured on this repository (the base grafted at depth 1,
    with the checkout's chain deepened to the fork point and past it),
    git drops the base from .git/shallow as soon as a fetch brings its
    parents, and the range stayed exactly the change's own commits. The
    reachable failure of a truncated base is its ABSENCE — the range
    read fails and the gate is loud.
    """
    rc, path = git("rev-parse", "--git-path", "shallow")
    if rc != 0 or not path:
        return False
    try:
        # errors="replace": the file holds hex, but a byte that is not
        # UTF-8 must not make this function raise — a gate that dies on
        # a malformed file has no verdict to give.
        with open(path, encoding="utf-8", errors="replace") as handle:
            lines = [line.strip().lower() for line in handle]
    except FileNotFoundError:
        # No shallow boundary at all: nothing is cut.
        return False
    except OSError:
        # Unreadable: the boundary is unknown, so the range cannot be
        # certified — the conservative answer is LOUD.
        return True
    if any("�" in line for line in lines):
        # A line git could not parse: the shallow boundary is unknown,
        # so the exclusion set cannot be certified — loud, not a verdict
        # on a range the gate cannot vouch for.
        return True
    roots = set(lines)
    # The base arrives as a full SHA from the pipeline, but the
    # comparison is done on the RESOLVED commit (and case-folded): a
    # non-canonical SHA would otherwise slip past the guard silently.
    rc, full = git("rev-parse", "--verify", f"{sha}^{{commit}}")
    candidate = (full if rc == 0 and full else sha).strip().lower()
    return candidate in roots


def chart_commits():
    """The chart-touching commits of THIS change, newest first.

    No merge commits: an MR pipeline checks out a merge result whose tree
    IS the branch's, so the merge commit would always look like an
    unbumped change. The log is bounded where it can be, so the gate does
    not materialize the branch's whole chart history to read two SHAs.

    Returns None when a range that IS this change (the diff-base range
    or the merge-base range) was consulted and holds zero chart commits —
    a definitive answer the caller must report as such, not a reason to
    look at older history. Returns UNREADABLE when not even the last
    resort could be read: the gate knows it checked nothing.
    """
    base = os.environ.get("CI_MERGE_REQUEST_DIFF_BASE_SHA")
    if base:
        if ancestry_cut(base):
            # The base's own ancestry is cut: the exclusion the range
            # assumes is not one the checkout can prove, so the gate
            # cannot certify what the range would contain.
            return UNREADABLE
        # A merged-result checkout's HEAD is the merge commit: first
        # parent the target branch, second parent THIS change. Walking
        # from HEAD^2 keeps the comparison inside this change's own
        # commits — without it the target branch's chart commits sit in
        # the same range, and an unrelated bump there launders an
        # unbumped change here.
        rc, tip = git("rev-parse", "--verify", "HEAD^2")
        head = tip if rc == 0 and tip else "HEAD"
        rc, out = git(
            "log", "--no-merges", "--format=%H", f"{base}..{head}", "--", *WATCHED
        )
        if rc != 0:
            # The range that IS this change could not be read: the
            # checkout does not carry the history it needs (a shallow
            # clone, a grafted commit, a range longer than the fetched
            # depth, a diff base that lives in another project — a
            # merge request from a fork). Falling through to the
            # fork-point range would judge a DIFFERENT pair of commits
            # — the cross-branch laundering this path exists to prevent
            # — so the gate says it checked nothing and FAILS.
            return UNREADABLE
        # Zero chart commits in the diff-base range IS the answer
        # (#2375): falling through to the merge-base range would
        # compare OLDER chart commits the change never touched and
        # print a branch-scoped verdict as if it validated this
        # change.
        return out.split("\n") if out else None
    # No MR base: a branch pipeline. The comparison must still stay
    # inside THIS branch's commits. HEAD's history on a DIVERGED branch
    # carries the shared base's commits too, and "the last two
    # chart-touching commits of HEAD" can then be one branch commit and
    # one from the other side — the exact laundering the MR path above
    # exists to prevent (a bump on the other side makes an unbumped
    # change here read as bumped). The fork point of the branch's own
    # parent is that boundary — the DEFAULT branch's fork point would
    # swallow a non-default parent's whole stack (#2396).
    base = branch_fork_point()
    if base:
        rc, log = git(
            "log", "--no-merges", "--format=%H", f"{base}..HEAD", "--", *WATCHED
        )
        if rc == 0:
            # Zero chart commits in the merge-base range IS the answer
            # (#2381), the same shape as the diff-base range above: the
            # branch's older chart commits are already in its parent, so
            # comparing them would judge a pair this change never
            # touched.
            return log.split("\n") if log else None
    # No fork point either (a shallow checkout without remote refs) —
    # or HEAD is already the tip of every remote branch it descends
    # from (the push to the default branch itself, or a fully-merged
    # branch being re-pushed): there the merge-base range is empty BY
    # CONSTRUCTION and says nothing about the push, so the last two
    # chart commits of HEAD are exactly the pair the gate must judge.
    # Weaker than a bounded range, but the gate still compares two
    # commits of THIS history rather than nothing.
    rc, out = git("log", "--no-merges", "-2", "--format=%H", "--", *WATCHED)
    if rc != 0:
        # Not even the last resort could be read: the gate knows it
        # checked nothing, and that is a FAILURE, not an answer.
        return UNREADABLE
    return out.split("\n") if out else []


def main():
    chart = (
        sys.argv[1]
        if len(sys.argv) > 1
        else os.environ.get("CHART", DEFAULT_CHART)
    )
    commits = chart_commits()
    if commits is UNREADABLE:
        print(
            "FAIL: the chart history this change lives in could not be read — "
            "the gate checked nothing.\n"
            "  A checkout without that history (a shallow clone, a grafted "
            f"commit, a diff base in another project, a range longer than "
            f"{history_bound()}) turns this check into a no-op, and a green "
            "pipeline would launder a missing version bump.\n"
            "  The chart:lint job fetches a bounded history before this step; "
            "a range that outgrows that bound needs the bound raised — run "
            "the gate on a full checkout to see the real verdict."
        )
        return 1
    if commits is None:
        print("no chart commits in this change — nothing to check")
        return 0
    if not commits:
        print("no chart history to compare — nothing to check")
        return 0
    newest = commits[0]
    # With a single chart commit in this change, the state before it is
    # its parent — which may predate the diff base, and is exactly the
    # state the change starts from.
    single = len(commits) == 1
    previous = newest + "^" if single else commits[1]
    previous_label = f"the parent of {newest[:8]}" if single else commits[1][:8]

    rc, changed = git("diff", "--name-only", f"{previous}..{newest}", "--", *WATCHED)
    if rc != 0:
        print(
            "FAIL: the chart history could not be diffed — the gate checked "
            "nothing.\n"
            f"  {previous_label} -> {newest[:8]} is not a readable range.\n"
            "  A checkout without the history (a shallow clone, a grafted "
            f"commit, a range longer than {history_bound()}) turns this "
            "check into a no-op, and a green pipeline would launder a "
            "missing version bump. The chart:lint job fetches a bounded "
            "history before this step; run the gate on a full checkout to "
            "see the real verdict."
        )
        return 1
    content = [
        name
        for name in changed.split("\n")
        if name and name != f"{chart}/Chart.yaml"
    ]
    if not content:
        print(
            f"the last chart change ({newest[:8]}) touched no content — "
            "the version need not move"
        )
        return 0

    old = chart_version(previous, chart)
    new = chart_version(newest, chart)
    if old == new:
        print(
            f"FAIL: the chart's content changed without a version bump.\n"
            f"  {previous_label} -> {newest[:8]} changed:\n"
            + "".join(f"    {name}\n" for name in content)
            + f"  but the version is {new!r} on both sides.\n"
            "  The deploy repo names the chart it installs: without a bump, "
            "the overlay names a release the cluster is not running."
        )
        return 1
    print(f"the chart's version moved {old} -> {new} with its content")
    return 0


if __name__ == "__main__":
    sys.exit(main())
