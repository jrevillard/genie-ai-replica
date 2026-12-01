# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Tests for scripts/dependencies/new_licence_type_detector.py (issue #2241).

The detector is the "review any new licence type" check a deny-list policy
cannot express: it diffs the licence types carried by the merge request's
dependency-scanning reports against the target branch's and fails when a
licence type appears for the first time. The fetch layer is thin (GitLab
API + job token) and is stubbed; the load-bearing logic — report parsing,
licence-type normalisation and the diff — is tested for real.
"""

import importlib.util
import sys
from pathlib import Path
from typing import ClassVar

import pytest

DETECTOR = (
    Path(__file__).resolve().parents[2]
    / "scripts"
    / "dependencies"
    / "new_licence_type_detector.py"
)


def _load_module():
    spec = importlib.util.spec_from_file_location("new_licence_type_detector", DETECTOR)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


mod = _load_module()


# --- report shapes ------------------------------------------------------------

# The v15 dependency-scanning shape: licence entries as {name, id} dicts.
REPORT_V15 = {
    "version": "15.0.1",
    "vulnerabilities": [],
    "dependency_files": [
        {
            "path": "package-lock.json",
            "dependencies": [
                {
                    "package": {"name": "left-pad"},
                    "version": "1.3.0",
                    "licenses": [{"name": "MIT License", "id": "MIT"}],
                },
                {
                    "package": {"name": "some-agpl-lib"},
                    "version": "2.0.0",
                    "licenses": [
                        {
                            "name": "GNU Affero General Public License v3.0",
                            "id": "AGPL-3.0",
                        }
                    ],
                },
            ],
        }
    ],
}

# The same report with an unidentified component (no licences array) and a
# licence that carries a name only (no SPDX id).
REPORT_PARTIAL = {
    "version": "15.0.1",
    "dependency_files": [
        {
            "path": "requirements.txt",
            "dependencies": [
                {
                    "package": {"name": "unknown-licence-pkg"},
                    "version": "0.1",
                    "licenses": [],
                },
                {
                    "package": {"name": "named-only"},
                    "version": "0.2",
                    "licenses": ["BlueOak-1.0.0"],
                },
            ],
        }
    ],
}


class TestExtractLicenceTypes:
    def test_collects_id_and_carrier_map(self):
        carriers = mod.extract_licence_types(REPORT_V15)
        assert carriers == {
            "MIT": {"left-pad@1.3.0"},
            "AGPL-3.0": {"some-agpl-lib@2.0.0"},
        }

    def test_handles_name_only_and_empty_licences(self):
        carriers = mod.extract_licence_types(REPORT_PARTIAL)
        assert carriers == {"BlueOak-1.0.0": {"named-only@0.2"}}

    def test_id_wins_over_name(self):
        report = {
            "dependency_files": [
                {
                    "path": "p",
                    "dependencies": [
                        {
                            "package": {"name": "x"},
                            "version": "1",
                            "licenses": [{"name": "MIT License", "id": "MIT"}],
                        }
                    ],
                }
            ]
        }
        assert list(mod.extract_licence_types(report)) == ["MIT"]

    def test_flat_components_shape(self):
        """Older/alternate emitter: a top-level components array."""
        report = {
            "components": [
                {
                    "name": "y",
                    "version": "2",
                    "licenses": [{"id": "Apache-2.0", "name": "Apache License 2.0"}],
                }
            ]
        }
        assert mod.extract_licence_types(report) == {"Apache-2.0": {"y@2"}}

    def test_malformed_report_raises_a_clear_error(self):
        with pytest.raises(mod.ReportFormatError):
            mod.extract_licence_types({"unexpected": True})


class TestDiffLicenceSets:
    def test_reports_new_types_with_carriers(self):
        source = {"MIT": {"a@1"}, "AGPL-3.0": {"b@2"}}
        target = {"MIT": {"a@1"}}
        new = mod.diff_licence_sets(source, target)
        assert new == {"AGPL-3.0": {"b@2"}}

    def test_no_new_licence_when_identical_or_grown_target(self):
        assert (
            mod.diff_licence_sets({"MIT": {"a@1"}}, {"MIT": {"a@1"}, "ISC": {"c@3"}})
            == {}
        )
        assert mod.diff_licence_sets({}, {"MIT": {"a@1"}}) == {}


class TestFilterGemnasiumJobs:
    JOBS: ClassVar = [
        {"name": "gemnasium-dependency_scanning", "id": 1, "status": "success"},
        {"name": "gemnasium-python-dataprep-cpu", "id": 2, "status": "failed"},
        {"name": "semgrep-sast", "id": 3, "status": "success"},
        {"name": "container_scanning", "id": 4, "status": "success"},
    ]

    def test_keeps_only_gemnasium_jobs_whatever_their_status(self):
        kept = mod.filter_gemnasium_jobs(self.JOBS)
        assert [j["id"] for j in kept] == [1, 2]

    def test_empty_or_missing_jobs(self):
        assert mod.filter_gemnasium_jobs([]) == []
        assert mod.filter_gemnasium_jobs(None) == []


class TestSummarize:
    def test_render_includes_type_and_carriers(self, capsys):
        exit_code = mod.summarize(
            {"AGPL-3.0": {"b@2"}}, {"MIT": {"a@1"}}, skipped_jobs=[]
        )
        out = capsys.readouterr().out
        assert exit_code == 1
        assert "AGPL-3.0" in out
        assert "b@2" in out
        assert "MIT" in out

    def test_clean_diff_exits_zero(self, capsys):
        exit_code = mod.summarize({}, {"MIT": {"a@1"}}, skipped_jobs=[])
        assert exit_code == 0
        assert "No new licence type" in capsys.readouterr().out

    def test_skipped_jobs_are_named(self, capsys):
        exit_code = mod.summarize(
            {}, {}, skipped_jobs=["gemnasium-python-dataprep-cpu"]
        )
        assert exit_code == 0
        assert "gemnasium-python-dataprep-cpu" in capsys.readouterr().out
