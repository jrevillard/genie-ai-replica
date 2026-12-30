#!/usr/bin/env python3
"""lint_overrides.py — validate ``genie-ai-overlay/OVERRIDES.yaml``.

Implements the override-audit contract (architecture pattern 1):

* every entry carries the schema keys ``override`` / ``disposition`` /
  ``owner`` / ``justification`` / ``added_in`` / ``last_validated``;
* ``disposition`` is one of ``still-needed`` / ``re-graft-to-new-API`` /
  ``obsolete-remove``;
* ``added_in`` and ``last_validated`` are OPEA versions (e.g., v1.3, v1.5);
* every entry is matched by a ``# OVERRIDE <module>.<name> | disposition: ...``
  comment record in the source tree (core/*.py and build-patches/*), and the
  record's disposition agrees with the manifest entry;
* the manifest entry's ``test:`` list and the record's ``test:`` field are
  mirrored in both directions: whichever copy declares them, the two name
  the same pytest paths, so one copy updated (or one declaring what the
  other omits) fails the lint.

Exit code 0 on success, 1 on any violation. No third-party dependencies.
"""

import pathlib
import re
import sys

OVERLAY_ROOT = pathlib.Path(__file__).resolve().parent.parent
MANIFEST = OVERLAY_ROOT / "OVERRIDES.yaml"

VALID_DISPOSITIONS = {"still-needed", "re-graft-to-new-API", "obsolete-remove"}
REQUIRED_KEYS = ("override", "disposition", "owner", "justification", "added_in", "last_validated")
OPTIONAL_KEYS = ("test",)

# Files scanned for ``# OVERRIDE`` marker records. dataprep/*.py joined the
# list when the legacy-query family retired (#3143): the comps HTTP-budget
# debt record (build-patches/comps_http_budget_debt.py) was deleted with it,
# and the one still-real override it carried — the vendored llm_transformer
# gap dataprep mirrors with its own ladder constants — moved its marker into
# dataprep/genieai_dataprep_arangodb.py, beside the constants that mirror it.
SCAN_PATTERNS = ("core/*.py", "build-patches/*", "dataprep/*.py", "contracts/*.py")

# Matches ``# OVERRIDE <identifier> | disposition: <value>``
MARKER_RE = re.compile(r"#\s*OVERRIDE\s+(\S+?)\s*\|\s*disposition:\s*(\S+)")

# Strips a trailing noqa suppression directive from a marker line: it
# silences the line-length lint, it is not part of the recorded ``test:`` list.
NOQA_RE = re.compile(r"\s*#\s*noqa:.*$", re.IGNORECASE)

_errors: list[str] = []


def _fail(message: str) -> None:
    _errors.append(message)


def parse_manifest(text: str) -> list[dict]:
    """Parse the constrained OVERRIDES.yaml structure (list of 4-key maps).

    Dependency-free on purpose: PyYAML is not a declared test dependency. The
    schema is locked by this linter, so a line-oriented parser is sufficient.
    """
    entries: list[dict] = []
    current: dict | None = None
    for lineno, raw in enumerate(text.splitlines(), start=1):
        line = raw.rstrip()
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped == "overrides:":
            continue
        if stripped.startswith("- override: "):
            if current is not None:
                entries.append(current)
            current = {"_line": lineno, "override": stripped[len("- override: ") :].strip()}
            continue
        if current is not None:
            match = re.match(r"^\s+(\S+):\s*(.*)$", line)
            if match:
                key = match.group(1)
                if key in current:
                    _fail(
                        f"line {lineno}: duplicate key {key!r} in override entry (first set at line {current['_line']})"
                    )
                current[key] = match.group(2).strip()
                continue
        _fail(f"line {lineno}: unparsed manifest line {line!r}")
    if current is not None:
        entries.append(current)
    return entries


def _scan_marker_blocks() -> dict[str, list[tuple[str, list[str]]]]:
    """Collect each ``# OVERRIDE`` marker and its comment block.

    A marker's record can span more than one comment line (the ``test:`` field
    rides a continuation line, e.g. the MCPFuncType marker in core/constants.py).
    Returns ``{override_id: [(disposition, block), ...]}`` where each block is
    the list of consecutive comment lines from the marker line onward, with the
    leading ``#`` and surrounding whitespace stripped. Documentation
    placeholders (``<module>.<name>``) are skipped.
    """
    found: dict[str, list[tuple[str, list[str]]]] = {}
    for pattern in SCAN_PATTERNS:
        for path in OVERLAY_ROOT.glob(pattern):
            if not path.is_file():
                continue
            try:
                content = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            lines = content.splitlines()
            for match in MARKER_RE.finditer(content):
                marker_id = match.group(1)
                if "<" in marker_id or ">" in marker_id:
                    continue
                # The record starts at the matched ``#`` — a marker may ride
                # an inline comment after code, so the first block line is the
                # remainder of the MATCH line from the marker onward.
                line_end = content.find("\n", match.start())
                first = content[match.start() : line_end if line_end != -1 else len(content)]
                block: list[str] = [first.strip().lstrip("#").strip()]
                start_line = content[: match.start()].count("\n")
                for raw in lines[start_line + 1 :]:
                    stripped = raw.strip()
                    if not stripped.startswith("#"):
                        break
                    if MARKER_RE.search(stripped):
                        # A second record starts here: its lines belong to the
                        # next marker, not to this one.
                        break
                    block.append(stripped.lstrip("#").strip())
                found.setdefault(marker_id, []).append((match.group(2), block))
    return found


