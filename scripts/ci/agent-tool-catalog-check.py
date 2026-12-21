#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The tool catalog's DECLARATION discipline gate (chart:lint).

Issues #2353 (the gate itself, live venue 2026-12-06) and #2454 (the
egress and text-field classes). A STATIC source's kind and text fields
are its own ToolDefinition's — an entry declaring one is drift the
loader refuses, and the model never sees the tool until the entry is
fixed AND the pod restarted. Only DISCOVERED entries (the ones that name
the server AND the tool they are addressed by - the loader's own rule,
components/agent-service/tool_catalog.py) carry ``kind`` (the
deployment's declaration) and ``text_fields`` (where their scannable
text lives).

The ``egress`` class is REQUIRED and three-class, and ``external`` is
refused until a pack declares it.

The render-time refusal in agent-service.yaml catches whatever the
render merges; THIS gate holds the shipped file
(charts/genieai-assets/files/agent-tool-catalog.json) and the sub-tier's
web entry to the same rule, so the drift dies in CI before any render.

The kind vocabulary and the egress classes are READ from the loader's
own source, never copied: a kind added to or removed from ToolKind, or
an egress class renamed in the EGRESS_* constants, would otherwise leave
this gate green while the loader refuses the catalog WHOLE (every run
503s). A copy that can drift is the one defect a second declaration
exists to prevent — the definition file is the one reading that cannot.

Usage:
    agent-tool-catalog-check.py [KIND_SOURCE CATALOG AGENT_TEMPLATE]

With no arguments the three repo files the chart:lint job judges are
read (repo-relative). The three-argument form drives the pytest sibling
(test_agent_tool_catalog_check.py) over a fixture tree.

