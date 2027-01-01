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
tokens out of the chart's comment lines and resolve each one against the
repo.

WHAT IS SCANNED: every file under charts/ that can carry a comment naming
a repo path, in the comment form each kind uses:

  - YAML/TPL - the ``#`` comment lines (quote-aware: a ``#`` inside a
    quoted scalar is content, not a comment) and the Helm template
    comments (``{{/* ... */}}``, the multi-line form included);
  - JSON - the ``$comment`` fields (JSON's own comment convention, and
    what values.schema.json uses);
  - markdown - its prose, which is the comment in a document (a path
    named in charts/README.md dangles exactly like one named in a YAML
    comment).

A path in a VALUE (a container command, a mounted file) is not a pointer
to the repo and is not this gate's business: those paths are resolved
inside the image, not on this checkout.

WHAT COUNTS AS A POINTER: a path-shaped token (segments separated by
``/``, at least one segment boundary) whose FIRST segment is a top-level
entry of the repo - that is what makes it a claim about THIS repo rather
than about a path inside a container, an image, or another project's
documentation. A pointer names a FILE: either a path with an extension,
or a path the repo tracks without one (``charts/ci/kube-version``).

THE REPO IS READ FROM GIT, NOT FROM THE FILESYSTEM: the paths that exist
are the TRACKED ones - the ones the checkout's INDEX holds, which is the
state the next commit will carry. A developer box carries build artifacts
(``node_modules``, the vendored chart dependencies, a coverage directory)
that a CI checkout does not, and a filesystem read would make the same
commit pass on one and fail on the other. On a CLEAN checkout the tracked
set is the same everywhere, so the verdict is the same everywhere; a box
with staged work carries the state it is about to commit, which is what
the index holds. The PATHS come from the index; the COMMENT TEXT comes
from the working tree. A tree that is not a git checkout (the self-test's
fixtures) falls back to a filesystem walk.

