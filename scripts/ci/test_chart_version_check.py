#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for the chart version gate (main()).

The gate answers ONE question: did THIS change move the chart's version
when it moved the chart's content? WHICH commits it compares depends on
the pipeline shape it runs in:

  * a merge-request pipeline compares the diff-base range (the change's
    own commits);
  * a branch pipeline compares the merge-base range with the branch's
    own fork point (the branch's commits since it forked — from its
    parent, whatever branch that is, not the default branch);
  * a checkout WITHOUT a usable fork point compares the last two
    chart-touching commits of HEAD (the last resort).

Each of those is a VERDICT, so each is pinned here. A gate that starts
comparing commits the change never touched reports a bump that is not
there (or fails on a pair the change never made — #2381); a gate that
stops comparing a range it should judge silently stops catching a
missing bump. Every test builds a real git history shaped like the
pipeline it models and asserts the gate's own exit code and its own
words.
"""

import itertools
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

SCRIPT = Path(__file__).with_name("chart-version-check.py")
CHART = "charts/genieai-umbrella"

# The commit kinds a fixture history is built from. "chart-nobump" and
# "chart-bump" both change the chart's CONTENT; only the second moves the
# version with it. "other" touches no chart at all.
CHART_NOBUMP = "chart-nobump"
CHART_BUMP = "chart-bump"
OTHER = "other"

# The branches releases are published from, as CI names them.
PRD_LINE = "feat/agentic-foundations/prd"


def _git(repo, *args, date=None):
    env = dict(os.environ)
    if date:
        env["GIT_COMMITTER_DATE"] = date
    proc = subprocess.run(
        ["git", *args], cwd=repo, capture_output=True, text=True, check=False, env=env
    )
    assert proc.returncode == 0, f"git {' '.join(args)} failed: {proc.stderr}"
    return proc.stdout.strip()


def _write(repo, name, text):
    path = repo / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _configure_identity(repo):
    """The identity every fixture commits under."""
    _git(repo, "config", "user.email", "gate@example.org")
    _git(repo, "config", "user.name", "Gate")
    _git(repo, "config", "commit.gpgsign", "false")


def _init_repo(repo):
    """The shared base every fixture starts from: a main branch with the
    chart at 0.2.1 and one committed tree."""
    _git(repo, "init", "-q", "-b", "main")
    _configure_identity(repo)
    _write(repo, f"{CHART}/Chart.yaml", "name: genieai-umbrella\nversion: 0.2.1\n")
    _write(repo, f"{CHART}/values.yaml", "a: 0\n")
    _write(repo, "README.md", "readme\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "base")


def _orphan_repo(path, commits=1):
    """A repository whose history is its own: `commits` commits from a root."""
    path.mkdir()
    _git(path, "init", "-q", "-b", "main")
    _configure_identity(path)
    for index in range(commits):
        _write(path, "README.md", f"an unrelated history {index}\n")
        _git(path, "add", "-A")
        _git(path, "commit", "-qm", f"unrelated {index}")


def _filler_commits(repo, count):
    """Append `count` empty commits to the current branch in ONE git
    process (fast-import), so deep fixtures do not pay a process per commit.
    Their timestamps stay below the base commit's, so a later `_commit_step`
    (which uses the current clock) still sorts newest for the gate's
    fork-point candidate ordering."""
    branch = _git(repo, "symbolic-ref", "HEAD")
    base = _git(repo, "rev-parse", "HEAD")
    since = int(_git(repo, "log", "-1", "--format=%ct", "HEAD")) - count
    stream = []
    for index in range(count):
        message = f"filler {index}\n".encode()
        stream.append(f"commit {branch}\n".encode())
        stream.append(
            f"committer Gate <gate@example.org> {since + index} +0000\n".encode()
        )
        stream.append(f"data {len(message)}\n".encode() + message)
        if index == 0:
            stream.append(f"from {base}\n".encode())
    stream.append(b"done\n")
    proc = subprocess.run(
        ["git", "fast-import", "--quiet"],
        input=b"".join(stream),
        cwd=repo,
        capture_output=True,
        check=False,
    )
    assert proc.returncode == 0, (
        f"git fast-import failed: {proc.stderr.decode('utf-8', 'replace')}"
    )


def _first_parent_depth(repo):
    return int(_git(repo, "rev-list", "--first-parent", "--count", "HEAD"))


def _commit_step(repo, kind, version, value, message, date=None):
    """One fixture step: a chart commit (content always moves; only
    CHART_BUMP moves the version with it) or a non-chart commit. Returns
    the (version, value) state after the step."""
    if kind in (CHART_NOBUMP, CHART_BUMP):
        value += 1
        _write(repo, f"{CHART}/values.yaml", f"a: {value}\n")
        if kind == CHART_BUMP:
            version += 1
            _write(
                repo,
                f"{CHART}/Chart.yaml",
                f"name: genieai-umbrella\nversion: 0.2.{version}\n",
            )
    else:
        _write(repo, "README.md", f"readme {message}\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", message, date=date)
    return version, value


def _history(repo, steps, main_count, origin_main=True, origin_at_head=False):
    """A git history shaped like the pipeline the gate runs in.

    The first `main_count` steps sit on the default branch, the rest on a
    feature branch cut from it. `origin/main` is the ref the gate's
    merge-base path reads; `origin_main=False` models the shallow
    checkout that has no default branch at all. `origin_at_head=True`
    models a push to the default branch itself — the runner fetches the
    pushed tip, so `origin/main` IS `HEAD` and the merge-base range is
    empty by construction. `origin_at_head` takes precedence: when it is
    set, `main_count` and `origin_main` are ignored and every step sits
    on the default branch.

    Returns the SHA the default branch points at — the merge base the
    branch pipelines compare from, and the diff base a merge-request
    pipeline compares from.
    """
    _init_repo(repo)
    shas = [_git(repo, "rev-parse", "HEAD")]
    version, value = 1, 0
    for index, kind in enumerate(steps):
        if index == main_count and not origin_at_head:
            # The branch forks here: the remaining steps are its own.
            _git(repo, "checkout", "-q", "-b", "feature", "HEAD")
        version, value = _commit_step(
            repo, kind, version, value, f"step {index} {kind}"
        )
        shas.append(_git(repo, "rev-parse", "HEAD"))

    if origin_at_head:
        # A default-branch push: everything is on the fetched tip.
        _git(repo, "branch", "origin/main", "HEAD")
        return shas[-1]
    split = shas[main_count]
    if main_count == len(steps):
        # The mid-loop fork never fired (every step sat on the default
        # branch): the branch still exists, carrying nothing. Stand on it
        # the way the mid-loop fork leaves the other shapes, so `main`
        # can be rewound to the fork point.
        _git(repo, "checkout", "-q", "-b", "feature", split)
    _git(repo, "branch", "-f", "main", split)
    if origin_main:
        _git(repo, "branch", "origin/main", split)
    return split


def _stacked_history(repo, main_steps, parent_steps, branch_steps):
    """A history stacked TWO deep, shaped like a branch pipeline of a
    branch forked from a NON-default parent (#2396): main carries
    `main_steps`, the parent branch (`prd`) forks from main's tip and
    carries `parent_steps`, the change (`feature`) forks from the
    parent's tip and carries `branch_steps`. The runner's remote refs
    are modelled for all three, so the gate's fork-point scan sees the
    same refs a real checkout carries."""
    _init_repo(repo)

    version, value = 1, 0

    def _apply(steps):
        nonlocal version, value
        for kind in steps:
            version, value = _commit_step(repo, kind, version, value, kind)

    _apply(main_steps)
    _git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")
    _git(repo, "checkout", "-q", "-b", "prd")
    _apply(parent_steps)
    _git(repo, "update-ref", "refs/remotes/origin/prd", "HEAD")
    _git(repo, "checkout", "-q", "-b", "feature")
    _apply(branch_steps)
    _git(repo, "update-ref", "refs/remotes/origin/feature", "HEAD")


def _merge_result(repo):
    """The merge-result checkout a merge-request pipeline tests against:
    a merge commit whose second parent is the branch — unless the branch
    carries nothing, where the no-op merge leaves HEAD on the default
    branch's tip and the gate reads the diff base straight from HEAD."""
    _git(repo, "checkout", "-q", "main")
    _git(repo, "merge", "-q", "--no-ff", "-m", "merge result", "feature")


# Every CI variable the gate and the runner script read: inherited from a
# real pipeline, they would decide WHICH question the fixture answers.
_CI_ENV_SCRUB = (
    "CI_MERGE_REQUEST_DIFF_BASE_SHA",
    "CI_MERGE_REQUEST_TARGET_BRANCH_NAME",
    "CI_MERGE_REQUEST_PROJECT_PATH",
    "CI_PROJECT_PATH",
    "CI_SERVER_URL",
    "CI_SERVER_HOST",
    "CI_JOB_TOKEN",
    "CHART_BASE_REF",
    "CI_COMMIT_BRANCH",
    "CI_DEFAULT_BRANCH",
    "CI_COMMIT_BEFORE_SHA",
    "CI_COMMIT_SHA",
)


def _scrubbed_env(env_extra=None):
    env = dict(os.environ)
    for var in _CI_ENV_SCRUB:
        env.pop(var, None)
    env.update(env_extra or {})
    return env


# The refspecs the merge-result fixtures fetch: the change's branch and
# the target branch, both WHOLE (no depth bound).
_CHANGE_AND_MAIN_REFSPECS = [
    ("+refs/heads/change:refs/remotes/origin/change", None),
    ("+refs/heads/main:refs/remotes/origin/main", None),
]


def _load_gate_module():
    """The gate as an importable module, for tests that count its git
    invocations (a subprocess cannot be counted from here). The module
    runs nothing at import: main() is behind the __main__ guard."""
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "chart_version_check_under_test", SCRIPT
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _merge_result_checkout(checkout, ref):
    """Turn a checkout into the merge-result shape an MR pipeline tests
    against: the identity configured, the branch merged in."""
    _configure_identity(checkout)
    _git(checkout, "merge", "-q", "--no-ff", "-m", "merge result", ref)


def _run_full(repo, pipeline="branch", diff_base=None):
    """The gate's own verdict: (exit code, its whole output)."""
    env = _scrubbed_env({})
    if pipeline == "mr":
        _merge_result(repo)
        env["CI_MERGE_REQUEST_DIFF_BASE_SHA"] = diff_base
    elif pipeline == "mr-squash":
        # GitLab's SQUASH and REBASE merge methods check out a NON-merge
        # HEAD — the branch's own tip. The gate's HEAD^2 resolution
        # cannot succeed there, so the fallback path is the one that
        # runs. The fixture's HEAD already IS the branch tip (the last
        # step lands on the feature branch), so nothing is checked out.
        env["CI_MERGE_REQUEST_DIFF_BASE_SHA"] = diff_base
        # The release line is the merge request's TARGET branch, and the
        # chart:lint job fetches it before the gate runs — so the fixture
        # names it, and the checkout carries it under that name.
        env["CI_MERGE_REQUEST_TARGET_BRANCH_NAME"] = "main"
    proc = subprocess.run(
        [sys.executable, str(SCRIPT), CHART],
        cwd=repo,
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )
    return proc.returncode, (proc.stdout.strip() or proc.stderr.strip())


def _run(repo, pipeline="branch", diff_base=None):
    """The gate's own verdict: (exit code, first line of its output)."""
    code, output = _run_full(repo, pipeline, diff_base)
    return code, output.split("\n")[0]


@pytest.fixture
def gate(tmp_path):
    """Drive the gate over a history built to order. Each call gets its
    own directory, so one test may drive several shapes side by side."""
    made = itertools.count()

    def _drive(steps, main_count, pipeline="branch", origin_main=True,
               origin_at_head=False):
        repo = tmp_path / f"history-{next(made)}"
        repo.mkdir()
        diff_base = _history(repo, steps, main_count, origin_main, origin_at_head)
        return _run(repo, pipeline, diff_base)

    return _drive


@pytest.fixture
def stacked_gate(tmp_path):
    """Drive the gate over a TWO-deep stacked history (main -> prd ->
    feature). Same per-call directory policy as `gate`."""
    made = itertools.count()

    def _drive_stacked(main_steps, parent_steps, branch_steps):
        repo = tmp_path / f"history-{next(made)}"
        repo.mkdir()
        _stacked_history(repo, main_steps, parent_steps, branch_steps)
        return _run(repo)

    return _drive_stacked


def test_a_branch_change_that_touches_no_chart_is_not_judged_on_older_commits(gate):
    """The branch pipeline's merge-base range holds no chart commit: the
    change made none, so the gate says so. Before #2381 it fell through
    to the last two chart commits of HEAD and FAILED on a pair the
    change never touched — a false FAIL on a branch whose older history
    carried an unbumped chart pair."""
    code, first = gate([CHART_NOBUMP, CHART_NOBUMP, OTHER], main_count=2)
    assert code == 0
    assert first == "no chart commits in this change — nothing to check"


def test_a_branch_change_that_touches_no_chart_reports_nothing_to_check(gate):
    """The same shape with a BUMPED older pair: the change made no chart
    commit, so the gate must not report a bump it did not make — the
    verdict stays a pass, the words become honest."""
    code, first = gate([CHART_BUMP, CHART_BUMP, OTHER], main_count=2)
    assert code == 0
    assert first == "no chart commits in this change — nothing to check"


def test_the_gate_still_fails_a_branch_change_that_changes_the_chart_without_a_bump(gate):
    """The fix must not neuter the gate: a change that touches the chart
    and leaves the version behind still FAILS."""
    code, first = gate([OTHER, CHART_NOBUMP], main_count=1)
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_a_branch_change_that_bumps_the_version_passes(gate):
    """A branch change that moves the version with the content passes."""
    code, first = gate([OTHER, CHART_BUMP], main_count=1)
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.2 with its content"


def test_a_branch_stacked_on_a_non_default_parent_is_not_judged_on_the_parent_stack(stacked_gate):
    """The #2396 shape: the change (`feature`) forks from a non-default
    parent (`prd`), whose own stack ends in an UNBUMPED chart pair. The
    change touches no chart, so its range — from ITS fork point, the
    parent's tip — holds zero chart commits and the gate says so.
    Merged against origin/main instead, the range reaches back to the
    default branch's fork point and swallows the parent's stack: the
    gate would FAIL on a pair the change never made."""
    code, first = stacked_gate(
        main_steps=[CHART_BUMP],
        parent_steps=[CHART_NOBUMP, CHART_NOBUMP],
        branch_steps=[OTHER],
    )
    assert code == 0
    assert first == "no chart commits in this change — nothing to check"


def test_a_branch_stacked_on_a_non_default_parent_with_a_bumped_stack(stacked_gate):
    """Same shape with the parent's pair BUMPED: the verdict must still
    be the range-empty answer, not a pass that silently validated the
    parent's pair — the change made nothing, and the words say so."""
    code, first = stacked_gate(
        main_steps=[CHART_BUMP],
        parent_steps=[CHART_BUMP, CHART_BUMP],
        branch_steps=[OTHER],
    )
    assert code == 0
    assert first == "no chart commits in this change — nothing to check"


def test_a_stacked_branch_still_fails_its_own_unbumped_change(stacked_gate):
    """The fork-point fix must not neuter the gate on stacked branches:
    a change that touches the chart from its parent's tip and leaves the
    version behind still FAILS — the pair it judges is its own commit
    against the parent's tip, the state the change starts from."""
    code, first = stacked_gate(
        main_steps=[CHART_BUMP],
        parent_steps=[CHART_BUMP],
        branch_steps=[CHART_NOBUMP],
    )
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_a_stacked_branch_that_bumps_its_own_change_passes(stacked_gate):
    """A stacked change that moves the version with its content passes —
    judged against its parent's tip, exactly the pair it made."""
    code, first = stacked_gate(
        main_steps=[CHART_BUMP],
        parent_steps=[CHART_NOBUMP],
        branch_steps=[CHART_BUMP],
    )
    assert code == 0
    assert first == "the chart's version moved 0.2.2 -> 0.2.3 with its content"


def test_a_side_lineage_merged_into_the_branch_is_not_the_fork_point(tmp_path):
    """A NEWER lineage merged into the branch produces a second maximal
    fork-point candidate whose tip is NOT a fork point: it entered
    through a merge's SECOND parent, so it is not on HEAD's first-parent
    chain and must lose to the real parent's tip. The parent's stack
    ends unbumped, so the wrong candidate (newest-date tie-break alone)
    picks the merged lineage's tip and the range swallows the parent's
    pair — a FAIL on a change that touched no chart at all."""
    repo = tmp_path / "history-side-lineage"
    repo.mkdir()
    _init_repo(repo)
    _git(repo, "checkout", "-q", "-b", "feature")
    _write(repo, f"{CHART}/values.yaml", "a: 1\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "main bump", date="2026-12-01T10:00:00 +0000")
    _git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")
    # The parent stack: two unbumped chart commits, dated EARLIER.
    _git(repo, "checkout", "-q", "-b", "prd", "main")
    _write(repo, f"{CHART}/values.yaml", "a: 2\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "prd one", date="2026-12-02T10:00:00 +0000")
    _write(repo, f"{CHART}/values.yaml", "a: 3\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "prd two", date="2026-12-02T11:00:00 +0000")
    _git(repo, "update-ref", "refs/remotes/origin/prd", "HEAD")
    # The side lineage: forks from main's tip, commits LATER than the
    # parent's tip, and is merged into the branch as its first act.
    _git(repo, "checkout", "-q", "-b", "side", "main")
    _write(repo, "README.md", "side one\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "side one", date="2026-12-03T10:00:00 +0000")
    _write(repo, "README.md", "side two\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "side two", date="2026-12-03T11:00:00 +0000")
    _git(repo, "update-ref", "refs/remotes/origin/side", "HEAD")
    _git(repo, "checkout", "-q", "feature")
    _git(repo, "reset", "-q", "--hard", "prd")
    _git(repo, "merge", "-q", "--no-ff", "-m", "merge side", "side")
    _write(repo, "README.md", "branch work\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "branch work", date="2026-12-04T10:00:00 +0000")
    _git(repo, "update-ref", "refs/remotes/origin/feature", "HEAD")
    code, first = _run(repo)
    assert code == 0
    assert first == "no chart commits in this change — nothing to check"


def test_the_merge_request_range_is_judged_on_its_own_commits(gate):
    """The merge-request path is untouched by the branch-path fix: the
    diff-base range's own unbumped pair still FAILS."""
    code, first = gate([CHART_NOBUMP, CHART_NOBUMP], main_count=0, pipeline="mr")
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_the_merge_request_range_with_a_bumped_pair_passes(gate):
    """The merge-request path's own bumped pair still passes. The span
    the verdict names runs from the diff base — the change's whole
    content, both bumps included — not from the second-newest commit."""
    code, first = gate([CHART_BUMP, CHART_BUMP], main_count=0, pipeline="mr")
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.3 with its content"


def test_the_merge_request_range_does_not_fall_through_to_older_history(gate):
    """The #2375 fix, still true: an empty diff-base range is the answer,
    even when the branch's older history carries an unbumped chart pair."""
    code, first = gate(
        [CHART_NOBUMP, CHART_NOBUMP, OTHER], main_count=2, pipeline="mr"
    )
    assert code == 0
    assert first == "no chart commits in this change — nothing to check"


def test_a_multi_commit_merge_request_whose_bump_precedes_its_last_content_commit_passes(gate):
    """A merge request may carry its bump in any of its commits: the
    change is judged as a whole — the state before its first chart
    commit against its last. Before #3150 the gate judged only the
    newest two chart commits, so a bump landing in an earlier commit of
    the same merge request, followed by one more content commit, failed
    a change whose version had moved 0.2.1 -> 0.2.2 across it."""
    code, first = gate([CHART_BUMP, CHART_NOBUMP], main_count=0, pipeline="mr")
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.2 with its content"


def test_a_multi_commit_merge_request_whose_bump_is_its_last_content_commit_passes(gate):
    """The reverse order of the bump: content first, then the bump that
    moves the version with the change's net content. The span judgment
    keeps this passing — it never demanded a bump per commit."""
    code, first = gate([CHART_NOBUMP, CHART_BUMP], main_count=0, pipeline="mr")
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.2 with its content"


def test_a_multi_commit_merge_request_that_never_bumps_still_fails(gate):
    """The span judgment does not neuter the gate: a merge request whose
    chart content changes are spread apart by a NON-chart commit still
    fails when the version never moves. Both the span judgment and the
    older pair judgment fail this shape — an unbumped change fails
    regardless of how the range is paired."""
    code, first = gate(
        [CHART_NOBUMP, OTHER, CHART_NOBUMP], main_count=0, pipeline="mr"
    )
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_a_three_commit_merge_request_span_is_judged_to_its_endpoints(gate):
    """Two bumps early in the change, content after them: the span runs
    from before the FIRST chart commit to the LAST, so the version read
    at the endpoints is 0.2.1 -> 0.2.3 and the change passes — the
    newest-pair judgment would have read 0.2.3 -> 0.2.3 and failed."""
    code, first = gate(
        [CHART_BUMP, CHART_BUMP, CHART_NOBUMP], main_count=0, pipeline="mr"
    )
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.3 with its content"


def test_a_multi_commit_squash_checkout_whose_bump_precedes_its_last_content_commit_passes(gate):
    """GitLab's SQUASH and REBASE merge methods check out the branch's
    own tip (no merge commit): the diff-base path reads HEAD directly.
    The span judgment holds there too — bump in an earlier commit of the
    branch, one more content commit on top, and the change passes."""
    code, first = gate(
        [CHART_BUMP, CHART_NOBUMP], main_count=0, pipeline="mr-squash"
    )
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.2 with its content"


def test_a_multi_commit_branch_change_whose_bump_precedes_its_last_content_commit_passes(gate):
    """The branch path (the fork-point range) judges the same span: a
    branch carrying a bump and then one more content commit passes —
    before #3150 its newest pair read as an unbumped change."""
    code, first = gate([OTHER, CHART_BUMP, CHART_NOBUMP], main_count=1)
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.2 with its content"


def test_a_checkout_without_the_default_branch_still_compares_two_chart_commits(gate):
    """The last resort is the ONLY fall-through: a checkout with no
    default branch has no merge-base, so the gate compares the last two
    chart commits of HEAD — and still fails on an unbumped pair."""
    code, first = gate(
        [CHART_NOBUMP, CHART_NOBUMP, OTHER], main_count=2, origin_main=False
    )
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_a_shallow_checkout_without_the_default_branch_does_not_blame_the_missing_ref(
    tmp_path,
):
    """#3031: no remote ref yields a merge base and `origin/main` does not
    exist AT ALL. A merge-base failure on a missing ref is not a shallow
    proximity failure: no history brings a ref that is not there, so
    blaming the missing ref would name a cause that cannot be fixed. The
    scan falls through to the last resort (a pair of this history) — and
    the gate then fails on the RELEASE LINE, whose history the shallow
    checkout cut: the failure names the cut, not the missing ref."""
    source = tmp_path / "no-default-source"
    source.mkdir()
    _history(source, [CHART_BUMP, CHART_BUMP, OTHER], main_count=2,
             origin_main=False)
    checkout = _shallow_checkout(
        tmp_path,
        "no-default-checkout",
        source,
        [("+refs/heads/feature:refs/remotes/origin/feature", 3)],
    )
    code, first, _ = _run_env(checkout, {})
    assert code == 1
    assert first.startswith(
        "FAIL: the release line's history is cut"
    )


def test_a_multi_commit_orphan_remote_branch_does_not_block_the_fork_point_scan(
    tmp_path,
):
    """#3030: the unrelated ref is an ORPHAN BRANCH with two commits, not a
    single root. Its fetched history is complete (the deepen settled it),
    so no depth of fetch can ever produce a merge base with it: treating
    it as an unreadable fork point blocks the scan until the depth budget
    fails naming a knob that cannot help. Disjointness is a fact about the
    complete history, not about a one-commit root."""
    source = tmp_path / "multi-orphan-source"
    source.mkdir()
    _history(source, [OTHER] * 9, main_count=8)
    orphan = tmp_path / "multi-orphan-source-branch"
    _orphan_repo(orphan, commits=2)

    checkout = tmp_path / "multi-orphan-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    _git(checkout, "remote", "add", "orphan", f"file://{orphan}")
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "3",
        "origin",
        "+refs/heads/*:refs/remotes/origin/*",
    )
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "1",
        "orphan",
        "+refs/heads/main:refs/remotes/origin/orphan",
    )
    # The deepen completes the orphan's history: its two commits have no
    # cut left, so the unreadable merge base is a fact, not a depth bound.
    _git(
        checkout,
        "fetch",
        "-q",
        "--deepen",
        "50",
        "orphan",
        "+refs/heads/main:refs/remotes/origin/orphan",
    )
    _git(checkout, "checkout", "-q", "--detach", "refs/remotes/origin/feature")
    code, first = _run(checkout)
    assert code == 0
    assert first == "no chart commits in this change — nothing to check"


def test_a_complete_orphan_with_no_other_candidate_refuses_to_answer(tmp_path):
    """A complete orphan ref looks disjoint, but while HEAD's own chain is
    cut the shared commit may sit below the cut. With no other candidate
    left the gate must not answer from the last resort (a pair this change
    never made): it refuses, loudly. Once HEAD's chain is complete the
    same ref is settled as disjoint and the last-resort pair answers
    normally."""
    source = tmp_path / "orphan-only-source"
    source.mkdir()
    _history(source, [CHART_BUMP, CHART_BUMP, OTHER], main_count=2,
             origin_main=False)
    orphan = tmp_path / "orphan-only-branch"
    _orphan_repo(orphan, commits=2)

    checkout = tmp_path / "orphan-only-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    _git(checkout, "remote", "add", "orphan", f"file://{orphan}")
    _git(checkout, "fetch", "-q", "--depth", "3", "origin",
         "+refs/heads/feature:refs/remotes/origin/feature")
    _git(checkout, "fetch", "-q", "--depth", "1", "orphan",
         "+refs/heads/main:refs/remotes/origin/orphan")
    _git(checkout, "fetch", "-q", "--deepen", "50", "orphan",
         "+refs/heads/main:refs/remotes/origin/orphan")
    _git(checkout, "checkout", "-q", "--detach", "refs/remotes/origin/feature")
    code, first = _run(checkout)
    assert code == 1
    assert first.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )
    # The remedy: a checkout that carries the whole history.
    _git(checkout, "fetch", "-q", "--deepen", "100", "origin",
         "+refs/heads/feature:refs/remotes/origin/feature")
    code, first = _run(checkout)
    assert code == 0
    assert first == "the chart's version moved 0.2.2 -> 0.2.3 with its content"


def test_a_checkout_without_the_default_branch_passes_on_a_bumped_pair(gate):
    """The last resort's pass branch: the two chart commits it compares
    carry their bump."""
    code, first = gate(
        [CHART_BUMP, CHART_BUMP, OTHER], main_count=2, origin_main=False
    )
    assert code == 0
    assert first == "the chart's version moved 0.2.2 -> 0.2.3 with its content"


def test_a_push_to_the_default_branch_still_judges_its_own_chart_pair(gate):
    """A default-branch push puts `origin/main` AT `HEAD`, so the
    merge-base range is empty by construction and is NOT the #2381
    answer: the last two chart commits of HEAD are the pair this push
    must be judged on, and an unbumped pair still FAILS. Before the
    merge-base==HEAD guard this returned "no chart commits in this
    change" — the gate stopped catching a missing bump on the very
    branch the deploy overlay reads."""
    code, first = gate([CHART_NOBUMP, CHART_NOBUMP], main_count=0,
                       origin_at_head=True)
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_a_push_to_the_default_branch_with_a_bump_passes(gate):
    """The default-branch push's pass branch: the pushed chart pair
    carries its bump."""
    code, first = gate([CHART_BUMP, CHART_BUMP], main_count=0,
                       origin_at_head=True)
    assert code == 0
    assert first == "the chart's version moved 0.2.2 -> 0.2.3 with its content"


def _merged_push_fixture(tmp_path, name, change_kind, complete=False):
    """A default-branch push pipeline's checkout: the tip is the MERGE
    COMMIT a merge-to-default push produces, and the remote branches are
    the failure-time set of #3125 — the merged change's branch (readable)
    plus a long-lived unrelated branch whose fork point sits below every
    fetch and whose tip is dated NEWER than any main commit (the wave/*
    shape: an unreadable ref the staleness rule cannot dismiss).

    The checkout is shallow the way the runner makes it: main at depth 3
    (HEAD is not grafted, HEAD^1 is present), the change's branch deep
    enough that its shallow cut lands BELOW the fork point, the unrelated
    branch at depth 1 (cut at its tip). `complete=True` fetches every ref
    WHOLE — the gate defers on a release line whose history is cut, so a
    test that judges a verdict wants the whole line in hand.

    Returns (before_sha, checkout) — the pre-push default-branch tip
    (CI_COMMIT_BEFORE_SHA) and the checkout to run the gate in.
    """
    source = tmp_path / f"{name}-source"
    source.mkdir()
    _init_repo(source)
    version, value = 1, 0
    for index in range(4):
        version, value = _commit_step(
            source, OTHER, version, value, f"main moves on {index}",
            date=f"2026-12-{index + 1:02d}T10:00:00 +0000",
        )
    _git(source, "checkout", "-q", "-b", "change")
    version, value = _commit_step(
        source, change_kind, version, value, "the merged change",
        date="2026-12-10T10:00:00 +0000",
    )
    _git(source, "checkout", "-q", "main")
    _git(source, "merge", "-q", "--no-ff", "-m", "merge the change", "change")
    merge_tip = _git(source, "rev-parse", "HEAD")
    before = _git(source, "rev-parse", "HEAD^1")
    # The unrelated line: forked four commits back (below main's fetch
    # depth) and dated after everything on main.
    _git(source, "branch", "wave", "main~4")
    _git(source, "checkout", "-q", "wave")
    for index in range(2):
        _write(source, "README.md", f"wave {index}\n")
        _git(source, "add", "-A")
        _git(source, "commit", "-qm", f"wave moves on {index}",
             date=f"2026-12-2{index + 5}T10:00:00 +0000")
    _git(source, "checkout", "-q", "main")
    _git(source, "update-ref", "refs/remotes/origin/main", merge_tip)
    _git(source, "update-ref", "refs/remotes/origin/change",
         _git(source, "rev-parse", "change"))
    _git(source, "update-ref", "refs/remotes/origin/wave",
         _git(source, "rev-parse", "wave"))

    checkout = _shallow_checkout(
        tmp_path,
        f"{name}-checkout",
        source,
        [
            ("+refs/heads/main:refs/remotes/origin/main", None if complete else 3),
            ("+refs/heads/change:refs/remotes/origin/change", None if complete else 4),
            ("+refs/heads/wave:refs/remotes/origin/wave", None if complete else 1),
        ],
        detach="refs/remotes/origin/main",
    )
    return before, checkout


def _main_bumped_source(tmp_path, name, main_steps, bump_message):
    """A source repo where main bumps the chart AFTER the branch's fork
    point: `main_steps` non-chart commits on main, then the fork is
    captured and main adds ONE dated commit whose content change rides a
    NEW template (so a branch values.yaml change merges cleanly over it)
    and moves the version 0.2.1 -> 0.2.2. Returns (source, fork, value)
    with the `change` branch checked out at the fork, ready for the
    fixture's own commits."""
    source = tmp_path / f"{name}-source"
    source.mkdir()
    _init_repo(source)
    version, value = 1, 0
    for index in range(main_steps):
        version, value = _commit_step(
            source, OTHER, version, value, f"main moves on {index}",
            date=f"2026-12-{index + 1:02d}T10:00:00 +0000",
        )
    fork = _git(source, "rev-parse", "HEAD")
    # main's own post-fork bump: content (a new template) + version.
    _write(source, f"{CHART}/templates/extra.yaml", "enabled: true\n")
    version += 1
    _write(
        source,
        f"{CHART}/Chart.yaml",
        f"name: genieai-umbrella\nversion: 0.2.{version}\n",
    )
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", bump_message,
         date="2026-12-09T10:00:00 +0000")
    _git(source, "checkout", "-q", "-b", "change", fork)
    return source, fork, value


def _push_after_main_bump_fixture(tmp_path, name, branch_bumps):
    """A default-branch push whose branch forked BEFORE main's own chart
    bump: main bumps 0.2.1 -> 0.2.2 (content + version) after the fork,
    the branch makes ONE chart commit — content only, or content plus
    its own bump to the same 0.2.2 — and a merge-commit merge brings it
    to main. Returns (before, checkout): the pre-push main tip (the
    pushed range's bound, itself carrying main's bump) and the checkout
    to run the gate in. This is the shape the span judgment must not
    read across divergent lines: the bound and the range's date-newest
    chart commit sit on different sides of the fork."""
    source, fork, value = _main_bumped_source(
        tmp_path, name, main_steps=3, bump_message="main bumps the chart post-fork"
    )
    value += 1
    _write(source, f"{CHART}/values.yaml", f"a: {value}\n")
    if branch_bumps:
        # Re-take main's number: the builder's bump is always to 0.2.2.
        _write(
            source,
            f"{CHART}/Chart.yaml",
            "name: genieai-umbrella\nversion: 0.2.2\n",
        )
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the branch's chart change",
         date="2026-12-10T10:00:00 +0000")
    _git(source, "checkout", "-q", "main")
    _git(source, "merge", "-q", "--no-ff", "-m", "merge the change", "change")
    before = _git(source, "rev-parse", "HEAD^1")
    checkout = _shallow_checkout(
        tmp_path,
        f"{name}-checkout",
        source,
        [("+refs/heads/main:refs/remotes/origin/main", 6)],
        detach="refs/remotes/origin/main",
    )
    return before, checkout


def test_a_push_after_main_bumped_still_fails_the_branchs_unbumped_change(tmp_path):
    """The pushed range's bound (main's pre-push tip) already carries
    main's own post-fork bump, while the range's date-newest chart
    commit sits on the merged branch's line at the FORK's version: the
    span judged between those two endpoints reads main's bump as
    reverted and launders the branch's unbumped change. The push's end
    state is the RANGE'S HEAD (the merge commit), not a date-ordered
    chart commit — judged there, the branch's own content change with no
    version move still FAILS."""
    before, checkout = _push_after_main_bump_fixture(
        tmp_path, "push-after-bump", branch_bumps=False
    )
    code, first, _ = _run_env(checkout, _push_env(before))
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_a_push_after_main_bumped_does_not_credit_mains_bump_to_the_branch(tmp_path):
    """The branch's own bump to the SAME number main already took does
    not move the label across the push: the pushed range's bound and its
    head both read 0.2.2, and the branch's content change under it would
    make one version number name two different trees. The pre-#3150 pair
    judgment passed this shape by accident (its pair read main's bump as
    the branch's own); the span judgment refuses it — bump again to move
    the label with the pushed content."""
    before, checkout = _push_after_main_bump_fixture(
        tmp_path, "push-after-bump-same", branch_bumps=True
    )
    code, first, _ = _run_env(checkout, _push_env(before))
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_a_merge_request_whose_branch_merged_main_in_does_not_credit_mains_bump(tmp_path):
    """The branch merged main mid-development, so main's own bump sits
    INSIDE the diff-base range, and the branch's own unbumped chart
    commit carries the NEWEST committer date: the span's end state is
    the range's head (the branch tip, whose tree carries main's bump
    through the merge), not the date-newest chart commit (whose tree
    predates the merge). The span's version moved 0.2.1 -> 0.2.2 — on
    MAIN's bump, not on this change's own.

    #3151: the number the change lands on is one the release line
    already spent, on a different tree of the chart. One version number
    must name one tree — the deploy repo's overlay names the release it
    installs — so the change needs its own bump."""
    source, fork, value = _main_bumped_source(
        tmp_path, "mr-merged-main", main_steps=2, bump_message="main bumps the chart"
    )
    value += 1
    _write(source, f"{CHART}/values.yaml", f"a: {value}\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the branch's unbumped chart change",
         date="2026-12-10T10:00:00 +0000")
    _git(source, "merge", "-q", "--no-ff", "-m", "merge main into change", "main")
    checkout = _shallow_checkout(
        tmp_path,
        "mr-merged-main-checkout",
        source,
        [
            ("+refs/heads/change:refs/remotes/origin/change", 8),
            ("+refs/heads/main:refs/remotes/origin/main", 8),
        ],
        detach="refs/remotes/origin/main",
    )
    # The merged-result step below COMMITS, so the checkout needs the
    # identity the runner's environment does not carry.
    # The merged-result checkout: first parent the TARGET's tip, second
    # parent the SOURCE branch — the walk the diff-base path makes.
    _merge_result_checkout(checkout, "refs/remotes/origin/change")
    code, first, _ = _run_env(checkout, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": fork,
    })
    assert code == 1
    assert first.startswith("FAIL: the chart's version '0.2.2' already names another")


def test_a_merge_request_that_bumped_after_merging_main_in_passes(tmp_path):
    """The counterpart of the merged-in bump: the branch merged main in
    AND moved the version on with its own chart change. Its end state
    carries a number the release line never spent, so the change is
    judged on its own bump — the merged-in number is not its own."""
    source, fork, value = _main_bumped_source(
        tmp_path, "mr-merged-main-own-bump", main_steps=2,
        bump_message="main bumps the chart",
    )
    value += 1
    _git(source, "merge", "-q", "--no-ff", "-m", "merge main into change", "main")
    _write(source, f"{CHART}/values.yaml", f"a: {value}\n")
    _write(source, f"{CHART}/Chart.yaml", "name: genieai-umbrella\nversion: 0.2.3\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the branch's own chart bump",
         date="2026-12-10T10:00:00 +0000")
    checkout = _shallow_checkout(
        tmp_path,
        "mr-merged-main-own-bump-checkout",
        source,
        [
            ("+refs/heads/change:refs/remotes/origin/change", 8),
            ("+refs/heads/main:refs/remotes/origin/main", 8),
        ],
        detach="refs/remotes/origin/main",
    )
    _merge_result_checkout(checkout, "refs/remotes/origin/change")
    code, first, _ = _run_env(checkout, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": fork,
    })
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.3 with its content"


def test_an_mr_of_a_branch_whose_own_tip_is_a_merge_commit_judges_the_branchs_commits(
    tmp_path,
):
    """#3317: a source branch whose own tip is a merge commit — the
    "merge main into my branch" shape — satisfies the gate's HEAD^2
    resolution, so the diff-base path took HEAD^2 for the merge result and
    walked the diff base..the OLD target tip: an empty range (or main's
    own commits), while the branch's chart edit went unjudged. An unbumped
    chart change passed green with "no chart commits in this change".

    The checkout here is the branch tip itself (the squash/rebase shape:
    no merge result is minted). The merge result must be identified by its
    first parent lying ON the target branch line, and any other shape
    falls back to HEAD — the branch's own commits."""
    repo = tmp_path / "branch-tip-merge-commit"
    repo.mkdir()
    _init_repo(repo)
    version, value = 1, 0
    for index in range(2):
        version, value = _commit_step(
            repo, OTHER, version, value, f"main moves on {index}",
            date=f"2026-12-{index + 1:02d}T10:00:00 +0000",
        )
    fork = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "-q", "-b", "change")
    version, value = _commit_step(
        repo, CHART_NOBUMP, version, value,
        "the branch's unbumped chart change",
        date="2026-12-10T10:00:00 +0000",
    )
    # main moves on AFTER the fork, and the branch merges it in — the tip
    # becomes a merge commit whose second parent is main's OLD tip.
    _git(repo, "checkout", "-q", "main")
    version, value = _commit_step(
        repo, OTHER, version, value, "main moves on post-fork",
        date="2026-12-09T10:00:00 +0000",
    )
    _git(repo, "update-ref", "refs/remotes/origin/main", "main")
    _git(repo, "checkout", "-q", "change")
    _git(repo, "merge", "-q", "--no-ff", "-m", "merge main into change", "main")
    code, first, _ = _run_env(repo, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": fork,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
    })
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_a_merge_commit_tip_with_no_target_refs_keeps_the_legacy_walk(tmp_path):
    """The RETAINED legacy branch (#3319): a merge-commit HEAD with no
    readable target tip AND no target branch named — a local run, where
    no pipeline names the line — keeps the legacy answer verbatim: the
    walk runs to HEAD^2 without proof that HEAD is a merge result, so a
    source tip that is itself a merge commit ("merge main into my
    branch") walks to HEAD^2 = the OLD main tip and the branch's own
    chart edit rides unjudged (the #3317 blind spot, exit 0). This pin
    holds that documented verdict while the named-target shape around it
    is refused: no line is named here to refuse with."""
    repo = tmp_path / "legacy-unnamed-merge-tip"
    repo.mkdir()
    _init_repo(repo)
    version, value = 1, 0
    for index in range(2):
        version, value = _commit_step(
            repo, OTHER, version, value, f"main moves on {index}",
            date=f"2026-12-{index + 1:02d}T10:00:00 +0000",
        )
    fork = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "-q", "-b", "change")
    version, value = _commit_step(
        repo, CHART_NOBUMP, version, value,
        "the branch's unbumped chart change",
        date="2026-12-10T10:00:00 +0000",
    )
    # main moves on AFTER the fork, and the branch merges it in: the tip
    # becomes a merge commit whose second parent is main's tip.
    _git(repo, "checkout", "-q", "main")
    version, value = _commit_step(
        repo, OTHER, version, value, "main moves on post-fork",
        date="2026-12-09T10:00:00 +0000",
    )
    _git(repo, "checkout", "-q", "change")
    _git(repo, "merge", "-q", "--no-ff", "-m", "merge main into change", "main")
    # No origin refs, no TARGET_LINE_REF, and NO target branch named:
    # the shape the legacy branch keeps.
    code, first, _ = _run_env(repo, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": fork,
    })
    assert code == 0
    assert first == "no chart commits in this change — nothing to check"


