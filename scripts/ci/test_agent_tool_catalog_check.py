#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for the tool-catalog declaration-discipline gate (#2854).

The gate reads the loader's kind vocabulary from the definition itself
(agent/kernel_contracts.py: ToolKind) instead of keeping a hand copy: a
copy that can drift lets the gate stay green while a kind removed from
ToolKind makes the loader refuse the catalog WHOLE (every run 503s) —
exactly the defect the gate exists to catch (#2731). The tests drive the
script as the pipeline does — a subprocess over a fixture tree — and
assert its exit code and its own words.
"""

import json
import re
import subprocess
import sys
from pathlib import Path

SCRIPT = Path(__file__).with_name("agent-tool-catalog-check.py")
REPO_ROOT = Path(__file__).parents[2]
KIND_SOURCE = REPO_ROOT / "components/agent-service/agent/kernel_contracts.py"


def _fixture(tmp_path, catalog_kinds, kind_source_override=None, template_text=None):
    """A minimal tree shaped like the checkout: the catalog, the agent
    template's web_search merge line, and the ToolKind definition."""
    tools = [
        {
            "name": f"tool_{i}",
            "source": "mcp",
            "server": "scheduler",
            "tool": f"tool_{i}",
            "allow": True,
            "risk": "read",
            "requires_approval": False,
            "egress": "internal",
            "scopes": [],
            "kind": kind,
            "text_fields": [],
        }
        for i, kind in enumerate(catalog_kinds)
    ]
    catalog = tmp_path / "catalog.json"
    catalog.write_text(json.dumps({"version": 2, "tools": tools}))
    template = tmp_path / "agent-service.yaml"
    template.write_text(template_text or '$wsEntry := dict "name" "web_search"\n')
    kinds = tmp_path / "kernel_contracts.py"
    kinds.write_text(kind_source_override or KIND_SOURCE.read_text())
    return kinds, catalog, template


def _run(tmp_path, catalog_kinds, **kwargs):
    paths = _fixture(tmp_path, catalog_kinds, **kwargs)
    return subprocess.run(
        [sys.executable, str(SCRIPT), *map(str, paths)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )


def test_a_catalog_over_the_real_vocabulary_passes(tmp_path):
    result = _run(tmp_path, ["retrieval", "fact", "scratch"])
    assert result.returncode == 0
    assert "all clean" in result.stdout


def test_a_kind_outside_the_vocabulary_fails(tmp_path):
    result = _run(tmp_path, ["retrieval", "bogus"])
    assert result.returncode != 0
    assert "unknown kind" in result.stderr


def test_the_vocabulary_follows_kernel_contracts_not_a_hand_copy(tmp_path):
    # The SAME catalog against the unmutated source refuses the probe
    # kind. The probe is invented (not a real kind) and read back through
    # the SAME parse the gate uses, so the test survives unrelated
    # vocabulary growth or reformatting of the Literal.
    probe = "ci_probe_kind"
    source = KIND_SOURCE.read_text()
    literal = re.search(r"ToolKind\s*=\s*Literal\[(.*?)\]", source, re.S)
    assert literal, "the ToolKind literal vanished from kernel_contracts.py"
    assert probe not in re.findall(r"['\"]([^'\"]+)['\"]", literal.group(1))
    result = _run(tmp_path, [probe])
    assert result.returncode != 0

    # ...and the gate accepts it the moment the DEFINITION declares it —
    # proof the gate reads the file, not a copied tuple. The mutated
    # source appends INSIDE the literal, whatever its formatting.
    mutated = source[: literal.end(1)] + f', "{probe}"' + source[literal.end(1) :]
    assert mutated != source
    result = _run(tmp_path, [probe], kind_source_override=mutated)
    assert result.returncode == 0


def test_a_web_search_merge_that_declares_kind_is_refused(tmp_path):
    result = _run(
        tmp_path,
        ["retrieval"],
        template_text='$wsEntry := dict "name" "web_search" "kind" "retrieval"\n',
    )
    assert result.returncode != 0
    assert "must stay kind-less and text-field-less" in result.stderr