THE CENSUS IS PINNED (the ansible-flags / check-smoke-routes.sh doctrine):
the pointer counts and the pointer-bearing file count of the SHIPPED tree
are pinned below, so a silent NARROWING of the extraction - a comment form
the scanner stops reading, a file it stops walking - fails the run instead
of passing vacuously. A vacuous run (no pointer found at all) is a failed
run, never a pass. Adding or removing a pointer changes the numbers and
fails the run until the pins are updated consciously. The census describes
the shipped tree, so it is checked against the shipped tree: a run over
another tree (the self-test's fixtures) is judged on the RESOLUTION only,
and says so. Two branches that each add a pointer pin the same next
number, so the second merge leaves the line one pointer OVER its pin:
loud, and the pin moves in the merge commit.

KNOWN BLIND SPOTS: a YAML block scalar (a description block) is literal
content, not a comment, and is not read - a Helm comment inside one is
not read either. A path inside a URL is another host's path and is not
read. An absolute path is a path inside the image or the container, not a
repo-relative one, and is not read. A path whose first segment is not a
top-level entry of the repo is not read: a path inside a container or a
package is not a claim about this repo, but a CHART-INTERNAL path
("templates/services/backend.yaml") is one - 43 such tokens (67
occurrences) ship, counted as "the first segment is a directory name that
exists under charts/", and #3366 tracks the gap.

Usage:
    python3 scripts/ci/chart-comment-path-check.py [--root DIR]

Exit 0 when every pointer resolves (or is a declared external reference)
and the census matches the pins, 1 otherwise, 2 on a usage error.
"""

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

# The repo root: this script lives at <root>/scripts/ci/.
REPO_ROOT = Path(__file__).resolve().parent.parent.parent

# The chart tree the gate walks. Every file under it that can carry a
# comment is read.
CHART_DIR = "charts"

# The file kinds whose comments the gate reads.
YAML_SUFFIXES = (".yaml", ".yml", ".tpl")

# --- pinned census (the SHIPPED tree) ----------------------------------------
# The pointer census of the shipped chart tree. These numbers move when a
# pointer is added or removed (or when the extraction narrows) and the run
# fails until they are updated consciously.
EXPECTED_POINTERS = 47
EXPECTED_POINTER_OCCURRENCES = 92
EXPECTED_POINTER_FILES = 22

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

# An ABSOLUTE path ("/scripts/provision/x.js"): a path inside the image or
# the container, never a repo-relative one. It is removed before the token
# scan: reading its tail as a repo pointer would report a live container
# path as a dangling repo path.
ABSOLUTE_PATH_RE = re.compile(r"(?<![\w.])/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+")

# A "./"-prefixed path: repo-relative, so the prefix is dropped and the
# rest is read as a pointer. The look-behind keeps "../x" (a path that
# climbs out of the file's own directory) from being read as "./x".
RELATIVE_PREFIX_RE = re.compile(r"(?<![\w./])\./([A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+)")

# A path-shaped token: segments of [A-Za-z0-9_.-] separated by "/". The
# look-behind keeps the scan from starting mid-token (the tail of a path
# whose head was already consumed).
PATH_TOKEN_RE = re.compile(r"(?<![\w./-])[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+")

# A file extension: the last segment of a pointer names a FILE.
EXTENSION_RE = re.compile(r"\.[A-Za-z0-9]+$")

# A YAML block scalar header: `key: |` / `key: >-` / `- |` - the lines that
# follow (more indented) are literal content, where a "#" is a character,
# not a comment. A COMMENT line is never a header ("# note: |" is a
# comment, and reading it as a header would swallow the comment lines
# below it).
BLOCK_SCALAR_RE = re.compile(
    r"^(\s*)(?![#\s])(?:-[ \t]+)?(?:[^:]*:[ \t]*)?[|>][-+]?\d*(?:[ \t]+#.*)?[ \t]*$"
)

# The characters a quoted scalar can start right after: a mapping colon, a
# sequence dash, a flow separator or a flow mapping colon. Anywhere else a
# quote is a character of a PLAIN scalar - the apostrophe of "the
# operator's own file" - and a scanner that opened a scalar there would
# swallow the rest of the line, the comment with it.
NODE_START_CHARS = (":", "-", ",", "[", "{")


def _git_tracked_files(root):
    """The repo-relative paths of every tracked file, or None when the root
    is not a git checkout.

    The tracked set is the same on a developer box and in CI, which is
    what makes the verdict the same on both."""
    try:
        toplevel = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "--show-toplevel"],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        if toplevel.returncode != 0:
            return None
        if Path(toplevel.stdout.strip()).resolve() != Path(root).resolve():
            # Not the checkout's own root: the paths would not be
            # repo-relative, and a subtree is not the repo this gate
            # judges.
            return None
        listed = subprocess.run(
            ["git", "-C", str(root), "ls-files", "-z"],
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if listed.returncode != 0:
        return None
    return {entry for entry in listed.stdout.split("\0") if entry}


def _walked_files(root):
    """The repo-relative paths of every file under the root.

    The fallback for a tree that is not a git checkout (the self-test's
    fixtures)."""
    found = set()
    for directory, subdirectories, names in os.walk(root):
        subdirectories[:] = [name for name in subdirectories if name != ".git"]
        base = Path(directory)
        for name in names:
            found.add(str((base / name).relative_to(root)))
    return found


def _repo_paths(root):
    """(tracked files, tracked directories) of the repo under `root`.

    A directory is tracked when a tracked file lives under it."""
    files = _git_tracked_files(root)
    if files is None:
        files = _walked_files(root)
    directories = set()
    for path in files:
        parts = path.split("/")
        for index in range(1, len(parts)):
            directories.add("/".join(parts[:index]))
    return files, directories


def _top_level_entries(files):
    """The top-level entries of the repo (directories only).

    A pointer's first segment must be one of them: that is what separates
    "scripts/ci/foo.py" (a claim about this repo) from "app/dist/x.js" (a
    path inside an image) or "src/server.js" (a path inside a package)."""
    return {path.split("/")[0] for path in files if "/" in path}


def _mask_helm_comments(text):
    """Replace every Helm template comment with spaces, keeping the
    newlines so the line numbers of the rest of the file stay exact.

    The masked text is what the YAML-level scan reads: a Helm comment is a
    comment, not content, and its own text is scanned separately (below)."""
    return HELM_COMMENT_RE.sub(
        lambda match: "".join(ch if ch == "\n" else " " for ch in match.group(0)),
        text,
    )


def _helm_comment_lines(text, content_lines):
    """(line number, comment text) for every Helm template comment.

    The line number is the line the comment STARTS on: a reader chasing a
    dangling pointer goes to the comment, not to the line the token
    happens to sit on.

    A Helm comment that sits INSIDE a block scalar is skipped: that text
    is literal content of the YAML, not a comment of the chart."""
    found = []
    for match in HELM_COMMENT_RE.finditer(text):
        start = text.count("\n", 0, match.start()) + 1
        if start in content_lines:
            continue
        body = re.sub(r"^\{\{-?\s*/\*", "", match.group(0))
        body = re.sub(r"\*/\s*-?\}\}$", "", body)
        for offset, line in enumerate(body.split("\n")):
            found.append((start + offset, line))
    return found


def _block_scalar_lines(lines):
    """The line numbers that are literal block-scalar CONTENT.

    Inside a block scalar a "#" is a character, not a comment: a YAML
    description block quoting a config file's path is content the gate
    must not read as a pointer. A blank line inside a block is content
    too (the block does not end on it)."""
    inside = set()
    indent = None
    for number, line in enumerate(lines, 1):
        if indent is None:
            match = BLOCK_SCALAR_RE.match(line)
            if match:
                indent = len(match.group(1))
            continue
        stripped = line.strip()
        current = len(line) - len(line.lstrip())
        if not stripped or current > indent:
            inside.add(number)
            continue
        # The block ends on this line: the line is not content, and it may
        # open the NEXT block (two block scalars in a row), so it is tested
        # as a header before the scan moves on.
        indent = None
        match = BLOCK_SCALAR_RE.match(line)
        if match:
            indent = len(match.group(1))
    return inside


def _yaml_comment_line(line):
    """The comment text of a YAML line, or None when the line carries no
    comment.

    Quote-aware: a "#" inside a quoted scalar is content. YAML starts a
    comment at a "#" that opens the line or follows whitespace.

    The quote tracking knows both YAML escapes: a backslash escapes the
    next character inside a double-quoted scalar ("\\"" is not the end of
    the scalar) and a doubled single quote is a literal quote inside a
    single-quoted one (''). A tracker that missed them would read a
    value's tail as a comment.

    A quote only OPENS a scalar where a node can start. Elsewhere it is a
    character of a plain scalar - the apostrophe of "the operator's own
    file" - and a scanner that opened a scalar there would swallow the
    rest of the line, and the comment on it with it."""
    quote = None
    index = 0
    length = len(line)
    previous = ""
    while index < length:
        char = line[index]
        if quote == '"':
            if char == "\\":
                index += 2
                continue
            if char == '"':
                quote = None
            index += 1
            continue
        if quote == "'":
            if char == "'":
                if index + 1 < length and line[index + 1] == "'":
                    index += 2
                    continue
                quote = None
            index += 1
            continue
        if char in "\"'":
            if previous == "" or previous in NODE_START_CHARS:
                quote = char
            index += 1
            continue
        if char == "#" and (index == 0 or line[index - 1] in " \t"):
            return line[index + 1:]
        if not char.isspace():
            previous = char
        index += 1
    return None


def _resolve_upward(token, base_dir):
    """A "../"-prefixed token resolved against the directory of the file
    that carries it, or None when it climbs out of the repo.

    A markdown link is relative to the document that holds it: a link
    "../docs/charts/migration-status.md" in charts/README.md names
    docs/charts/migration-status.md, and that file moving away dangles
    the link exactly like a repo-root path would."""
    parts = token.split("/")
    levels = 0
    while parts and parts[0] == "..":
        levels += 1
        parts.pop(0)
    if not parts:
        return None
    base = base_dir.split("/") if base_dir else []
    if levels > len(base):
        return None
    return "/".join(base[: len(base) - levels] + parts)


def _pointers_in(text, base_dir):
    """The path-shaped tokens of a comment text, as repo-relative paths.

    Three shapes are not repo pointers and are removed first: a URL (its
    tail is another host's path), an ABSOLUTE path (a path inside the image
    or the container), and a "./"-prefixed path, whose prefix is dropped so
    the rest is read as the repo-relative pointer it is. A "../"-prefixed
    path is resolved against the directory of the file that carries it."""
    text = URL_RE.sub(" ", text)
    text = ABSOLUTE_PATH_RE.sub(" ", text)
    text = RELATIVE_PREFIX_RE.sub(r" \1 ", text)
    pointers = []
    for match in PATH_TOKEN_RE.finditer(text):
        token = match.group(0)
        if token.startswith("../"):
            token = _resolve_upward(token, base_dir)
            if token is None:
                continue
        pointers.append(token)
    return pointers


def _yaml_comments(text):
    """(line number, comment text) for the YAML/Helm comments of a file."""
    masked_lines = _mask_helm_comments(text).split("\n")
    content_lines = _block_scalar_lines(masked_lines)
    comments = []
    for number, line in enumerate(masked_lines, 1):
        if number in content_lines:
            continue
        comment = _yaml_comment_line(line)
        if comment is not None:
            comments.append((number, comment))
    comments.extend(_helm_comment_lines(text, content_lines))
    return comments


def _markdown_comments(text):
    """(line number, prose) for a markdown file.

    Markdown has no comment syntax: its prose IS the comment, and a path
    named in the chart's README dangles exactly like one named in a YAML
    comment."""
    return [(number, line) for number, line in enumerate(text.split("\n"), 1)]


def _json_comments(text, relative):
    """(label, comment text) for the "$comment" fields of a JSON file.

    JSON's own comment mechanism is the "$comment" key (RFC 6901's
    convention, and what values.schema.json uses). A file that does not
    parse FAILS LOUDLY: an unreadable input must not read as "no
    pointers"."""
    try:
        document = json.loads(text)
    except ValueError as exc:
        raise ValueError(f"{relative}: unreadable JSON ({exc})") from exc
    found = []

    def walk(node, pointer):
        if isinstance(node, dict):
            for key, value in node.items():
                if key == "$comment" and isinstance(value, str):
                    found.append((pointer + "/$comment", value))
                else:
                    walk(value, pointer + "/" + key)
        elif isinstance(node, list):
            for index, value in enumerate(node):
                walk(value, f"{pointer}[{index}]")

    walk(document, "")
    return found


