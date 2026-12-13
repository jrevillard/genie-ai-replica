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


def _glob_regex(pattern: str) -> re.Pattern:
    """The glob pattern compiled with TRUE POSIX semantics: ``*`` and
    ``?`` stay inside one path segment (fnmatch's ``*`` would cross
    separators and make ``notes/*.md`` match ``notes/a/b.md``); ``**``
    as a whole segment walks the tree, like every shell's globstar."""
    parts = []
    segments = pattern.split("/")
    for index, segment in enumerate(segments):
        if segment == "**":
            # The globstar matches ZERO or more whole segments — `notes/**/*.md`
            # is `notes`'s markdown anywhere below it, `notes/top.md` included.
            # Its part carries its own trailing slash, so the assembly adds
            # none here.
            parts.append(r"(?:[^/]+/)*")
        else:
            escaped = re.escape(segment).replace(r"\*", r"[^/]*").replace(r"\?", r"[^/]")
            parts.append(escaped)
            if index < len(segments) - 1:
                parts.append("/")
    return re.compile("^" + "".join(parts) + "$")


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
        # is not told it named a file when it named a glob.
        matcher = _glob_regex(normalize_name(pattern, subject="pattern"))
        return sorted(name for name in self._files if matcher.match(name))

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
