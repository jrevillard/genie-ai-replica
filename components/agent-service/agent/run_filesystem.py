# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The run filesystem: an in-memory scratch state, one instance per run.

NO disk, no traversal, no path escapes — there is no filesystem to escape
into: every name is a KEY in the run's state, normalized to a canonical
virtual POSIX form first (a model that writes ``/a/../b`` and reads
``b`` sees the same file). The fail-closed surface is the limits: a file
over ``max_file_chars``, a state over ``max_total_chars`` or a state
over ``max_total_chars``'s file-count sibling ``max_files`` is refused
with a ``ValueError`` naming the limit — the scratch cannot grow the
run's memory budget past what the deployment reserved.

The state dies with the run (the source that owns it is built per run);
a durable scratchpad is a separate decision, never an accident of this
class.

The glob the ``runfs_glob`` tool serves is translated in tree on
purpose: the one glob engine the dependency tree carries (wcmatch) is
variant-only — the base image's requirements do not include it — and its
dialect differs at the edges (it hides dotfiles and refuses a class
that names the separator), so this module owns the pattern grammar and
the tests pin it — against bash where bash can express the shape, and
against the POSIX reading where it cannot (a bracket holding a
separator, a `^` negation, a trailing slash on a globstar).

DIALECT DECISION (the issue that asked was decided here, not deferred):
the run filesystem keeps its own POSIX-shell dialect, and the in-tree
translator stays. wcmatch was measured against the contract this module
pins and cannot express it: in pathname mode a separator inside a
bracket expression splits the pattern (`[a/b]` matches neither ``a``
nor ``b``, and ``[^/]*`` matches NOTHING) where POSIX reads it as one
member set that never names a separator, and in fnmatch mode ``*``
crosses separators (``notes/*.md`` would match ``notes/a/b.md``) where
the contract keeps it inside one segment. Its dotfile hiding and its
literal reading of a class that names the separator are further deltas.
Adoption would also mean a direct requirements row for a base image
that must install without deepagents, and it would give the service
two glob dialects instead of one. The cost of keeping the grammar is
paid where it is visible: the grammar is small and the tests pin it,
and the engine's own complexity is the translator's to bound (see
`_glob_matches`).
"""

import posixpath
import re

_DEFAULT_MAX_FILE_CHARS = 64_000
_DEFAULT_MAX_TOTAL_CHARS = 512_000
_DEFAULT_MAX_FILES = 128

# The one refusal, per subject: a NAME must name a file, a PATTERN must
# name something to match. One place, so the two cannot drift.
_REFUSALS = {
    "name": "a run-filesystem name must name a file inside the workspace",
    "pattern": "a run-filesystem pattern must name something inside the workspace",
}


def normalize_name(raw: str, *, subject: str = "name") -> str:
    """One canonical virtual-POSIX name per model-written path.

    Backslashes become slashes (a model's Windows habit must not create a
    second file), leading slashes drop (no root), dot segments resolve
    (``a/./b`` and ``a/x/../b`` are ``a/b``), a parent walk beyond the
    virtual root clamps to it (``/../x`` is ``x``) and a result that
    names nothing (empty, ``.``) or escapes it (a leading ``..`` segment
    — there is no outside to name) is refused.

    ``subject`` names what was refused — a file NAME or a glob PATTERN —
    so the message tells the model which of the two it got wrong.
    """
    refusal = _REFUSALS.get(subject)
    if refusal is None:
        raise ValueError(f"unknown run-filesystem subject {subject!r} (expected one of {sorted(_REFUSALS)})")
    cleaned = posixpath.normpath(raw.replace("\\", "/")).lstrip("/")
    # A LEADING `..` survives normpath (only a parent with something
    # before it resolves): `../x` stays `../x` and would be keyed outside
    # the virtual root. Any leading parent segment escapes.
    if not cleaned or cleaned == "." or cleaned == ".." or cleaned.startswith("../"):
        raise ValueError(f"{refusal} (got {raw!r})")
    return cleaned


# The POSIX character classes a bracket expression may name, and the regex
# fragment each one stands for.
_POSIX_CLASSES = {
    "alnum": "0-9A-Za-z",
    "alpha": "A-Za-z",
    "ascii": r"\x00-\x7f",
    "blank": r" \t",
    "cntrl": r"\x00-\x1f\x7f",
    "digit": "0-9",
    "graph": r"\x21-\x7e",
    "lower": "a-z",
    "print": r"\x20-\x7e",
    "punct": r"!-/:-@\[-`{-~",
    "space": r" \t\n\r\v\f",
    "upper": "A-Z",
    "xdigit": "0-9A-Fa-f",
}


def _posix_class_end(text: str, index: int) -> int | None:
    """The index just past the ``:]`` of the POSIX character class that
    opens at ``text[index]``, ``None`` when no class opens there, and
    ``-1`` when one opens and never closes.

    The ONE recognizer for the ``[:name:]`` syntax: the closer scan and
    the member translation both step over a class through it, so the two
    cannot disagree about where a class ends. A class that never closes
    makes the WHOLE bracket unclosed — the scan must not keep looking
    past it.
    """
    if text[index + 1 : index + 2] != ":":
        return None
    end = text.find(":]", index + 2)
    return end + 2 if end != -1 else -1


def _find_closer(text: str, index: int) -> int:
    """The index of the ``]`` that closes a bracket expression whose members
    start at ``index``, or ``-1`` when it never closes.

    A POSIX character class (``[:alpha:]``) holds a ``]`` of its own, so
    the scan steps over it — and one that never closes ends the search:
    the bracket is unclosed, no later ``]`` may close it.
    """
    length = len(text)
    while index < length:
        if text[index] == "[":
            end = _posix_class_end(text, index)
            if end == -1:
                return -1
            if end is not None:
                index = end
                continue
        if text[index] == "]":
            return index
        index += 1
    return -1


def _bracket_parse(text: str, start: int) -> tuple[str, bool, int] | None:
    """The bracket expression opening at ``text[start]``: its members, its
    negation flag and the index just past its closer.

    ``None`` means the ``[`` opens nothing: an unclosed bracket is a
    literal ``[``, as in every shell.
    """
    length = len(text)
    index = start + 1
    negated = False
    if index < length and text[index] in "!^":
        # `!` is POSIX's negation, `^` the other spelling every shell
        # also takes.
        negated = True
        index += 1
    if index < length and text[index] == "]":
        # A `]` in the FIRST member position is a member, not the closer
        # (`[]]` is the class of `]`).
        closer = _find_closer(text, index + 1)
        if closer == -1:
            return None
        members = "]" + text[index + 1 : closer]
    else:
        closer = _find_closer(text, index)
        if closer == -1:
            return None
        members = text[index:closer]
    return members, negated, closer + 1


def _character_class(members: str, *, negated: bool) -> str:
    """The regex for one bracket expression's members.

    A ``-`` BETWEEN two members is a range; an inverted one (``[z-a]``)
    is DROPPED — never a range that would answer with characters nobody
    asked for. A ``-`` that is not between two members is a literal one.
    A POSIX character class (``[:alpha:]``) stands for its own set of
    characters.

    The class never matches a separator: a negated class refuses it
    outright, and a positive one carries the guard that refuses the
    ``/`` a range could otherwise take in its stride.
    """
    # A `\` never arrives here: the pattern is normalized before it is
    # compiled, and the normalization rewrites it to a separator. One
    # entry per member: the character it contributes (None when the
    # member cannot open a range) and the regex fragment it renders to.
    built: list[tuple[str | None, str]] = []
    index = 0
    length = len(members)
    while index < length:
        char = members[index]
        if char == "[":
            end = _posix_class_end(members, index)
            if end is not None and end != -1:
                # An unknown class name names nothing: it contributes no
                # member.
                fragment = _POSIX_CLASSES.get(members[index + 2 : end - 2])
                if fragment is not None:
                    built.append((None, fragment))
                index = end
                continue
        # The members never hold an unclosed class: `_bracket_parse`
        # refuses the whole bracket when `_find_closer` cannot close it,
        # so the recognizer's -1 cannot arrive here.
        if char == "-" and built and built[-1][0] is not None and index + 1 < length:
            start = built[-1][0]
            end_char = members[index + 1]
            if end_char == "[" and _posix_class_end(members, index + 1) is not None:
                # A character class is not a range's end: the dash is a
                # literal member.
                built.append((char, re.escape(char)))
                index += 1
                continue
            if start <= end_char:
                # A valid range: the start is already emitted, the dash and
                # the end complete it. A degenerate range (the start IS the
                # end) completes the range too: the dash that follows is a
                # literal member, not a range's start.
                _start, fragment = built[-1]
                if start != end_char:
                    # The range's end is escaped too: a raw `-` there would
                    # leave the class reading as a set difference.
                    fragment += "-" + re.escape(end_char)
                built[-1] = (None, fragment)
                index += 2
                continue
            # An inverted range is dropped: the whole range (start, dash,
            # end) contributes nothing.
            built.pop()
            index += 2
            continue
        built.append((char, re.escape(char)))
        index += 1
    body = "".join(fragment for _char, fragment in built)
    if negated:
        # The negated class refuses the separator outright: the separator
        # joins the excluded set.
        return "[^" + body + "/]"
    if not body:
        # An empty class names no character.
        return r"[^\s\S]"
    return "(?![/])[" + body + "]"


def _split_segments(pattern: str) -> list[str]:
    """The pattern's segments, split at the separators that are NOT
    inside a bracket expression.

    A bracket expression names ONE character of ONE segment, and the
    separator it holds cannot be matched — so it does not split the
    pattern either (``[^/]*`` is the root's names).
    """
    segments = []
    current = []
    index = 0
    length = len(pattern)
    while index < length:
        char = pattern[index]
        if char == "[":
            parsed = _bracket_parse(pattern, index)
            if parsed is None:
                current.append(char)
                index += 1
                continue
            _members, _negated, end = parsed
            current.append(pattern[index:end])
            index = end
            continue
        if char == "/":
            segments.append("".join(current))
            current = []
            index += 1
            continue
        current.append(char)
        index += 1
    segments.append("".join(current))
    return segments


# One pattern token: a literal character, `?`, `*`, or a bracket
# expression already reduced to its character-class regex. A GLOBSTAR
# token stands for a whole `**` segment.
_GLOBSTAR = "globstar"
_GLOBSTAR_TAIL = "globstar-tail"
_LITERAL = "literal"
_ANY = "any"
_STAR = "star"
_CLASS = "class"

# A token is (kind, body): for a class token the body is its member
# character-class regex, compiled at tokenization (once per glob call) so
# the match per character does not rebuild the pattern.
Token = tuple[str, str | re.Pattern]


def _segment_tokens(segment: str) -> list[Token]:
    """One path segment as its tokens: ``*`` and ``?`` stay inside the
    segment, a bracket expression is one token naming a SET of
    characters, and everything else is a literal.
    """
    tokens: list[Token] = []
    index = 0
    length = len(segment)
    while index < length:
        char = segment[index]
        if char == "*":
            tokens.append((_STAR, ""))
            index += 1
        elif char == "?":
            tokens.append((_ANY, ""))
            index += 1
        elif char == "[":
            parsed = _bracket_parse(segment, index)
            if parsed is None:
                tokens.append((_LITERAL, "["))
                index += 1
                continue
            members, negated, index = parsed
            tokens.append((_CLASS, re.compile(_character_class(members, negated=negated))))
        else:
            tokens.append((_LITERAL, char))
            index += 1
    return tokens


def _pattern_tokens(pattern: str) -> list[Token]:
    """The whole pattern as one token stream: each segment's tokens, the
    separators between segments as literal tokens, and a ``**`` segment
    as one globstar token.

    A globstar segment contributes NO separator of its own: its match
    carries the slash after every segment it swallows, so ``notes/**/*.md``
    is ``notes/`` + whole segments + ``*.md`` (``notes/top.md`` included).
    A TRAILING globstar also names the tail itself (``notes/**`` is every
    file below ``notes``); it is the ONE ``globstar-tail`` token, not a
    globstar followed by a ``*`` (the two would re-split the same text).

    Adjacent globstars are folded into one here: `**/**` names exactly
    what `**` does.
    """
    tokens: list[Token] = []
    segments = _split_segments(pattern)
    last = len(segments) - 1
    for index, segment in enumerate(segments):
        if segment == "**":
            if not tokens or tokens[-1][0] != _GLOBSTAR:
                tokens.append((_GLOBSTAR, ""))
            if index == last:
                # The tail itself: without it the pattern could only
                # match a name ending with a slash, and no stored name
                # does (normalization strips it). It rides the SAME token
                # as the globstar (the matcher's trailing globstar reads
                # as "any file below"): a separate `*` after the globstar
                # would let the two re-split the same text, and
                # `*/*/**` would name `a/b.md`, which the shell refuses.
                tokens[-1] = (_GLOBSTAR_TAIL, "")
            continue
        tokens.extend(_segment_tokens(segment))
        if index < last:
            tokens.append((_LITERAL, "/"))
    return tokens


def _token_matches(kind: str, body: str | re.Pattern, char: str) -> bool:
    """One non-wildcard token against one character of a stored name."""
    if kind == _LITERAL:
        return char == body
    if kind == _ANY:
        return char != "/"
    # A bracket expression names one character of one segment: the class
    # never matches a separator, whichever way it was written.
    return char != "/" and body.match(char) is not None


def _positions(mask: int):
    """The set bits of ``mask``, as their indices."""
    while mask:
        lowest = mask & -mask
        yield lowest.bit_length() - 1
        mask ^= lowest


def _segment_runs(name: str) -> list[tuple[int, int]]:
    """The name's segments as (start, end) pairs: ``end`` is the index of
    the separator that closes the segment (the name's length for the last).
    """
    runs = []
    start = 0
    for position, char in enumerate(name):
        if char == "/":
            runs.append((start, position))
            start = position + 1
    runs.append((start, len(name)))
    return runs


def _glob_matches(tokens: list[Token], name: str) -> bool:
    """Whether ``name`` matches the token stream, in polynomial time.

    The semantics are the shell's: ``*`` and ``?`` stay inside one path
    segment, a bracket expression names a SET of characters and never a
    separator, and ``**`` as a whole segment walks the tree.

    This is a dynamic programme over (pattern position, name position),
    not a regex: a regex engine backtracks, and a pattern of repeated
    wildcards or adjacent globstars gives it exponentially many ways to
    split the same text (measured: tens of seconds against one long
    name). Each position is decided once per token, so the work is
    bounded by tokens x name length whatever the pattern, and the walk
    gives up as soon as nothing is reachable.

    The reachable set is a BITMASK over name positions (bit i = position
    i), so a token is a few integer operations instead of a Python loop
    per position, and a literal's candidate positions are found with
    ``str.find`` (C speed) rather than compared one by one.

    ``*`` and the globstar are the only tokens that consume zero
    characters, so the zero-width closure is exactly "a star may match
    nothing, a globstar may match nothing" plus "a globstar may swallow
    one whole segment" (its characters and the separator after them).
    """
    length = len(name)
    runs = _segment_runs(name)
    all_positions = (1 << (length + 1)) - 1
    nonseparators = all_positions
    for _start, end in runs:
        if end < length:
            nonseparators ^= 1 << end
    char_masks: dict[str, int] = {}

    def char_mask(char: str) -> int:
        mask = char_masks.get(char)
        if mask is None:
            mask = 0
            position = name.find(char)
            while position != -1:
                mask |= 1 << position
                position = name.find(char, position + 1)
            char_masks[char] = mask
        return mask

    reachable = 1
    for kind, body in tokens:
        if not reachable:
            return False
        if kind == _STAR:
            # Any run of non-separators: within each segment, fill from the
            # lowest reachable position to the segment's end.
            for start, end in runs:
                run_mask = ((1 << (end + 1)) - 1) ^ ((1 << start) - 1)
                overlap = reachable & run_mask
                if overlap:
                    lowest = (overlap & -overlap).bit_length() - 1
                    reachable |= run_mask & ~((1 << lowest) - 1)
        elif kind == _GLOBSTAR_TAIL:
            # A trailing globstar names any file below: whole segments,
            # then the tail's characters, as ONE unit so the two cannot
            # re-split the same text. It is exactly the composition
            # `(?:[^/]+/)*[^/]*` - the globstar closure, then the star
            # closure - applied in one step.
            walked = reachable
            for start, end in runs:
                inside = ((1 << end) - 1) ^ ((1 << start) - 1)
                if walked & inside and end < length:
                    walked |= 1 << (end + 1)
            for start, end in runs:
                run_mask = ((1 << (end + 1)) - 1) ^ ((1 << start) - 1)
                overlap = walked & run_mask
                if overlap:
                    lowest = (overlap & -overlap).bit_length() - 1
                    walked |= run_mask & ~((1 << lowest) - 1)
            reachable = walked
        elif kind == _GLOBSTAR:
            # A whole segment: a non-empty run of non-separators and the
            # separator after it, repeating (a swallowed segment can start
            # where an earlier one ended), so the runs are walked once in
            # order. A run is swallowed when it holds a reachable position
            # or the previous run was swallowed; the only position that
            # adds is one past the separator (the regex's iterations end
            # exactly there). The carry reads the positions reachable
            # BEFORE this token only: what this token swallows must not
            # feed itself.
            next_reachable = reachable
            swallowed = False
            for start, end in runs:
                inside = ((1 << end) - 1) ^ ((1 << start) - 1)
                swallowed = end < length and (swallowed or bool(reachable & inside))
                if swallowed:
                    next_reachable |= 1 << (end + 1)
            reachable = next_reachable
        elif kind == _LITERAL:
            reachable = (reachable & char_mask(body)) << 1
        elif kind == _ANY:
            reachable = (reachable & nonseparators) << 1
        else:
            next_reachable = 0
            for position in _positions(reachable):
                if position < length and _token_matches(kind, body, name[position]):
                    next_reachable |= 1 << (position + 1)
            reachable = next_reachable
    return bool(reachable >> length & 1)


class RunFilesystem:
    """The run's scratch state and the only surface its tools execute."""

    def __init__(
        self,
        *,
        max_file_chars: int = _DEFAULT_MAX_FILE_CHARS,
        max_total_chars: int = _DEFAULT_MAX_TOTAL_CHARS,
        max_files: int = _DEFAULT_MAX_FILES,
    ) -> None:
        self._files: dict[str, str] = {}
        self._max_file_chars = max_file_chars
        self._max_total_chars = max_total_chars
        self._max_files = max_files

    def _check_limits(self, name: str, content: str, *, replacing: bool) -> None:
        if len(content) > self._max_file_chars:
            raise ValueError(
                f"the run filesystem refuses {name!r}: {len(content)} chars over the "
                f"{self._max_file_chars}-char per-file limit"
            )
        total = sum(len(text) for text in self._files.values()) - (len(self._files.get(name, "")) if replacing else 0)
        if total + len(content) > self._max_total_chars:
            raise ValueError(
                f"the run filesystem refuses {name!r}: the write would pass the "
                f"{self._max_total_chars}-char state limit"
            )
        if not replacing and len(self._files) >= self._max_files:
            raise ValueError(f"the run filesystem refuses {name!r}: the {self._max_files}-file state limit is reached")

    def write(self, name: str, content: str) -> str:
        """Store the content under the canonical name; returns the name
        the file actually carries (the model is echoed the truth, never
        the path it happened to spell)."""
        canonical = normalize_name(name)
        if not isinstance(content, str):
            raise ValueError(f"the run filesystem writes text only (got {type(content).__name__})")
        self._check_limits(canonical, content, replacing=canonical in self._files)
        self._files[canonical] = content
        return canonical

    def read(self, name: str) -> str:
        return self._files[normalize_name(name)]

    def ls(self) -> list[str]:
        return sorted(self._files)

    def glob(self, pattern: str) -> list[str]:
        # A PATTERN is not a file name: the refusal says so, and the model
        # is not told it named a file when it named a glob. It is parsed
        # ONCE for the whole state, not once per stored name.
        tokens = _pattern_tokens(normalize_name(pattern, subject="pattern"))
        return sorted(name for name in self._files if _glob_matches(tokens, name))

    def grep(self, needle: str) -> list[tuple[str, str]]:
        if not needle:
            raise ValueError("the run filesystem refuses an empty grep pattern")
        return [
            (name, line.strip())
            for name, text in sorted(self._files.items())
            for line in text.splitlines()
            if needle in line
        ]

    def delete(self, name: str) -> str:
        canonical = normalize_name(name)
        del self._files[canonical]
        return canonical

    def edit(self, name: str, old_text: str, new_text: str) -> str:
        canonical = normalize_name(name)
        content = self._files[canonical]
        if content.count(old_text) != 1:
            # ONE occurrence, as the tool's own description promises: an
            # ambiguous old text is refused, never a silent replace-all.
            raise ValueError(
                f"the run filesystem refuses the edit: {old_text!r} appears {content.count(old_text)} times "
                f"in {name!r} (the edit replaces exactly one occurrence)"
            )
        replaced = content.replace(old_text, new_text, 1)
        self._check_limits(canonical, replaced, replacing=True)
        self._files[canonical] = replaced
        return canonical
