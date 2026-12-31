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
THIS CHANGE as a whole: the span from the state its range starts from
to the state at its range's head. If the chart's content changed
across the span, the umbrella's Chart.yaml version must have moved
across it too (#3150 — judging only the newest two chart commits read
a bump landed in an earlier commit of the same merge request as
missing). Two derivations matter:

  * WHICH commits. An MR pipeline checks out the merge result, whose
    history interleaves the target branch's commits with this change's:
    "the two most recent by date" can then be one from each side, and an
    unrelated bump on the other side launders an unbumped change here.
    The diff base (CI_MERGE_REQUEST_DIFF_BASE_SHA, set in every MR
    pipeline) pins the comparison to this change's own branch line.
    A push pipeline to the default branch has no diff base; its range is
    the PUSH itself (CI_COMMIT_BEFORE_SHA..HEAD — the whole pushed
    batch, merge commits dropped by --no-merges; HEAD^1 when the
    variable is absent, or when a complete checkout cannot prove the tip) — a
    fork-point scan would read unrelated branches there, since every
    branch's merge base with main is just an old commit of main
    (#3125). A feature-branch pipeline keeps the fork-point scan — by
    contract, not as a fallback for a missing variable: a branch's
    parent is not named by CI, and the branch's whole outstanding range
    is what the branch path judges; the pushed batch (the last push
    only) would be strictly weaker there.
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

Three further rules
------------------
The span judgment answers "did the version move with the content?"; three
more shapes escaped it, and all three are judged here:

  * ONE VERSION NUMBER, ONE TREE. A version number that names two
    different chart trees names neither: the deploy repo's overlay
    names the release it installs, and a label that stands for two
    trees stands for neither. The span can move the version onto a
    number the RELEASE LINE already spent — a branch that merged main
    in after main bumped takes main's number with it, and the change's
    own content rides on that number (#3151). The states that LAND in
    the release line are therefore compared with the states the line
    already holds: a number both carry, over different chart content,
    is a FAILURE — the change needs its own bump. A merge request lands
    as ONE tree (squashed), so its own intermediate trees never reach
    the line and do not spend a number; a push to a release line lands
    every commit it carries, and two of them sharing a number fail.
    The release line is the one the change is RELEASED on: the target
    branch for a merge request, the pushed branch for a push. A
    feature branch is released on its PARENT, and the pipeline names
    only the fork point, not that parent (a branch's parent may be any
    branch — the PRD line, a release line — and the default branch is
    not it), so that path judges the span alone and the merge-request
    path judges the landing. The release lines are the branches
    releases are published from: the default branch, the PRD campaign
    line (the deploy repo's forge overlay tracks it) and the product
    release lines. A push to one of them advances that line, so it is
    judged as the push it is — the pushed batch lands on the pushed
    branch's own line, and that line's states are compared with it. A
    push to any other branch lands nothing yet.
  * THE WHOLE LINE. The comparison above reads the release line's
    states, and a checkout that carries only part of the line leaves
    the older states unread: a version number they spent, over a
    different chart content, would be invisible, and the gate cannot
    tell whether the version this change lands is one of them. It
    therefore refuses to answer, loudly, when the history it needs is
    not in the checkout (a cut line, a range that reaches past what
    the checkout carries) — a loud failure beats a verdict about a
    pair the change never made. (A shortcut that assumed the line's
    version numbers only rise was tried here and withdrawn: that holds
    over the READ window, not over the whole line, and a line that
    dips below the cut breaks it. The chart:lint job checks out the
    WHOLE history, so the line is whole by construction.)
  * THE TREES, NOT THE COMMITS. The span's chart-commit listing is an
    index, not the judgment: a merge commit carries no chart commit of
    its own, so a chart edit riding only inside a merge's conflict
    resolution leaves the listing empty — and an empty listing used to
    end the check before any tree was read (#3152). The span's TREES
    are diffed whatever the listing says.

Usage: scripts/ci/chart-version-check.py [chart-path]
       CHART=charts/genieai-umbrella scripts/ci/chart-version-check.py

Each chart release names its own watched paths (WATCH_SETS); the
chart:lint job runs the gate once per release that ships its own
HelmRelease.

Exit codes:
  0  the verdict (a bump is there, or the change carries no chart commit)
  1  the verdict is a FAILURE (a missing bump), or the gate could not
     read the history it judges over (the checkout does not carry the
     change's range, or carries it cut)
  3  the gate could not judge: the release line is not carried by this
     checkout at all, so the versions it spends cannot be compared with
     the change's. The chart:lint job fails on this code; it is not a
     verdict.

On exit 3 the verdict's LAST two stdout lines are machine-readable
(#3199), in the shape origin/main published: `needs: line` (the
release line is what the gate could not read) and `release-line: none`
(this answer resolved no line). The depth-bound answers are gone with
the deepen loop that read their trailers; this one keeps its.

The chart:lint job checks out the WHOLE history, so the release line
is whole by construction and the range is never out of reach. A
checkout that says otherwise is not the job's checkout — the gate
fails loudly rather than comparing versions over a history it did not
read.
"""

import functools
import fnmatch
import hashlib
import os
import subprocess
import sys

import yaml

DEFAULT_CHART = "charts/genieai-umbrella"
# The library chart renders into the umbrella's output; a change here is
# a change to what the umbrella installs. The assets chart rides with the
# release (its files/ are rendered by the umbrella), so it counts too.
WATCHED = (DEFAULT_CHART, "charts/genieai-common", "charts/genieai-assets")

# Each chart release is gated against the paths whose content changes
# what THAT release installs — the watched sets differ because the two
# chart releases render different things:
#   * genieai-umbrella: itself + the two cargo dependencies it renders
#     from (genieai-common's helpers, genieai-assets' files).
#   * genieai-identity-assets (#3061): itself + BOTH cargo dependencies
#     it renders from — genieai-assets (the theme tarball comes from its
#     files/) and genieai-common (its labels helper renders INTO the
#     identity ConfigMap). It does NOT watch the umbrella: what the
#     umbrella installs does not change what the identity release
#     installs, and an identity-only change must not demand an umbrella
#     bump (the two releases are independent HelmReleases in the deploy
#     overlays) — the reverse is not symmetric: a common-only change
#     changes BOTH releases' output and bumps BOTH versions.
# The chart:lint job runs the gate once per release; the chart path
# picks the set.
WATCH_SETS = {
    "charts/genieai-umbrella": WATCHED,
    "charts/genieai-identity-assets": (
        "charts/genieai-identity-assets",
        "charts/genieai-assets",
        "charts/genieai-common",
    ),
}

# The branches releases are published from, besides the default branch:
# the PRD campaign line (the deploy repo's forge overlay tracks it) and
# the product release lines. A push to one of them ADVANCES that line:
# every commit it carries becomes a state of the line and spends a
# version number there, so the push is judged against the line it
# advances. A push to any other branch advances nothing that is
# published — the change is released later, on the parent, when its
# merge request lands — and that path judges the landing.
# ONE owner for the list (#3183, #3191): the chart:lint job's
# CHART_RELEASE_LINE_PATTERNS variable — whitespace-separated fnmatch
# globs, read here. A new release line is a one-line change in the job's
# variables block, the place an operator looks when they open a campaign
# line — not a code edit. The default below is what runs when the knob is
# unset, and an EMPTY knob means the default too (a declared-but-empty
# variable must not strip the default lines — every push would then be
# judged as a feature branch's, and the collision check would never run).
# A test (test_the_release_line_lists_cannot_drift) fails when this
# literal and the job's variable drift apart.
DEFAULT_RELEASE_LINE_PATTERNS = ("*/prd", "release/*")


def release_line_patterns():
    """The release-line globs this run judges: the job's
    CHART_RELEASE_LINE_PATTERNS knob, or the default when it is unset or
    empty (see DEFAULT_RELEASE_LINE_PATTERNS)."""
    raw = os.environ.get("CHART_RELEASE_LINE_PATTERNS")
    if raw is None or not raw.strip():
        return DEFAULT_RELEASE_LINE_PATTERNS
    return tuple(pattern for pattern in raw.split() if pattern)

# The ref the chart:lint job fetches the merge request's TARGET branch
# under — outside refs/remotes/origin/* on purpose (#3186): the origin
# namespace is what the runner's checkout writes, so a fork's branch of
# the same name could occupy it and be read as the target's line. The
# job's script writes and reads the SAME name.
TARGET_LINE_REF = "refs/remotes/target/chart-target"

# The rule a version-number collision breaks, told the same way wherever
# it fires.
ONE_NUMBER_ONE_TREE = (
    "  One version number must name one tree of the chart: the deploy repo "
    "names the release it installs, and a number that names two trees "
    "names neither.\n"
)

# The gate's own "I could not read the history" answer. It is NOT the
# definitive "this change carries no chart commit" (None): a gate that
# knows it checked nothing must not answer PASS, because the job that
# owns the contract would launder a missing version bump into a green
# pipeline. It covers every way the history can be short — the change's
# range beyond what the checkout carries, a base that is not in this
# change's line, a release line whose history is cut — because the
# remedy is the same for all of them: a checkout that carries the whole
# history. The chart:lint job makes that checkout; a red gate here
# means the checkout is not the job's.
UNREADABLE = object()

# The feature-branch path's answer to "which line is this change released
# on": NONE of the ones this checkout names. A feature branch lands on its
# PARENT, and the pipeline names no parent — the fork-point scan finds the
# parent's FORK POINT but not the parent itself (a branch's parent may be
# any branch, not the default one). The merge-request path judges that
# landing, against the target branch it names.
NO_RELEASE_LINE = object()

# The merge-request path's answer when the release line the change is
# released on is NAMED but not carried: the target branch is named (a real
# MR pipeline) and the checkout holds it under NEITHER ref — a fork
# pipeline whose target fetch failed, or a same-project checkout without
# the branch. #3319 residual 1: a merge-commit HEAD used to answer this
# shape with the legacy HEAD^2 walk and a HEAD^1 "line" — a verdict over
# a walk never proven to be the merge result, compared against a
# non-line. The gate refuses instead: the exit-3 answer, before any span
# is judged.
LINE_UNCARRIED = object()


def git(*args):
    """(returncode, stdout) for one git invocation.

    The output is decoded leniently: git echoes a malformed byte on
    stderr (a corrupt .git/shallow: "fatal: bad shallow line"), and a
    strict decode would raise out of this helper — killing the gate
    with a traceback instead of a verdict.
    """
    proc = subprocess.run(["git"] + list(args), capture_output=True)
    return proc.returncode, proc.stdout.decode("utf-8", "replace").strip()


# The history the job's checkout carries, named. The chart:lint job
# checks out the WHOLE history, so the bound is the checkout itself: a
# reader of a red gate needs to know the remedy, and "run the gate on a
# full clone" is it.
HISTORY_BOUND = "the job's whole-history checkout"

# The remedy every "the checkout is short" answer names, stated ONCE so
# the answers cannot drift apart.
FULL_CLONE_REMEDY = "run the gate on a full clone to see the real verdict"


@functools.lru_cache(maxsize=None)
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
    last-resort path). Returns UNREADABLE when the fork point cannot be
    read at all — a base whose chain is cut, or a NAMED base
    (CHART_BASE_REF) that exists but is not in this change's line: the
    scan must not answer in its place. A ref whose merge base is
    unreadable but whose tip predates the selected fork point cannot be
    a closer parent (its fork point is an ancestor of its tip): it is an
    old unrelated branch and is skipped rather than forcing UNREADABLE.
    """
    _, head = git("rev-parse", "HEAD")
    # An explicit base is authoritative: the graph alone cannot tell a
    # branch a CHILD forked from this one (its fork point is a commit of
    # this branch) from this branch's own PARENT (the same shape seen
    # from the other side) — #3028/#2396 are the two verdicts of that
    # symmetry. When the pipeline names the base (CI metadata, or
    # CHART_BASE_REF set by the job), the scan is skipped and its
    # merge-base IS the fork point.
    explicit = os.environ.get("CHART_BASE_REF")
    if explicit:
        rc, base = git("merge-base", "HEAD", explicit)
        if rc == 0 and base:
            if base != head:
                return base
            # The pushed tip IS the base branch's tip: the merge-base
            # range is empty by construction, so the last resort judges
            # the pushed pair (the same answer origin/main==HEAD gets).
            return None
        if not ref_exists(explicit):
            print(
                f"warning: CHART_BASE_REF={explicit} does not resolve in this "
                "checkout; falling back to the fork-point scan",
                file=sys.stderr,
            )
            # The named base does not resolve at all: the scan below is
            # the only way left to find the fork point.
        else:
            # Either the base's chain is cut (the merge base may sit beyond
            # the cut), or the named base is not in this change's line at
            # all: the scan must not answer in its place. Both are
            # UNREADABLE — the remedy is the same, a checkout that carries
            # the whole history.
            return UNREADABLE
    candidates = set()
    # A candidate whose merge-base cannot be READ is a candidate whose
    # fork point lies outside the fetched history — the depth bound of
    # the job's fetch, not a fact about the branch. The gate used to
    # drop such a candidate silently and, when none was left, fall
    # through to the last resort: the last two chart commits of HEAD, a
    # pair this change never made. It now refuses to answer instead.
    unreadable = []
    # A ref whose history is complete but shares no commit with HEAD is
    # normally an unrelated line (an orphan branch) and is skipped. While
    # HEAD's own chain is cut, "no shared commit visible" is not yet a
    # fact though: the shared one may sit below the cut. With no other
    # candidate left, those refs keep the gate from answering.
    skipped = False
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
            elif rc != 0:
                if is_disjoint_history(tip):
                    skipped = True
                else:
                    unreadable.append(tip)
    if not candidates:
        rc, base = git("merge-base", "HEAD", "origin/main")
        if rc == 0 and base and base != head:
            candidates.add(base)
        elif rc != 0 and ref_exists("origin/main"):
            # Only a ref that EXISTS can be read: a merge-base failure on a
            # missing origin/main is not a shallow proximity failure, and
            # no amount of history brings a ref that is not there (#3031).
            unreadable.append(None)
    if not candidates:
        # The checkout carries this change's own history — HEAD is not
        # grafted — but the fork point is deeper than the fetch reached
        # (a ref whose merge-base could not be read), or every remaining
        # ref looked disjoint while HEAD's chain is cut (the shared
        # commit may be below the cut, and the last resort would answer
        # about a pair this change never made). The gate refuses to
        # answer instead. A grafted checkout is the OTHER failure (the
        # whole history is missing) and keeps its own loud failure.
        if is_shallow() and not head_is_grafted() and (unreadable or skipped):
            return UNREADABLE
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
            key=lambda sha: commit_timestamp(sha) or 0,
            reverse=True,
        )
    selected = maximal[0]
    # A candidate whose fork point could NOT be read may be the CLOSER
    # parent: the fork point of another ref then stands in for it, and
    # the range the gate judges carries that parent's stack — commits
    # this change never made (#2396). A candidate that cannot be the
    # closer parent is harmless: its tip is already in HEAD's history,
    # or below the fork point that was read.
    if not unreadable or not is_shallow():
        return selected
    selected_time = commit_timestamp(selected)
    for tip in dict.fromkeys(unreadable):
        if tip is not None and (
            is_ancestor(tip, head) or is_ancestor(tip, selected)
        ):
            continue
        if tip is not None and is_stale_unrelated_ref(
            tip, head, selected, selected_time
        ):
            continue
        # The checkout carries this change's own history — HEAD is not
        # grafted — so the missing fork point is a depth bound, not a
        # fact about the branch: the gate cannot judge it.
        if not head_is_grafted():
            return UNREADABLE
        break
    return selected


# The checkout's shallowness is a fact for the life of this process:
# nothing here fetches. One git call per fact, not one per question.
@functools.lru_cache(maxsize=1)
def shallow_roots():
    """The commits whose parents the checkout does not carry.

    The shallow file holds one commit per cut: the oldest commit of
    every chain the fetch stopped in. A chain that is cut there cannot
    be walked further, so a range that starts above the cut excludes
    less than it should.
    """
    rc, path = git("rev-parse", "--git-path", "shallow")
    if rc != 0 or not path:
        return set()
    try:
        # errors="replace": the file holds hex, but a byte that is not
        # UTF-8 must not make this function raise — a gate that dies on
        # a malformed file has no verdict to give.
        with open(path, encoding="utf-8", errors="replace") as handle:
            return {line.strip().lower() for line in handle if line.strip()}
    except OSError:
        return set()


@functools.lru_cache(maxsize=None)
def resolved(sha):
    """The commit's full SHA, or the input when it does not resolve."""
    rc, full = git("rev-parse", "--verify", f"{sha}^{{commit}}")
    return (full if rc == 0 and full else sha).strip().lower()


def is_disjoint_history(tip):
    """True when a ref's history is COMPLETE and shares no root with HEAD.

    A merge base that cannot be read has two causes: the fetched history
    is cut short (a depth bound), or the
    two histories are genuinely disjoint (no depth ever will). A ref whose
    whole reachable history is present settles it: no cut is reachable
    from its tip, so there is no history left for a deeper fetch to
    reveal. Treating such a ref as an unreadable fork point blocks the
    scan for good: the gate refuses to answer, and no history brings the
    missing base. The old rule recognized only a single-commit
    root; a multi-commit orphan branch blocked the same way (#3030).

    A ref whose tip is a shallow root, or that reaches a cut anywhere in
    its fetched history, is NOT disjoint-looking: its merge base may
    simply lie beyond the cut.

    Residual assumption (the same one the single-root rule always made):
    when HEAD's own chain is cut, a commit shared BELOW that cut stays
    invisible to merge-base, so a complete ref can look disjoint while it
    is not. The caller bounds the damage: with no candidate left, such a
    ref still keeps the gate from answering instead of letting the last
    resort answer.
    """
    newest, cuts = fetched_history(tip)
    return newest is not None and not cuts


def is_ancestor(candidate, sha):
    """Whether `candidate` is an ancestor of `sha` (a commit is its own)."""
    return git("merge-base", "--is-ancestor", candidate, sha)[0] == 0


def ref_exists(ref):
    """Whether `ref` resolves in this checkout."""
    return git("rev-parse", "--verify", "--quiet", ref)[0] == 0


@functools.lru_cache(maxsize=None)
def commit_timestamp(sha):
    """The commit's committer timestamp in seconds, or None when unreadable."""
    rc, out = git("show", "-s", "--format=%ct", sha)
    if rc != 0 or not out.isdigit():
        return None
    return int(out)


@functools.lru_cache(maxsize=None)
def fetched_history(tip):
    """A ref's fetched history: (newest timestamp, reachable shallow cuts)."""
    rc, out = git("log", "--format=%H %ct", tip)
    if rc != 0 or not out:
        return None, set()
    roots = shallow_roots()
    newest = None
    cuts = set()
    for line in out.split("\n"):
        parts = line.split()
        if len(parts) != 2 or not parts[1].isdigit():
            continue
        sha, timestamp = parts[0], int(parts[1])
        if roots and sha in roots:
            cuts.add(sha)
        if newest is None or timestamp > newest:
            newest = timestamp
    return newest, cuts


def shallow_cut_links_history(cuts, head, selected):
    """Whether a shallow cut hides a parent that could be a closer fork.

    A shallow cut stops git's traversal, but the commit object still
    names its raw parent. When that parent object is present and is an
    ancestor of HEAD but NOT already an ancestor of `selected`, the ref
    DOES share history with this line past the cut — the merge base was
    only hidden by the graft — so the ref can be a closer parent and must
    keep the depth guard. A parent below `selected` cannot yield a closer
    fork point.
    """
    for cut in cuts:
        rc, raw = git("cat-file", "-p", cut)
        if rc != 0:
            continue
        for line in raw.split("\n"):
            if not line:
                break
            if not line.startswith("parent "):
                continue
            parent = line[len("parent ") :].strip()
            if is_ancestor(parent, head) and not is_ancestor(parent, selected):
                return True
    return False


def is_stale_unrelated_ref(tip, head, selected, selected_time):
    """Whether an unreadable remote ref is an old unrelated line.

    A remote branch whose whole fetched history predates the selected
    fork point cannot hold a closer one: its fork point is an ancestor
    of its tip, and a branch forked at or after `selected` carries a
    descendant of it whose committer date is not older. These are the
    old unrelated lines (long-dead feature/region branches) whose
    merge-base sits deep in the trunk BELOW the selected candidate: they
    are not this branch's parent and must not force the gate to refuse
    its answer after them. The whole fetched history is checked — not
    only the tip — so a backdated tip cannot hide newer commits behind
    it; a shallow cut whose raw parent lies on HEAD's line proves the ref
    DOES share history past the cut and is never dismissed. A ref whose
    tip descends from HEAD or `selected`, or whose chain is cut at the
    tip itself (depth 1), is likewise kept: both can still be a real
    parent behind the fetch.

    Known limitation: a real parent whose own commits are all backdated
    before `selected` AND whose shallow cut lies exclusively on the
    parent branch (raw parent object absent) is locally indistinguishable
    from a stale unrelated line; the date is the only discriminator.
    """
    if is_shallow_root(tip) or is_ancestor(head, tip) or is_ancestor(selected, tip):
        return False
    if selected_time is None:
        return False
    newest, cuts = fetched_history(tip)
    if newest is None or newest >= selected_time:
        return False
    return not shallow_cut_links_history(cuts, head, selected)


@functools.lru_cache(maxsize=1)
def head_is_grafted():
    """True when the checkout carries no history for HEAD itself.

    A depth-1 checkout GRAFTS its commit: git treats it as parentless.
    That is a different failure from a range that starts too far back —
    the whole history is missing, not the last few commits of it — and
    it keeps the loud failure the grafted checkout already earns.
    """
    return is_shallow_root("HEAD")


def range_is_certified(bound, head):
    """Whether the range bound..head excludes what the head can see.

    The range EXCLUDES the bound's ancestors. When the head's chain is
    cut where the bound's is not, the change's own commits fall out of
    the range — a truncated range, whose read SUCCEEDS and whose
    contents are short, so the gate cannot tell it from a complete one
    by reading it.

    The comparison is made on the CUTS, not on the range's contents:
    every commit the checkout cut the head's chain at must be an
    ancestor of the bound as well, or the bound's exclusion set is
    short of what the range needs.
    """
    for root in shallow_roots():
        if is_ancestor(root, head) and not is_ancestor(root, bound):
            return False
    return True


@functools.lru_cache(maxsize=1)
def is_shallow():
    """Whether the checkout is shallow (a fact for this process's life)."""
    return git("rev-parse", "--is-shallow-repository")[1] == "true"


def is_shallow_root(sha):
    """True when the commit's own ancestry is cut short (a shallow root).

    The diff-base range EXCLUDES the base's ancestors. When that set is
    cut, the range also carries the shared history between the base and
    the fork point — the cross-branch laundering the diff-base path
    exists to prevent — and the read still SUCCEEDS, so the gate cannot
    tell a complete range from a truncated one. A base that is still a
    shallow root is exactly that case: the checkout does not carry the
    history the range needs, and the gate cannot certify what it read.
    """
    return resolved(sha) in shallow_roots()


def is_release_line_push():
    """Whether this pipeline pushes a branch releases are published from.

    A push pipeline (no merge-request context — the caller has already
    established that) whose commit branch IS the default branch or
    matches the release-line patterns (CHART_RELEASE_LINE_PATTERNS, the
    job's knob — see DEFAULT_RELEASE_LINE_PATTERNS). CI names the
    branch; the patterns name the other lines. Such a push ADVANCES the
    line it pushes, so it lands on it and is judged against it. Any
    other branch (a feature branch, a local run, a tag pipeline, a
    scheduled pipeline without the variables) keeps the derivations
    below.
    """
    branch = os.environ.get("CI_COMMIT_BRANCH") or ""
    if not branch:
        return False
    if branch == (os.environ.get("CI_DEFAULT_BRANCH") or ""):
        return True
    return any(
        fnmatch.fnmatchcase(branch, pattern)
        for pattern in release_line_patterns()
    )


def pushed_range_base():
    """The base of the pushed range on a release-line pipeline.

    The push itself names what changed — not a fork point scanned out of
    unrelated branches (#3125): on main, every branch's merge base is
    just an old commit of main's own line, and the scan then judges — or
    refuses to judge — a range shaped by whichever branches happen to
    exist at fetch time.

    CI_COMMIT_BEFORE_SHA is the tip the branch carried before the push —
    a commit on THIS line by definition — so a batch push judges every
    commit it pushed, not only the newest. Returns UNREADABLE when
    that tip is named but cannot be PROVEN on this line and the checkout
    is shallow: the commit is absent from the fetch, or the ancestry
    proof is cut — the checkout does not carry the history, so the gate
    cannot judge the batch (the same answer the diff-base path gives for
    an absent base). On a complete checkout, absence is a
    fact: a force-push rewrote the history, and HEAD^1 stands in — the
    first parent is on this line always, and the range then judges the
    newest pushed commit. That substitution is NARROWER than the batch
    the variable names (an older commit of a rewritten batch escapes
    the pair), so it prints a warning naming the narrowed judgment; a
    silent pass would be the laundering this gate exists to prevent.
    The variable is absent (zeros) on a first push, a re-run, a
    scheduled pipeline: HEAD^1 then judges that newest commit directly.
    A root commit (no parent) returns None and the caller takes the
    last resort.

    A tip that IS HEAD (a re-pushed tip, nothing new) stays: the range
    is empty by construction and the honest answer is that the push
    carries no commits of its own.
    """
    rc, head = git("rev-parse", "HEAD")
    if rc != 0 or not head:
        return None
    head = head.strip()
    before = os.environ.get("CI_COMMIT_BEFORE_SHA") or ""
    if before and before.strip("0"):
        rc, resolved_before = git("rev-parse", "--verify", f"{before}^{{commit}}")
        proven = rc == 0 and resolved_before and is_ancestor(resolved_before, head)
        if proven:
            return resolved_before
        if is_shallow():
            return UNREADABLE
        # The named tip exists and is provably off this line: the
        # history was rewritten. HEAD^1 judges the newest pushed commit
        # only — say the judgment was narrowed, never silently.
        print(
            f"warning: CI_COMMIT_BEFORE_SHA={before} is not on the pushed "
            "line (a force-push rewrote the history); judging the newest "
            "pushed commit only (HEAD^1) — an older commit of the "
            "rewritten batch is NOT judged",
            file=sys.stderr,
        )
    rc, first = git("rev-parse", "--verify", "HEAD^1")
    if rc == 0 and first:
        return first.strip()
    return None


def in_target_project():
    """Whether this pipeline runs in the merge request's TARGET project —
    so 'origin' IS the target project's remote.

    Unset on a local run, where there is no fork: the pipeline's own
    project is the target's.
    """
    target_project = os.environ.get("CI_MERGE_REQUEST_PROJECT_PATH") or ""
    if not target_project:
        # No target project named: the pipeline's own project is the
        # target's (the fetch chains read the same way).
        return True
    project = os.environ.get("CI_PROJECT_PATH") or ""
    # Fail CLOSED, exactly like the fetch chains: a target project named
    # and a project that is not it is the fork case, whatever the runner
    # left unset.
    return bool(project) and target_project == project


def target_branch_tip():
    """The merge request's TARGET branch tip, when this checkout carries
    it — the line the change is released on.

    The chart:lint job fetches the target branch by name
    (refs/remotes/target/chart-target); a checkout that carries it under
    its own name carries it too. None when the checkout holds neither:
    the gate then cannot compare the change's end state with the line's
    states, and says nothing about them.

    The ref lives OUTSIDE refs/remotes/origin/* on purpose (#3186): the
    origin namespace is what every wildcard fetch and runner checkout
    writes, so a fork owning a branch named exactly chart-target could
    materialize its chain at refs/remotes/origin/chart-target and have
    the gate read it as the TARGET's line. In the target/* namespace the
    ref's NAME carries the provenance: only the job's own target-project
    fetch writes there.

    The fallback (the branch under its own name) is the TARGET
    project's only when this pipeline runs there. In a fork pipeline
    'origin' is the fork, and its branch of the same name is a DIFFERENT
    line: the gate would compare the change with the fork's states and
    answer a verdict it cannot justify — a change re-taking a number
    the real target spent would go green. There the line is simply not
    carried: the gate answers "read more history" and the job fetches
    the target project.
    """
    name = os.environ.get("CI_MERGE_REQUEST_TARGET_BRANCH_NAME")
    if not name:
        return None
    if ref_exists(TARGET_LINE_REF):
        return TARGET_LINE_REF
    if in_target_project() and ref_exists(f"origin/{name}"):
        return f"origin/{name}"
    return None


def release_chain(line):
    """The release line's own chain, NEWEST first — the commits the line
    holds, one per state (git rev-list order). None when the chain
    cannot be read.

    The chain is read on its own, apart from the versions its states
    carry: a checkout whose line is CUT is refused before the versions
    are resolved (the cut is the answer), and resolving them costs one
    `git show` per version-setting commit of the line — work a cut line
    throws away.
    """
    rc, out = git("rev-list", "--first-parent", line)
    if rc != 0:
        return None
    return [sha for sha in out.split("\n") if sha]


def release_states(chain, chart):
    """The release line's own states, oldest first: each commit with the
    chart version its tree carries.

    The version moves only where the chart's Chart.yaml moves, so the
    line's version-changing commits are read once and the version is
    carried forward along the line's chain. None when the line's history
    cannot be read — the gate then knows it could not compare the
    versions, and says so rather than answering anyway.
    """
    if not chain:
        return []
    # --first-parent: the path filter's history simplification follows
    # ONE parent of a merge, so a merge that carries the version the
    # other side brought IS listed and the version moves there; a merge
    # TREESAME to its first parent is pruned with it — the version then
    # never moves in the walk, and the state reads the version it
    # inherited. The line's own chain is the first-parent chain, so the
    # log is walked the same way.
    rc, out = git(
        "log", "--first-parent", "--format=%H", chain[0],
        "--", f"{chart}/Chart.yaml",
    )
    if rc != 0:
        return None
    setters = {}
    for sha in out.split("\n"):
        if not sha:
            continue
        # A state whose chart is GONE carries no version: it spends no
        # number, and the states after it start from nothing.
        setters[sha] = chart_version(sha, chart)
    states = []
    version = None
    for sha in reversed(chain):
        if sha in setters:
            version = setters[sha]
        states.append((sha, version))
    return states


def fail_unreadable_release_line(release_line):
    """The verdict for a release line whose chart history cannot be
    read: the gate checked nothing, and a green pipeline would launder
    a version number that names two trees of the chart. One message for
    both ways the history can be unreadable — the chain itself, or the
    versions on it."""
    print(
        "FAIL: the release line's chart history could not be read — the "
        "gate checked nothing.\n"
        f"  {release_line} does not yield a readable chain of chart "
        "versions, so the change's version could not be compared with "
        "the versions the release line already spends.\n"
        "  A checkout that cannot read that history turns this check "
        "into a no-op, and a green pipeline would launder a version "
        "number that names two trees of the chart."
    )


def uncarried_line_message():
    """The exit-3 answer's message: the release line is not carried by
    this checkout, so the chart's version was never compared with the
    versions the line already spends. ONE home for the wording — the
    span-verdict path (the release line read as None after the span was
    judged) and the early refusal (the target tip unreadable on a
    merge-commit HEAD, #3319) print the same answer.

    WHERE the line comes from depends on the pipeline, and the message
    names the right one:
      - a FORK pipeline: the job fetches the target branch from the
        TARGET project (as TARGET_LINE_REF) before the gate runs,
        because the checkout's own origin is the fork. A checkout that
        never carries it is a fetch that failed or never ran.
      - the SAME project: the checkout carries the line ITSELF (the
        branch under origin's own name, the merge result's first parent
        as the last resort) and nothing is fetched — a checkout that
        does not carry it is a checkout that does not hold the target
        branch.
    """
    name = os.environ.get("CI_MERGE_REQUEST_TARGET_BRANCH_NAME")
    if not name:
        # No target branch named: the gate has no line to look up, and
        # the runner fetched nothing (it fetches by name). The answer
        # must not claim a fetch that never ran.
        carrier = (
            "This pipeline names no target branch, so the gate has no "
            "line to read."
        )
    elif in_target_project():
        carrier = (
            "The gate reads it from the checkout's own copy of the "
            "target branch, under origin's own name."
        )
    else:
        # A fork pipeline that reaches the gate with the line missing is
        # a DIRECT invocation: the job's runner aborts on a failed fetch
        # before any gate runs (#3319), so the remedy here is the fetch
        # itself — the one the job performs before the gate.
        carrier = (
            "The gate reads it from the target project's copy — the "
            f"chart:lint job fetches it as {TARGET_LINE_REF} before the "
            "gate runs (a failed fetch aborts the job before this gate; "
            "a direct run must fetch it the same way)."
        )
    return (
        "CANNOT JUDGE: the release line is not carried by this checkout "
        "— the chart's version was NOT compared with the versions the "
        "release line already spends.\n"
        "  The release line is the merge request's target branch. "
        f"{carrier} "
        "A checkout that does not carry it cannot be judged here, and "
        "the job fails.\n"
        # The machine-readable trailer survives on this answer (#3199):
        # every exit-3 answer the GATE prints ends in this shape (the
        # runner's fetch-failure abort exits 3 on stderr alone, before
        # any gate runs, #3319) — the gate needs the LINE, and it
        # resolved none.
        "needs: line\nrelease-line: none"
    )


def manifest_path(chart):
    """The chart's own manifest — the version itself, not content.

    The rule "the watched paths, minus this one" is ONE rule with ONE
    home: both readers of content (the span's diff below, and the
    collision check's fingerprints) must exclude the same file, or the
    comparison that triggers a collision would answer paths that mean a
    different content than the comparison (#3184 reviewed the drift).
    """
    return f"{chart}/Chart.yaml"


def watched_diff(first, second, chart):
    """(returncode, the watched paths whose content differs between two states).

    The chart's own manifest is NOT content: it is the version itself
    (the umbrella's appVersion deliberately mirrors it), so a commit
    that edits the manifest WITHOUT moving the version moves no release
    the overlay names.
    The rule "the watched paths, minus that one" lives in
    manifest_path(), shared with content_fingerprint — the span's
    judgment and the collision check cannot drift apart.
    """
    rc, changed = git("diff", "--name-only", f"{first}..{second}", "--", *WATCHED)
    if rc != 0:
        return rc, []
    return rc, [
        name
        for name in changed.split("\n")
        if name and name != manifest_path(chart)
    ]


def content_differs(first, second, chart):
    """The watched paths whose content differs between two states."""
    return watched_diff(first, second, chart)[1]


def content_fingerprint(sha, chart):
    """The chart content's fingerprint at one state, or None when the
    state cannot be read.

    The content is the watched paths minus the chart's own manifest —
    the SAME set watched_diff diffs — captured as one ls-tree listing
    (mode, object, path per blob). Two states carry the same content
    exactly when their fingerprints are equal, so the collision check
    can compare states without diffing each PAIR (#3184: the version is
    carried forward along a release line, one number lives on many
    states, and a diff per pair was quadratic in that group — 30 states
    sharing one number measured 1185 git processes).

    The manifest's exclusion is the SAME rule as watched_diff's
    (manifest_path()), so the fingerprint comparison and the span's
    judgment cannot disagree about what counts as content. An unreadable
    state (rc != 0) answers None: the caller falls back to the pair's
    diff, preserving the old semantics for a state ls-tree cannot read.
    """
    rc, out = git("ls-tree", "-r", "--full-tree", sha, "--", *WATCHED)
    if rc != 0:
        return None
    manifest = "\t" + manifest_path(chart)
    lines = [line for line in out.split("\n") if line and not line.endswith(manifest)]
    return hashlib.sha256(
        "\n".join(lines).encode("utf-8", "replace")
    ).hexdigest()


def spent_number(states, new_states, chart):
    """The pair of states that spend one version number on two chart trees.

    One version number must name one tree of the chart: the deploy repo's
    overlay names the release it installs, and a number that names two
    trees names neither. `new_states` are the states this change lands
    (the states the release line will hold once it does); the line's
    other states are the ones a landed state must not collide with.
    A state that carries NO version (the chart does not exist there)
    spends no number and is never compared.

    The comparison is FINGERPRINTS (#3184): one `git ls-tree` per state,
    compared in Python — a diff process per candidate pair was quadratic
    in the version group. Only the ONE pair a collision is reported for
    is diffed (its changed paths are part of the verdict, and the paths
    must be the real ones). A state whose fingerprint cannot be read
    falls back to the pair's diff, so the verdicts are the ones the
    per-pair comparison would have answered.

    Returns (first, second, version, changed paths, case) for the first
    collision, or None when the landed states spend every number once.
    The case is "landed" when the collision is between two states this
    change lands (two commits of one push) and "existing" when it is
    between a landed state and one the line already held.
    """
    fingerprints = {}

    def fingerprint(sha):
        # One ls-tree per state for the whole check, not one per pair.
        if sha not in fingerprints:
            fingerprints[sha] = content_fingerprint(sha, chart)
        return fingerprints[sha]

    def pair_differs(first, second):
        """The two states carry different chart content. Fingerprints
        first; a state that cannot be fingerprinted falls back to the
        pair's diff."""
        first_fp = fingerprint(first)
        second_fp = fingerprint(second)
        if first_fp is None or second_fp is None:
            return bool(content_differs(first, second, chart))
        return first_fp != second_fp

    landed = {sha for sha, _ in new_states}
    existing = [(sha, version) for sha, version in states if sha not in landed]
    # Two landed states against each other: a push lands every commit it
    # carries, and two of them sharing a number spend it twice. This case
    # comes first: it is the one the change itself can fix — the commit
    # that moved the content moves the version with it.
    for index, (sha, version) in enumerate(new_states):
        if version is None:
            continue
        for other, other_version in new_states[index + 1:]:
            if other_version is None or other_version != version:
                continue
            if pair_differs(sha, other):
                changed = content_differs(sha, other, chart)
                return sha, other, version, changed, "landed"
    # A landed state against the states the line already holds.
    #
    # The line's LATEST state under that version is the one to compare
    # with: it is the tree the change inherits, so a state that merely
    # carries the version forward lands that very tree and spends
    # nothing. An OLDER state of the line under the same number is the
    # line's own history — a number the line spent twice, before this
    # change — and blaming the change for it would fail a legitimate
    # bump, in one order of the batch and not in the other.
    for sha, version in new_states:
        if version is None:
            continue
        same = [
            other for other, other_version in existing
            if other_version is not None and other_version == version
        ]
        if not same:
            continue
        other = same[-1]
        if pair_differs(other, sha):
            changed = content_differs(other, sha, chart)
            return other, sha, version, changed, "existing"
    return None


def chart_commits():
    """The chart-touching commits the judged range holds, newest first —
    this change's own commits, plus any the range picked up through a
    merge INTO the branch (main's bump rides along once the branch
    merged main in).

    No merge commits: an MR pipeline checks out a merge result whose tree
    IS the branch's, so the merge commit would always look like an
    unbumped change. The log is bounded where it can be, so the gate does
    not materialize the branch's whole chart history to name the span's
    endpoints.

    Returns, on success, the quintuple (bound, head, commits, release
    line, landed states): `bound` is
    the START of the range the answer came from — the diff base, the
    pushed range's bound or the branch's fork point — and `head` the
    range's END, both as full SHAs (both None for the last resort,
    which has no range). `commits` is the chart-touching commits the
    range holds, newest first. `commits` is None when a range that IS
    this change (the pushed range on a default-branch pipeline, the
    diff-base range, or the merge-base range) was consulted and holds
    zero chart commits — the listing is empty, and the TREES decide.
    `release line` names the line the change is released on — the ref
    whose states the version numbers are compared with. `landed states`
    are the states this change LANDS — the ones a version number must
    not spend twice: a merge request (or a feature branch) lands as ONE
    tree, so only its end state; a push to the release branch lands
    every commit it carries.
    Returns UNREADABLE when the range's bound lies beyond what the
    checkout carries, or when not even the last
    resort could be read: the gate knows it checked nothing, and it must
    not answer on a pair the change never made. Returns LINE_UNCARRIED
    when the release line is NAMED but not carried by the checkout (the
    merge-commit HEAD shape that used to answer the legacy HEAD^2 walk,
    #3319): the exit-3 answer, before any span is judged.
    """
    base = os.environ.get("CI_MERGE_REQUEST_DIFF_BASE_SHA")
    if base:
        rc, resolved_base = git("rev-parse", "--verify", f"{base}^{{commit}}")
        if rc != 0 or not resolved_base:
            # The base is not in this checkout AT ALL. A SHALLOW checkout
            # may simply not have reached it: the commit may sit
            # deeper than the fetch went. A checkout that is not shallow
            # holds the whole history, so a base it does not hold is a
            # commit this repository does not carry (a merge request from
            # a fork, whose base lives in the target project). Either way
            # the gate checked nothing.
            return UNREADABLE
        base = resolved_base
        if is_shallow_root(base):
            # The base's own ancestry is cut: the range would carry the
            # shared history with the target branch (the cross-branch
            # laundering this path exists to prevent), and the read
            # would still SUCCEED — so the gate cannot certify it.
            return UNREADABLE
        # A merged-result checkout's HEAD is the merge commit: first
        # parent the target branch, second parent THIS change. Walking
        # from HEAD^2 keeps the comparison inside this change's own
        # commits — without it the target branch's chart commits sit in
        # the same range, and an unrelated bump there launders an
        # unbumped change here.
        # A HEAD^2 that RESOLVES is not proof of the shape (#3317): a
        # source branch whose own tip is a merge commit — the "merge main
        # into my branch" shape — satisfies it too, and the walk then read
        # the OLD target tip while the branch's own commits went unjudged.
        # The merge result is identified STRUCTURALLY: its first parent
        # lies ON the target line — equal to the readable target tip
        # (freshly minted), or an ancestor of it when the target advanced
        # after the minting (a merge train's staleness window, where the
        # job fetches the newer tip). A source branch's own merge-commit
        # tip falls back to HEAD when its first parent is OFF the line.
        # A first parent already ON the line without a merge result
        # satisfies the ancestor test too, and the two walks still judge
        # the same commit set whenever the diff base is the true merge
        # base (the first parent is then a common ancestor, so it sits
        # at or below the base): the sibling merges that satisfy the
        # detection test are judged — the base-in-history check below
        # still guards them — their chart commits riding HEAD^2's line.
        # What
        # escapes there is only a chart change riding SOLELY the merge's
        # conflict resolution — solved below: in that shape the branch's
        # own line starts AT the diff base, and the judged endpoint is
        # the MERGE tree (#3319). A sibling whose history lacks the diff
        # base is refused loudly (UNREADABLE), not passed. The legacy
        # HEAD^2 answer survives ONLY where no target branch is named to
        # refuse with — the refusal below takes the named shape, and the
        # unnamed one is pinned by the suite (#3319). Any other
        # shape falls back to HEAD.
        rc, tip = git("rev-parse", "--verify", "HEAD^2")
        head_is_merge = rc == 0 and bool(tip)
        target_tip = target_branch_tip()
        if head_is_merge and target_tip is None and os.environ.get(
            "CI_MERGE_REQUEST_TARGET_BRANCH_NAME"
        ):
            # The target branch IS named (a real MR pipeline) and the
            # checkout carries it under NEITHER ref: in a fork pipeline
            # the job's fetch failed; in the same project the checkout
            # does not hold the branch. The legacy answer kept
            # merged_result=True on the bare HEAD^2 resolution — a walk
            # never proven to be the merge result (#3317's blind spot is
            # exactly a source tip that is itself a merge commit) — and
            # read the release line as HEAD^1, the branch's own
            # pre-merge tip, not any line (#3318's hole behind it). The
            # line is simply not carried: refuse before any span is
            # judged (#3319).
            return LINE_UNCARRIED
        # HEAD^2 resolving proves HEAD is a merge commit, so HEAD^1 always
        # resolves here; is_ancestor takes the rev directly.
        merged_result = head_is_merge and (
            target_tip is None or is_ancestor("HEAD^1", target_tip)
        )
        if merged_result and target_tip is not None and base == resolved("HEAD^1"):
            # The ancestor test cannot tell a minted merge result from a
            # branch whose own tip is a merge whose FIRST PARENT is
            # already on the target line (a sibling merged in as the
            # branch's only commit). That shape's own line STARTS at the
            # diff base — HEAD^1 IS the base — and its judged endpoint
            # must be the MERGE tree, not HEAD^2's: a chart edit riding
            # solely the merge's conflict resolution is otherwise
            # invisible in the judged span (the endpoint logic #3152
            # uses for the empty-listing shape). A real mint satisfies
            # the equality only when the target brought nothing
            # post-base — there the merge tree IS the branch's tree, so
            # the verdict is the same either way.
            head = "HEAD"
        else:
            head = tip if merged_result else "HEAD"
        if not range_is_certified(base, head):
            # The base's chain is cut above a cut the head's chain
            # reached: the range would carry the shared history between
            # the two cuts — the commits the base cannot exclude but
            # the head can see. The read SUCCEEDS, so the range's own
            # contents do not tell; the cut does. The gate cannot
            # certify the range and must not answer on it.
            return UNREADABLE
        if not head_is_grafted() and not is_ancestor(base, head):
            # The diff base is not in this change's history: the range
            # would carry the commits between the two histories — the
            # shared trunk — which this change never made. No depth of
            # history brings the base into the change's line, so this
            # is not a fetch that is too shallow. (A grafted checkout
            # cannot answer the question at all: its history stops at
            # the graft. The check comes AFTER the cut
            # comparison on purpose: a chain that is merely cut short
            # is a history the checkout does not carry, while a base
            # that is not on this change's line never will be.
            #
            # The TARGET's line needs no separate check: the diff base
            # is the merge base of the source and the target branches,
            # and a merge base is an ANCESTOR of the source branch —
            # never a descendant of it. A base that is not on this
            # change's line is a stale diff base (the source branch was
            # rewritten after the merge request was opened), and this
            # check is the one that says so.)
            return UNREADABLE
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
        # change. The TREES still decide: a chart edit riding only
        # inside a merge's conflict resolution leaves this listing
        # empty (#3152).
        commits = out.split("\n") if out else None
        # The line this change is released on: the TARGET branch, read
        # from the FRESHEST copy this checkout carries (#3318) — the ref
        # the job fetched (TARGET_LINE_REF) in a fork pipeline, the branch
        # under origin's own name in a same-project pipeline (whose
        # runner fetches the CURRENT tip, ahead of the tip an older merge
        # result was minted from). target_branch_tip() prefers exactly
        # that order; it is read ONCE above and reused here. HEAD^1 — the
        # merge result's first parent, the tip AS OF the minting — is the
        # last resort, only when no ref names the line: a number the line
        # spent after the minting is invisible to the collision check
        # there.
        line = target_tip
        if line is None and merged_result:
            line = "HEAD^1"
        # A merge request lands as ONE tree (the squash): only its end
        # state spends a version number.
        return base, resolved(head), commits, line, [resolved(head)]
    # No MR base: a branch pipeline. On a push to a RELEASE LINE the
    # branch pipeline's question answers itself — the push names the
    # range, and the fork-point scan would read UNRELATED branches: on
    # main, every other branch's merge base is an old commit of main's
    # own line, so the scan's range (and its out-of-reach refusals) is
    # shaped by whichever branches happen to exist at fetch time (#3125:
    # a main pipeline failed OUT OF REACH on ~1000-commit-deep wave/*
    # branches that had nothing to do with the push). The pushed range
    # is CI_COMMIT_BEFORE_SHA..HEAD — the whole pushed batch, merge
    # commits dropped by --no-merges (HEAD^1 when the variable is absent
    # or a complete checkout cannot prove the tip). A release line is a
    # branch releases are published from: a push to one ADVANCES that
    # line, so the batch lands on it and is judged against the states
    # the line already holds. An explicit CHART_BASE_REF (an operator's)
    # still wins: the named base is authoritative, and the scan it
    # replaces would answer the same question worse.
    if is_release_line_push() and not os.environ.get("CHART_BASE_REF"):
        push_base = pushed_range_base()
        if push_base is UNREADABLE:
            return UNREADABLE
        if push_base:
            # The range is the whole pushed batch: before..HEAD, with
            # --no-merges dropping the merge commits. NOT a HEAD^2 walk —
            # on a push pipeline HEAD can be any merge commit, including
            # the "merge main INTO my branch, then push" shape whose
            # second parent is the OLD main tip itself (below the bound):
            # HEAD^2 would judge an empty range there and launder the
            # batch's first-parent commits. before..HEAD excludes the old
            # main line by the range bound's own construction, and for a
            # merge-the-MR push it names exactly the merged branch's
            # commits — the same pair the HEAD^2 walk gave.
            if not range_is_certified(push_base, "HEAD"):
                # The pushed range's head chain is cut above a cut the
                # base's chain did not reach: the range's contents are
                # not certifiable, and the gate must not answer on them.
                return UNREADABLE
            rc, log = git(
                "log", "--no-merges", "--format=%H",
                f"{push_base}..HEAD", "--", *WATCHED,
            )
            if rc != 0:
                return UNREADABLE
            commits = log.split("\n") if log else None
            # The push IS the release branch's own advance: every commit
            # it carries lands, and two of them sharing a version number
            # spend it twice.
            landed = release_chain(f"{push_base}..HEAD")
            if landed is None:
                # The batch's states cannot be walked: what the change
                # LANDS is unknown, so the collision check would compare
                # NOTHING and the gate would answer PASS — the
                # laundering this check exists to stop. Every other
                # unreadable read on this path is loud; this one was
                # not. A shallow checkout is short (its history is
                # carried deeper by a full clone); on a complete one the
                # history is broken.
                return UNREADABLE
            return push_base, resolved("HEAD"), commits, "HEAD", landed
        # A root-commit push has no parent to measure against: the
        # derivations below (the fork-point scan, then the last resort)
        # decide.
    # A feature-branch pipeline. The comparison must still stay
    # inside THIS branch's commits. HEAD's history on a DIVERGED branch
    # carries the shared base's commits too, and "the last two
    # chart-touching commits of HEAD" can then be one branch commit and
    # one from the other side — the exact laundering the MR path above
    # exists to prevent (a bump on the other side makes an unbumped
    # change here read as bumped). The fork point of the branch's own
    # parent is that boundary — the DEFAULT branch's fork point would
    # swallow a non-default parent's whole stack (#2396).
    base = branch_fork_point()
    if base is UNREADABLE:
        return UNREADABLE
    if base:
        if not range_is_certified(base, "HEAD"):
            # The fork point's chain is cut above a cut HEAD's chain
            # reached: the range would carry the shared history between
            # the two cuts. The gate cannot certify the range and must
            # not answer on it.
            return UNREADABLE
        rc, log = git(
            "log", "--no-merges", "--format=%H", f"{base}..HEAD", "--", *WATCHED
        )
        if rc == 0:
            # Zero chart commits in the merge-base range IS the answer
            # (#2381), the same shape as the diff-base range above: the
            # branch's older chart commits are already in its parent, so
            # comparing them would judge a pair this change never
            # touched. The TREES still decide (#3152).
            commits = log.split("\n") if log else None
            # A feature branch lands on its PARENT, and this checkout
            # names only the fork point, not that parent: the default
            # branch is not it (a branch off the PRD line or a release
            # line is released on ITS own line, and comparing against
            # main would fail legitimate bumps on those lines — the same
            # number, a different line). The merge-request path judges
            # that landing, against the target branch it names.
            return base, resolved("HEAD"), commits, NO_RELEASE_LINE, []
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
    # The last resort has no range: the pair it judges is the one the
    # gate always judged, and only its newer state lands.
    commits = out.split("\n") if out else []
    return (
        None, None, commits, "HEAD",
        [commits[0]] if commits else [],
    )


def main():
    global WATCHED
    chart = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("CHART", DEFAULT_CHART)
    # A trailing slash (or any path normalization) must not silently fall
    # back to the default watch set — the lookup keys on the exact string
    # otherwise, and a hand-run `... genieai-identity-assets/` on an
    # identity-only change would answer "nothing to check" unchecked.
    chart = os.path.normpath(chart) if chart else chart
    if chart in WATCH_SETS:
        WATCHED = WATCH_SETS[chart]
    elif chart != DEFAULT_CHART:
        # An unknown chart name must not SILENTLY fall back to the
        # umbrella's watch set: a typo'd path ("...identity-asset") on an
        # identity-only change would answer "nothing to check" against
        # umbrella paths and read as a green verdict. Say what is being
        # watched, loudly, and keep going (the default chart itself is
        # the only silent case).
        print(
            f"warning: {chart} is not a known chart release "
            f"({', '.join(WATCH_SETS)}); watching the DEFAULT set "
            f"({', '.join(WATCHED)})",
            file=sys.stderr,
        )
    patterns = release_line_patterns()
    if patterns != DEFAULT_RELEASE_LINE_PATTERNS:
        # A non-default knob is deploy-repo configuration IN EFFECT —
        # and a typo'd pattern silently narrows the judged set (the
        # missed-collision-check direction the knob's comments call the
        # dangerous one). Say what runs, once, where the operator
        # reads: the effective list on stderr. The default runs stay
        # quiet.
        print(
            f"release lines: {', '.join(patterns)} "
            "(CHART_RELEASE_LINE_PATTERNS)",
            file=sys.stderr,
        )
    change = chart_commits()
    if change is LINE_UNCARRIED:
        # The release line is named and not carried (#3319): the answer
        # is the refusal, not a span verdict — the walk a merge-commit
        # HEAD used to keep here was never proven to be the merge
        # result.
        print(uncarried_line_message())
        return 3
    if change is UNREADABLE:
        print(
            "FAIL: the chart history this change lives in could not be read — "
            "the gate checked nothing.\n"
            "  A checkout without that history (a shallow clone, a grafted "
            f"commit, a diff base in another project, a diff base that is "
            f"not in this change's history, a range beyond "
            f"{HISTORY_BOUND}) turns this check into a no-op, and a green "
            "pipeline would launder a missing version bump.\n"
            "  The chart:lint job checks out the WHOLE history before this "
            "step: a range that starts beyond the checkout — the pushed "
            "range's bound (a default-branch pipeline), the branch's fork "
            "point (a feature-branch pipeline) or the merge request's diff "
            "base (a merge-request pipeline) — means the checkout is not "
            f"the job's. {FULL_CLONE_REMEDY.capitalize()}.\n"
            "  A NAMED base (CHART_BASE_REF) that is not in this change's "
            "line is the other cause: no depth of history puts it there, so "
            "point it at the branch this change was actually made against."
        )
        return 1
    bound, head, commits, release_line, landed_shas = change
    if bound is None and not commits:
        print("no chart history to compare — nothing to check")
        return 0
    newest = commits[0] if commits else None
    # The change is judged as a WHOLE: the state its range STARTS from
    # against the state at the range's HEAD (#3150). The bump may sit in
    # any of the change's commits — a judgment on the newest two only
    # read a bump landed in an earlier commit of the same merge request
    # as missing. The head — not the date-newest chart commit — is the
    # change's end state: a range whose branches merged (main bumped
    # post-fork and the branch merged it in) carries the bump in its
    # head's tree while its date-newest chart commit predates the merge,
    # and a pushed range's bound can sit on main's line while its
    # date-newest commit sits on the merged branch's — judging across
    # those two trees reads main's bump as reverted. No commit between
    # the bound and the first chart commit can hide a watched-path
    # change (such a commit would BE in the range's list), and the
    # listing that produced the commits read the bound, so both reads
    # below are certified.
    if bound is not None:
        previous = bound
        previous_label = f"{bound[:8]} (the change's bound)"
        endpoint = endpoint_label = head
    else:
        # The last resort has no range and no bound: it judges the newest
        # pair of THIS history — the second-newest chart commit itself as
        # the starting state, since its parent may sit beyond a shallow
        # cut the pair's own listing never proved reachable.
        previous = commits[-1] if len(commits) > 1 else newest + "^"
        endpoint = endpoint_label = newest
        previous_label = (
            commits[-1][:8] if len(commits) > 1 else f"the parent of {newest[:8]}"
        )

    rc, content = watched_diff(previous, endpoint, chart)
    if rc != 0:
        print(
            "FAIL: the chart history could not be diffed — the gate checked "
            "nothing.\n"
            f"  {previous_label} -> {endpoint_label[:8]} is not a readable range.\n"
            "  A checkout without the history (a shallow clone, a grafted "
            f"commit, a range beyond {HISTORY_BOUND}) turns this "
            "check into a no-op, and a green pipeline would launder a "
            "missing version bump. The chart:lint job checks out the whole "
            f"history before this step; {FULL_CLONE_REMEDY}."
        )
        return 1
    old = chart_version(previous, chart)
    new = chart_version(endpoint, chart)
    if not content:
        if commits is None:
            # The range's listing is empty AND its trees agree: the change
            # carries no chart edit at all.
            print("no chart commits in this change — nothing to check")
            return 0
        # The span needs no bump — but the version this change LANDS may
        # still be one the release line already spent (a change that sets
        # the version back over the line's content, without touching that
        # content). The collision check below judges the LANDED version,
        # so it runs even with an empty span.
        #
        # ONE line for the verdict: the span's own statement ("touched
        # no content") and the version's movement are one fact, and a
        # reader — or a log scraper keying on the first line — must not
        # read one of them as the answer.
        moved = (
            f"the chart's version moved {old} -> {new} without a content change"
            " — the content needs no version bump"
            if old != new
            else f"the chart's version stayed at {new} without a content change"
            " — the content needs no version bump"
        )
    else:
        moved = f"the chart's version moved {old} -> {new} with its content"
        if old == new:
            print(
                f"FAIL: the chart's content changed without a version bump.\n"
                f"  {previous_label} -> {endpoint_label[:8]} changed:\n"
                + "".join(f"    {name}\n" for name in content)
                + f"  but the version is {new!r} on both sides.\n"
                "  The deploy repo names the chart it installs: without a bump, "
                "the overlay names a release the cluster is not running."
            )
            return 1
    # The version moved — but a number the release line already spent
    # names no release at all (#3151). The states the line holds are
    # compared with the states this change lands: a number both carry,
    # over a different chart content, is a failure — the change needs its
    # own bump, not the one the line spent.
    if release_line is NO_RELEASE_LINE:
        # The feature-branch path: the change lands on a parent no ref
        # here names. The merge-request path judges that landing.
        print(moved)
        return 0
    if release_line is None:
        # The merge-request path, and this checkout does not carry the
        # target branch — so the states the line holds cannot be read and
        # the collision check cannot run. Answering PASS here would skip
        # the check entirely: a change that re-takes a spent number would
        # go green. The gate says it could not judge, and the job fails on
        # that answer. A merged-result checkout never reaches this answer
        # (it carries the line as the merge result's first parent, or it
        # was refused earlier): the shape that reaches it is the squashed
        # one.
        print(uncarried_line_message())
        return 3
    chain = release_chain(release_line)
    if chain is None:
        fail_unreadable_release_line(release_line)
        return 1
    if chain and is_shallow_root(chain[-1]):
        # The line's history is cut: the states below the cut were not
        # read, so a version number they spent — over a different chart
        # content — would be invisible to the comparison below, and the
        # gate cannot tell whether the version this change lands is one
        # of them. (A shortcut that assumed the line's version numbers
        # only rise was tried here and withdrawn: that holds over the
        # READ window, not over the whole line, and a line that dips
        # below the cut breaks it — the hidden states can carry a number
        # higher than the visible one.) The gate therefore refuses to
        # answer: with the whole history checked out, a cut line means
        # the checkout is short, and the gate says so loudly instead of
        # comparing over a history it did not read.
        #
        # The cut is tested BEFORE the versions are resolved: resolving
        # them costs one `git show` per version-setting commit of the
        # line (51 on the PRD line), and a cut line throws all of it
        # away.
        print(
            "FAIL: the release line's history is cut at "
            f"{chain[-1][:8]}, where the version this change lands "
            "may already have been spent — the gate checked nothing.\n"
            f"  The release line is {release_line}; the states below that "
            "cut were not read, and one of them may carry the same "
            "version number over a different chart content — the "
            "failure this check exists for.\n"
            "  The chart:lint job checks out the whole history, so a cut "
            f"line means the checkout is short: {FULL_CLONE_REMEDY}."
        )
        return 1
    states = release_states(chain, chart)
    if states is None:
        fail_unreadable_release_line(release_line)
        return 1
    # The version each landed state carries is the line's own fact about
    # that state, where the state is one of the line's — the map below
    # holds it, so it is not read again. A state that is NOT on the line
    # (a merge request's own head) is read from its tree.
    line_versions = dict(states)
    landed = [
        (
            sha,
            line_versions[sha] if sha in line_versions
            else chart_version(sha, chart),
        )
        for sha in landed_shas
    ]
    reuse = spent_number(states, landed, chart)
    if reuse:
        first, second, spent, changed, case = reuse
        if case == "landed":
            print(
                f"FAIL: two states of this change carry the chart's version "
                f"{spent!r} with a different chart content.\n"
                f"  {first[:8]} and {second[:8]} both carry it:\n"
                + "".join(f"    {name}\n" for name in changed)
                + ONE_NUMBER_ONE_TREE
                + "  The commit that moved the content must move the version "
                "with it."
            )
            return 1
        print(
            f"FAIL: the chart's version {spent!r} already names another chart "
            f"state.\n"
            f"  {first[:8]} carries that version with a different chart "
            f"content, and {second[:8]} carries it too:\n"
            + "".join(f"    {name}\n" for name in changed)
            + ONE_NUMBER_ONE_TREE
            + "  The change needs its own bump — the one it inherited is "
            "spoken for."
        )
        return 1
    print(moved)
    return 0


if __name__ == "__main__":
    sys.exit(main())