def collect_pointers(root, repo_paths):
    """The pointers of the chart tree under `root`.

    Returns (occurrences, files) where an occurrence is
    (pointer, relative file, line label) and `files` is the set of
    relative files carrying at least one pointer.

    `repo_paths` is the repo's tracked paths: the same set the resolution
    judges against, so the two cannot see the repo differently.

    Only the TRACKED files are read: an untracked file in the chart tree
    is a local artifact, and reading it would make the census depend on
    the machine the gate runs on."""
    chart_dir = Path(root) / CHART_DIR
    if not chart_dir.is_dir():
        raise FileNotFoundError(f"no {CHART_DIR}/ tree under {root}")
    tracked, _directories = repo_paths
    top_level = _top_level_entries(tracked)
    occurrences = []
    files = set()
    relatives = sorted(
        path
        for path in tracked
        if path.startswith(CHART_DIR + "/") and Path(path).suffix in YAML_SUFFIXES + (".md", ".json")
    )
    for relative in relatives:
        path = Path(root) / relative
        text = path.read_text(encoding="utf-8", errors="replace")
        if path.suffix in YAML_SUFFIXES:
            comments = _yaml_comments(text)
        elif path.suffix == ".md":
            comments = _markdown_comments(text)
        else:
            comments = _json_comments(text, relative)
        base_dir = str(Path(relative).parent)
        if base_dir == ".":
            base_dir = ""
        for label, comment in comments:
            for token in _pointers_in(comment, base_dir):
                pointer = token.rstrip(".,;:")
                if pointer.split("/")[0] not in top_level:
                    continue
                if pointer not in tracked and not EXTENSION_RE.search(pointer):
                    # No extension and not a tracked file: a directory, a
                    # Kubernetes resource, a glob - not a file pointer.
                    continue
                occurrences.append((pointer, relative, label))
                files.add(relative)
    return occurrences, files


def resolution_failures(occurrences, repo_paths):
    """The pointers that name a path this repo does not have.

    `repo_paths` is the set the collection saw: the same one, so the two
    cannot judge the repo differently."""
    failures = []
    tracked, directories = repo_paths
    for pointer, relative, label in occurrences:
        if pointer in EXTERNAL_REFERENCES:
            continue
        if pointer not in tracked and pointer not in directories:
            failures.append(
                f"FAIL: {relative}:{label}: comment names {pointer}, which "
                f"does not exist in this repo, and is not a tracked path"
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
        repo_paths = _repo_paths(root)
        occurrences, files = collect_pointers(root, repo_paths)
    except (FileNotFoundError, ValueError) as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        return 1
    failures = resolution_failures(occurrences, repo_paths)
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
        f"in the repo ({len(occurrences)} occurrences)"
        + ("" if shipped else " [census pins not applied: not the shipped tree]")
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