def test_a_fork_mr_with_a_merge_commit_tip_and_an_unreadable_target_refuses(
    tmp_path,
):
    """#3319 residual 1: a fork MR whose source tip is a merge commit and
    whose target fetch failed — no TARGET_LINE_REF, no origin/<target> —
    kept the legacy answer: merged_result=True on the bare HEAD^2
    resolution, the walk to the OLD main tip, and the release line read
    as HEAD^1 (the branch's own pre-merge tip, not any line). The
    branch's own unbumped chart change landed unjudged (exit 0) — the
    #3317 blind spot with the #3318 hole behind it. The target branch IS
    named here (a real MR pipeline whose fetch broke), so the line is
    simply not carried: the gate refuses to answer (exit 3) instead of a
    verdict over a walk it cannot verify."""
    repo = tmp_path / "fork-merge-tip-fetch-failed"
    repo.mkdir()
    _init_repo(repo)
    version, value = 1, 0
    for index in range(2):
        version, value = _commit_step(
            repo, OTHER, version, value, f"main moves on {index}",
            date=f"2026-12-{index + 1:02d}T10:00:00 +0000",
        )
    fork = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "-q", "-b", "change")
    version, value = _commit_step(
        repo, CHART_NOBUMP, version, value,
        "the branch's unbumped chart change",
        date="2026-12-10T10:00:00 +0000",
    )
    _git(repo, "checkout", "-q", "main")
    version, value = _commit_step(
        repo, OTHER, version, value, "main moves on post-fork",
        date="2026-12-09T10:00:00 +0000",
    )
    _git(repo, "checkout", "-q", "change")
    _git(repo, "merge", "-q", "--no-ff", "-m", "merge main into change", "main")
    # The fork pipeline's checkout: origin is the FORK, the target
    # project's fetch failed, so NEITHER ref names the line — and the
    # target branch is named.
    code, first, _ = _run_env(repo, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": fork,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
        "CI_MERGE_REQUEST_PROJECT_PATH": "target/project",
        "CI_PROJECT_PATH": "fork/project",
    })
    assert code == 3
    assert first.startswith(
        "CANNOT JUDGE: the release line is not carried by this checkout"
    )


