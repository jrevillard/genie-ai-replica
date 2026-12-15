# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The run filesystem's tests: an in-memory scratch state, one per run,
fail-closed by limits — no disk, no traversal, no path escapes (there is
no filesystem to escape into: every name is a key in the run's state)."""

import time

import pytest

from agent.run_filesystem import RunFilesystem, normalize_name


def test_write_then_read_roundtrips_the_content():
    fs = RunFilesystem()
    fs.write("notes.md", "# Notes\nthe run's scratch")
    assert fs.read("notes.md") == "# Notes\nthe run's scratch"


def test_overwrite_replaces_the_whole_content():
    fs = RunFilesystem()
    fs.write("notes.md", "first")
    fs.write("notes.md", "second")
    assert fs.read("notes.md") == "second"


def test_read_of_a_missing_name_raises_a_tool_data_error():
    fs = RunFilesystem()
    with pytest.raises(KeyError):
        fs.read("no-such-file.md")


def test_ls_lists_names_not_content():
    fs = RunFilesystem()
    fs.write("a.md", "content a")
    fs.write("b/c.md", "content c")
    assert sorted(fs.ls()) == ["a.md", "b/c.md"]


def test_glob_matches_names_only():
    fs = RunFilesystem()
    fs.write("report.md", "x")
    fs.write("notes/todo.md", "y")
    fs.write("notes/summary.md", "z")
    assert sorted(fs.glob("notes/*.md")) == ["notes/summary.md", "notes/todo.md"]
    assert sorted(fs.glob("*.md")) == ["report.md"]


def test_glob_matches_a_bracket_expression_against_one_character():
    """#2587: a bracket expression names a SET of characters — `[ab].md`
    matches `a.md` and `b.md` and never `c.md`. The pattern used to be
    escaped whole, so it matched the literal text `[ab].md`."""
    fs = RunFilesystem()
    fs.write("a.md", "x")
    fs.write("b.md", "y")
    fs.write("c.md", "z")
    assert fs.glob("[ab].md") == ["a.md", "b.md"]


def test_glob_bracket_expression_takes_a_range_and_a_negation():
    """The range and the negation are the two spellings a model reaches
    for; both name ONE character of the segment."""
    fs = RunFilesystem()
    fs.write("a.md", "x")
    fs.write("b.md", "y")
    fs.write("c.md", "z")
    fs.write("d.md", "w")
    assert fs.glob("[a-c].md") == ["a.md", "b.md", "c.md"]
    assert fs.glob("[!a].md") == ["b.md", "c.md", "d.md"]
    assert fs.glob("[^a].md") == ["b.md", "c.md", "d.md"]


def test_glob_bracket_expression_never_matches_a_separator():
    """A bracket expression names ONE character of ONE segment: the `/`
    it holds is not a member, and a negated class refuses the separator
    instead of walking across it."""
    fs = RunFilesystem()
    fs.write("notes/a.md", "x")
    fs.write("notes/b.md", "y")
    fs.write("notes/deep/c.md", "z")
    assert fs.glob("notes/[a/b].md") == ["notes/a.md", "notes/b.md"]
    assert fs.glob("notes/[^x]*") == ["notes/a.md", "notes/b.md"]


def test_glob_bracket_expression_names_the_root_with_the_posix_negated_separator():
    """`[^/]*` is the root's names: the separator is refused, so the
    pattern never reaches into the tree."""
    fs = RunFilesystem()
    fs.write("a.md", "x")
    fs.write("notes/b.md", "y")
    assert fs.glob("[^/]*") == ["a.md"]


def test_glob_drops_an_invalid_range():
    """An inverted range (``[z-a]``) matches NOTHING, as in every shell —
    never a range that answers with characters nobody asked for."""
    fs = RunFilesystem()
    fs.write("a.md", "x")
    fs.write("b.md", "y")
    fs.write("-.md", "z")
    assert fs.glob("[a--b].md") == ["b.md"]
    assert fs.glob("[z-a].md") == []


def test_glob_keeps_the_members_around_a_range():
    """A dash next to a COMPLETED range is a literal member, and a literal
    dash can itself open a range — the two spellings every shell takes."""
    fs = RunFilesystem()
    fs.write("a.md", "x")
    fs.write("b.md", "y")
    fs.write("c.md", "z")
    fs.write("-.md", "w")
    fs.write("0.md", "v")
    assert fs.glob("[a-b-c].md") == ["-.md", "a.md", "b.md", "c.md"]
    assert fs.glob("[--0].md") == ["-.md", "0.md"]


def test_glob_keeps_the_members_around_a_degenerate_range():
    """A range whose start IS its end completes the range too: the dash
    that follows is a literal member, not a second range."""
    fs = RunFilesystem()
    fs.write("a.md", "x")
    fs.write("b.md", "y")
    fs.write("c.md", "z")
    fs.write("-.md", "w")
    assert fs.glob("[a-a-c].md") == ["-.md", "a.md", "c.md"]


def test_glob_negated_inverted_range_excludes_nothing():
    """An inverted range inside a NEGATED class excludes nothing: the
    class names every character but the separator."""
    fs = RunFilesystem()
    fs.write("a.md", "x")
    fs.write("b.md", "y")
    fs.write("notes/c.md", "z")
    assert fs.glob("[!z-a].md") == ["a.md", "b.md"]


def test_glob_bracket_expression_never_matches_a_separator_through_a_range():
    """A range that spans the separator is clipped by it: the class names
    a character of ONE segment, never a separator."""
    fs = RunFilesystem()
    fs.write("a.b", "x")
    fs.write("a/b", "y")
    assert fs.glob("a[.-0]b") == ["a.b"]


def test_glob_reads_a_posix_character_class():
    """`[:alpha:]` names the alphabetic characters and `[:digit:]` the
    digits — the POSIX classes a bracket expression may carry."""
    fs = RunFilesystem()
    fs.write("a.md", "x")
    fs.write("B.md", "y")
    fs.write("0.md", "z")
    assert fs.glob("[[:alpha:]].md") == ["B.md", "a.md"]
    assert fs.glob("[[:digit:]].md") == ["0.md"]
    assert fs.glob("[![:digit:]].md") == ["B.md", "a.md"]


def test_glob_wildcards_inside_a_bracket_expression_are_literal():
    """`*` and `?` are literal INSIDE a bracket expression — the set names
    the characters, it does not re-enter the wildcard grammar."""
    fs = RunFilesystem()
    fs.write("?.md", "x")
    fs.write("x.md", "y")
    assert fs.glob("[?].md") == ["?.md"]
    assert fs.glob("[*].md") == []


def test_glob_treats_an_unclosed_bracket_as_a_literal():
    """An unclosed `[` opens nothing: it is a literal `[`, as in every
    shell (and the pattern must not raise)."""
    fs = RunFilesystem()
    fs.write("[ab.md", "x")
    fs.write("a.md", "y")
    assert fs.glob("[ab.md") == ["[ab.md"]


def test_glob_treats_an_unclosed_posix_class_as_an_unclosed_bracket():
    """A POSIX class that never closes makes the WHOLE first bracket
    unclosed — no later `]` closes it, and the `[` stays a literal while
    the pattern's tail keeps parsing on its own."""
    fs = RunFilesystem()
    fs.write("[a[:]b]", "x")
    fs.write("[a:b]", "y")
    fs.write("b]", "z")
    assert fs.glob("[a[:]b]") == ["[a:b]"]
    # the search ends at the unclosed class, not at the pattern: a
    # well-formed bracket after it still parses as a class
    fs.write("[a:]b", "w")
    assert fs.glob("[a[:]][b]") == ["[a:]b"]


def test_glob_trailing_globstar_matches_the_whole_subtree():
    """#2588: a globstar in the LAST position walks the tree AND the tail
    itself — `notes/**` is every file below `notes`, `**` every file of
    the workspace. The globstar's part could only match whole segments
    each followed by a slash, so the pattern matched the literal string
    `notes/` and returned nothing."""
    fs = RunFilesystem()
    fs.write("top.md", "x")
    fs.write("notes/one.md", "y")
    fs.write("notes/deep/two.md", "z")
    assert fs.glob("notes/**") == ["notes/deep/two.md", "notes/one.md"]
    assert fs.glob("**") == ["notes/deep/two.md", "notes/one.md", "top.md"]


def test_glob_never_matches_a_name_through_a_trailing_newline():
    """#2720: the anchoring is `\\Z`, not `$` — `$` also matches just
    before a FINAL NEWLINE, so `glob("x")` answered `x\\n` with no `x`
    stored at all, and `glob("a?")` answered the three-character `ab\\n`.
    The newline stays an ordinary character `?` may name (the two-char
    `a\\n` is what `a?` names), but it is never skipped past."""
    fs = RunFilesystem()
    for name in ("a", "a\n", "ab\n", "x\n"):
        fs.write(name, "c")
    assert fs.glob("a") == ["a"]
    assert fs.glob("x") == []
    assert fs.glob("a?") == ["a\n"]


def test_glob_stays_polynomial_on_adversarial_patterns():
    """#2703: the matcher is a dynamic programme, not a backtracking
    regex. Both shapes below are exponential for a backtracking engine:
    adjacent globstars (two `(?:[^/]+/)*` parts splitting the same text
    many ways) and repeated stars inside one segment. Measured on the
    regex: 32.9 s for the eight globstars, 2.6 s for the eight stars.
    The bound asserted is generous (a second) and still far under the
    measured regex cost (33x for the globstars, 2.6x for the stars - the
    stars case is the thinner margin, and the extra star rows below widen
    it), so it fails on a regression to backtracking and never flakes on
    a slow machine."""
    fs = RunFilesystem()
    fs.write("/".join(f"s{i}" for i in range(41)) + "/notes.txt", "x")
    fs.write("a" * 40 + ".txt", "x")
    started = time.perf_counter()
    assert fs.glob("**/" * 7 + "**/x.md") == []
    assert fs.glob("**/" * 7 + "**/*.md") == []
    assert fs.glob("*a" * 8 + "b") == []
    assert fs.glob("*a" * 16 + "b") == []
    assert time.perf_counter() - started < 1.0


def test_glob_keeps_the_documented_posix_dialect():
    """The dialect decision: the run filesystem reads patterns the POSIX
    shell way, and this test pins the readings a general-purpose glob
    engine answers differently. A candidate engine that fails one of them
    is a dialect change, not an implementation detail.

    - a separator inside a bracket expression is one member set, never a
      split of the pattern: `[a/b]` names `a` or `b` of ONE segment;
    - a negated class holding the separator names the segment's
      characters, so `[^/]*` is the root's names;
    - dotfiles are ordinary names: a leading `.` is not hidden;
    - `*` stays inside one segment and `**` walks the tree.
    """
    fs = RunFilesystem()
    for name in ("a.md", "b.md", ".hidden.md", "notes/a.md", "notes/deep/c.md"):
        fs.write(name, "x")
    assert fs.glob("[a/b].md") == ["a.md", "b.md"]
    assert fs.glob("[^/]*") == [".hidden.md", "a.md", "b.md"]
    assert fs.glob("*.md") == [".hidden.md", "a.md", "b.md"]
    assert fs.glob("notes/*.md") == ["notes/a.md"]
    assert fs.glob("notes/**/*.md") == ["notes/a.md", "notes/deep/c.md"]


def test_grep_returns_matching_names_and_lines():
    fs = RunFilesystem()
    fs.write("one.md", "the budget line\nthe other line")
    fs.write("two.md", "nothing here")
    hits = fs.grep("budget")
    assert [name for name, _line in hits] == ["one.md"]
    assert hits[0][1] == "the budget line"


def test_delete_removes_and_subsequent_read_fails():
    fs = RunFilesystem()
    fs.write("temp.md", "x")
    fs.delete("temp.md")
    assert fs.ls() == []
    with pytest.raises(KeyError):
        fs.read("temp.md")


def test_delete_of_a_missing_name_raises_a_tool_data_error():
    fs = RunFilesystem()
    with pytest.raises(KeyError):
        fs.delete("no-such-file.md")


def test_edit_replaces_the_old_text_and_refuses_a_missing_old_text():
    fs = RunFilesystem()
    fs.write("doc.md", "the quick brown fox")
    fs.edit("doc.md", "quick brown", "slow red")
    assert fs.read("doc.md") == "the slow red fox"
    with pytest.raises(ValueError):
        fs.edit("doc.md", "absent text", "whatever")


def test_a_file_over_the_size_limit_is_refused():
    fs = RunFilesystem(max_file_chars=10)
    with pytest.raises(ValueError):
        fs.write("big.md", "x" * 11)
    assert fs.ls() == []


def test_the_file_count_limit_is_enforced():
    fs = RunFilesystem(max_files=2)
    fs.write("a.md", "a")
    fs.write("b.md", "b")
    with pytest.raises(ValueError):
        fs.write("c.md", "c")


def test_a_total_state_limit_is_enforced():
    fs = RunFilesystem(max_total_chars=10)
    fs.write("a.md", "12345")
    with pytest.raises(ValueError):
        fs.write("b.md", "123456")


def test_names_are_normalized_to_a_virtual_posix_form():
    """A model-provided name is normalized (backslashes, leading slashes,
    dot segments) BEFORE it becomes a key — the same write and the same
    read see one canonical name."""
    fs = RunFilesystem()
    fs.write("/notes/sub/../todo.md", "x")
    assert fs.ls() == ["notes/todo.md"]
    assert fs.read("notes/todo.md") == "x"
    assert fs.read("\\notes\\todo.md") == "x"


def test_overwrite_at_the_state_limit_succeeds():
    """The accounting subtracts the file being REPLACED: filling the state
    to the cap and overwriting a same-size file is legal (a regression
    that refuses every overwrite of a near-full state is invisible
    otherwise)."""
    fs = RunFilesystem(max_total_chars=10)
    fs.write("a.md", "12345")
    fs.write("b.md", "12345")
    fs.write("a.md", "67890")
    assert fs.read("a.md") == "67890"


def test_overwrite_at_the_file_count_cap_succeeds():
    """Replacing a file at the cap is legal — the cap bounds GROWTH, not
    rewrites."""
    fs = RunFilesystem(max_files=1)
    fs.write("a.md", "first")
    fs.write("a.md", "second")
    assert fs.read("a.md") == "second"


def test_normalize_refuses_the_empty_and_dot_names():
    fs = RunFilesystem()
    for raw in ("", ".", "/"):
        with pytest.raises(ValueError):
            fs.write(raw, "x")


def test_normalize_refuses_a_bare_parent_walk():
    """`a/..` clamps to the root per the docstring; a bare `..` names
    nothing outside a root that does not exist — refused, not stored as a
    file literally named `..`."""
    fs = RunFilesystem()
    with pytest.raises(ValueError):
        fs.write("..", "x")
    with pytest.raises(ValueError):
        fs.read("..")


def test_state_methods_return_the_canonical_name():
    """The write/delete results echo the CANONICAL name — the model must
    never be told a name that is not what `ls` shows."""
    fs = RunFilesystem()
    assert fs.write("/x/../y.md", "content") == "y.md"
    assert fs.delete("y.md") == "y.md"


def test_edit_refuses_an_ambiguous_old_text():
    """The edit replaces ONE occurrence: an old_text that appears more
    than once is ambiguous — refused, never a silent replace-all (the
    tool's description promises one exact occurrence)."""
    fs = RunFilesystem()
    fs.write("doc.md", "aaa")
    with pytest.raises(ValueError):
        fs.edit("doc.md", "a", "b")
    assert fs.read("doc.md") == "aaa"


def test_glob_star_does_not_cross_directory_separators():
    """POSIX glob semantics for real: `*` in ANY pattern segment stays
    inside that segment (`notes/*.md` is not `notes/**` in disguise)."""
    fs = RunFilesystem()
    fs.write("notes/a/b.md", "x")
    fs.write("notes/top.md", "y")
    assert fs.glob("notes/*.md") == ["notes/top.md"]
    assert fs.glob("notes/**/*.md") == ["notes/a/b.md", "notes/top.md"]


def test_glob_question_mark_stays_inside_one_segment():
    """`?` is one character of ONE segment, like `*`: translated to a
    non-separator class, never to a dot that would cross one."""
    fs = RunFilesystem()
    fs.write("notes/a.md", "x")
    fs.write("notes/deep/b.md", "y")
    assert fs.glob("notes/?.md") == ["notes/a.md"]
    assert fs.glob("notes/deep?b.md") == []


def test_glob_treats_a_first_member_bracket_as_a_member():
    """A `]` in the FIRST member position is a member, not the closer:
    `[]]` is the class of `]` itself."""
    fs = RunFilesystem()
    fs.write("]", "x")
    fs.write("a]", "y")
    assert fs.glob("[]]") == ["]"]


def test_glob_unknown_posix_class_names_nothing_but_keeps_the_bracket():
    """An unknown POSIX class name contributes no member while the rest
    of the bracket keeps its members — `x` alone names `x.md`."""
    fs = RunFilesystem()
    fs.write("x.md", "x")
    fs.write("a.md", "y")
    fs.write("f.md", "z")
    assert fs.glob("[[:foo:]x].md") == ["x.md"]


def test_glob_normalizes_a_trailing_slash_off_a_globstar():
    """The pattern is normalized like a name: a trailing slash comes off
    a trailing globstar, and the pattern answers the whole subtree."""
    fs = RunFilesystem()
    fs.write("notes/one.md", "x")
    fs.write("notes/deep/two.md", "y")
    assert fs.glob("notes/**/") == ["notes/deep/two.md", "notes/one.md"]


def test_normalize_refuses_a_relative_parent_walk():
    """#2572: `../x` names a file OUTSIDE the virtual root.

    `posixpath.normpath` resolves the parent segment only when something
    precedes it (`a/../b` is `b`); a LEADING `..` survives, and the guard
    refused only the bare `..`. The name was accepted and keyed outside
    the root, so a later `read("x")` could not see what `write("../x")`
    wrote.
    """
    fs = RunFilesystem()
    for raw in ("../x", "..\\x", "../../x", "a/../../x"):
        with pytest.raises(ValueError, match="must name a file"):
            fs.write(raw, "x")
    assert fs.ls() == []
    # An ABSOLUTE parent walk still clamps to the root (the docstring's
    # promise): only a LEADING `..` in the normalized form escapes.
    assert fs.write("/../x/../y", "x") == "y"


def test_an_unknown_subject_is_refused_by_name():
    """The refusal type is the contract: an unknown subject raises the
    same ``ValueError`` as a refused name, never a ``KeyError``."""

    with pytest.raises(ValueError, match=r"unknown run-filesystem subject 'bogus'"):
        normalize_name("notes.md", subject="bogus")


@pytest.mark.parametrize("pattern", ["../*.md", "", "."], ids=["escaping", "empty", "dot"])
def test_a_glob_pattern_that_names_nothing_inside_is_refused_as_a_pattern(pattern):
    """A pattern is not a file name: the refusal names the PATTERN, so the
    model is not told it named a file when it named a glob — and it says
    the pattern must NAME something, which is honest for the escaping
    pattern and for the one that names nothing."""
    fs = RunFilesystem()
    with pytest.raises(ValueError, match="must name something"):
        fs.glob(pattern)