def scan_markers() -> dict[str, set[str]]:
    """Collect ``# OVERRIDE <id> | disposition: ...`` markers from source files.

    Returns ``{override_id: set(dispositions)}``.
    """
    found: dict[str, set[str]] = {}
    for marker_id, records in _scan_marker_blocks().items():
        for disposition, _block in records:
            found.setdefault(marker_id, set()).add(disposition)
    return found


def _split_test_paths(field: str) -> set[str]:
    """Split a ``test:`` field into its normalised pytest path set.

    Both copies carry the same list in different dress: the manifest line is
    plain comma-separated paths, while the marker may annotate each path (a
    parenthetical note) and may close the line with a ``# noqa:`` directive.
    Annotations and noqa tails are not part of the recorded path, so they are
    stripped before the comparison.
    """
    paths: set[str] = set()
    for part in field.split(","):
        part = re.sub(r"\s*\([^)]*\)\s*$", "", part.strip()).strip()
        if part:
            paths.add(part)
    return paths


def scan_marker_tests() -> dict[str, set[str]]:
    """Collect the ``test:`` field of each ``# OVERRIDE`` marker record.

    Returns ``{override_id: set(test paths)}``. A marker without a ``test:``
    segment is absent from the result — the field is optional.
    """
    found: dict[str, set[str]] = {}
    for marker_id, records in _scan_marker_blocks().items():
        for _disposition, block in records:
            for line in block:
                line = NOQA_RE.sub("", line).strip()
                for segment in line.split("|"):
                    segment = segment.strip()
                    if segment.startswith("test:"):
                        found.setdefault(marker_id, set()).update(_split_test_paths(segment[len("test:") :]))
    return found


def validate() -> int:
    try:
        manifest_text = MANIFEST.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        _fail(f"cannot read {MANIFEST}: {exc}")
        return 1

    entries = parse_manifest(manifest_text)
    if not entries:
        _fail(f"{MANIFEST}: no override entries found")

    seen_ids: dict[str, int] = {}
    for entry in entries:
        override_id = entry.get("override")
        line = entry.get("_line", "?")

        extra_keys = set(entry) - set(REQUIRED_KEYS) - set(OPTIONAL_KEYS) - {"_line"}
        if extra_keys:
            _fail(f"line {line}: unexpected key(s) {sorted(extra_keys)}")
        missing_keys = [key for key in REQUIRED_KEYS if key not in entry or not entry.get(key)]
        if missing_keys:
            _fail(f"line {line}: missing or empty key(s) {missing_keys}")

        disposition = entry.get("disposition", "")
        if disposition not in VALID_DISPOSITIONS:
            _fail(f"line {line}: invalid disposition {disposition!r} (expected one of {sorted(VALID_DISPOSITIONS)})")

        if override_id in seen_ids:
            _fail(f"line {line}: duplicate override id {override_id!r} (first at line {seen_ids[override_id]})")
        seen_ids[override_id] = line

    markers = scan_markers()
    manifest_ids = {entry.get("override") for entry in entries if entry.get("override") is not None}
    for entry in entries:
        override_id = entry.get("override")
        if override_id is None:
            continue
        line = entry.get("_line", "?")
        marker_dispositions = markers.get(override_id)
        if not marker_dispositions:
            _fail(f"line {line}: no matching '# OVERRIDE {override_id} |' record found in source tree")
            continue
        if entry.get("disposition") not in marker_dispositions:
            _fail(
                f"line {line}: '# OVERRIDE {override_id}' records use "
                f"disposition(s) {sorted(marker_dispositions)} but the manifest declares "
                f"{entry.get('disposition')!r}"
            )

    # Reverse direction: every source marker must have a manifest entry.
    for marker_id in sorted(markers):
        if marker_id not in manifest_ids:
            _fail(f"orphan marker '# OVERRIDE {marker_id}' found in source tree with no manifest entry")

    # The marker mirrors the manifest's ``test:`` list: one copy updated and
    # the other left behind is the drift the field exists to prevent (a test
    # renamed away leaves a dangling path in both). The mirror is checked in
    # BOTH directions in one pass: whichever copy declares the field, the
    # other must declare the same paths.
    marker_tests = scan_marker_tests()
    for entry in entries:
        override_id = entry.get("override")
        if override_id is None:
            continue
        line = entry.get("_line", "?")
        manifest_tests = entry.get("test")
        actual = marker_tests.get(override_id)
        if not manifest_tests:
            if actual:
                _fail(
                    f"line {line}: the marker for {override_id!r} lists test: "
                    f"{sorted(actual)} but the manifest entry records no test: field"
                )
            continue
        expected = _split_test_paths(manifest_tests)
        if actual is None:
            _fail(
                f"line {line}: manifest lists test: {sorted(expected)} for {override_id!r} "
                "but the source marker carries no test: field"
            )
        elif actual != expected:
            _fail(
                f"line {line}: the marker's test: field disagrees with the manifest entry "
                f"for {override_id!r}: manifest={sorted(expected)} marker={sorted(actual)}"
            )

    if _errors:
        for message in _errors:
            print(f"lint_overrides: error: {message}", file=sys.stderr)
        return 1
    print(f"lint_overrides: OK ({len(entries)} override entries, all matched by source records)")
    return 0


if __name__ == "__main__":
    sys.exit(validate())