def test_a_resolution_only_edit_on_a_sibling_merge_is_judged(tmp_path):
    """#3319 residual 2: the ancestor test cannot distinguish a minted
    merge result from a branch whose own tip is a merge whose FIRST
    PARENT is already on the target line — a sibling merged in as the
    branch's ONLY commit (the squash/rebase checkout: HEAD is the source
    tip, no merge result is minted). The walk then judges HEAD^2's tree
    (the sibling's), so a chart edit riding SOLELY the merge's conflict
    resolution is invisible: the listing has no chart commit, but the
    span's content is empty too — the #3152 trees-decide endpoint never
    reads the merge's tree. The endpoint of such a shape is the MERGE
    tree (HEAD) — the endpoint logic #3152 uses for the empty-listing
    shape."""
    source = tmp_path / "sibling-resolution-source"
    source.mkdir()
    _init_repo(source)
    version, value = 1, 0
    for index in range(2):
        version, value = _commit_step(
            source, OTHER, version, value, f"main moves on {index}",
            date=f"2026-12-{index + 1:02d}T10:00:00 +0000",
        )
    fork = _git(source, "rev-parse", "HEAD")
    # The sibling: no chart commit of its own.
    _git(source, "checkout", "-q", "-b", "sib")
    for index in range(2):
        _write(source, "README.md", f"sibling {index}\n")
        _git(source, "add", "-A")
        _git(source, "commit", "-qm", f"sibling moves on {index}",
             date=f"2026-12-1{index}T10:00:00 +0000")
    # main advances post-fork, and the checkout carries the tip under
    # origin's own name — the line the ancestor test reads.
    _git(source, "checkout", "-q", "main")
    _write(source, "README.md", "main moves on post-fork\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "main moves on post-fork",
         date="2026-12-20T10:00:00 +0000")
    _git(source, "update-ref", "refs/remotes/origin/main", "main")
    # The branch: forked at the fork point, its ONLY commit merges the
    # sibling in, and the merge's resolution carries the chart edit.
    _git(source, "checkout", "-q", "-b", "change", fork)
    merge = subprocess.run(
        ["git", "merge", "--no-ff", "--no-commit", "sib"],
        cwd=source, capture_output=True, text=True, check=False,
    )
    assert merge.returncode == 0, merge.stderr
    value += 1
    _write(source, f"{CHART}/values.yaml", f"a: {value}\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "merge sib (the resolution moves the chart)")
    # The squash/rebase checkout: HEAD IS the source tip.
    code, first, _ = _run_env(source, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": fork,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
    })
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_a_merge_result_reads_the_release_line_the_job_fetched(tmp_path):
    """#3318: the collision check in the merge-result shape read the
    release line from HEAD^1 — the target tip AS OF the merge result's
    minting — so a number the target line spent AFTER that was invisible.
    A branch re-taking that number over a different chart tree passed
    green; re-minting the merge result on the current tip made the
    identical change fail, the verdict following the staleness instead of
    the line. The line comes from the ref the job fetched
    (refs/remotes/target/chart-target) when the checkout carries it,
    falling back to HEAD^1 only when it does not."""
    source, fork, _ = _main_bumped_source(
        tmp_path, "stale-merge-result", main_steps=2,
        bump_message="main bumps the chart",
    )
    # The merge result is minted from the target tip BEFORE the bump: its
    # first parent does not know the number the line is about to spend.
    pre_bump = _git(source, "rev-parse", "main~1")
    value = 1
    _write(source, f"{CHART}/values.yaml", f"a: {value}\n")
    _write(source, f"{CHART}/Chart.yaml",
           "name: genieai-umbrella\nversion: 0.2.2\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the branch re-takes main's 0.2.2",
         date="2026-12-10T10:00:00 +0000")
    _git(source, "update-ref", "refs/remotes/origin/change", "change")
    checkout = _shallow_checkout(
        tmp_path,
        "stale-merge-result-checkout",
        source,
        _CHANGE_AND_MAIN_REFSPECS,
        detach=pre_bump,
    )
    _merge_result_checkout(checkout, "refs/remotes/origin/change")
    # The job fetched the CURRENT target tip — the tip that spent 0.2.2
    # after the merge result was minted.
    _git(checkout, "update-ref", "refs/remotes/target/chart-target",
         _git(source, "rev-parse", "main"))
    code, first, _ = _run_env(checkout, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": fork,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
    })
    assert code == 1
    assert first.startswith("FAIL: the chart's version '0.2.2' already names another")


def test_a_fresh_merge_result_with_the_fetched_line_still_passes_its_own_bump(
    tmp_path,
):
    """The counterpart of the fetched-line read: a merge result minted
    from the CURRENT target tip, whose fetched ref names that same tip,
    still judges the branch's own bump and passes it — preferring the
    fetched ref changes nothing when it names the line the result was
    built from."""
    source, fork, value = _main_bumped_source(
        tmp_path, "fresh-merge-result-fetched-line", main_steps=2,
        bump_message="main bumps the chart",
    )
    # The branch takes main in BEFORE its own bump, so the merge result
    # (a descendant of main's tip) merges cleanly over it.
    _git(source, "merge", "-q", "--no-ff", "-m", "merge main into change", "main")
    _, value = _commit_step(
        source, CHART_BUMP, 2, value, "the branch's own chart bump",
        date="2026-12-10T10:00:00 +0000",
    )
    _git(source, "update-ref", "refs/remotes/origin/change", "change")
    checkout = _shallow_checkout(
        tmp_path,
        "fresh-merge-result-fetched-line-checkout",
        source,
        _CHANGE_AND_MAIN_REFSPECS,
        detach="refs/remotes/origin/main",
    )
    _merge_result_checkout(checkout, "refs/remotes/origin/change")
    _git(checkout, "update-ref", "refs/remotes/target/chart-target",
         _git(source, "rev-parse", "main"))
    code, first, _ = _run_env(checkout, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": fork,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
    })
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.3 with its content"


def test_a_merge_result_minted_before_the_target_advanced_judges_the_branchs_own_range(
    tmp_path,
):
    """A merge train mints the merge result from the target tip as of the
    car's start; the target can advance before chart:lint runs, and the
    job fetches the NEWER tip. The first parent is then an ANCESTOR of the
    readable tip, not its equal — and that is still the structural proof
    of the merge-result shape: the walk stays base..HEAD^2 (the branch's
    own range), so an MR that touches no chart keeps the #2375 answer
    ("no chart commits in this change") instead of reporting the target's
    own bump as this change's version movement."""
    repo = tmp_path / "stale-mint-fetched-tip"
    repo.mkdir()
    _init_repo(repo)
    version, value = 1, 0
    for index in range(2):
        version, value = _commit_step(
            repo, OTHER, version, value, f"main moves on {index}",
            date=f"2026-12-{index + 1:02d}T10:00:00 +0000",
        )
    fork = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "-q", "-b", "change")
    _write(repo, "README.md", "the branch touches no chart\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "the branch's non-chart commit",
         date="2026-12-10T10:00:00 +0000")
    # The target tip the merge result is minted from: a chart-bumped tip.
    _git(repo, "checkout", "-q", "main")
    _write(repo, f"{CHART}/templates/extra.yaml", "enabled: true\n")
    version += 1
    _write(repo, f"{CHART}/Chart.yaml",
           f"name: genieai-umbrella\nversion: 0.2.{version}\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "main bumps the chart",
         date="2026-12-09T10:00:00 +0000")
    minted_tip = _git(repo, "rev-parse", "HEAD")
    # The target advances AFTER the minting; the job fetches this tip.
    _write(repo, "README.md", "main moves on after the minting\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "main moves on post-mint",
         date="2026-12-11T10:00:00 +0000")
    _git(repo, "update-ref", "refs/remotes/origin/main", "main")
    _git(repo, "checkout", "-q", "--detach", minted_tip)
    _git(repo, "merge", "-q", "--no-ff", "-m", "merge result", "change")
    _git(repo, "update-ref", "refs/remotes/target/chart-target", "main")
    code, first, _ = _run_env(repo, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": fork,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
    })
    assert code == 0
    assert first == "no chart commits in this change — nothing to check"


def test_a_same_project_merge_result_reads_the_fresh_target_tip(tmp_path):
    """The same-project shape fetches nothing: the checkout carries the
    target branch under origin's own name, and the runner fetches the
    CURRENT tip — which can be ahead of the tip the merge result was
    minted from. The collision check read the line from HEAD^1 there (the
    minted-from tip), so a number the line spent after the minting was
    invisible and a branch re-taking the number passed green. The line
    comes from the readable target tip (origin/<target> here) whenever it
    is readable; HEAD^1 only when no ref names the line."""
    source = tmp_path / "same-project-stale-source"
    source.mkdir()
    _init_repo(source)
    version, value = 1, 0
    for index in range(2):
        version, value = _commit_step(
            source, OTHER, version, value, f"main moves on {index}",
            date=f"2026-12-{index + 1:02d}T10:00:00 +0000",
        )
    fork = _git(source, "rev-parse", "HEAD")
    _git(source, "update-ref", "refs/remotes/origin/main", fork)
    _git(source, "checkout", "-q", "-b", "change")
    value += 1
    _write(source, f"{CHART}/values.yaml", f"a: {value}\n")
    _write(source, f"{CHART}/Chart.yaml",
           "name: genieai-umbrella\nversion: 0.2.2\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the branch re-takes 0.2.2",
         date="2026-12-10T10:00:00 +0000")
    _git(source, "update-ref", "refs/remotes/origin/change", "change")
    # The target advances AFTER the minting (it spends 0.2.2 over its own
    # content), and the runner's checkout carries the NEWER tip under
    # origin's own name. No TARGET_LINE_REF: the same-project pipeline
    # fetches nothing. The merge result itself is still minted from the
    # OLDER tip.
    _git(source, "checkout", "-q", "main")
    _write(source, f"{CHART}/templates/extra.yaml", "enabled: true\n")
    _write(source, f"{CHART}/Chart.yaml",
           "name: genieai-umbrella\nversion: 0.2.2\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "main spends 0.2.2 post-mint",
         date="2026-12-11T10:00:00 +0000")
    _git(source, "update-ref", "refs/remotes/origin/main", "main")
    minted_tip = _git(source, "rev-parse", "main~1")
    checkout = _shallow_checkout(
        tmp_path,
        "same-project-stale-checkout",
        source,
        _CHANGE_AND_MAIN_REFSPECS,
        detach=minted_tip,
    )
    _merge_result_checkout(checkout, "refs/remotes/origin/change")
    code, first, _ = _run_env(checkout, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": fork,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
    })
    assert code == 1
    assert first.startswith("FAIL: the chart's version '0.2.2' already names another")


def test_a_pushed_batch_whose_later_commit_changes_the_chart_without_a_bump_fails(tmp_path):
    """#3151: one push, two commits. The first moves the chart's content
    AND its version; the second changes the chart's content again and
    leaves the version where it was. The batch's span reads 0.2.1 ->
    0.2.2 and passes — but 0.2.2 now names two trees of the chart, the
    first commit's and the second's, and both land on the branch. The
    push's last chart commit must move the version with its content."""
    repo = tmp_path / "push-batch"
    repo.mkdir()
    _init_repo(repo)
    before = _git(repo, "rev-parse", "HEAD")
    _commit_step(repo, CHART_BUMP, 1, 0, "the bump")
    _commit_step(repo, CHART_NOBUMP, 2, 1, "the content change without a bump")
    code, first, _ = _run_env(repo, _push_env(before))
    assert code == 1
    assert first.startswith(
        "FAIL: two states of this change carry the chart's version '0.2.2'"
    )


def test_a_pushed_batch_whose_later_commit_only_touches_other_files_passes(tmp_path):
    """The counterpart of the batch above: the push's second commit
    changes no chart file, so the batch's one bump covers the whole
    batch and the number it names stays one tree."""
    repo = tmp_path / "push-batch-other"
    repo.mkdir()
    _init_repo(repo)
    before = _git(repo, "rev-parse", "HEAD")
    _commit_step(repo, CHART_BUMP, 1, 0, "the bump")
    _commit_step(repo, OTHER, 2, 1, "an unrelated change")
    code, first, _ = _run_env(repo, _push_env(before))
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.2 with its content"


def test_a_pushed_batch_that_spends_one_number_twice_fails(tmp_path):
    """#3151: one push, three commits. The first moves the chart's content
    AND its version; the second changes the chart's content again and
    leaves the version where it was; the third bumps the version once
    more. The batch's span reads 0.2.1 -> 0.2.3 and passes — but 0.2.2
    names two trees of the chart, the first commit's and the second's,
    and BOTH land on the branch. The number is spent twice."""
    repo = tmp_path / "push-batch-twice"
    repo.mkdir()
    _init_repo(repo)
    before = _git(repo, "rev-parse", "HEAD")
    _commit_step(repo, CHART_BUMP, 1, 0, "the bump")
    _commit_step(repo, CHART_NOBUMP, 2, 1, "the content change without a bump")
    _commit_step(repo, CHART_BUMP, 2, 2, "the second bump")
    code, first, _ = _run_env(repo, _push_env(before))
    assert code == 1
    assert first.startswith(
        "FAIL: two states of this change carry the chart's version '0.2.2'"
    )


def test_a_pushed_batch_that_spends_one_number_twice_apart_fails(tmp_path):
    """Two states of the SAME push that share a number need not be
    adjacent: the first commit takes 0.2.2, the second moves the
    version on to 0.2.3, and the third takes 0.2.2 again over a
    different chart content. The number names two trees of the chart,
    and both land on the branch — the comparison is over every pair of
    the batch's states, not only the neighbouring ones."""
    repo = tmp_path / "push-batch-twice-apart"
    repo.mkdir()
    _init_repo(repo)
    before = _git(repo, "rev-parse", "HEAD")
    _commit_step(repo, CHART_BUMP, 1, 0, "the first bump")
    _commit_step(repo, CHART_BUMP, 2, 1, "the second bump")
    _commit_step(repo, CHART_BUMP, 1, 2, "the third bump, back to 0.2.2")
    code, first, _ = _run_env(repo, _push_env(before))
    assert code == 1, first
    assert first.startswith(
        "FAIL: two states of this change carry the chart's version '0.2.2'"
    )


def test_a_merge_request_whose_sibling_branch_bumped_is_not_a_collision(tmp_path):
    """The counterpart of the merged-in bump: the branch merged a SIBLING
    branch in (a stacked merge request), and that sibling's bump is
    still on the sibling's line — it never lands on the target branch.
    The change's end state carries the sibling's number, and no state of
    the release line carries it: nothing collides, and the change is
    judged on its own content."""
    source = tmp_path / "stacked-mr-source"
    source.mkdir()
    _init_repo(source)
    fork = _git(source, "rev-parse", "HEAD")
    _git(source, "checkout", "-q", "-b", "inner")
    _commit_step(source, CHART_BUMP, 1, 0, "the sibling's bump")
    _git(source, "checkout", "-q", "-b", "outer", fork)
    _git(source, "merge", "-q", "--no-ff", "-m", "merge inner into outer", "inner")
    _commit_step(source, CHART_NOBUMP, 2, 1, "the change's own content")
    checkout = _shallow_checkout(
        tmp_path,
        "stacked-mr-checkout",
        source,
        [
            ("+refs/heads/outer:refs/remotes/origin/outer", 8),
            ("+refs/heads/main:refs/remotes/origin/main", 8),
        ],
        detach="refs/remotes/origin/main",
    )
    _merge_result_checkout(checkout, "refs/remotes/origin/outer")
    code, first, _ = _run_env(checkout, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": fork,
    })
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.2 with its content"


def test_a_branch_that_re_takes_the_default_branchs_number_is_not_a_collision(tmp_path):
    """A feature branch is released on ITS OWN line, not on the default
    branch's: a branch off the PRD line or a release line carries its own
    numbering, and the number it takes next may be one the DEFAULT branch
    already spent. The gate must not compare the branch's version with the
    default branch's states — that would fail a legitimate bump on every
    branch whose numbering overlaps main's."""
    source, fork, value = _main_bumped_source(
        tmp_path, "branch-re-take", main_steps=2,
        bump_message="main spends 0.2.2",
    )
    # The branch takes the same number with its own content.
    value += 1
    _write(source, f"{CHART}/values.yaml", f"a: {value}\n")
    _write(
        source, f"{CHART}/Chart.yaml",
        "name: genieai-umbrella\nversion: 0.2.2\n",
    )
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the branch's own chart change",
         date="2026-12-10T10:00:00 +0000")
    _git(source, "update-ref", "refs/remotes/origin/main", "main")
    _git(source, "update-ref", "refs/remotes/origin/change", "change")
    code, first, _ = _run_env(source, _push_env(branch="change"))
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.2 with its content"


def test_a_target_pipeline_without_its_own_project_named_refuses_the_line(
    tmp_path,
):
    """The fail-closed shape: the target project is named, the pipeline's
    own project is not. The fetch chains read an unset path as DIFFERENT
    from the target's (the fork case), so the gate refuses the
    'origin/<name>' fallback too — the line is not carried, and the gate
    says it could not judge."""
    repo = tmp_path / "no-project-path"
    repo.mkdir()
    _init_repo(repo)
    base = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "-q", "-b", "change", base)
    _commit_step(repo, CHART_BUMP, 1, 0, "the change")
    _git(repo, "update-ref", "refs/remotes/origin/main", base)
    code, output, _ = _run_env(repo, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": base,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
        "CI_MERGE_REQUEST_PROJECT_PATH": "international-telecommunications-union/genie-ai",
    })
    assert code == 3
    assert output.startswith(
        "CANNOT JUDGE: the release line is not carried by this checkout"
    )
    # The fork case: the line comes from the TARGET project, fetched
    # under the job's own ref.
    assert "refs/remotes/target/chart-target" in output
    # The machine-readable trailer is the gate's LAST two stdout lines.
    assert output.split("\n")[-2:] == ["needs: line", "release-line: none"]


def test_a_same_project_pipeline_names_the_checkout_as_the_line_s_carrier(
    tmp_path,
):
    """The same project's exit-3 answer names WHERE the release line comes
    from, and that differs by pipeline: a fork pipeline fetches the
    target project's copy, the same project fetches NOTHING — the line
    is the checkout's own copy, under origin's own name. An answer that
    names a fetch the job does not make points the reader at the wrong
    remedy, and the answer that must not be given is the one that names
    a ref the checkout never carries."""
    repo = tmp_path / "same-project-no-line"
    repo.mkdir()
    _init_repo(repo)
    base = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "-q", "-b", "change", base)
    _commit_step(repo, CHART_BUMP, 1, 0, "the change")
    # No origin/main: the checkout carries no such branch.
    code, output, _ = _run_env(repo, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": base,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
        "CI_PROJECT_PATH": "international-telecommunications-union/genie-ai",
        "CI_MERGE_REQUEST_PROJECT_PATH": "international-telecommunications-union/genie-ai",
    })
    assert code == 3
    assert "the checkout's own copy of the target branch" in output
    assert "refs/remotes/target/chart-target" not in output, (
        "the same project fetches nothing — the answer must not name a fetch"
    )
    # The carrier it names is the ONLY one that shape can reach: a
    # merged-result checkout carries the line as the merge result's first
    # parent, so the line is never None there and that shape never
    # answers exit 3.
    assert "first parent" not in output, output
    assert "merge result" not in output, output
    assert output.split("\n")[-2:] == ["needs: line", "release-line: none"]


def test_a_same_project_pipeline_reads_the_release_line_under_its_own_name(
    tmp_path,
):
    """The other side of the fork rule: when the pipeline runs in the
    merge request's TARGET project, 'origin' IS the target's remote, and
    the branch under its own name is the release line. The gate reads it
    (the job's own ref is absent in this checkout)."""
    repo = tmp_path / "same-project-line"
    repo.mkdir()
    _init_repo(repo)
    base = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "-q", "-b", "change", base)
    _commit_step(repo, CHART_BUMP, 1, 0, "the change")
    _git(repo, "update-ref", "refs/remotes/origin/main", base)
    code, output, _ = _run_env(repo, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": base,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
        "CI_PROJECT_PATH": "international-telecommunications-union/genie-ai",
        "CI_MERGE_REQUEST_PROJECT_PATH": "international-telecommunications-union/genie-ai",
    })
    assert code == 0, output
    assert "the chart's version moved 0.2.1 -> 0.2.2 with its content" in output


def test_a_fork_pipeline_does_not_read_the_forks_branch_as_the_release_line(
    tmp_path,
):
    """In a fork pipeline 'origin' is the FORK, and its branch of the
    same name is a DIFFERENT line from the merge request's target. The
    gate must not compare the change with the fork's states: the verdict
    it would answer is one it cannot justify — a change re-taking a
    number the REAL target spent would go green, because the fork's line
    never spent it. The line is simply not carried here: the gate asks
    for more history and the job fetches the target project."""
    repo = tmp_path / "fork-line"
    repo.mkdir()
    _init_repo(repo)
    base = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "-q", "-b", "change", base)
    _commit_step(repo, CHART_BUMP, 1, 0, "the change")
    # The fork's own main — the branch of the same name, NOT the target.
    _git(repo, "update-ref", "refs/remotes/origin/main", base)
    code, output, _ = _run_env(repo, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": base,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
        "CI_PROJECT_PATH": "the-fork/genie-ai",
        "CI_MERGE_REQUEST_PROJECT_PATH": "international-telecommunications-union/genie-ai",
    })
    assert code == 3
    assert output.startswith(
        "CANNOT JUDGE: the release line is not carried by this checkout"
    )


