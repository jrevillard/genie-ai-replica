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

from __future__ import annotations

import fnmatch
import posixpath

_DEFAULT_MAX_FILE_CHARS = 64_000
_DEFAULT_MAX_TOTAL_CHARS = 512_000
_DEFAULT_MAX_FILES = 128


def normalize_name(raw: str) -> str:
    """One canonical virtual-POSIX name per model-written path.

    Backslashes become slashes (a model's Windows habit must not create a
    second file), leading slashes drop (no root), dot segments resolve
    (``a/./b`` and ``a/x/../b`` are ``a/b``), a parent walk beyond the
    virtual root clamps to it (``/../x`` is ``x``) and an empty result is
    refused — a name that normalizes to nothing names nothing.
    """
    cleaned = posixpath.normpath(raw.replace("\\", "/")).lstrip("/")
    if not cleaned or cleaned == ".":
        raise ValueError("a run-filesystem name must name something (got an empty path)")
    return cleaned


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

    def write(self, name: str, content: str) -> None:
        canonical = normalize_name(name)
        if not isinstance(content, str):
            raise ValueError(f"the run filesystem writes text only (got {type(content).__name__})")
        self._check_limits(canonical, content, replacing=canonical in self._files)
        self._files[canonical] = content

    def read(self, name: str) -> str:
        return self._files[normalize_name(name)]

    def ls(self) -> list[str]:
        return sorted(self._files)

    def glob(self, pattern: str) -> list[str]:
        canonical = normalize_name(pattern)
        if "/" not in canonical:
            # POSIX glob semantics: a pattern with no directory part matches
            # the ROOT's files only — it does not walk the tree (`*.md` is
            # the root's markdown, not every markdown anywhere).
            return sorted(name for name in self._files if "/" not in name and fnmatch.fnmatchcase(name, canonical))
        return sorted(name for name in self._files if fnmatch.fnmatchcase(name, canonical))

    def grep(self, needle: str) -> list[tuple[str, str]]:
        if not needle:
            raise ValueError("the run filesystem refuses an empty grep pattern")
        return [
            (name, line.strip())
            for name, text in sorted(self._files.items())
            for line in text.splitlines()
            if needle in line
        ]

    def delete(self, name: str) -> None:
        del self._files[normalize_name(name)]

    def edit(self, name: str, old_text: str, new_text: str) -> None:
        content = self.read(name)
        if old_text not in content:
            raise ValueError(f"the run filesystem refuses the edit: {old_text!r} is not in {name!r}")
        self._check_limits(normalize_name(name), content.replace(old_text, new_text), replacing=True)
        self._files[normalize_name(name)] = content.replace(old_text, new_text)
