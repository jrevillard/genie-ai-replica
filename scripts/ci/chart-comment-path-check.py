#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The chart comment path-pointer gate (#3363): a comment that names a repo
path must name a path that still exists.

A recurring failure class with no guard: a chart comment names a repo path,
and the path is renamed or deleted later - the comment dangles silently and
nothing says so. #3361 was already the second instance (the "chatqna note"
pointer died with the #3143 legacy-family removal and dangled for months).
The path FORM is greppable, so it can be gated: extract the path-shaped
tokens out of the chart's comment lines and resolve each one on disk.

WHAT IS SCANNED: the comment lines of the chart's YAML/TPL files under
charts/ - YAML ``#`` comments (quote-aware: a ``#`` inside a quoted scalar
is content, not a comment) and Helm template comments (``{{/* ... */}}``,
the multi-line form included). A path in a VALUE (a container command, a
mounted file) is not a pointer to the repo and is not this gate's business:
those paths are resolved inside the image, not on this checkout.

WHAT COUNTS AS A POINTER: a path-shaped token (segments separated by
``/``, at least one segment boundary) whose FIRST segment is a top-level
entry of the repo - that is what makes it a claim about THIS repo rather
than about a path inside a container, an image, or another project's
documentation. The token must name an existing path relative to the repo
root, or be listed in EXTERNAL_REFERENCES (a deliberate reference to
another project's docs, named exactly, with its reason).

THE CENSUS IS PINNED (the ansible-flags / check-smoke-routes.sh doctrine):
the pointer counts and the pointer-bearing file count of the SHIPPED tree
are pinned below, so a silent NARROWING of the extraction - a comment form
the scanner stops reading, a file it stops walking - fails the run instead
of passing vacuously. A vacuous run (no pointer found at all) is a failed
run, never a pass. Adding or removing a pointer changes the numbers and
fails the run until the pins are updated consciously. The census describes
the shipped tree, so it is checked against the shipped tree: a run over
another tree (the self-test's fixtures) is judged on the RESOLUTION only,
and says so.

KNOWN BLIND SPOTS: prose (markdown) is not a comment and is not read -
a path named in charts/README.md is not this gate's business, and the
README is prose about the chart, not the chart's own source. A YAML
block scalar (a description block) is literal content, not a comment, and
is not read. A path inside a URL is another host's path and is not read.

Usage:
    python3 scripts/ci/chart-comment-path-check.py [--root DIR]

Exit 0 when every pointer resolves (or is a declared external reference)
and the census matches the pins, 1 otherwise, 2 on a usage error.
"""

import argparse
import os
import re
import sys
from pathlib import Path

# The repo root: this script lives at <root>/scripts/ci/.
REPO_ROOT = Path(__file__).resolve().parent.parent.parent

# The chart tree the gate walks. Every YAML/TPL file under it is read.
CHART_DIR = "charts"

# The file kinds a chart comment can live in.
SUFFIXES = (".yaml", ".yml", ".tpl")

# --- pinned census (the SHIPPED tree) ----------------------------------------
# The pointer census of the shipped chart tree. These numbers move when a
# pointer is added or removed (or when the extraction narrows) and the run
# fails until they are updated consciously.
EXPECTED_POINTERS = 31
EXPECTED_POINTER_OCCURRENCES = 54
EXPECTED_POINTER_FILES = 17

# The pointer this gate exists for: the dataprep bools gate, named by
# charts/genieai-umbrella/values.yaml since #3361. Its presence is a
# PRESENCE pin: if the extraction stops reading that line, the gate must
# fail even if the census somehow still balanced.
REQUIRED_POINTERS = ("scripts/ci/values-schema-bools-check.py",)

# Deliberate references to paths that are NOT in this repo, named exactly.
# A row that matches nothing on this run FAILS the run: a stale row is
# either a reference to re-point or a row to delete.
EXTERNAL_REFERENCES = {
    "docs/tls.html": (
        "the kube-arangodb operator's own TLS documentation, named by its "
        "upstream path - not a path in this repo"
    ),
}

# A Helm template comment: {{- /* ... */ -}} (the multi-line form included).
HELM_COMMENT_RE = re.compile(r"\{\{-?\s*/\*.*?\*/\s*-?\}\}", re.S)

# A URL: its path-shaped tail is another host's path, never this repo's.
URL_RE = re.compile(r"[a-zA-Z][a-zA-Z0-9+.-]*://\S+")

# A path-shaped token: segments of [A-Za-z0-9_.-] separated by "/".
PATH_TOKEN_RE = re.compile(r"[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+")

# A file extension: the last segment of a pointer names a FILE.
EXTENSION_RE = re.compile(r"\.[A-Za-z0-9]+$")

# A YAML block scalar header: `key: |` / `key: >-` - the lines that follow
# (more indented) are literal content, where a "#" is a character, not a
# comment.
BLOCK_SCALAR_RE = re.compile(r"^(\s*)[^:]*:\s*[|>][-+]?\d*\s*$")


def _mask_helm_comments(text):
    """Replace every Helm template comment with spaces, keeping the
    newlines so the line numbers of the rest of the file stay exact.

    The masked text is what the YAML-level scan reads: a Helm comment is a
    comment, not content, and its own text is scanned separately (below)."""
    return HELM_COMMENT_RE.sub(
        lambda match: "".join(ch if ch == "\n" else " " for ch in match.group(0)),
        text,
    )


def _helm_comment_lines(text):
    """(line number, comment text) for every Helm template comment.

    The line number is the line the comment STARTS on: a reader chasing a
    dangling pointer goes to the comment, not to the line the token
    happens to sit on."""
    found = []
    for match in HELM_COMMENT_RE.finditer(text):
        start = text.count("\n", 0, match.start()) + 1
        body = re.sub(r"^\{\{-?\s*/\*", "", match.group(0))
        body = re.sub(r"\*/\s*-?\}\}$", "", body)
        for offset, line in enumerate(body.split("\n")):
            found.append((start + offset, line))
    return found


def _block_scalar_lines(lines):
    """The line numbers that are literal block-scalar CONTENT.

    Inside a block scalar a "#" is a character, not a comment: a YAML
    description block quoting a config file's path is content the gate
    must not read as a pointer."""
    inside = set()
    indent = None
    for number, line in enumerate(lines, 1):
        if indent is None:
            match = BLOCK_SCALAR_RE.match(line)
            if match:
                indent = len(match.group(1))
            continue
        stripped = line.strip()
        if not stripped:
            continue
        current = len(line) - len(line.lstrip())
        if current > indent:
            inside.add(number)
            continue
        indent = None
    return inside


def _yaml_comment_line(line):
    """The comment text of a YAML line, or None when the line carries no
    comment.

    Quote-aware: a "#" inside a quoted scalar is content. YAML starts a
    comment at a "#" that opens the line or follows whitespace."""
    quote = None
    for index, char in enumerate(line):
        if quote:
            if char == quote:
                quote = None
            continue
        if char in "\"'":
            quote = char
            continue
        if char == "#" and (index == 0 or line[index - 1] in " \t"):
            return line[index + 1:]
    return None


def _pointers_in(text):
    """The path-shaped tokens of a comment text, with URLs removed.

    A URL's tail is another host's path: "https://docs/charts/x.md" is not
    a claim about this repo's docs/ tree."""
    return [match.group(0) for match in PATH_TOKEN_RE.finditer(URL_RE.sub(" ", text))]


def _top_level_entries(root):
    """The top-level entries of the repo (directories only).

    A pointer's first segment must be one of them: that is what separates
    "scripts/ci/foo.py" (a claim about this repo) from "app/dist/x.js" (a
    path inside an image) or "src/server.js" (a path inside a package)."""
    entries = set()
    try:
        for entry in os.scandir(root):
            if entry.is_dir() and entry.name != ".git":
                entries.add(entry.name)
    except OSError:
        return set()
    return entries


def collect_pointers(root):
    """The pointers of the chart tree under `root`.

    Returns (occurrences, files) where an occurrence is
    (pointer, relative file, line number) and `files` is the set of
    relative files carrying at least one pointer."""
    chart_dir = Path(root) / CHART_DIR
    if not chart_dir.is_dir():
        raise FileNotFoundError(f"no {CHART_DIR}/ tree under {root}")
    top_level = _top_level_entries(root)
    occurrences = []
    files = set()
    for path in sorted(chart_dir.rglob("*")):
        if not path.is_file() or path.suffix not in SUFFIXES:
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        masked_lines = _mask_helm_comments(text).split("\n")
        content_lines = _block_scalar_lines(masked_lines)
        comments = []
        for number, line in enumerate(masked_lines, 1):
            if number in content_lines:
                continue
            comment = _yaml_comment_line(line)
            if comment is not None:
                comments.append((number, comment))
        comments.extend(_helm_comment_lines(text))
        relative = str(path.relative_to(root))
        for number, comment in comments:
            for token in _pointers_in(comment):
                pointer = token.rstrip(".,;:")
                if not EXTENSION_RE.search(pointer):
                    continue
                if pointer.split("/")[0] not in top_level:
                    continue
                occurrences.append((pointer, relative, number))
                files.add(relative)
    return occurrences, files


def resolution_failures(root, occurrences):
    """The pointers that name a path this repo does not have."""
    failures = []
    root = Path(root)
    for pointer, relative, number in occurrences:
        if pointer in EXTERNAL_REFERENCES:
            continue
        if not (root / pointer).exists():
            failures.append(
                f"FAIL: {relative}:{number}: comment names {pointer}, which "
                f"does not exist in this repo"
            )
    return failures


def census_failures(occurrences, files):
    """The census pins of the shipped tree.

    The census is what makes a silent NARROWING of the extraction loud: a
    scanner that stops reading a comment form, or stops walking a file,
    moves these numbers. The vacuity guard belongs here: a run that finds
    no pointer at all has judged nothing, and on the tree this gate
    actually runs against that is a failed run, never a pass."""
    failures = []
    seen = {pointer for pointer, _, _ in occurrences}
    if not occurrences:
        failures.append(
            "FAIL: no pointer found in the chart comments - the extraction "
            "is broken or the tree moved; a vacuous pass is a false pass"
        )
        return failures
    for pointer in EXTERNAL_REFERENCES:
        if pointer not in seen:
            failures.append(
                f"FAIL: external reference {pointer} "
                f"({EXTERNAL_REFERENCES[pointer]}): the row matched nothing on "
                f"this run - delete it or re-point it"
            )
    for pointer in REQUIRED_POINTERS:
        if pointer not in seen:
            failures.append(
                f"FAIL: the pointer {pointer} is not in the census - the "
                f"extraction stopped reading the comment that names it"
            )
    if len(seen) != EXPECTED_POINTERS:
        failures.append(
            f"FAIL: {len(seen)} pointers extracted (pinned: {EXPECTED_POINTERS})"
            " - the pointer census moved; update EXPECTED_POINTERS consciously"
        )
    if len(occurrences) != EXPECTED_POINTER_OCCURRENCES:
        failures.append(
            f"FAIL: {len(occurrences)} pointer occurrences extracted "
            f"(pinned: {EXPECTED_POINTER_OCCURRENCES}) - the census moved; "
            f"update EXPECTED_POINTER_OCCURRENCES consciously"
        )
    if len(files) != EXPECTED_POINTER_FILES:
        failures.append(
            f"FAIL: {len(files)} files carry a pointer (pinned: "
            f"{EXPECTED_POINTER_FILES}) - the census moved; update "
            f"EXPECTED_POINTER_FILES consciously"
        )
    return failures


def main(argv):
    parser = argparse.ArgumentParser(
        description="Check that every repo path named in a chart comment resolves."
    )
    parser.add_argument(
        "--root",
        default=str(REPO_ROOT),
        help="the repo root to scan (default: this checkout)",
    )
    args = parser.parse_args(argv[1:])
    root = Path(args.root).resolve()
    if not root.is_dir():
        print(f"FAIL: {root} is not a directory", file=sys.stderr)
        return 2
    try:
        occurrences, files = collect_pointers(root)
    except FileNotFoundError as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        return 1
    failures = resolution_failures(root, occurrences)
    # The census describes the SHIPPED tree: a run over another tree (the
    # self-test's fixtures) is judged on the resolution only.
    shipped = root == REPO_ROOT.resolve()
    if shipped:
        failures.extend(census_failures(occurrences, files))
    for failure in failures:
        print(failure, file=sys.stderr)
    if failures:
        return 1
    pointers = sorted({pointer for pointer, _, _ in occurrences})
    print(
        f"OK: {len(pointers)} pointers across {len(files)} chart files resolve "
        f"on disk ({len(occurrences)} occurrences)"
        + ("" if shipped else " [census pins not applied: not the shipped tree]")
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