def test_the_release_line_is_read_from_the_ref_the_job_fetched(tmp_path):
    """The chart:lint job fetches the merge request's target branch as
    refs/remotes/target/chart-target — a namespace the FORK cannot
    occupy (every wildcard fetch and runner checkout writes
    refs/remotes/origin/* only), so the ref's NAME carries the
    provenance (#3186). The gate reads that ref FIRST and falls back to
    origin/<name> only when the checkout carries no such ref — and only
    in the TARGET project. A checkout carrying both must be judged on
    the one the job fetched: here the fetched line spent 0.2.2 and the
    fallback branch did not, so the two answers differ."""
    repo = tmp_path / "chart-target-ref"
    repo.mkdir()
    _init_repo(repo)
    base = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "-q", "-b", "line")
    _commit_step(repo, CHART_BUMP, 1, 0, "the line spends 0.2.2")
    line_tip = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "-q", "-b", "change", base)
    # The SAME version over a DIFFERENT chart content — the collision the
    # line's states are compared for.
    _commit_step(repo, CHART_BUMP, 1, 6, "the change")
    _git(repo, "update-ref", "refs/remotes/target/chart-target", line_tip)
    _git(repo, "update-ref", "refs/remotes/origin/main", base)
    code, first, _ = _run_env(repo, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": base,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
    })
    assert code == 1
    assert first.startswith(
        "FAIL: the chart's version '0.2.2' already names another"
    )


def test_a_fork_branch_named_chart_target_is_not_read_as_the_release_line(
    tmp_path,
):
    """The OLD namespace was the hole (#3186): refs/remotes/origin/* is
    the namespace every wildcard fetch and runner checkout writes, so a
    fork owning a branch named exactly chart-target could materialize
    its chain there — and the gate read it as the TARGET's line. The
    gate must not read any refs/remotes/origin/* ref named chart-target:
    in a fork pipeline that ref is the fork's branch, a DIFFERENT line.
    Here a checkout carries the fork's chain under exactly that name
    (and nothing under the job's ref), and its states differ from the
    target's: the gate must refuse the line as not carried (exit 3),
    not judge the change against the fork's states."""
    repo = tmp_path / "fork-chart-target"
    repo.mkdir()
    _init_repo(repo)
    base = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "-q", "-b", "line")
    # The fork's chart-target branch: an UNRELATED content (values.yaml
    # differs), carrying 0.2.9 — a number the real target never spent.
    _write(repo, f"{CHART}/values.yaml", "a: fork-only\n")
    _write(
        repo, f"{CHART}/Chart.yaml",
        "name: genieai-umbrella\nversion: 0.2.9\n",
    )
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "the fork's own chart-target branch")
    _git(repo, "checkout", "-q", "-b", "change", base)
    _commit_step(repo, CHART_BUMP, 1, 6, "the change")
    # The name the wildcard fetch (or a runner checkout) would write the
    # fork's branch under — the OLD namespace the gate used to read.
    _git(repo, "update-ref", "refs/remotes/origin/chart-target", "HEAD")
    _git(repo, "update-ref", "refs/remotes/origin/main", base)
    code, output, _ = _run_env(repo, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": base,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
        # The FORK shape: the pipeline runs in the fork, the target is
        # another project — the only shape where a fork-owned branch of
        # the job-ref's name could ever be materialized.
        "CI_PROJECT_PATH": "the-fork/genie-ai",
        "CI_MERGE_REQUEST_PROJECT_PATH": "international-telecommunications-union/genie-ai",
    })
    assert code == 3
    assert output.startswith(
        "CANNOT JUDGE: the release line is not carried by this checkout"
    )


def _release_line_push_repo(repo, branch, landed_version="0.2.2"):
    """A release line's own line with a push that re-takes a number the
    line already spent: two releases (0.2.2 then 0.2.3) and a push that
    lands `landed_version` over its own chart content. The checkout
    carries the remote tips a branch pipeline fetches — the default
    branch (the fork-point scan's fallback) and the line's own tip (the
    scan skips it: its merge base is HEAD). Returns the pre-push tip,
    the pushed range's bound."""
    _init_repo(repo)
    base = _git(repo, "rev-parse", "HEAD")
    _commit_step(repo, CHART_BUMP, 1, 0, "the first release")
    _commit_step(repo, CHART_BUMP, 2, 1, "the second release")
    before = _git(repo, "rev-parse", "HEAD")
    _write(repo, f"{CHART}/values.yaml", "a: 3\n")
    _write(
        repo, f"{CHART}/Chart.yaml",
        f"name: genieai-umbrella\nversion: {landed_version}\n",
    )
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "a push that re-takes the old number")
    _git(repo, "update-ref", "refs/remotes/origin/main", base)
    _git(repo, "update-ref", f"refs/remotes/origin/{branch.rsplit('/', 1)[-1]}", "HEAD")
    return before


def test_a_push_to_a_release_line_that_re_takes_a_spent_number_fails(tmp_path):
    """A release line — the PRD campaign line, a branch releases are
    published from — is ADVANCED by a push, so the push lands on it. A
    push that sets the version back to a number the line already spent
    lands a second tree under that number: the collision the check
    exists for, on the line the change is released on. A feature
    branch's push is not judged this way (it lands nothing yet)."""
    repo = tmp_path / "prd-push-downgrade"
    repo.mkdir()
    before = _release_line_push_repo(repo, PRD_LINE)
    code, first, _ = _run_env(repo, _push_env(before, PRD_LINE))
    assert code == 1
    assert first.startswith("FAIL: the chart's version '0.2.2' already names another")


def test_a_push_to_a_product_release_line_that_re_takes_a_spent_number_fails(
    tmp_path,
):
    """The PRODUCT release lines (release/*) are release lines too: a
    push to one lands on it, so a push that re-takes a number the line
    already spent lands a second tree under that number. Without the
    release/* arm the push would be judged as a feature branch's — a
    push that lands nothing — and the collision would never be seen."""
    repo = tmp_path / "release-line-push-downgrade"
    repo.mkdir()
    before = _release_line_push_repo(repo, "release/3.1")
    code, first, _ = _run_env(repo, _push_env(before, "release/3.1"))
    assert code == 1
    assert first.startswith(
        "FAIL: the chart's version '0.2.2' already names another"
    )


def test_the_release_lines_knob_judges_a_line_no_pattern_hardcodes(tmp_path):
    """#3183: the set of release lines is DEPLOY-repo configuration — it
    grows when an operator opens a campaign line, and a line the gate's
    hardcoded patterns do not name is silently judged as a FEATURE
    branch: the push lands on a published line and the collision check
    never runs. The CHART_RELEASE_LINE_PATTERNS knob (the chart:lint
    job's variables block) names the lines: a push to a branch only the
    knob declares is judged as the release-line push it is — here a push
    that re-takes a spent number FAILS, where the hardcoded patterns
    would have passed it."""
    repo = tmp_path / "knob-release-line"
    repo.mkdir()
    before = _release_line_push_repo(repo, "publish/canary")
    env = _push_env(before, "publish/canary")
    env["CHART_RELEASE_LINE_PATTERNS"] = "publish/*"
    code, first, _ = _run_env(repo, env)
    assert code == 1
    assert first.startswith(
        "FAIL: the chart's version '0.2.2' already names another"
    )


def test_the_release_lines_knob_defaults_to_the_hardcoded_lines(tmp_path):
    """The knob's empty and unset readings keep the default lines: a
    variable declared EMPTY in the job config must not silently strip
    the default lines — every push would then be judged as a feature
    branch's, and the collision check would never run (the dangerous
    direction). Empty means the default, not none."""
    repo = tmp_path / "knob-default-lines"
    repo.mkdir()
    before = _release_line_push_repo(repo, PRD_LINE)
    for value in ("", "   "):
        env = _push_env(before, PRD_LINE)
        env["CHART_RELEASE_LINE_PATTERNS"] = value
        code, first, _ = _run_env(repo, env)
        assert code == 1, f"knob={value!r}: {first}"
        assert first.startswith(
            "FAIL: the chart's version '0.2.2' already names another"
        )


def test_the_release_line_lists_cannot_drift():
    """#3191: the gate and the deepen script once kept TWO copies of the
    release-line list, and nothing kept them in step — a line the loop
    missed re-enabled the wildcard fetch (the wasted download), a line
    the gate missed turned a published push into a feature-branch push
    with no collision check. ONE knob owns the list now, and the two
    spellings that must agree are pinned here: the job's variable and
    the gate's default — any drift fails this test."""
    root = Path(__file__).resolve().parents[2]
    gate = (root / "scripts/ci/chart-version-check.py").read_text(
        encoding="utf-8"
    )
    shell = (root / "scripts/ci/chart-lint-check.sh").read_text(
        encoding="utf-8"
    )
    ci = yaml.safe_load((root / ".gitlab-ci.yml").read_text(encoding="utf-8"))
    m = re.search(r"DEFAULT_RELEASE_LINE_PATTERNS = \(([^)]*)\)", gate)
    assert m, "the gate's default release-line patterns literal is missing"
    gate_patterns = sorted(re.findall(r'"([^"]+)"', m.group(1)))
    variables = ci["chart:lint"]["variables"]
    assert "CHART_RELEASE_LINE_PATTERNS" in variables, (
        "the chart:lint job must declare CHART_RELEASE_LINE_PATTERNS — "
        "the one place an operator names the release lines"
    )
    ci_patterns = sorted(variables["CHART_RELEASE_LINE_PATTERNS"].split())
    assert ci_patterns == gate_patterns
    # The runner script carries NO release-line list of its own: it
    # fetches the target branch by name, and the gate owns the list.
    assert "CHART_RELEASE_LINE_PATTERNS" not in shell
    # The target-branch ref is a cross-file literal pair of the same
    # shape: TARGET_LINE_REF in the gate, CHART_TARGET_REF in the
    # runner script. A rename on one side would send every merge-request
    # pipeline to "the release line is not carried" instead of the line —
    # pin the pair here too.
    m = re.search(r'^TARGET_LINE_REF = "([^"]+)"', gate, re.MULTILINE)
    assert m, "the gate's TARGET_LINE_REF literal is missing"
    gate_ref = m.group(1)
    m = re.search(r'^CHART_TARGET_REF="([^"]+)"', shell, re.MULTILINE)
    assert m, "the runner script's CHART_TARGET_REF literal is missing"
    assert gate_ref == m.group(1)


def test_the_runner_asks_the_gate_about_every_chart_release():
    """The chart releases are named in two places: the runner script asks
    the gate about each of them, and the gate owns each release's
    watched paths. A release the gate knows and the script does not ask
    about is judged by NOBODY — the job goes green on a change that
    release needed a bump for. The two lists must agree."""
    root = Path(__file__).resolve().parents[2]
    shell = (root / "scripts/ci/chart-lint-check.sh").read_text(encoding="utf-8")
    m = re.search(r"^CHARTS=\(([^)]*)\)", shell, re.MULTILINE)
    assert m, "the runner script's CHARTS literal is missing"
    asked = m.group(1).split()
    known = set(_load_gate_module().WATCH_SETS)
    assert asked, "the runner script asks the gate about no release"
    assert set(asked) == known, (
        f"the runner script asks about {sorted(asked)} and the gate knows "
        f"{sorted(known)} — a release one of them does not name is judged "
        "by nobody"
    )


def test_the_runner_judges_every_chart_release(tmp_path):
    """The runner asks the gate about each chart release, and each release
    is judged against its OWN watched paths. A release the runner does not
    ask about is judged by NOBODY: a change that release needed a bump for
    goes green. This change touches the IDENTITY release only — the
    umbrella must answer "nothing to check" and the identity release must
    answer about its own version, so BOTH verdicts must appear."""
    source = tmp_path / "source"
    source.mkdir()
    _init_repo(source)
    _write(source, "charts/genieai-identity-assets/Chart.yaml",
           "name: genieai-identity-assets\nversion: 0.1.0\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the identity release")
    _git(source, "checkout", "-q", "-b", "feature")
    _write(source, "charts/genieai-identity-assets/values.yaml", "a: 0\n")
    _write(source, "charts/genieai-identity-assets/Chart.yaml",
           "name: genieai-identity-assets\nversion: 0.1.1\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the identity release's own change")
    target_main = _git(source, "rev-parse", "main")
    feature_tip = _git(source, "rev-parse", "HEAD")
    checkout = tmp_path / "checkout"
    _git(tmp_path, "clone", "-q", f"file://{source}", str(checkout))
    _git(checkout, "checkout", "-q", "feature")

    proc = _run_check_script(checkout, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": target_main,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
        "CI_PROJECT_PATH": "genie-ai/genie-ai",
        "CI_MERGE_REQUEST_PROJECT_PATH": "genie-ai/genie-ai",
        "CI_COMMIT_SHA": feature_tip,
    })
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "nothing to check" in proc.stdout, (
        "the umbrella release must be judged too — it watches none of this "
        "change's paths, and it must say so"
    )
    assert "the chart's version moved 0.1.0 -> 0.1.1 with its content" in proc.stdout, (
        "the identity release must be judged too"
    )


def test_the_runner_reports_the_first_gate_that_fails(tmp_path):
    """The job reports the FIRST answer that is not a pass. The two gates
    can answer differently: a change the umbrella needs a bump for (exit 1)
    and a release whose release line the checkout does not carry (exit 3).
    The job must report the umbrella's failure, not the identity
    release's."""
    source = tmp_path / "source"
    source.mkdir()
    _init_repo(source)
    _write(source, "charts/genieai-identity-assets/Chart.yaml",
           "name: genieai-identity-assets\nversion: 0.1.0\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the identity release")
    _git(source, "checkout", "-q", "-b", "feature")
    # The shared library chart moves — both releases watch it — and the
    # identity release's version moves with it, but the umbrella's does
    # not: the umbrella fails (exit 1).
    _write(source, "charts/genieai-common/values.yaml", "a: 0\n")
    _write(source, "charts/genieai-identity-assets/Chart.yaml",
           "name: genieai-identity-assets\nversion: 0.1.1\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "a shared change, one bump")
    feature_tip = _git(source, "rev-parse", "HEAD")
    target_main = _git(source, "rev-parse", "main")
    checkout = tmp_path / "checkout"
    _git(tmp_path, "clone", "-q", f"file://{source}", str(checkout))
    _git(checkout, "checkout", "-q", "feature")

    # A same-project pipeline whose checkout does not carry the target
    # branch: the identity release's gate cannot judge the line (exit 3)
    # while the umbrella's gate answers its own failure (exit 1). No
    # fetch happens here — a FAILED fetch would abort before any gate
    # runs (#3319), and this rule is about the GATES' answers.
    proc = _run_check_script(checkout, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": target_main,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "gone",
        "CI_PROJECT_PATH": "genie-ai/genie-ai",
        "CI_MERGE_REQUEST_PROJECT_PATH": "genie-ai/genie-ai",
        "CI_COMMIT_SHA": feature_tip,
    })
    assert proc.returncode == 1, (
        "the job must report the FIRST failing gate (the umbrella's exit 1)"
        + proc.stdout + proc.stderr
    )
    assert "FAIL: the chart's content changed without a version bump" in proc.stdout


def test_the_runner_fails_loudly_on_a_history_it_cannot_read(tmp_path):
    """The runner propagates the gate's loud failure: a checkout whose
    history is short turns the check into a no-op, and a green pipeline
    would launder a missing version bump. The job must go red."""
    source = tmp_path / "source"
    source.mkdir()
    _init_repo(source)
    _filler_commits(source, 300)
    tip = _git(source, "rev-parse", "HEAD")
    old = _git(source, "rev-parse", "HEAD~250")
    checkout = _shallow_checkout(
        tmp_path, "checkout", source,
        [("+refs/heads/main:refs/remotes/origin/main", 1)],
        detach="refs/remotes/origin/main",
    )
    proc = _run_check_script(checkout, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": old,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
        "CI_PROJECT_PATH": "group/project",
        "CI_MERGE_REQUEST_PROJECT_PATH": "group/project",
        "CI_COMMIT_SHA": tip,
    })
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "the chart history this change lives in could not be read" in proc.stdout


def test_the_runner_and_the_gate_agree_on_which_pipeline_is_the_fork(
    tmp_path, monkeypatch
):
    """The fork rule lives in TWO files: the gate's in_target_project()
    (which decides whether origin's branch of the target's name may be
    read as the release line) and the runner's shell copy of it (which
    decides whether it must fetch that line from the target project).
    They must read the same inputs the same way: the exit-3 answer
    names the target-project fetch exactly when the runner's copy
    decided the fork case, so a divergence between the two copies would
    have the gate pointing at a fetch that never ran — or at a checkout
    that carries the line when the job never fetched it.

    Each case states what the RUNNER does (a fetch or not) and what the
    GATE answers (its exit code and, where it cannot judge, the line it
    names as the carrier)."""
    module = _load_gate_module()
    source = tmp_path / "source"
    source.mkdir()
    _init_repo(source)
    _git(source, "checkout", "-q", "-b", "feature")
    _commit_step(source, CHART_BUMP, 1, 0, "the chart change")
    feature_tip = _git(source, "rev-parse", "HEAD")
    target_main = _git(source, "rev-parse", "main")
    checkout = tmp_path / "checkout"
    _git(tmp_path, "clone", "-q", f"file://{source}", str(checkout))
    _git(checkout, "checkout", "-q", "feature")

    # (name, the pipeline's own project, the target project, a target
    # branch named?, the gate's exit code, the carrier it names)
    cases = [
        ("same-project", "group/project", "group/project", True, 0, None),
        ("fork", "fork/project", "group/project", True, 3,
         "the target project's copy"),
        ("no-project", None, "group/project", True, 3,
         "the target project's copy"),
        ("no-target-project", "group/project", None, True, 0, None),
        ("no-target-branch", "group/project", "group/project", False, 3,
         "This pipeline names no target branch"),
        ("no-target-branch-fork", "fork/project", "group/project", False, 3,
         "This pipeline names no target branch"),
    ]
    for name, project, target_project, target_named, code, carrier in cases:
        env = {
            "CI_MERGE_REQUEST_DIFF_BASE_SHA": target_main,
            "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main" if target_named else "",
            "CI_SERVER_URL": f"file://{tmp_path}/no-such-target",
            "CI_SERVER_HOST": "127.0.0.1:1",
            "CI_JOB_TOKEN": "token-not-logged",
            "CI_COMMIT_SHA": feature_tip,
        }
        if project is not None:
            env["CI_PROJECT_PATH"] = project
        if target_project is not None:
            env["CI_MERGE_REQUEST_PROJECT_PATH"] = target_project
        # The runner, under a git shim that logs every invocation.
        shim_root = tmp_path / name
        shim_root.mkdir()
        shim_env, log = _shim_git(shim_root, env)
        _run_check_script(checkout, shim_env)
        invocations = log.read_text(encoding="utf-8")
        fetched = _ran_fetch(
            invocations,
            refspec="+refs/heads/main:refs/remotes/target/chart-target",
        )
        # The gate's own copy of the rule, under the same environment.
        for key in ("CI_PROJECT_PATH", "CI_MERGE_REQUEST_PROJECT_PATH"):
            monkeypatch.delenv(key, raising=False)
        if project is not None:
            monkeypatch.setenv("CI_PROJECT_PATH", project)
        if target_project is not None:
            monkeypatch.setenv("CI_MERGE_REQUEST_PROJECT_PATH", target_project)
        same_project = module.in_target_project()
        expected_fetch = target_named and not same_project
        if expected_fetch:
            assert fetched, (
                f"{name}: the runner must fetch the release line from the "
                "target project"
            )
        else:
            # NO fetch at all — not even one for another branch: the
            # runner fetches by name, and a pipeline that names no target
            # branch fetches nothing.
            assert not _ran_fetch(invocations), (
                f"{name}: the runner must fetch nothing — the gate answers "
                f"same_project={same_project} (expected fetch="
                f"{expected_fetch})"
            )
        # The gate's own answer in that shape: its exit code, and the
        # line it names as the carrier when it cannot judge.
        gate_code, gate_output, _ = _run_env(checkout, env)
        assert gate_code == code, f"{name}: the gate answered {gate_code}"
        if carrier is not None:
            assert carrier in gate_output, f"{name}: {gate_output}"


def test_the_runner_fails_closed_on_the_fork_case(tmp_path):
    """The fork rule — 'origin is the fork, the release line lives in the
    TARGET project' — lives in both files: the gate decides whether
    origin's branch of the target's name may be read as the release
    line, and the runner decides whether it must fetch that line from
    the target project. Both fail CLOSED: a target project named and a
    project that is not it — or NO project at all — is the fork case.
    The runner fetching the FORK's line instead would put the fork's
    chain under the target ref the gate reads, and the verdict would be
    over the wrong line (#3186)."""
    source = tmp_path / "source"
    source.mkdir()
    _init_repo(source)
    _git(source, "checkout", "-q", "-b", "feature")
    _commit_step(source, CHART_BUMP, 1, 0, "the chart change")
    feature_tip = _git(source, "rev-parse", "HEAD")
    target_main = _git(source, "rev-parse", "main")
    checkout = tmp_path / "checkout"
    _git(tmp_path, "clone", "-q", f"file://{source}", str(checkout))
    _git(checkout, "checkout", "-q", "feature")

    env, log = _shim_git(tmp_path, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": target_main,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
        "CI_MERGE_REQUEST_PROJECT_PATH": "target/project",
        # No CI_PROJECT_PATH: the runner cannot tell the projects apart,
        # so it must assume the fork.
        "CI_SERVER_URL": f"file://{tmp_path}/no-such-target",
        "CI_SERVER_HOST": "127.0.0.1:1",
        "CI_JOB_TOKEN": "token-not-logged",
        "CI_COMMIT_SHA": feature_tip,
    })
    _run_check_script(checkout, env)
    invocations = log.read_text(encoding="utf-8")
    assert _ran_fetch(
        invocations, refspec="+refs/heads/main:refs/remotes/target/chart-target"
    ), (
        "a target project named and no project of its own is the fork case: "
        "the line must be fetched from the target project"
    )


