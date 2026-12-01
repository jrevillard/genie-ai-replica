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


class TestClassifyNewLicences:
    """Introduced (exit 1) vs newly-visible (coverage growth, exit 0).

    The MR that adds the per-lock scanner jobs makes every fat-lock licence
    (GPL-3.0 html2text, NVIDIA proprietary) look 'new' against a target that
    never scanned those roots — a coverage artefact, not an introduction.
    A type is 'newly visible' only when EVERY source job carrying it is
    absent from the target's job set.
    """

    def test_new_type_from_a_shared_job_is_introduced(self):
        source = {"gemnasium-python-dataprep-slim": {"AGPL-3.0": {"lib@1"}}}
        target = {"gemnasium-python-dataprep-slim": {"MIT": {"a@1"}}}
        introduced, visible = mod.classify_new_licences(source, target)
        assert introduced == {"AGPL-3.0": {"lib@1"}}
        assert visible == {}

    def test_type_only_from_new_jobs_is_newly_visible(self):
        source = {"gemnasium-python-dataprep-cpu": {"GPL-3.0": {"html2text@2025"}}}
        target = {"gemnasium-python-dependency_scanning": {"MIT": {"a@1"}}}
        introduced, visible = mod.classify_new_licences(source, target)
        assert introduced == {}
        assert visible == {"GPL-3.0": {"html2text@2025"}}

    def test_mixed_jobs_fall_to_introduced(self):
        """A type carried by one known job and one new job is an introduction —
        the known job proves the type is newly present, not newly exposed."""
        source = {
            "gemnasium-python-dataprep-slim": {"AGPL-3.0": {"x@1"}},
            "gemnasium-python-dataprep-cpu": {"AGPL-3.0": {"y@2"}},
        }
        target = {"gemnasium-python-dataprep-slim": {"MIT": {"a@1"}}}
        introduced, visible = mod.classify_new_licences(source, target)
        assert introduced == {"AGPL-3.0": {"x@1", "y@2"}}
        assert visible == {}


class TestSummarize:
    def test_render_includes_type_and_carriers(self, capsys):
        exit_code = mod.summarize(
            {"AGPL-3.0": {"b@2"}}, {}, {"MIT": {"a@1"}}, skipped_jobs=[]
        )
        out = capsys.readouterr().out
        assert exit_code == 1
        assert "AGPL-3.0" in out
        assert "b@2" in out
        assert "MIT" in out

    def test_clean_diff_exits_zero(self, capsys):
        exit_code = mod.summarize({}, {}, {"MIT": {"a@1"}}, skipped_jobs=[])
        assert exit_code == 0
        assert "No new licence type" in capsys.readouterr().out

    def test_newly_visible_is_loud_but_not_failing(self, capsys):
        exit_code = mod.summarize(
            {}, {"GPL-3.0": {"html2text@2025"}}, {"MIT": {}}, skipped_jobs=[]
        )
        out = capsys.readouterr().out
        assert exit_code == 0
        assert "GPL-3.0" in out
        assert "coverage" in out.lower()

    def test_skipped_jobs_are_named(self, capsys):
        exit_code = mod.summarize(
            {}, {}, {}, skipped_jobs=["gemnasium-python-dataprep-cpu"]
        )
        assert exit_code == 0
        assert "gemnasium-python-dataprep-cpu" in capsys.readouterr().out


class TestPagination:
    def test_follows_next_page_header(self):
        pages = [
            (
                b'[{"name": "gemnasium-dependency_scanning", "id": 1}]',
                '<pipelines/1/jobs?per_page=100&page=2>; rel="next"',
            ),
            (b'[{"name": "gemnasium-python-dataprep-slim", "id": 2}]', None),
        ]
        calls = []

        def fake_fetch(url, token):
            calls.append(url)
            return pages[len(calls) - 1]

        jobs = mod.fetch_pipeline_jobs(
            "https://api/v4", 90, 1, "tok", fetch_pair=fake_fetch
        )
        assert [j["id"] for j in jobs] == [1, 2]
        assert "page=2" in calls[1]

    def test_single_page_has_no_second_call(self):
        calls = []

        def fake_fetch(url, token):
            calls.append(url)
            return (b'[{"name": "gemnasium-dependency_scanning", "id": 1}]', None)

        jobs = mod.fetch_pipeline_jobs(
            "https://api/v4", 90, 1, "tok", fetch_pair=fake_fetch
        )
        assert [j["id"] for j in jobs] == [1]
        assert len(calls) == 1


class TestAuthFailureIsALoudSkip:
    def test_403_raises_auth_error_naming_the_remedy(self):
        import urllib.error

        def fake_fetch(url, token):
            raise urllib.error.HTTPError(url, 403, "403 Forbidden", None, None)

        with pytest.raises(mod.AuthError, match="GITLAB_API_TOKEN"):
            mod.fetch_pipeline_jobs(
                "https://api/v4", 90, 1, "job-token", fetch_pair=fake_fetch
            )