Exit 0 when the catalog and the template's web_search merge satisfy the
declaration rules, 1 otherwise (the message names every violation).
"""

import json
import re
import sys
from pathlib import Path

KIND_SOURCE = Path("components/agent-service/agent/kernel_contracts.py")
CATALOG = Path("charts/genieai-assets/files/agent-tool-catalog.json")
AGENT_TEMPLATE = Path("charts/genieai-umbrella/templates/services/agent-service.yaml")

def read_egress_vocabulary(source: str) -> tuple:
    """The egress classes, from the EGRESS_* constants in the loader's source.

    kernel_contracts.py is the vocabulary's ONE home (the loader
    components/agent-service/agent/sources.py imports these constants), so
    the gate reads them the same way it reads ToolKind. The assignment is
    matched before its value, so annotated forms (``EGRESS_X: str = "x"``)
    read the same as bare ones. None when no constant can be read — same
    loud refusal.
    """
    egress_match = re.findall(r'EGRESS_\w+[^=\n]*=\s*["\']([^"\']+)["\']', source)
    if not egress_match:
        return None
    return tuple(egress_match)


def read_kind_vocabulary(source: str) -> tuple:
    """The kind vocabulary, from the ToolKind literal in the loader's source.

    None when the definition cannot be read — the caller refuses loudly
    (a gate that cannot see the vocabulary cannot hold the catalog to it).
    """
    kinds_match = re.search(r"ToolKind\s*=\s*Literal\[(.*?)\]", source, re.S)
    if not kinds_match:
        return None
    return tuple(re.findall(r"['\"]([^'\"]+)['\"]", kinds_match.group(1)))


def catalog_violations(catalog: dict, tool_kinds: tuple, egress_classes: tuple) -> list:
    """Every declaration-discipline violation the catalog carries."""
    bad = []
    if catalog.get("version") != 2:
        bad.append(f"the catalog declares version {catalog.get('version')!r}, not 2")
    for entry in catalog.get("tools", []):
        name = entry.get("name")
        # A DISCOVERED entry is one that names the server AND the tool
        # it is addressed by - the LOADER's rule (components/agent-service/
        # tool_catalog.py). The gate classifies the entries the same way,
        # so the pair of gates (this gate and the chart's render) holds the
        # shipped file to the DECLARATION rules (the document's version,
        # the kind, the text fields, the egress class) before any pod
        # boots. The LOADER stays the authority for everything else -
        # an ENTRY it refuses costs the ENTRY (the tool is absent, a
        # loud startup ERROR, the catalog's other tools keep serving);
        # only the whole-file defects (a duplicate name, an unreadable
        # file, a wrong shape) refuse the catalog and answer 503
        # naming it.
        server = entry.get("server")
        tool = entry.get("tool")
        discovered = server is not None or tool is not None
        if discovered and (server is None or tool is None):
            bad.append(
                f"discovered entry {name!r} names only one of the pair (server {server!r}, tool {tool!r})"
            )
        if discovered and server is not None and not re.fullmatch(r"[A-Za-z0-9_]+", str(server)):
            # server is not None here (the half-pair check above already
            # reported the None half), so the name check reports the
            # entry's ONE defect, not two.
            bad.append(
                f"discovered entry {name!r} names server {server!r}, whose characters are outside [A-Za-z0-9_]"
            )
        # The loader reads an ABSENT field and a NULL field the same way
        # (both are None), so the gate does too.
        has_kind = entry.get("kind") is not None
        if not discovered and has_kind:
            bad.append(f"static entry {name!r} declares kind {entry['kind']!r}")
        if discovered and not has_kind:
            bad.append(f"discovered entry {name!r} (server {server!r}, tool {tool!r}) declares no kind")
        if has_kind and entry["kind"] not in tool_kinds:
            # The loader types the kind (agent/kernel_contracts.py: ToolKind,
            # read above from the definition itself); a kind it does not
            # know refuses the catalog WHOLE.
            bad.append(f"entry {name!r} declares the unknown kind {entry['kind']!r}")
        has_text = entry.get("text_fields") is not None
        if not discovered and has_text:
            bad.append(f"static entry {name!r} declares text_fields {entry['text_fields']!r}")
        if discovered and not has_text:
            bad.append(f"discovered entry {name!r} (server {server!r}, tool {tool!r}) declares no text_fields")
        if has_text and (
            not isinstance(entry["text_fields"], list)
            or not all(isinstance(f, str) for f in entry["text_fields"])
        ):
            # The loader types the declared fields (a tuple of names);
            # a shape it does not know refuses the catalog WHOLE.
            bad.append(f"entry {name!r} declares text_fields {entry['text_fields']!r}, which is not a list of names")
        egress = entry.get("egress")
        if egress is None:
            bad.append(f"entry {name!r} declares no egress class")
        elif egress not in egress_classes:
            bad.append(f"entry {name!r} declares the unknown egress class {egress!r}")
        elif egress == "external":
            bad.append(f"entry {name!r} declares the external egress class: no pack declares it yet")
    return bad


def web_search_merge_violation(template: str):
    """The refusal message for a web_search merge that declares kind or
    text_fields (the web entry is NOT a static source), or None."""
    ws = re.search(r"\$wsEntry := dict ([^\n]+)", template)
    if not ws or "kind" in ws.group(1) or "text_fields" in ws.group(1):
        return (
            "the web_search catalog entry the template merges must stay kind-less and "
            "text-field-less (a static source declares neither)"
        )
    return None


def main(argv) -> int:
    if len(argv) not in (1, 4):
        print(__doc__, file=sys.stderr)
        return 2
    if len(argv) == 4:
        kinds_path, catalog_path, template_path = (Path(a) for a in argv[1:])
    else:
        kinds_path, catalog_path, template_path = KIND_SOURCE, CATALOG, AGENT_TEMPLATE

    kind_source = kinds_path.read_text()
    kinds = read_kind_vocabulary(kind_source)
    if kinds is None:
        print(
            f"cannot read the ToolKind vocabulary from {kinds_path} — the gate "
            "cannot hold the catalog to a vocabulary it cannot see",
            file=sys.stderr,
        )
        return 1
    egress_classes = read_egress_vocabulary(kind_source)
    if egress_classes is None:
        print(
            f"cannot read the egress vocabulary (EGRESS_* constants) from {kinds_path} — the gate "
            "cannot hold the catalog to a vocabulary it cannot see",
            file=sys.stderr,
        )
        return 1
    catalog = json.loads(catalog_path.read_text())
    bad = catalog_violations(catalog, kinds, egress_classes)
    if bad:
        print("tool-catalog declaration discipline violated: " + "; ".join(bad), file=sys.stderr)
        return 1
    violation = web_search_merge_violation(template_path.read_text())
    if violation:
        print(violation, file=sys.stderr)
        return 1
    print(
        "tool-catalog declaration discipline:",
        len(catalog.get("tools", [])),
        "entries + the web_search merge, all clean",
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