def test_the_collision_check_diffs_one_pair_not_every_pair(tmp_path, monkeypatch):
    """#3184: the collision check compared every candidate pair with ONE
    `git diff` process each — quadratic in the version group (a carried
    number lives on many states of a line: 30 states sharing one number
    measured 1185 diff processes). The comparison is FINGERPRINTS now:
    one `git ls-tree` per state, compared in Python, with the ONE
    reported pair still diffed (its changed-path list is part of the
    verdict). This fixture: three landed states carrying the same
    number over three different chart contents. The verdict must be the
    pair the rule reports, and the diff count must stay at ONE — a
    return to per-pair diffing fails this test."""
    repo = tmp_path / "fingerprint-group"
    repo.mkdir()
    _init_repo(repo)
    shas = []
    for index in range(3):
        _write(repo, f"{CHART}/values.yaml", f"a: {index}\n")
        _write(
            repo, f"{CHART}/Chart.yaml",
            "name: genieai-umbrella\nversion: 0.2.2\n",
        )
        _git(repo, "add", "-A")
        _git(repo, "commit", "-qm", f"three states, one number {index}")
        shas.append(_git(repo, "rev-parse", "HEAD"))
    gate = _load_gate_module()
    # The module's git() helper runs in the PROCESS's working directory:
    # the fixture repo is the cwd the pair comparison must read.
    monkeypatch.chdir(repo)
    calls = []
    real_git = gate.git

    def counting_git(*args):
        calls.append(args[0])
        return real_git(*args)

    gate.git = counting_git
    try:
        reuse = gate.spent_number(
            [],
            [(sha, "0.2.2") for sha in shas],
            CHART,
        )
    finally:
        gate.git = real_git
    assert reuse is not None
    first, second, version, changed, case = reuse
    assert case == "landed"
    assert version == "0.2.2"
    # The verdict's changed paths still come from ONE git diff of the
    # reported pair.
    assert calls.count("diff") == 1, (
        "the collision check must diff only the pair it reports — a diff "
        "per candidate pair is the quadratic cost #3184 removed"
    )
    # The fingerprints: at most one ls-tree per state — never one per
    # pair (the first collision short-circuits the walk, so a group of
    # three may fingerprint only its first two states).
    assert calls.count("ls-tree") <= len(shas), (
        "the fingerprints must be computed at most once per state, not "
        "per pair"
    )


def test_a_push_that_sets_a_spent_number_back_without_touching_the_content_fails(
    tmp_path,
):
    """The collision check judges the version the change LANDS, not the
    content the change touches. A push that sets the version back to a
    number the line already spent — over a DIFFERENT chart content, the
    content it left alone — names two trees under one number, and the
    gate must fail it: the span touched no content, but the number the
    change lands is spoken for."""
    repo = tmp_path / "spent-number-back"
    repo.mkdir()
    _init_repo(repo)
    base = _git(repo, "rev-parse", "HEAD")
    # The line spends 0.2.2 over one tree, then 0.2.3 over another.
    _commit_step(repo, CHART_BUMP, 1, 0, "the first release")
    _commit_step(repo, CHART_BUMP, 2, 1, "the second release")
    before = _git(repo, "rev-parse", "HEAD")
    # The push takes the old number back — and touches NO content.
    _write(
        repo, f"{CHART}/Chart.yaml",
        "name: genieai-umbrella\nversion: 0.2.2\n",
    )
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "a push that takes the old number back")
    # A release-line push names its line as HEAD, so no remote ref is read.
    code, output, _ = _run_env(repo, _push_env(before))
    assert code == 1
    assert "FAIL: the chart's version '0.2.2' already names another" in output


def test_a_manifest_edit_that_moves_no_version_says_so(tmp_path):
    """The empty-span verdict must state what happened: a manifest edit
    that moves no version says the version STAYED, not that it moved to
    itself. The verdict is the operator's only account of the gate."""
    repo = tmp_path / "manifest-only"
    repo.mkdir()
    _init_repo(repo)
    before = _git(repo, "rev-parse", "HEAD")
    _write(
        repo, f"{CHART}/Chart.yaml",
        "name: genieai-umbrella\nversion: 0.2.1\ndescription: a fix\n",
    )
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "a description fix")
    code, output, _ = _run_env(repo, _push_env(before))
    assert code == 0
    assert (
        "the chart's version stayed at 0.2.1 without a content change" in output
    )


def test_a_release_lines_push_is_judged_as_the_push_it_is(tmp_path):
    """A release line's push is judged as the push it carries: the line's
    own earlier pushes were judged when they landed, and the branch's
    outstanding range is not this push's business (its fork point with
    the default branch is shaped by whichever branches exist at fetch
    time — #3125). So a push that moves the chart's content without a
    bump FAILS on a release line, even though an earlier bump of the
    same line moved the version."""
    repo = tmp_path / "prd-push-batch"
    repo.mkdir()
    _init_repo(repo)
    base = _git(repo, "rev-parse", "HEAD")
    _commit_step(repo, CHART_BUMP, 1, 0, "the line's first release")
    before = _git(repo, "rev-parse", "HEAD")
    _commit_step(repo, CHART_NOBUMP, 2, 1, "the push that changes the content")
    _git(repo, "update-ref", "refs/remotes/origin/main", base)
    _git(repo, "update-ref", "refs/remotes/origin/prd", "HEAD")
    code, first, _ = _run_env(repo, _push_env(before, PRD_LINE))
    assert code == 1
    assert first.startswith(
        "FAIL: the chart's content changed without a version bump."
    )


def test_a_push_to_a_release_line_with_its_own_bump_passes(tmp_path):
    """The counterpart: a release line's push that brings its own bump
    spends that number once, on the line it advances, and passes."""
    repo = tmp_path / "prd-push-bump"
    repo.mkdir()
    _init_repo(repo)
    _commit_step(repo, CHART_BUMP, 1, 0, "the first release")
    before = _git(repo, "rev-parse", "HEAD")
    _commit_step(repo, CHART_BUMP, 2, 1, "the release line's own bump")
    code, first, _ = _run_env(repo, _push_env(before, PRD_LINE))
    assert code == 0
    assert first == "the chart's version moved 0.2.2 -> 0.2.3 with its content"


def test_a_push_that_carries_a_number_the_line_already_spent_twice_passes(tmp_path):
    """A release line that spent one number TWICE — its own history
    carries that number over two trees — must not make the NEXT push
    fail.

    The push's first commit merely carries the number forward: it lands
    the line's own tree and spends nothing. The push's own release then
    spends the next number, once. Judged the other way — the carried
    commit compared with the line's OLDEST state under that number —
    the push failed, in one order of the batch and not in the other:
    which is how the number came to be spent twice in the first place.
    """
    repo = tmp_path / "carried-number"
    repo.mkdir()
    _init_repo(repo)
    # The line spends 0.2.2 over two trees: the release that set it,
    # then a content change that did not move the version.
    _commit_step(repo, CHART_BUMP, 1, 0, "the line's release")
    _commit_step(repo, CHART_NOBUMP, 1, 1, "a content change without a bump")
    before = _git(repo, "rev-parse", "HEAD")
    # The push: a commit that touches no chart (it carries the number
    # forward), then the push's own release.
    _commit_step(repo, OTHER, 1, 1, "a commit that touches no chart")
    _commit_step(repo, CHART_BUMP, 2, 2, "the push's own release")
    code, output, _ = _run_env(repo, _push_env(before, PRD_LINE))
    assert code == 0, output
    assert "the chart's version moved 0.2.2 -> 0.2.3 with its content" in output


def test_a_push_that_carries_a_number_the_line_already_spent_twice_passes_in_either_order(
    tmp_path,
):
    """The counterpart: the batch's ORDER must not change the verdict.
    The same push with the release first and the carried commit last
    lands two states under one number (the release's), and the content
    under that number is the same tree — so it spends the number once
    and passes, exactly as the other order does."""
    repo = tmp_path / "carried-number-order"
    repo.mkdir()
    _init_repo(repo)
    _commit_step(repo, CHART_BUMP, 1, 0, "the line's release")
    _commit_step(repo, CHART_NOBUMP, 1, 1, "a content change without a bump")
    before = _git(repo, "rev-parse", "HEAD")
    # The same two commits, the other way round: the release first, the
    # commit that carries the number forward last.
    _commit_step(repo, CHART_BUMP, 2, 2, "the push's own release")
    _commit_step(repo, OTHER, 2, 2, "a commit that touches no chart")
    code, output, _ = _run_env(repo, _push_env(before, PRD_LINE))
    assert code == 0, output
    assert "the chart's version moved 0.2.2 -> 0.2.3 with its content" in output


def test_a_push_to_a_feature_branch_is_not_judged_against_its_own_line(tmp_path):
    """A feature branch lands on its PARENT, and the pipeline names only
    the fork point — not that parent. Its own push therefore lands
    nothing yet: the number its first commit took and the number its
    second commit re-takes are two states of a branch that has not
    landed anywhere, and the merge request that lands it judges that,
    against the branch it targets. (A release line's push IS judged
    against the line it advances.)"""
    source = tmp_path / "feature-push-source"
    source.mkdir()
    _init_repo(source)
    version, value = 1, 0
    for index in range(2):
        version, value = _commit_step(
            source, OTHER, version, value, f"main moves on {index}",
            date=f"2026-12-{index + 1:02d}T10:00:00 +0000",
        )
    fork = _git(source, "rev-parse", "HEAD")
    _git(source, "checkout", "-q", "-b", "change", fork)
    version, value = _commit_step(
        source, CHART_BUMP, version, value, "the branch's bump",
        date="2026-12-09T10:00:00 +0000",
    )
    before = _git(source, "rev-parse", "HEAD")
    # The branch's content moves again, and the version does not: the
    # branch's own line now carries 0.2.2 twice — but it lands nowhere
    # yet.
    _commit_step(
        source, CHART_NOBUMP, version, value, "the branch's content change",
        date="2026-12-10T10:00:00 +0000",
    )
    _git(source, "update-ref", "refs/remotes/origin/main", "main")
    _git(source, "update-ref", "refs/remotes/origin/change", "change")
    code, first, _ = _run_env(source, _push_env(before, "change"))
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.2 with its content"


def _shallow_release_line_push(tmp_path, name, landed_version):
    """A release line's push in a SHALLOW checkout: the same line the
    complete helper builds, cut at two commits. The states below the
    cut were not read — and the gate cannot see a number those states
    spent. Returns (before, checkout): the pre-push tip (the pushed
    range's bound) and the checkout to run the gate in."""
    source = tmp_path / f"{name}-source"
    source.mkdir()
    before = _release_line_push_repo(source, "main", landed_version)
    checkout = _shallow_checkout(
        tmp_path,
        f"{name}-checkout",
        source,
        [("+refs/heads/main:refs/remotes/origin/main", 2)],
        detach="refs/remotes/origin/main",
    )
    return before, checkout


def _add_other_branch(source):
    """Another branch in the fixture's source repository: the tip a
    wildcard fetch would bring, whose presence (or absence) in the
    checkout is how the wildcard-skip tests tell what the deepen loop
    fetched. Returns the branch's tip in the SOURCE repo (the checkout
    must fetch it itself to show it)."""
    _git(source, "checkout", "-q", "-b", "other", "main")
    _write(source, "README.md", "another line\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the other line")
    _git(source, "checkout", "-q", "main")
    return _git(source, "rev-parse", "other")


def test_a_cut_release_line_fails_when_the_version_may_be_below(
    tmp_path,
):
    """The release line's history is cut: the states below the cut were
    not read, and one of them may carry the version this change lands,
    over a different chart content — the failure the check exists for.
    The gate cannot tell, so it FAILS instead of answering: the chart:lint
    job checks out the whole history, so a cut line there means the
    checkout is not the job's. (With the whole line in hand, the same push
    FAILS on the collision itself — see
    test_a_push_to_a_release_line_that_re_takes_a_spent_number_fails.)"""
    before, checkout = _shallow_release_line_push(
        tmp_path, "cut-release-line", "0.2.2"
    )
    code, first, _ = _run_env(checkout, _push_env(before, PRD_LINE))
    assert code == 1
    assert first.startswith(
        "FAIL: the release line's history is cut"
    )


def test_a_cut_release_line_fails_whatever_the_change_lands(
    tmp_path,
):
    """The cut decides, not the version the change lands. A change that
    brings a fresh number cannot collide with a state the cut hides — as
    far as the read can tell — and a change that brings an old one can.
    The gate cannot tell the two apart: a line's version numbers only
    rise over the READ window, not over the whole line, and a line that
    dips below the cut breaks that (the hidden states can carry a number
    higher than the visible one). So the gate fails either way."""
    before, checkout = _shallow_release_line_push(
        tmp_path, "cut-release-line-fresh", "0.2.4"
    )
    code, first, _ = _run_env(checkout, _push_env(before, PRD_LINE))
    assert code == 1
    assert first.startswith(
        "FAIL: the release line's history is cut"
    )


def test_a_range_beyond_the_checkout_is_a_loud_failure(tmp_path):
    """The change's own bound (here the pushed range's start) sits beyond
    what the checkout carries. The gate cannot judge the pair, and the
    fallback it used to take — the last two chart commits of HEAD — judges
    a pair this change never made, which launders an unbumped change into
    a green pipeline. So it fails loudly, and the message names the
    remedy: a checkout that carries the whole history."""
    source = tmp_path / "publish-range-source"
    source.mkdir()
    _init_repo(source)
    pre_push_tip = _git(source, "rev-parse", "HEAD")
    _commit_step(source, CHART_NOBUMP, 1, 0, "the unbumped chart change")
    for index in range(3):
        _commit_step(source, OTHER, 1, 0, f"main moves on {index}")
    _git(source, "update-ref", "refs/remotes/origin/main", "HEAD")
    checkout = tmp_path / "publish-range-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    _git(checkout, "fetch", "-q", "--depth", "2", "origin",
         "+refs/heads/main:refs/remotes/origin/main")
    _git(checkout, "checkout", "-q", "--detach", "refs/remotes/origin/main")
    code, output, _ = _run_env(checkout, _push_env(pre_push_tip))
    assert code == 1
    assert output.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )
    assert "the job's whole-history checkout" in output


def test_the_uncarried_line_answer_names_the_cause_it_cannot_judge(tmp_path):
    """The line is not carried at all: a fork pipeline whose
    target-project fetch has not brought the line. The gate cannot judge
    the change's version against the line's, so it says so (exit 3) and
    the job fails on that answer — no history deepens a line that never
    arrives."""
    repo = tmp_path / "publish-uncarried"
    repo.mkdir()
    _init_repo(repo)
    base = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "-q", "-b", "change", base)
    _commit_step(repo, CHART_BUMP, 1, 0, "the change")
    _git(repo, "update-ref", "refs/remotes/origin/main", base)
    code, output, _ = _run_env(repo, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": base,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
        "CI_PROJECT_PATH": "the-fork/genie-ai",
        "CI_MERGE_REQUEST_PROJECT_PATH": "international-telecommunications-union/genie-ai",
    })
    assert code == 3
    assert output.startswith(
        "CANNOT JUDGE: the release line is not carried by this checkout"
    )
    assert "refs/remotes/target/chart-target" in output
    # The machine-readable trailer survives on the one exit-3 answer left
    # (#3199), in the shape origin/main published: the gate needs the LINE
    # and resolved none. Both lines are pinned — a later edit that drops
    # the first one silently breaks the contract.
    assert output.split("\n")[-2:] == ["needs: line", "release-line: none"], output


def test_the_cut_line_answer_fails_and_names_the_line(tmp_path):
    """The line IS carried but cut: the gate cannot compare the versions
    the line spends, so it fails loudly and names the line whose history
    it could not read."""
    before, checkout = _shallow_release_line_push(
        tmp_path, "publish-cut-line", "0.2.2"
    )
    code, output, _ = _run_env(checkout, _push_env(before, PRD_LINE))
    assert code == 1
    assert output.startswith(
        "FAIL: the release line's history is cut"
    )
    assert "The release line is HEAD" in output


def test_a_merge_request_whose_release_line_is_not_carried_cannot_be_judged(
    tmp_path,
):
    """The release line is the merge request's TARGET branch, and the
    chart:lint job fetches it before the gate runs. A checkout that
    does not carry it cannot be compared with the states the line holds
    — so the gate says it could not judge (exit 3) instead of skipping
    the comparison and answering PASS: a change that re-takes a number
    the line spent would otherwise go green. The job FAILS on that
    answer: no history brings a line that never arrived."""
    repo = tmp_path / "no-target"
    repo.mkdir()
    diff_base = _history(repo, [CHART_BUMP], main_count=0)
    code, output, _ = _run_env(repo, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": diff_base,
        # The release line IS named — the checkout simply does not carry
        # it: neither under the name the job fetches it under
        # (refs/remotes/target/chart-target) nor under its own.
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "the-release-line",
    })
    assert code == 3
    assert output.startswith(
        "CANNOT JUDGE: the release line is not carried by this checkout"
    )


def test_a_non_default_knob_announces_itself(tmp_path):
    """A knob that NAMES lines beyond the defaults is deploy-repo
    configuration in effect — a typo'd pattern silently narrows the
    judged set (the missed-collision-check direction), so a run under a
    non-default knob says so, once, where the operator reads: the
    effective list on stderr. The default runs print nothing."""
    repo = tmp_path / "knob-announces"
    repo.mkdir()
    before = _release_line_push_repo(repo, "publish/canary")
    env = _push_env(before, "publish/canary")
    env["CHART_RELEASE_LINE_PATTERNS"] = "publish/*"
    code, output, err = _run_env(repo, env)
    assert code == 1
    assert "CHART_RELEASE_LINE_PATTERNS" in err
    assert "publish/*" in err
    # The default runs stay quiet.
    repo2 = tmp_path / "knob-silent"
    repo2.mkdir()
    before2 = _release_line_push_repo(repo2, PRD_LINE)
    code, output, err = _run_env(repo2, _push_env(before2, PRD_LINE))
    assert code == 1
    assert "CHART_RELEASE_LINE_PATTERNS" not in err


def test_a_deleted_chart_spends_no_version_number(tmp_path):
    """A state whose chart does not exist carries no version, and spends
    no number: the states of the release line that never had the chart
    must not collide with a change that removes it."""
    repo = tmp_path / "chart-removed"
    repo.mkdir()
    _init_repo(repo)
    before = _git(repo, "rev-parse", "HEAD")
    _commit_step(repo, CHART_BUMP, 1, 0, "the release")
    _git(repo, "rm", "-q", "-r", CHART)
    _git(repo, "commit", "-qm", "the chart is removed")
    code, first, _ = _run_env(repo, _push_env(before))
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> None with its content"


def test_two_states_without_a_chart_spend_no_version_number(tmp_path):
    """A state whose chart is GONE carries no version: it spends no
    number, and the states after it start from nothing. Two such states
    — the chart removed, then another watched path changed — must not
    collide with each other: there is no number to spend twice."""
    repo = tmp_path / "chart-removed-twice"
    repo.mkdir()
    _init_repo(repo)
    before = _git(repo, "rev-parse", "HEAD")
    _git(repo, "rm", "-q", "-r", CHART)
    _git(repo, "commit", "-qm", "the chart is removed")
    _write(repo, "charts/genieai-common/helpers.yaml", "helper: true\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "another watched path changes")
    code, first, _ = _run_env(repo, _push_env(before))
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> None with its content"


def test_a_chart_change_riding_only_in_a_merge_resolution_is_judged(tmp_path):
    """#3152: the change's only chart edit rides inside a merge
    commit's conflict resolution. A merge commit carries no chart
    commit of its own, so the range's chart-commit listing comes back
    empty — and an empty listing used to end the check before any tree
    was read ("no chart commits in this change"), so the unbumped
    content change landed unjudged. The TREES decide: the span's
    content changed and its version did not move."""
    source = tmp_path / "evil-merge-source"
    source.mkdir()
    _init_repo(source)
    _git(source, "checkout", "-q", "-b", "change")
    _write(source, "README.md", "readme branch\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the branch's readme")
    _git(source, "checkout", "-q", "main")
    _write(source, "README.md", "readme main\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "main's readme")
    fork = _git(source, "merge-base", "main", "change")
    _git(source, "checkout", "-q", "change")
    # The conflict, and a resolution that edits a WATCHED path on top
    # of it: a merge commit carries no chart commit of its own.
    conflict = subprocess.run(
        ["git", "merge", "--no-ff", "-m", "merge main into change", "main"],
        cwd=source, capture_output=True, text=True, check=False,
    )
    assert conflict.returncode != 0, "the README conflict is the point"
    _write(source, "README.md", "readme main\n")
    _write(source, f"{CHART}/templates/extra.yaml", "enabled: true\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "merge main into change")
    checkout = _shallow_checkout(
        tmp_path,
        "evil-merge-checkout",
        source,
        [
            ("+refs/heads/change:refs/remotes/origin/change", 8),
            ("+refs/heads/main:refs/remotes/origin/main", 8),
        ],
        detach="refs/remotes/origin/main",
    )
    _merge_result_checkout(checkout, "refs/remotes/origin/change")
    code, first, _ = _run_env(checkout, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": fork,
    })
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_a_default_branch_push_of_a_merge_judges_the_merged_change(tmp_path):
    """#3125: a push pipeline to the DEFAULT branch has no merge-request
    diff base, so the gate used to fall into the fork-point scan — and on
    main that scan reads UNRELATED branches. When no branch forked from
    main within the fetched depth (the failure-time branch set: the PRD
    branch ~1020 commits behind, the wave/* lines deep and unreadable),
    the scan cannot name a fork point and refuses to answer — the
    #3125 main pipeline failed five deepen rounds and skipped every later
    stage.

    The push itself names the range: CI_COMMIT_BEFORE_SHA is the tip main
    carried before the push, and a merge commit's own change rides its
    SECOND parent — the same walk the merge-request path makes. The gate
    must judge exactly the merged change and never consult the unrelated
    branch."""
    before, checkout = _merged_push_fixture(
        tmp_path, "main-push", CHART_BUMP, complete=True
    )
    code, first, _ = _run_env(checkout, _push_env(before))
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.2 with its content"


def test_a_default_branch_push_of_a_merge_still_fails_an_unbumped_change(tmp_path):
    """The same shape with the merged change UNBUMPED: the push path must
    keep the gate's teeth on the default branch — the change rides the
    merge's second parent, and a missing bump there still FAILS."""
    before, checkout = _merged_push_fixture(tmp_path, "main-push-nobump",
                                            CHART_NOBUMP)
    code, first, _ = _run_env(checkout, _push_env(before))
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_a_default_branch_push_without_before_sha_falls_back_to_the_first_parent(
    tmp_path,
):
    """CI_COMMIT_BEFORE_SHA is absent on a first push, a re-run, a
    scheduled pipeline; the first parent stands in — it is on the pushed
    line by construction. The verdict is the same pair."""
    _, checkout = _merged_push_fixture(tmp_path, "main-push-nobefore",
                                       CHART_BUMP, complete=True)
    code, first, _ = _run_env(checkout, _push_env())
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.2 with its content"


def test_a_default_branch_push_of_a_merge_main_into_branch_is_not_laundered(tmp_path):
    """The "merge main INTO my branch, then push" shape: the push's tip
    is a merge commit whose SECOND parent is the old main tip itself, so
    a HEAD^2 walk judges an EMPTY range and the batch's first-parent
    commits — the unbumped chart change here — land on main unjudged.
    The pushed range is before..HEAD with --no-merges: the old main line
    is excluded by the range bound itself, and the merge commits drop
    out — the same pair the HEAD^2 walk names for a merge-the-MR push,
    and the batch's own commits for every other shape."""
    source = tmp_path / "merge-main-into-branch-source"
    source.mkdir()
    _init_repo(source)
    version, value = 1, 0
    for index in range(3):
        version, value = _commit_step(
            source, OTHER, version, value, f"main moves on {index}",
            date=f"2026-12-{index + 1:02d}T10:00:00 +0000",
        )
    _git(source, "checkout", "-q", "-b", "work")
    version, value = _commit_step(
        source, CHART_NOBUMP, version, value, "the unbumped chart change",
        date="2026-12-10T10:00:00 +0000",
    )
    _git(source, "checkout", "-q", "main")
    version, value = _commit_step(
        source, OTHER, version, value, "main moves ahead",
        date="2026-12-11T10:00:00 +0000",
    )
    _git(source, "checkout", "-q", "work")
    _git(source, "merge", "-q", "--no-ff", "-m", "merge main into work", "main")
    merge_tip = _git(source, "rev-parse", "HEAD")
    before = _git(source, "rev-parse", "HEAD^2")
    # The push is a fast-forward of main to the merge tip: main must
    # CARRY the merge, or the checkout's fetch refspec resets
    # origin/main back to the pre-merge tip and HEAD is not the merge.
    _git(source, "checkout", "-q", "main")
    _git(source, "merge", "-q", "--ff-only", "work")
    assert _git(source, "rev-parse", "HEAD") == merge_tip
    _git(source, "update-ref", "refs/remotes/origin/main", merge_tip)
    _git(source, "update-ref", "refs/remotes/origin/work", merge_tip)

    checkout = tmp_path / "merge-main-into-branch-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    _git(checkout, "fetch", "-q", "--depth", "3", "origin",
         "+refs/heads/main:refs/remotes/origin/main")
    _git(checkout, "fetch", "-q", "--depth", "4", "origin",
         "+refs/heads/work:refs/remotes/origin/work")
    _git(checkout, "checkout", "-q", "--detach", "refs/remotes/origin/main")
    code, first, _ = _run_env(checkout, _push_env(before))
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_a_default_branch_push_batch_the_checkout_does_not_carry_fails(tmp_path):
    """CI_COMMIT_BEFORE_SHA names a commit the shallow checkout does not
    carry (a batch pushed from deeper than the fetch reached): silently
    falling back to HEAD^1 would judge only the newest pushed commit and
    can answer "no chart commits" while an OLDER commit of the batch
    carries an unbumped chart change. The named tip absent from a
    checkout that does not carry the history is not a fact about the
    push, so the gate refuses to answer — loudly."""
    source = tmp_path / "deep-batch-source"
    source.mkdir()
    _init_repo(source)
    pre_push_tip = _git(source, "rev-parse", "HEAD")
    _commit_step(source, CHART_NOBUMP, 1, 0, "the unbumped chart change")
    for index in range(3):
        _commit_step(source, OTHER, 1, 0, f"main moves on {index}")
    _git(source, "update-ref", "refs/remotes/origin/main", "HEAD")

    checkout = tmp_path / "deep-batch-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    _git(checkout, "fetch", "-q", "--depth", "2", "origin",
         "+refs/heads/main:refs/remotes/origin/main")
    _git(checkout, "checkout", "-q", "--detach", "refs/remotes/origin/main")
    env = _push_env(pre_push_tip)
    code, first, _ = _run_env(checkout, env)
    assert code == 1
    assert first.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )
    # The remedy: a checkout that carries the whole history — and then the
    # batch's own range comes back, with its unbumped change.
    _git(checkout, "fetch", "-q", "--deepen", "10", "origin",
         "+refs/heads/main:refs/remotes/origin/main")
    code, first, _ = _run_env(checkout, env)
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_a_named_tip_off_the_line_on_a_complete_checkout_judges_the_first_parent(
    tmp_path,
):
    """The named pre-push tip absent from a SHALLOW checkout is a history
    the checkout does not carry (the gate refuses to answer); on a
    COMPLETE checkout absence is a fact — a force-push rewrote the line
    — and HEAD^1 stands in: the first parent is on the pushed line
    always. The guard's complement: an unconditional refusal there would
    red every force-push pipeline for good."""
    source = tmp_path / "force-push-source"
    source.mkdir()
    _init_repo(source)
    # The rewritten line: two commits the pushed history does not
    # descend from — the pre-push tip names a commit off this line.
    _git(source, "checkout", "-q", "-b", "stale")
    _write(source, "README.md", "the rewritten line\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "rewritten one")
    _write(source, "README.md", "the rewritten line 2\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "rewritten two")
    _git(source, "update-ref", "refs/remotes/origin/stale", "HEAD")
    _git(source, "checkout", "-q", "main")
    _commit_step(source, OTHER, 1, 0, "main moves on")
    _commit_step(source, CHART_BUMP, 1, 0, "the pushed chart change")
    _git(source, "update-ref", "refs/remotes/origin/main", "HEAD")
    stale_tip = _git(source, "rev-parse", "refs/remotes/origin/stale")
    code, first, err = _run_env(source, _push_env(stale_tip))
    # The force-push fact is honored: HEAD^1 judges the newest pushed
    # commit (its bump carries), and the checkout does NOT answer OUT OF
    # REACH on a line no depth of history would mend. The narrowed
    # judgment is named, never silent.
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.2 with its content"
    assert "is not on the pushed line" in err
    assert "NOT judged" in err


def _shim_git(tmp_path, env):
    """Run env with a git shim that logs every invocation to GIT_SHIM_LOG."""
    real_git = shutil.which("git")
    shim = tmp_path / "git-shim"
    shim.mkdir()
    log = tmp_path / "git-invocations.log"
    (shim / "git").write_text(
        '#!/bin/bash\nprintf "%s\\n" "$*" >> "$GIT_SHIM_LOG"\n'
        f'exec "{real_git}" "$@"\n',
        encoding="utf-8",
    )
    (shim / "git").chmod(0o755)
    return {
        **env,
        "PATH": f"{shim}:{os.environ['PATH']}",
        "GIT_SHIM_LOG": str(log),
    }, log


def _matching_fetches(invocations, remote=None, refspec=None):
    """The logged git fetch invocations carrying these arguments.

    Matched by argv TOKEN, not by the exact command line: `--quiet`,
    option order and spacing are not part of the contract.
    """
    matches = []
    for line in invocations.splitlines():
        argv = line.split()
        if not argv or "fetch" not in argv:
            continue
        if remote is not None and remote not in argv:
            continue
        if refspec is not None and refspec not in argv:
            continue
        matches.append(argv)
    return matches


def _ran_fetch(invocations, remote=None, refspec=None):
    return bool(_matching_fetches(invocations, remote, refspec))


def _assert_fetch_failure_reported(proc, heading, causes, returncode=1):
    """The report is on stderr: a heading, `    - <cause>` lines, and each
    cause was warned on immediately when the fetch failed.

    The cause is matched against the warnings and the bullets EXACTLY:
    one cause is a prefix of another (the plain failure's wording against
    the fallback's), and a substring match cannot tell them apart — a
    script that took the fallback for a branch that does not exist would
    pass the plain failure's test."""
    assert proc.returncode == returncode
    assert heading in proc.stderr
    bullets = {
        line[len("    - "):]
        for line in proc.stderr.splitlines()
        if line.startswith("    - ")
    }
    warned = {
        line[len("warning: "):]
        for line in proc.stderr.splitlines()
        if line.startswith("warning: ")
    }
    for cause in causes:
        assert cause in warned, (cause, warned)
        assert cause in bullets, (cause, bullets)


def test_the_gate_runner_fetches_the_target_branch_whole(tmp_path):
    """#3198: the chart:lint job's script owns the fetch plan. The ONE
    fetch it makes is the one the runner's checkout cannot: in a fork
    pipeline 'origin' is the fork, and the release line lives in the
    TARGET project. It is fetched WHOLE (no depth flag rides along — the
    checkout carries the whole history and the line must be whole) into
    the job's own ref namespace, so no fork-owned branch of the same name
    can be read as the target's line (#3186)."""
    source = tmp_path / "source"
    source.mkdir()
    _init_repo(source)
    _git(source, "checkout", "-q", "-b", "feature")
    _commit_step(source, CHART_BUMP, 1, 0, "the chart change")
    feature_tip = _git(source, "rev-parse", "HEAD")
    _git(source, "checkout", "-q", "main")
    target_main = _git(source, "rev-parse", "HEAD")
    bare = tmp_path / "target.git"
    _git(tmp_path, "clone", "-q", "--bare", f"file://{source}", str(bare))
    checkout = tmp_path / "checkout"
    _git(tmp_path, "clone", "-q", f"file://{source}", str(checkout))
    _git(checkout, "checkout", "-q", "feature")

    env = {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": target_main,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
        "CI_MERGE_REQUEST_PROJECT_PATH": "target",
        "CI_PROJECT_PATH": "fork",
        "CI_SERVER_URL": f"file://{tmp_path}",
        "CI_SERVER_HOST": "127.0.0.1:1",
        "CI_JOB_TOKEN": "token-not-logged",
        "CI_COMMIT_SHA": feature_tip,
    }
    env, log = _shim_git(tmp_path, env)
    proc = _run_check_script(checkout, env)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    invocations = log.read_text(encoding="utf-8")
    fetches = _matching_fetches(
        invocations,
        remote=f"file://{tmp_path}/target.git",
        refspec="+refs/heads/main:refs/remotes/target/chart-target",
    )
    assert fetches, "the target branch was not fetched from the target project"
    for argv in fetches:
        assert not any(
            arg.startswith("--depth") or arg.startswith("--deepen")
            for arg in argv
        ), f"the target fetch asked for a bounded depth: {argv}"
    # The checkout carries the branch tips and this commit already: the
    # job's checkout is the whole history.
    assert not _ran_fetch(
        invocations, refspec="+refs/heads/*:refs/remotes/origin/*"
    ), "the runner fetched the branch tips the checkout already carries"
    assert not _ran_fetch(
        invocations, refspec=feature_tip
    ), "the runner fetched the commit the checkout already carries"


def test_a_failed_target_fetch_aborts_before_the_gate(tmp_path):
    """#3198/#3319: every fetch's outcome is recorded, and a failed
    target fetch is FATAL: the line never arrives, and no history mends
    that — the gate would judge (or refuse) over a checkout that does
    not carry the line it judges over. The script aborts BEFORE invoking
    the gate — exit 3, the release line is not carried — naming the
    cause; the gate's own answer never runs."""
    source = tmp_path / "source"
    source.mkdir()
    _init_repo(source)
    _git(source, "checkout", "-q", "-b", "feature")
    _commit_step(source, CHART_BUMP, 1, 0, "the chart change")
    feature_tip = _git(source, "rev-parse", "HEAD")
    target_main = _git(source, "rev-parse", "main")
    checkout = tmp_path / "checkout"
    _git(tmp_path, "clone", "-q", f"file://{source}", str(checkout))
    _git(checkout, "checkout", "-q", "feature")

    proc = _run_check_script(checkout, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": target_main,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "gone",
        "CI_MERGE_REQUEST_PROJECT_PATH": "target",
        "CI_PROJECT_PATH": "fork",
        "CI_SERVER_URL": f"file://{tmp_path}/no-such-target",
        "CI_SERVER_HOST": "127.0.0.1:1",
        "CI_JOB_TOKEN": "token-not-logged",
        "CI_COMMIT_SHA": feature_tip,
    })
    # The line is not carried and cannot be: exit 3, and the job is red.
    _assert_fetch_failure_reported(
        proc, "the release line is not carried by this checkout",
        ["the target branch gone could not be fetched from the target project target"],
        returncode=3,
    )
    # The abort is BEFORE the gate: no gate verdict ran.
    assert proc.stdout.strip() == ""
    assert "token-not-logged" not in proc.stderr
    assert "gitlab-ci-token" not in proc.stderr


def test_the_same_project_pipeline_fetches_nothing(tmp_path):
    """In the SAME project the runner makes NO fetch: the checkout
    already carries the release line whole (GIT_DEPTH: "0"), and the gate
    reads it under origin's own name. A fetch there would re-fetch what
    the checkout holds — and a fetch that failed would have a verdict to
    mangle."""
    source = tmp_path / "source"
    source.mkdir()
    _init_repo(source)
    _git(source, "checkout", "-q", "-b", "feature")
    _commit_step(source, CHART_BUMP, 1, 0, "the chart change")
    target_main = _git(source, "rev-parse", "main")
    checkout = tmp_path / "checkout"
    _git(tmp_path, "clone", "-q", f"file://{source}", str(checkout))
    _git(checkout, "checkout", "-q", "feature")
    # The remote is gone: nothing is fetched, so nothing can fail.
    _git(checkout, "remote", "set-url", "origin", "/nonexistent-remote")

    env, log = _shim_git(tmp_path, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": target_main,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "main",
        "CI_PROJECT_PATH": "genie-ai/genie-ai",
        "CI_MERGE_REQUEST_PROJECT_PATH": "genie-ai/genie-ai",
    })
    proc = _run_check_script(checkout, env)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert not _ran_fetch(log.read_text(encoding="utf-8")), (
        "the same-project pipeline must fetch nothing: the checkout "
        "carries the line whole"
    )
    assert "the chart's version moved 0.2.1 -> 0.2.2 with its content" in proc.stdout


def test_a_same_project_pipeline_names_the_line_it_cannot_carry(tmp_path):
    """The same project, but the checkout carries no such branch: the
    gate cannot judge the line, and its own answer (exit 3) reds the
    job. The runner fetches nothing, so the cause is the checkout's."""
    source = tmp_path / "source"
    source.mkdir()
    _init_repo(source)
    _git(source, "checkout", "-q", "-b", "feature")
    _commit_step(source, CHART_BUMP, 1, 0, "the chart change")
    target_main = _git(source, "rev-parse", "main")
    checkout = tmp_path / "checkout"
    _git(tmp_path, "clone", "-q", f"file://{source}", str(checkout))
    _git(checkout, "checkout", "-q", "feature")

    proc = _run_check_script(checkout, {
        "CI_MERGE_REQUEST_DIFF_BASE_SHA": target_main,
        "CI_MERGE_REQUEST_TARGET_BRANCH_NAME": "gone",
        "CI_PROJECT_PATH": "genie-ai/genie-ai",
        "CI_MERGE_REQUEST_PROJECT_PATH": "genie-ai/genie-ai",
    })
    assert proc.returncode == 3, proc.stdout + proc.stderr
    assert "CANNOT JUDGE: the release line is not carried by this checkout" in proc.stdout


def _flatten_shell(value):
    """Every string inside a shell-block value (lists may nest)."""
    if isinstance(value, str):
        return [value]
    if isinstance(value, list):
        out = []
        for item in value:
            out.extend(_flatten_shell(item))
        return out
    return []


def _job_shell_blocks(ci, name, seen=None):
    """Every shell string of a job, following `extends`."""
    seen = set() if seen is None else seen
    if name in seen:
        return []
    seen.add(name)
    job = ci[name]
    blocks = []
    extends = job.get("extends", [])
    if isinstance(extends, str):
        extends = [extends]
    for parent in extends:
        blocks.extend(_job_shell_blocks(ci, parent, seen))
    for key in ("before_script", "script", "after_script"):
        blocks.extend(_flatten_shell(job.get(key)))
    return blocks


def test_the_chart_lint_job_has_no_fetch_recipe_of_its_own():
    """#3198: the fetch plan has ONE owner. The job config may only invoke
    the runner script; a fetch recipe (the target refspec, the wildcard, or
    any `git ... fetch`) re-added to any of the job's shell blocks is a
    second copy that drifts silently."""
    root = Path(__file__).resolve().parents[2]
    ci = yaml.safe_load((root / ".gitlab-ci.yml").read_text(encoding="utf-8"))
    blocks = _job_shell_blocks(ci, "chart:lint")
    text = "\n".join(blocks)
    assert any("scripts/ci/chart-lint-check.sh" in block for block in blocks)
    # Normalize shell line continuations: `git \` + `fetch ...` on the next
    # line is still a fetch recipe.
    normalized = text.replace("\\\n", " ")
    assert not re.search(r"\bgit\b[^\n]*\bfetch\b", normalized)
    assert "refs/remotes/target/chart-target" not in text
    assert "refs/heads/*:refs/remotes/origin/*" not in text


def test_the_chart_lint_job_checks_out_the_whole_history():
    """The gate's judgment needs the release line WHOLE, and the job's
    checkout is what carries it: the pipeline-global shallow clone would
    graft the commit and leave the line's older states unread. The
    job-level GIT_DEPTH is the one setting that makes the judgment
    possible, so a test pins it — a project-level CI variable or a
    copy-paste edit that drops it would otherwise make every pipeline
    touching charts/** fail with "the chart history this change lives in
    could not be read", with nothing in the suite to explain why."""
    root = Path(__file__).resolve().parents[2]
    ci = yaml.safe_load((root / ".gitlab-ci.yml").read_text(encoding="utf-8"))
    variables = ci["chart:lint"]["variables"]
    assert variables.get("GIT_DEPTH") == "0", (
        "the chart:lint job must check out the whole history "
        f"(GIT_DEPTH: \"0\") — got {variables.get('GIT_DEPTH')!r}"
    )


def test_the_runner_script_judges_the_tree_it_was_taken_from(tmp_path):
    """The gate's pathspecs are relative to the process CWD, and the
    script anchors on the tree IT was taken from: run from a subdirectory
    — or from an unrelated repository — the pathspecs would match
    nothing and the gate would answer "no chart history to compare —
    nothing to check", a green verdict about a chart the gate never
    looked at."""
    source = tmp_path / "cwd-source"
    source.mkdir()
    _init_repo(source)
    _git(source, "checkout", "-q", "-b", "feature")
    _commit_step(source, CHART_NOBUMP, 1, 0, "the unbumped chart change")
    checkout = tmp_path / "cwd-checkout"
    _git(tmp_path, "clone", "-q", f"file://{source}", str(checkout))
    _git(checkout, "checkout", "-q", "feature")
    scripts_dir = _copy_runner_script(checkout)

    # From a subdirectory of the checkout.
    proc = subprocess.run(
        ["bash", str(scripts_dir / "chart-lint-check.sh")],
        cwd=scripts_dir,
        capture_output=True,
        text=True,
        check=False,
        env=_scrubbed_env({}),
    )
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "FAIL: the chart's content changed without a version bump" in proc.stdout

    # From an UNRELATED repository: the script still judges its own tree.
    # The unrelated repository carries a commit, so the pre-fix script
    # (which anchored on the CWD) really did answer "no chart history to
    # compare — nothing to check" — the false green this test pins.
    unrelated = tmp_path / "unrelated"
    unrelated.mkdir()
    _git(unrelated, "init", "-q", "-b", "main")
    _configure_identity(unrelated)
    _write(unrelated, "README.md", "an unrelated repository\n")
    _git(unrelated, "add", "-A")
    _git(unrelated, "commit", "-qm", "an unrelated commit")
    proc = subprocess.run(
        ["bash", str(scripts_dir / "chart-lint-check.sh")],
        cwd=unrelated,
        capture_output=True,
        text=True,
        check=False,
        env=_scrubbed_env({}),
    )
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "FAIL: the chart's content changed without a version bump" in proc.stdout


def test_a_fully_merged_branch_being_repushed_is_judged_on_its_last_chart_pair(
    tmp_path,
):
    """A branch FULLY merged into the default branch and then re-pushed
    stands at `merge-base HEAD origin/main` == HEAD: the merge-base
    range is empty by construction and is NOT the #2381 answer, so the
    gate falls through to the last two chart commits of HEAD. This
    verdict MOVED in the #2381 fix — the first cut answered "no chart
    commits in this change" — so this pin keeps the fall-through
    visible."""
    repo = tmp_path / "merged-repush"
    repo.mkdir()
    _history(repo, [CHART_NOBUMP, CHART_NOBUMP, OTHER], main_count=2)
    _merge_result(repo)
    _git(repo, "branch", "-f", "origin/main", "HEAD")
    _git(repo, "checkout", "-q", "feature")
    code, first = _run(repo)
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_a_merge_tip_whose_branch_has_no_chart_commit_is_not_judged_on_older_history(
    tmp_path,
):
    """A merged-result tip whose branch commit touches no chart reaches
    the merge-base path with merge-base != HEAD and an empty range (the
    merge commit itself is excluded by --no-merges): the empty range is
    the #2381 answer, not a reason to compare the older history's chart
    pair."""
    repo = tmp_path / "merge-tip"
    repo.mkdir()
    _history(repo, [CHART_NOBUMP, CHART_NOBUMP, OTHER], main_count=2)
    _merge_result(repo)
    # origin/main stays at the pre-merge default-branch tip: merge-base
    # (HEAD, origin/main) is that tip, not the merge commit.
    code, first = _run(repo)
    assert code == 0
    assert first == "no chart commits in this change — nothing to check"


def test_an_mr_whose_branch_carries_no_commit_of_its_own_reports_nothing(tmp_path):
    """The empty-branch shape: every step sits on the default branch, the
    merge result is a no-op, and the diff base IS the checkout — the
    diff-base range is empty, so the answer is "no chart commits in this
    change", not the older history's chart pair."""
    repo = tmp_path / "empty-branch"
    repo.mkdir()
    diff_base = _history(repo, [CHART_NOBUMP, CHART_NOBUMP, OTHER], main_count=3)
    code, first = _run(repo, "mr", diff_base)
    assert code == 0
    assert first == "no chart commits in this change — nothing to check"


def test_a_squash_checkout_merge_request_is_judged_on_its_own_commit(tmp_path):
    """GitLab's SQUASH and REBASE merge methods check out a NON-merge
    HEAD — the branch's own tip, not a merge commit. The gate's HEAD^2
    resolution cannot succeed there, so the merge-request path runs on
    its fallback, and it must still judge EXACTLY the change's own
    commit: an unbumped chart change FAILS (#2397)."""
    repo = tmp_path / "squash"
    repo.mkdir()
    diff_base = _history(repo, [CHART_NOBUMP], main_count=0)
    head = _git(repo, "rev-parse", "HEAD")
    code, output = _run_full(repo, "mr-squash", diff_base)
    assert code == 1
    assert output.startswith("FAIL: the chart's content changed without a version bump.")
    # the pair it judged is the change's own commit against its parent
    assert head[:8] in output
    assert "charts/genieai-umbrella/values.yaml" in output


def test_a_squash_checkout_merge_request_passes_on_a_bumped_pair(tmp_path):
    """The same squash shape with the bump carried: the fallback judges
    the change's own commit and finds the version moved with the
    content."""
    repo = tmp_path / "squash-bump"
    repo.mkdir()
    diff_base = _history(repo, [CHART_BUMP], main_count=0)
    code, first = _run(repo, "mr-squash", diff_base)
    assert code == 0
    assert first == "the chart's version moved 0.2.1 -> 0.2.2 with its content"


def test_a_checkout_without_the_history_fails_loudly_instead_of_passing(tmp_path):
    """The depth-1 checkout the runner makes (#2187, #2400): the
    checked-out commit is GRAFTED — git treats it as parentless — so the
    gate can neither resolve the merge result's second parent nor diff
    the commit against its parent. The gate KNOWS it checked nothing,
    and a gate that checked nothing must not pass: the answer is a
    FAILURE naming the remedy, not a green "nothing to check"."""
    source = tmp_path / "history-source"
    source.mkdir()
    _history(source, [CHART_NOBUMP], main_count=0)
    shallow = tmp_path / "shallow-checkout"
    shallow.mkdir()
    _git(shallow, "init", "-q", "-b", "main")
    _git(shallow, "remote", "add", "origin", f"file://{source}")
    _git(
        shallow,
        "fetch",
        "-q",
        "--depth",
        "1",
        "origin",
        "+refs/heads/feature:refs/remotes/origin/feature",
    )
    _git(shallow, "checkout", "-q", "--detach", "FETCH_HEAD")
    code, first = _run(shallow)
    assert code == 1
    assert first.startswith("FAIL: the chart history could not be diffed")


def test_a_merge_request_whose_range_cannot_be_read_fails_loudly(tmp_path):
    """A diff base the checkout does not carry — the fork-merge-request
    shape, where the base lives in the target project and `origin` is
    the fork — used to fall through to the fork-point range and judge a
    DIFFERENT pair of commits: a cross-branch laundering the diff-base
    path exists to prevent (#2187). The gate now says it checked
    nothing and FAILS."""
    repo = tmp_path / "unreadable-range"
    repo.mkdir()
    _history(repo, [CHART_NOBUMP], main_count=0)
    code, first = _run(repo, "mr", "0" * 40)
    assert code == 1
    assert first.startswith("FAIL: the chart history this change lives in could not be read")


def test_an_unreadable_range_with_a_bumped_change_still_fails_loudly(tmp_path):
    """The green-laundering variant of the unreadable range: the change
    DOES carry its bump, and the pre-fix fall-through answered exit 0
    green by judging a DIFFERENT pair of commits — the exact verdict
    this fix exists to make honest. The unreadable range fails loudly
    either way."""
    repo = tmp_path / "unreadable-range-bump"
    repo.mkdir()
    _history(repo, [CHART_BUMP], main_count=0)
    code, first = _run(repo, "mr", "0" * 40)
    assert code == 1
    assert first.startswith("FAIL: the chart history this change lives in could not be read")


def test_the_failure_message_names_the_remedy(tmp_path):
    """The unreadable-range failure names the remedy: the job's checkout
    is the whole history, and a reader of a red job knows that a shallow
    checkout is not what the job makes."""
    source = tmp_path / "knob-source"
    source.mkdir()
    _history(source, [CHART_NOBUMP], main_count=0)
    shallow = tmp_path / "knob-checkout"
    shallow.mkdir()
    _git(shallow, "init", "-q", "-b", "main")
    _git(shallow, "remote", "add", "origin", f"file://{source}")
    _git(
        shallow,
        "fetch",
        "-q",
        "--depth",
        "1",
        "origin",
        "+refs/heads/feature:refs/remotes/origin/feature",
    )
    _git(shallow, "checkout", "-q", "--detach", "FETCH_HEAD")
    env = _scrubbed_env()
    # The merge-request base is popped: the gate reads it from the
    # environment, and a merge-request pipeline carries one that this
    # fixture's checkout cannot resolve — the gate would then take the
    # diff-base path (a different loud failure) instead of the branch
    # path this fixture models. The default-branch push variables are
    # popped for the same reason (a push pipeline to main would take
    # the pushed-range path instead of the branch path).
    proc = subprocess.run(
        [sys.executable, str(SCRIPT), CHART],
        cwd=shallow,
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )
    output = proc.stdout.strip()
    assert proc.returncode == 1
    assert output.startswith("FAIL:")
    assert "the job's whole-history checkout" in output


def test_a_diff_base_with_a_cut_ancestry_fails_loudly(tmp_path):
    """The diff-base range EXCLUDES the base's ancestors. A base whose
    own ancestry is cut (a shallow root — the checkout does not carry
    the history) makes the range carry the shared history with the
    target branch, and the read still SUCCEEDS: the gate cannot tell a
    complete range from a truncated one, so it says it checked nothing
    and fails."""
    source = tmp_path / "cut-source"
    source.mkdir()
    diff_base = _history(source, [CHART_NOBUMP], main_count=0)
    shallow = tmp_path / "cut-checkout"
    shallow.mkdir()
    _git(shallow, "init", "-q", "-b", "main")
    _git(shallow, "remote", "add", "origin", f"file://{source}")
    _git(
        shallow,
        "fetch",
        "-q",
        "--depth",
        "1",
        "origin",
        "+refs/heads/feature:refs/remotes/origin/feature",
    )
    _git(shallow, "checkout", "-q", "--detach", "FETCH_HEAD")
    # The base, fetched at depth 1: its ancestry is cut (it is a
    # shallow root), while the range itself would still read.
    _git(
        shallow,
        "fetch",
        "-q",
        "--depth",
        "1",
        "origin",
        f"+{diff_base}:refs/remotes/origin/base",
    )
    env = _scrubbed_env()
    env["CI_MERGE_REQUEST_DIFF_BASE_SHA"] = diff_base
    proc = subprocess.run(
        [sys.executable, str(SCRIPT), CHART],
        cwd=shallow,
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )
    output = proc.stdout.strip()
    assert proc.returncode == 1
    assert output.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )


def _branch_with_a_cut_parent(tmp_path):
    """A checkout whose PARENT's chain stops at its tip.

    The shape the job's fixed fetch bound produces: the branch tips are
    fetched at a fixed depth, so a branch that forked further back than
    that depth LOSES its fork point — the merge base cannot be computed
    against the parent's tip. The branch's own chain is deep enough
    that HEAD is not grafted: the checkout carries this change's own
    history, and only the fork point is out of reach.

    Returns (checkout, fork_point).
    """
    source = tmp_path / "cut-parent-source"
    source.mkdir()
    _init_repo(source)
    # An UNBUMPED chart commit on the parent: the pair the last resort
    # would judge, which this change never made.
    _write(source, f"{CHART}/values.yaml", "a: 1\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "an unbumped chart commit")
    fork = _git(source, "rev-parse", "HEAD")
    _git(source, "checkout", "-q", "-b", "feature")
    # The change itself touches no chart.
    _write(source, "README.md", "readme by the change\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the change")
    _git(source, "update-ref", "refs/remotes/origin/feature", "HEAD")
    # The parent moves on, so its tip is NOT the fork point: the fork
    # point only lies inside the parent's chain.
    _git(source, "checkout", "-q", "main")
    for index in range(3):
        _write(source, "README.md", f"readme {index}\n")
        _git(source, "add", "-A")
        _git(source, "commit", "-qm", f"the parent moves on {index}")
    _git(source, "update-ref", "refs/remotes/origin/main", "HEAD")

    checkout = tmp_path / "cut-parent-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    # The branch's own chain: deep enough that HEAD is not grafted.
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "1",
        "origin",
        "+refs/heads/feature:refs/remotes/origin/feature",
    )
    _git(
        checkout,
        "fetch",
        "-q",
        "--deepen",
        "2",
        "origin",
        "+refs/heads/feature:refs/remotes/origin/feature",
    )
    _git(checkout, "checkout", "-q", "--detach", "FETCH_HEAD")
    # The parent's chain stops at its tip: the fork point is not visible
    # from it, so the merge base cannot be computed.
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "1",
        "origin",
        "+refs/heads/main:refs/remotes/origin/main",
    )
    return checkout, fork


def test_a_fork_point_the_checkout_does_not_carry_is_not_answered_with_the_last_resort(
    tmp_path,
):
    """The job's fetch bound was fixed: every branch tip at depth 50, and
    the branch path's fork point (the merge base with the branch's
    parent) then falls outside that depth for a branch that forked
    further back. The gate could not read the fork point, and it fell
    through to the last resort — the last two chart commits of HEAD. In
    this fixture that pair is the PARENT's unbumped chart commit, so the
    gate FAILED a change that touched no chart at all: a verdict on a
    pair this change never made (#2555).

    The gate now refuses to answer — loudly — instead of answering about
    a pair it never read.
    """
    checkout, _ = _branch_with_a_cut_parent(tmp_path)
    code, first = _run(checkout)
    assert code == 1
    assert first.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )


def test_the_refusal_names_the_other_cause_too(tmp_path):
    """The refusal names the OTHER cause of an unreadable range: a named
    base (CHART_BASE_REF) that is not in this change's line is not a
    history problem, and a reader who is told only to deepen the
    checkout would deepen it for nothing."""
    checkout, _ = _branch_with_a_cut_parent(tmp_path)
    env = _scrubbed_env()
    # The default-branch push variables are popped too: inherited from a
    # real main-push pipeline they flip this fixture to the pushed-range
    # path — the verdict coincides there, but the test would silently
    # stop exercising the fork-point-scan branch it pins.
    proc = subprocess.run(
        [sys.executable, str(SCRIPT), CHART],
        cwd=checkout,
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )
    output = proc.stdout.strip()
    assert proc.returncode == 1
    assert "no depth of history puts it there" in output


def _push_env(before=None, branch="main"):
    """The environment a push pipeline carries: the branch it pushed and
    the tip that branch carried before the push (absent on a first push,
    a re-run, a scheduled pipeline)."""
    env = {
        "CI_COMMIT_BRANCH": branch,
        "CI_DEFAULT_BRANCH": "main",
    }
    if before is not None:
        env["CI_COMMIT_BEFORE_SHA"] = before
    return env


def _run_env(repo, env_extra):
    """The gate's own verdict with extra environment: (exit code, stdout,
    stderr)."""
    env = _scrubbed_env(env_extra)
    proc = subprocess.run(
        [sys.executable, str(SCRIPT), CHART],
        cwd=repo,
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )
    return proc.returncode, proc.stdout.strip(), proc.stderr.strip()


def _copy_runner_script(checkout):
    """Place the runner script (and the gate it drives) IN the checkout.

    The script judges the tree it was taken from — its pathspecs are
    relative to the process CWD, and it anchors on its own tree whatever
    the CWD it was invoked from — so a test that wants the script to
    judge a fixture must put it in that fixture.
    """
    scripts_dir = checkout / "scripts" / "ci"
    scripts_dir.mkdir(parents=True, exist_ok=True)
    for name in ("chart-lint-check.sh", "chart-version-check.py"):
        shutil.copy(
            Path(__file__).with_name(name), scripts_dir / name
        )
    return scripts_dir


def _run_check_script(checkout, env_extra, timeout=300):
    """The gate runner script's own verdict in a checkout: its
    CompletedProcess.

    The ambient CI variables are SCRUBBED like `_run_env`'s: the script
    derives the fetch plan from them, and a CI merge-request pipeline
    exports CI_MERGE_REQUEST_DIFF_BASE_SHA, the target branch name, the
    project paths and the server URLs — inherited here, they would make
    the script fetch from the pipeline's project and the gates take the
    diff-base path, judging this fixture's checkout for a reason the
    fixture is not about."""
    env = _scrubbed_env(env_extra)
    scripts_dir = _copy_runner_script(checkout)
    return subprocess.run(
        ["bash", str(scripts_dir / "chart-lint-check.sh")],
        cwd=checkout,
        capture_output=True,
        text=True,
        check=False,
        env=env,
        timeout=timeout,
    )


def test_a_child_remote_branch_does_not_truncate_the_range_when_the_base_is_named(
    tmp_path,
):
    """#3028: a remote branch forked FROM this branch is the closest
    merge-base, so the scan would select it and the range would start at
    the change's own unbumped chart commit (a "no chart commits" pass).

    The local graph cannot tell that child from a real parent (the same
    shape seen from the other side, #2396), so the base is NAMED: with
    CHART_BASE_REF set to the branch the change was made against, the
    scan is skipped and the unbumped commit is judged."""
    repo = tmp_path / "child-branch"
    repo.mkdir()
    _init_repo(repo)
    _commit_step(repo, OTHER, 1, 0, "the base line moves on")
    _git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")
    _git(repo, "checkout", "-q", "-b", "feature")
    version, value = _commit_step(repo, CHART_NOBUMP, 1, 0, "unbumped chart change")
    fork = _git(repo, "rev-parse", "HEAD")
    # A child branch forked from the change's own commit.
    _git(repo, "branch", "child", fork)
    _git(repo, "update-ref", "refs/remotes/origin/child", fork)
    _commit_step(repo, OTHER, version, value, "the change continues")
    _git(repo, "update-ref", "refs/remotes/origin/feature", "HEAD")

    code, first, _ = _run_env(repo, {"CHART_BASE_REF": "refs/remotes/origin/main"})
    assert code == 1
    assert first.startswith("FAIL: the chart's content changed without a version bump.")


def test_a_backdated_cut_parent_is_retried_when_the_base_is_named(tmp_path):
    """#3029: the real parent's fetched history is entirely backdated before
    the selected fork point and its shallow cut hides the merge base: the
    date fallback dismisses it and the gate judges the parent's chart
    commit, failing a change that touched no chart.

    With the base NAMED the scan is not consulted: the cut base is
    deepened (the job's loop) and the retry judges this change's own
    (empty) range."""
    source = tmp_path / "backdated-cut-source"
    source.mkdir()
    _init_repo(source)
    _git(source, "commit", "--amend", "-q", "-m", "base",
         date="2025-01-01T10:00:00 +0000")
    version, value = 1, 0
    for index in range(3):
        version, value = _commit_step(
            source, OTHER, version, value, f"main moves on {index}",
            date=f"2026-06-0{index + 1}T10:00:00 +0000",
        )
    _git(source, "update-ref", "refs/remotes/origin/main", "HEAD")
    _git(source, "checkout", "-q", "-b", "prd")
    version, value = _commit_step(
        source, CHART_NOBUMP, version, value, "prd chart change",
        date="2025-01-02T10:00:00 +0000",
    )
    fork = _git(source, "rev-parse", "HEAD")
    for index in range(4):
        version, value = _commit_step(
            source, OTHER, version, value, f"prd moves on {index}",
            date=f"2025-01-0{index + 3}T10:00:00 +0000",
        )
    _git(source, "update-ref", "refs/remotes/origin/prd", "HEAD")
    _git(source, "checkout", "-q", "-b", "feature", fork)
    _commit_step(
        source, OTHER, version, value, "the change touches no chart",
        date="2026-06-10T10:00:00 +0000",
    )
    _git(source, "update-ref", "refs/remotes/origin/feature", "HEAD")

    checkout = tmp_path / "backdated-cut-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    _git(checkout, "fetch", "-q", "--depth", "5", "origin",
         "+refs/heads/feature:refs/remotes/origin/feature")
    _git(checkout, "fetch", "-q", "--depth", "6", "origin",
         "+refs/heads/main:refs/remotes/origin/main")
    _git(checkout, "fetch", "-q", "--depth", "2", "origin",
         "+refs/heads/prd:refs/remotes/origin/prd")
    _git(checkout, "checkout", "-q", "--detach", "refs/remotes/origin/feature")
    env = {"CHART_BASE_REF": "refs/remotes/origin/prd"}
    code, first, _ = _run_env(checkout, env)
    assert code == 1
    assert first.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )
    # The remedy: a checkout that carries the base's chain — and then the
    # retry reads the merge base the cut was hiding.
    _git(checkout, "fetch", "-q", "--deepen", "10", "origin",
         "+refs/heads/prd:refs/remotes/origin/prd")
    code, first, _ = _run_env(checkout, env)
    assert code == 0
    assert first == "no chart commits in this change — nothing to check"


def test_a_named_base_outside_this_change_s_line_never_answers_pass(tmp_path):
    """A named base whose history is complete can still share a commit with
    HEAD below HEAD's own cut: while HEAD is cut, "no merge base" is not a
    fact, so the gate refuses to answer. Once HEAD's chain is complete the
    same base is settled as not in this line — and the answer is the same
    refusal. The property that matters holds either way: the gate never
    answers PASS over a base it could not place in this change's line."""
    source = tmp_path / "cut-head-source"
    source.mkdir()
    _history(source, [OTHER] * 4, main_count=3)
    orphan = tmp_path / "cut-head-orphan"
    _orphan_repo(orphan)

    checkout = tmp_path / "cut-head-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    _git(checkout, "remote", "add", "orphan", f"file://{orphan}")
    # HEAD's chain is cut (depth 2), but HEAD itself is not grafted.
    _git(checkout, "fetch", "-q", "--depth", "2", "origin",
         "+refs/heads/feature:refs/remotes/origin/feature")
    _git(checkout, "fetch", "-q", "orphan",
         "+refs/heads/main:refs/remotes/origin/orphan")
    _git(checkout, "checkout", "-q", "--detach", "refs/remotes/origin/feature")
    env = {"CHART_BASE_REF": "refs/remotes/origin/orphan"}
    code, first, _ = _run_env(checkout, env)
    assert code == 1
    assert first.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )
    # Deepen HEAD's chain to completion: the base is then provably not in
    # this change's line, and the answer stays a loud failure.
    _git(checkout, "fetch", "-q", "--deepen", "100", "origin",
         "+refs/heads/feature:refs/remotes/origin/feature")
    code, first, _ = _run_env(checkout, env)
    assert code == 1
    assert first.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )


def test_a_named_base_outside_the_change_s_line_fails_loudly(tmp_path):
    """A named base the checkout holds but that shares nothing with this
    change is not an ambiguity: no depth of history resolves it, so the
    gate says the history is unreadable instead of letting the scan answer
    in its place (a child branch's fork point would truncate the range)."""
    repo = tmp_path / "named-disjoint"
    repo.mkdir()
    _init_repo(repo)
    _commit_step(repo, CHART_NOBUMP, 1, 0, "an unbumped chart change")
    orphan = tmp_path / "named-disjoint-orphan"
    _orphan_repo(orphan)
    _git(repo, "remote", "add", "orphan", f"file://{orphan}")
    _git(repo, "fetch", "-q", "orphan", "+refs/heads/main:refs/remotes/origin/orphan")
    code, first, _ = _run_env(repo, {"CHART_BASE_REF": "refs/remotes/origin/orphan"})
    assert code == 1
    assert first.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )
    assert "CHART_BASE_REF" in first


def test_a_named_base_that_does_not_resolve_warns_and_scans(tmp_path):
    """A CHART_BASE_REF naming a ref the checkout does not have is a
    configuration mistake, not a shallow bound: the gate warns and keeps
    the fork-point scan (deepening would not conjure the ref)."""
    repo = tmp_path / "named-missing"
    repo.mkdir()
    _history(repo, [CHART_BUMP], main_count=0)
    code, out, err = _run_env(repo, {"CHART_BASE_REF": "refs/remotes/origin/nope"})
    assert code == 0
    assert out == "the chart's version moved 0.2.1 -> 0.2.2 with its content"
    assert "CHART_BASE_REF=refs/remotes/origin/nope does not resolve" in err


def _run_gate(checkout, diff_base=None):
    """The gate's own verdict in a checkout: (exit code, its output)."""
    env = {} if diff_base is None else {"CI_MERGE_REQUEST_DIFF_BASE_SHA": diff_base}
    code, out, _ = _run_env(checkout, env)
    return code, out


def test_a_diff_base_range_the_checkout_truncated_is_not_read_as_complete(tmp_path):
    """The diff-base range is `base..HEAD^2`: it EXCLUDES the base's
    ancestors and INCLUDES the head's chain. When the checkout stops
    above the change's older commits, the range holds only what the
    checkout carries, and the read SUCCEEDS — so the gate could not
    tell a complete range from a truncated one. It then failed on the
    DIFF of the pair it read, which names the wrong thing: the range
    was short, not the pair (#2584).

    The gate now compares the CUTS: a range whose head reaches a commit
    the bound's chain does not is not a range the gate can certify, and
    it says so — the job deepens, and the change's own range comes
    back with the unbumped chart commit in it.
    """
    source = tmp_path / "truncated-range-source"
    source.mkdir()
    _init_repo(source)
    _write(source, f"{CHART}/values.yaml", "a: 1\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the fork point")
    fork = _git(source, "rev-parse", "HEAD")
    _git(source, "checkout", "-q", "-b", "feature")
    # The change's own chart commit — the one a truncated range drops.
    _write(source, f"{CHART}/values.yaml", "a: 2\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "an unbumped chart commit")
    # And a commit after it that touches no chart: the checkout stops
    # here, and the chart commit above falls out of the range.
    _write(source, "README.md", "readme by the change\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the change")
    _git(source, "update-ref", "refs/remotes/origin/feature", "HEAD")

    checkout = tmp_path / "truncated-range-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    # The checkout carries the branch's tip only: the change's older
    # commits are not in the range.
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "1",
        "origin",
        "+refs/heads/feature:refs/remotes/origin/feature",
    )
    _git(checkout, "checkout", "-q", "--detach", "FETCH_HEAD")
    # The base, fetched at depth 2: its ancestry is cut DEEPER (its
    # parent is here, its grandparent is not), so the base is not itself
    # a shallow root — the shallowness check cannot see this case.
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "2",
        "origin",
        f"+{fork}:refs/remotes/origin/base",
    )
    code, output = _run_gate(checkout, fork)
    assert code == 1
    assert output.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )
    # The remedy: a checkout that carries the range — and then the gate
    # judges the change's own range, the unbumped chart commit is back in
    # it.
    _git(
        checkout,
        "fetch",
        "-q",
        "--deepen",
        "5",
        "origin",
        "+refs/heads/feature:refs/remotes/origin/feature",
    )
    code, output = _run_gate(checkout, fork)
    assert code == 1
    assert output.startswith("FAIL: the chart's content changed without a version bump")


def _three_line_history(tmp_path):
    """A history with three lines: the default branch, a release line,
    and a feature forked from the release's chart commit.

    The feature's fork point with the release is HIGHER than the one
    with the default branch, so a gate that cannot read the release's
    fork point adopts the default branch's — and judges the release's
    chart commit, which this change never made.

    Returns (source, release_head) — the release tip, the commit whose
    chain a shallow fetch cuts.
    """
    source = tmp_path / "three-line-source"
    source.mkdir()
    _init_repo(source)
    _write(source, "README.md", "main moves on\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "main moves on")
    main_head = _git(source, "rev-parse", "HEAD")
    # The release line: an UNBUMPED chart commit, then a commit of its
    # own — so the release's tip is NOT on the feature's line, and a
    # shallow fetch of it cuts only its own chain.
    _git(source, "checkout", "-q", "-b", "release")
    _write(source, f"{CHART}/values.yaml", "a: 1\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "an unbumped chart commit")
    release_fork = _git(source, "rev-parse", "HEAD")
    _write(source, "README.md", "the release moves on\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the release head")
    release_head = _git(source, "rev-parse", "HEAD")
    # The feature forks from the release's chart commit and touches no
    # chart itself.
    _git(source, "checkout", "-q", "-b", "feature", release_fork)
    _write(source, "README.md", "the change touches no chart\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the change")
    _git(source, "update-ref", "refs/remotes/origin/release", release_head)
    _git(source, "update-ref", "refs/remotes/origin/feature", "HEAD")
    _git(source, "update-ref", "refs/remotes/origin/main", main_head)
    return source, release_head


def test_a_parent_whose_fork_point_cannot_be_read_is_not_replaced_by_another_ref(
    tmp_path,
):
    """The branch path picks the CLOSEST fork point among the refs it can
    read. When the branch's real parent cannot be read — its chain is
    cut short — another ref's fork point stands in for it, and the range
    the gate judges carries that parent's stack: commits this change
    never made (#2396).

    The gate must not answer on a scan it knows is incomplete: it refuses
    to answer, loudly.
    """
    source, _ = _three_line_history(tmp_path)
    checkout = tmp_path / "three-line-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    # The feature's own chain, deep enough that HEAD is not grafted.
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "4",
        "origin",
        "+refs/heads/feature:refs/remotes/origin/feature",
    )
    _git(checkout, "checkout", "-q", "--detach", "FETCH_HEAD")
    # The default branch reads fine; the release — the feature's real
    # parent — is cut at its tip, so its fork point cannot be read.
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "4",
        "origin",
        "+refs/heads/main:refs/remotes/origin/main",
    )
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "1",
        "origin",
        "+refs/heads/release:refs/remotes/origin/release",
    )
    code, first = _run(checkout)
    assert code == 1
    assert first.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )


def test_a_diff_base_the_checkout_does_not_carry_fails_loudly(tmp_path):
    """A merge request from a fork: its diff base lives in the target
    project, and the fetch that would bring it there was refused. The
    base is not in this checkout AT ALL — and the checkout is shallow,
    so the gate cannot tell "the commit sits deeper than the fetch
    reached" from "this repository does not carry the commit". Either
    way it checked nothing, so it fails loudly and names BOTH causes —
    the second one is not a history problem at all."""
    source = tmp_path / "absent-base-source"
    source.mkdir()
    _history(source, [CHART_NOBUMP], main_count=0)
    checkout = tmp_path / "absent-base-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "1",
        "origin",
        "+refs/heads/feature:refs/remotes/origin/feature",
    )
    _git(checkout, "checkout", "-q", "--detach", "FETCH_HEAD")
    env = _scrubbed_env()
    env["CI_MERGE_REQUEST_DIFF_BASE_SHA"] = "0" * 40
    proc = subprocess.run(
        [sys.executable, str(SCRIPT), CHART],
        cwd=checkout,
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )
    output = proc.stdout.strip()
    assert proc.returncode == 1
    assert output.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )
    assert "no depth of history puts it there" in output


def test_a_diff_base_outside_this_change_s_history_fails_loudly(tmp_path):
    """A diff base that is not an ancestor of this change — a stale
    merge base after the branch was rebased — makes the range carry the
    shared trunk between the two histories: commits this change never
    made, and a verdict about them. No depth of history brings the base
    into this change's line, so the gate says the history is unreadable
    rather than deepening forever."""
    source = tmp_path / "divergent-base-source"
    source.mkdir()
    _init_repo(source)
    _write(source, f"{CHART}/values.yaml", "a: 1\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "an unbumped chart commit")
    _git(source, "checkout", "-q", "-b", "stale")
    _write(source, "README.md", "the stale line\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the stale line moves on")
    stale = _git(source, "rev-parse", "HEAD")
    _git(source, "checkout", "-q", "main")
    _write(source, "README.md", "main moves on\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "main moves on")
    _git(source, "checkout", "-q", "-b", "feature")
    _write(source, "README.md", "the change\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the change")
    _git(source, "update-ref", "refs/remotes/origin/feature", "HEAD")
    _git(source, "update-ref", "refs/remotes/origin/main", "HEAD")

    checkout = tmp_path / "divergent-base-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "4",
        "origin",
        "+refs/heads/feature:refs/remotes/origin/feature",
    )
    _git(checkout, "checkout", "-q", "--detach", "FETCH_HEAD")
    # The base, fetched at depth 2: it is on the other line, so the
    # change's history does not contain it.
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "2",
        "origin",
        f"+{stale}:refs/remotes/origin/base",
    )
    code, output = _run_gate(checkout, stale)
    assert code == 1
    assert output.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )


def test_an_unrelated_remote_ref_does_not_block_the_fork_point_scan(tmp_path):
    """A remote ref whose history is DISJOINT from this change's can
    never yield a merge base — and no depth of fetch changes that. The
    repo carries such a ref (a branch that starts from its own root
    commit), and a scan that waits for it would block every branch
    pipeline for good: the job would deepen to its budget and then fail
    naming a knob that cannot help."""
    source = tmp_path / "unrelated-ref-source"
    source.mkdir()
    # A history longer than the fetch depth, so the checkout stays
    # shallow — the CI's shape.
    _history(source, [OTHER] * 9, main_count=8)
    # A history of its own: one root commit, no parents.
    orphan = tmp_path / "orphan-source"
    _orphan_repo(orphan)

    checkout = tmp_path / "unrelated-ref-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    _git(checkout, "remote", "add", "orphan", f"file://{orphan}")
    # The CI's own fetch shape: a depth-1 checkout, then a deepen. It
    # matters that the deepen runs — a root commit the fetch stops at
    # is a shallow root, and the rule reads that as "its chain may be
    # cut" (which is what the deepen settles).
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "3",
        "origin",
        "+refs/heads/*:refs/remotes/origin/*",
    )
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "1",
        "orphan",
        "+refs/heads/main:refs/remotes/origin/orphan",
    )
    # The deepen settles the orphan's chain: a root commit the fetch
    # stopped at is a shallow root, and the deepen shows its history is
    # complete after all.
    _git(
        checkout,
        "fetch",
        "-q",
        "--deepen",
        "50",
        "orphan",
        "+refs/heads/main:refs/remotes/origin/orphan",
    )
    _git(checkout, "checkout", "-q", "--detach", "refs/remotes/origin/feature")
    code, first = _run(checkout)
    assert code == 0
    assert first == "no chart commits in this change — nothing to check"


def test_a_stale_remote_branch_does_not_block_the_fork_point_scan(tmp_path):
    """An unrelated remote branch that forked from the trunk long ago is
    not a parent candidate: its fork point lies BELOW the branch's
    readable fork point with the default branch. In a shallow checkout
    its merge base cannot be read, and the scan must not take that for a
    closer parent and ask for the whole history back to it — the gate
    judges the change from the readable parent's fork point."""
    source = tmp_path / "stale-branch-source"
    source.mkdir()
    _init_repo(source)
    # The base predates the stale line, so fetching deep enough to include
    # it still shows the stale branch as strictly older than the trunk.
    _git(source, "commit", "--amend", "-q", "-m", "base",
         date="2025-12-01T10:00:00 +0000")
    # A stale line forks from the base and is never merged: its commits
    # predate the recent trunk commits the change forks from.
    _git(source, "checkout", "-q", "-b", "stale")
    _commit_step(source, OTHER, 1, 0, "stale one", date="2026-01-01T10:00:00 +0000")
    _commit_step(source, OTHER, 1, 0, "stale two", date="2026-01-02T10:00:00 +0000")
    _commit_step(source, OTHER, 1, 0, "stale three", date="2026-01-03T10:00:00 +0000")
    _git(source, "update-ref", "refs/remotes/origin/stale", "HEAD")
    _git(source, "checkout", "-q", "main")
    for index in range(8):
        _commit_step(
            source,
            OTHER,
            1,
            0,
            f"main moves on {index}",
            date=f"2026-02-{index + 1:02d}T10:00:00 +0000",
        )
    _git(source, "update-ref", "refs/remotes/origin/main", "HEAD")
    _git(source, "checkout", "-q", "-b", "feature")
    _commit_step(
        source, OTHER, 1, 0, "the change touches no chart",
        date="2026-02-10T10:00:00 +0000",
    )
    _git(source, "update-ref", "refs/remotes/origin/feature", "HEAD")

    # The change's chain reaches the default branch's fork point; the
    # stale branch's history stops just short of the trunk it forked from.
    checkout = _shallow_checkout(
        tmp_path,
        "stale-branch-checkout",
        source,
        [("+refs/heads/*:refs/remotes/origin/*", 3)],
    )
    code, first = _run(checkout)
    assert code == 0
    assert first == "no chart commits in this change — nothing to check"


def _shallow_checkout(tmp_path, name, source, fetch_specs,
                      detach="refs/remotes/origin/feature"):
    """A shallow checkout detached at `detach` after fetching the given
    (refspec, depth) pairs from `source`. A depth of None fetches the
    ref WHOLE (a complete checkout). The checkout never commits; a
    fixture that needs a commit in it configures the identity itself."""
    checkout = tmp_path / name
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    for refspec, depth in fetch_specs:
        if depth is None:
            _git(checkout, "fetch", "-q", "origin", refspec)
        else:
            _git(checkout, "fetch", "-q", "--depth", str(depth), "origin", refspec)
    _git(checkout, "checkout", "-q", "--detach", detach)
    return checkout


def test_a_parent_branch_with_a_backdated_tip_still_guards_the_fork_point(tmp_path):
    """A real parent whose chain is cut must still be recognised as a
    candidate even when its whole fetched history is backdated before the
    selected fork point: the shallow cut's raw parent is present and lies
    on HEAD's line, so the branch DOES share history past the cut — the
    graft hid the merge base, and a date comparison must not dismiss it."""
    source = tmp_path / "backdated-parent-source"
    source.mkdir()
    _init_repo(source)
    for index in range(2):
        _commit_step(
            source, OTHER, 1, 0, f"main moves on {index}",
            date=f"2027-01-0{index + 1}T10:00:00 +0000",
        )
    main_tip = _git(source, "rev-parse", "HEAD")
    _git(source, "update-ref", "refs/remotes/origin/main", main_tip)
    # The real parent: an unbumped chart commit, then two more commits,
    # every one dated before the main fork point.
    _git(source, "checkout", "-q", "-b", "parent")
    _commit_step(
        source, CHART_NOBUMP, 1, 0, "parent chart change",
        date="2026-11-01T10:00:00 +0000",
    )
    _commit_step(
        source, OTHER, 1, 0, "parent moves on",
        date="2026-11-02T10:00:00 +0000",
    )
    _commit_step(
        source, OTHER, 1, 0, "parent tip backdated",
        date="2026-11-03T10:00:00 +0000",
    )
    _git(source, "update-ref", "refs/remotes/origin/parent", "HEAD")
    _git(source, "checkout", "-q", "-b", "feature", "HEAD~2")
    _commit_step(
        source, OTHER, 1, 0, "the change touches no chart",
        date="2027-01-05T10:00:00 +0000",
    )
    _git(source, "update-ref", "refs/remotes/origin/feature", "HEAD")

    checkout = _shallow_checkout(
        tmp_path,
        "backdated-parent-checkout",
        source,
        [
            ("+refs/heads/feature:refs/remotes/origin/feature", 3),
            ("+refs/heads/main:refs/remotes/origin/main", 3),
            ("+refs/heads/parent:refs/remotes/origin/parent", 2),
        ],
    )
    code, first = _run(checkout)
    assert code == 1
    assert first.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )


def test_a_diff_base_whose_ancestry_is_cut_fails_loudly(tmp_path):
    """A diff base whose own ancestry is cut short: the range would carry
    the shared history with the target branch, and the read still
    SUCCEEDS — so the gate cannot certify the range. It refuses to
    answer, loudly, instead of reading a range it cannot vouch for."""
    source = tmp_path / "cut-base-source"
    source.mkdir()
    _init_repo(source)
    _write(source, f"{CHART}/values.yaml", "a: 1\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "main moves on")
    base = _git(source, "rev-parse", "HEAD")
    _git(source, "checkout", "-q", "-b", "feature")
    _write(source, "README.md", "the change touches no chart\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the change")
    _git(source, "update-ref", "refs/remotes/origin/feature", "HEAD")

    checkout = tmp_path / "cut-base-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    # The change's own chain, deep enough that HEAD is not grafted.
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "2",
        "origin",
        "+refs/heads/feature:refs/remotes/origin/feature",
    )
    _git(checkout, "checkout", "-q", "--detach", "FETCH_HEAD")
    # The diff base, fetched at depth 1: its ancestry is cut.
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "1",
        "origin",
        f"+{base}:refs/remotes/origin/base",
    )
    code, first = _run_gate(checkout, base)
    assert code == 1
    assert first.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )


def test_a_diff_base_off_this_change_s_line_fails_loudly(tmp_path):
    """A diff base that is not in this change's line is not this
    change's base at all, and no depth of history changes that. The
    gate says so instead of deepening until the budget runs out on a
    knob that cannot help."""
    source = tmp_path / "off-line-source"
    source.mkdir()
    _init_repo(source)
    _git(source, "checkout", "-q", "-b", "stale")
    _write(source, "README.md", "the stale line\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the stale line moves on")
    stale = _git(source, "rev-parse", "HEAD")
    _git(source, "checkout", "-q", "main")
    _write(source, "README.md", "main moves on\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "main moves on")
    main_head = _git(source, "rev-parse", "HEAD")
    _git(source, "checkout", "-q", "-b", "feature")
    _write(source, "README.md", "the change\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the change")
    _git(source, "update-ref", "refs/remotes/origin/feature", "HEAD")
    _git(source, "update-ref", "refs/remotes/origin/main", main_head)

    checkout = tmp_path / "off-line-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    _git(
        checkout,
        "fetch",
        "-q",
        "origin",
        "+refs/heads/*:refs/remotes/origin/*",
    )
    _git(checkout, "checkout", "-q", "--detach", "refs/remotes/origin/feature")
    code, output = _run_gate(checkout, stale)
    assert code == 1
    assert output.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )


def test_a_diff_base_whose_ancestry_proof_is_cut_fails_loudly(tmp_path):
    """The check "is the base in this change's line?" cannot be answered
    in a shallow checkout: "not an ancestor" there can also mean "the
    ancestry proof is cut". The gate refuses to answer either way — it
    never reads a range it cannot vouch for, and the base here IS this
    change's base."""
    source = tmp_path / "cut-proof-source"
    source.mkdir()
    _init_repo(source)
    for index in range(9):
        _write(source, "README.md", f"main moves on {index}\n")
        _git(source, "add", "-A")
        _git(source, "commit", "-qm", f"main moves on {index}")
    # Not the repository's root commit: the base has to be present with
    # its own ancestry cut, or the shallowness check answers first.
    base = _git(source, "rev-parse", "HEAD~7")
    main_head = _git(source, "rev-parse", "HEAD")
    _git(source, "checkout", "-q", "-b", "feature")
    _write(source, "README.md", "the change touches no chart\n")
    _git(source, "add", "-A")
    _git(source, "commit", "-qm", "the change")
    _git(source, "update-ref", "refs/remotes/origin/feature", "HEAD")
    _git(source, "update-ref", "refs/remotes/origin/main", main_head)

    checkout = tmp_path / "cut-proof-checkout"
    checkout.mkdir()
    _git(checkout, "init", "-q", "-b", "main")
    _git(checkout, "remote", "add", "origin", f"file://{source}")
    # The change's chain, cut short; the target's chain, cut shorter.
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "3",
        "origin",
        "+refs/heads/feature:refs/remotes/origin/feature",
    )
    _git(checkout, "checkout", "-q", "--detach", "FETCH_HEAD")
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "1",
        "origin",
        "+refs/heads/main:refs/remotes/origin/target",
    )
    # The diff base, deeper than either chain reaches — and cut
    # itself, one commit in.
    _git(
        checkout,
        "fetch",
        "-q",
        "--depth",
        "2",
        "origin",
        f"+{base}:refs/remotes/origin/base",
    )
    code, first = _run_gate(checkout, base)
    assert code == 1
    assert first.startswith(
        "FAIL: the chart history this change lives in could not be read"
    )


def test_an_unknown_chart_name_warns_loudly_but_keeps_the_verdict(tmp_path):
    """A typo'd chart path ("...identity-asset") used to fall back to the
    umbrella's watch set SILENTLY: an identity-only change then answered
    green against umbrella paths ("nothing to check") and read as a
    verdict. It must keep the default set's verdict but name the unknown
    path and the set actually watched on stderr — and the known-name
    path must stay silent."""
    repo = tmp_path / "history-unknown-name"
    repo.mkdir()
    _history(repo, [CHART_NOBUMP, OTHER], main_count=1)
    env = _scrubbed_env({})
    typo = subprocess.run(
        [sys.executable, str(SCRIPT), "charts/genieai-identity-asset"],
        cwd=repo,
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )
    assert typo.returncode == 0, "the verdict itself must not change"
    assert "not a known chart release" in typo.stderr, "the unknown name must be named"
    assert "charts/genieai-identity-asset" in typo.stderr, "the typo'd path must appear in the warning"
    assert "charts/genieai-umbrella" in typo.stderr, "the set actually watched must be named"
    assert typo.stdout.strip(), "the default watch set's verdict still prints on stdout"
    known = subprocess.run(
        [sys.executable, str(SCRIPT), CHART],
        cwd=repo,
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )
    assert known.returncode == 0
    assert "not a known chart release" not in known.stderr, "the known name stays silent"
