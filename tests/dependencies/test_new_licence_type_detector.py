# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Tests for scripts/dependencies/new_licence_type_detector.py (issue #2241).

The detector is the "review any new licence type" check a deny-list policy
cannot express: it diffs the licence types carried by the merge request's
scanner artifacts against the target branch's and fails when a licence
type is INTRODUCED for the first time. The fetch layer is thin (GitLab
API + token) and is stubbed; the load-bearing logic — artifact parsing,
licence-type normalisation, the introduced-vs-newly-visible classification
and the vacuous-pass guards — is tested for real.
"""

import importlib.util
import json
import sys
import zipfile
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


# --- artifact shapes ------------------------------------------------------------
# The transport verified live on pipeline 19993/19990: the gl-dependency-
# scanning-report.json is a TYPED artifact that neither needs: delivery nor
# the single-file artifact API puts anywhere readable (404 on successful
# jobs). What IS delivered — through needs: AND the per-job artifacts zip —
# is the CycloneDX SBOM (**/gl-sbom-*.cdx.json, in paths:). Both sides of
# the diff therefore read CycloneDX SBOMs; the DS-report shapes stay
# supported so a future analyzer that re-emits them keeps working.

CDX_SBOM = {
    "bomFormat": "CycloneDX",
    "specVersion": "1.4",
    "components": [
        {"bom-ref": "1", "name": "left-pad", "version": "1.3.0", "type": "library"},
        {
            "bom-ref": "2",
            "name": "some-agpl-lib",
            "version": "2.0.0",
            "type": "library",
            "licenses": [
                {
                    "license": {
                        "id": "AGPL-3.0",
                        "name": "GNU Affero General Public License v3.0",
                    }
                }
            ],
        },
        {
            "bom-ref": "3",
            "name": "dual-licensed",
            "version": "0.5",
            "type": "library",
            "licenses": [{"expression": "MIT OR Apache-2.0"}],
        },
    ],
}

# The v15 dependency-scanning shape: licence entries as {name, id} dicts.
REPORT_V15 = {
    "version": "15.0.1",
    "dependency_files": [
        {
            "path": "package-lock.json",
            "dependencies": [
                {
                    "package": {"name": "left-pad"},
                    "version": "1.3.0",
                    "licenses": [{"name": "MIT License", "id": "MIT"}],
                },
            ],
        }
    ],
}


class TestExtractLicenceTypes:
    def test_cyclonedx_shape_id_wins_over_name(self):
        carriers = mod.extract_licence_types(CDX_SBOM)
        assert carriers == {
            "AGPL-3.0": {"some-agpl-lib@2.0.0"},
            "MIT OR Apache-2.0": {"dual-licensed@0.5"},
        }

    def test_cyclonedx_name_only_licence(self):
        report = {
            "components": [
                {
                    "name": "x",
                    "version": "1",
                    "licenses": [{"license": {"name": "Blue Oak Model License 1.0.0"}}],
                }
            ]
        }
        assert mod.extract_licence_types(report) == {
            "Blue Oak Model License 1.0.0": {"x@1"}
        }

    def test_collects_id_and_carrier_map_from_ds_report(self):
        carriers = mod.extract_licence_types(REPORT_V15)
        assert carriers == {"MIT": {"left-pad@1.3.0"}}

    def test_components_without_licences_are_invisible(self):
        """Every SBOM on this instance carries zero licences today (verified on
        pipeline 19990: 894 npm components, none licensed) — the gate stays
        INERT until the analyzers attach them, and must not invent types."""
        report = {"components": [{"name": "bare", "version": "9"}]}
        assert mod.extract_licence_types(report) == {}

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

    The classification keys on the target pipeline's JOB LIST, not on its
    parsed reports: a target twin whose report is missing (expired artifact,
    failed upload, or the typed-artifact 404) is NOT coverage growth — the
    job exists on the target, so a source-only type it carries is an
    introduction and must fail the gate.
    """

    def test_new_type_from_a_shared_job_is_introduced(self):
        source = {"gemnasium-python-dataprep-slim": {"AGPL-3.0": {"lib@1"}}}
        target = {"gemnasium-python-dataprep-slim": {"MIT": {"a@1"}}}
        introduced, visible, known = mod.classify_new_licences(
            source, target, set(target)
        )
        assert introduced == {"AGPL-3.0": {"lib@1"}}
        assert visible == {}
        assert known == {"MIT": {"a@1"}}

    def test_type_only_from_jobs_absent_from_target_is_newly_visible(self):
        source = {"gemnasium-python-dataprep-cpu": {"GPL-3.0": {"html2text@2025"}}}
        target = {"gemnasium-python-dependency_scanning": {"MIT": {"a@1"}}}
        introduced, visible, _ = mod.classify_new_licences(source, target, set(target))
        assert introduced == {}
        assert visible == {"GPL-3.0": {"html2text@2025"}}

    def test_missing_target_report_is_not_coverage_growth(self):
        """The target pipeline HAS the job but its report was unreadable —
        a source-only licence it carries must be introduced, not waved
        through as 'newly visible'."""
        source = {"gemnasium-python-dataprep-slim": {"AGPL-3.0": {"lib@1"}}}
        target = {}  # parsed reports empty — but the job list still carries it
        introduced, visible, _ = mod.classify_new_licences(
            source,
            target,
            {"gemnasium-python-dataprep-slim", "gemnasium-dependency_scanning"},
        )
        assert introduced == {"AGPL-3.0": {"lib@1"}}
        assert visible == {}

    def test_mixed_jobs_fall_to_introduced(self):
        """A type carried by one known job and one new job is an introduction —
        the known job proves the type is newly present, not newly exposed."""
        source = {
            "gemnasium-python-dataprep-slim": {"AGPL-3.0": {"x@1"}},
            "gemnasium-python-dataprep-cpu": {"AGPL-3.0": {"y@2"}},
        }
        target = {"gemnasium-python-dataprep-slim": {"MIT": {"a@1"}}}
        introduced, visible, _ = mod.classify_new_licences(source, target, set(target))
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


class TestReadSourceReports:
    def test_reads_sboms_from_the_needs_workspace(self, tmp_path):
        (tmp_path / "gemnasium-python-dataprep-slim").mkdir()
        path = tmp_path / "gemnasium-python-dataprep-slim" / "gl-sbom-pypi-pip.cdx.json"
        path.write_text(json.dumps(CDX_SBOM), encoding="utf-8")

        per_job, skipped, names = mod.read_source_reports(str(tmp_path))
        assert names == {str(path.relative_to(tmp_path))}
        assert per_job[str(path.relative_to(tmp_path))]["AGPL-3.0"] == {
            "some-agpl-lib@2.0.0"
        }
        assert skipped == []

    def test_unparseable_report_is_named_not_fatal(self, tmp_path):
        (tmp_path / "broken.gl-dependency-scanning-report.json").write_text(
            "{not json", encoding="utf-8"
        )
        per_job, skipped, names = mod.read_source_reports(str(tmp_path))
        assert names == set()
        assert per_job == {}
        assert skipped == ["broken.gl-dependency-scanning-report.json"]

    def test_empty_workspace_yields_nothing(self, tmp_path):
        per_job, skipped, names = mod.read_source_reports(str(tmp_path))
        assert (per_job, skipped, names) == ({}, [], set())


class TestMainNoSourceIsFatal:
    def test_no_reports_at_all_exits_one(self, tmp_path, capsys):
        """The check must be able to run: a pipeline that produced no scanner
        artifact cannot be waved through as a pass."""
        rc = mod.main(
            [
                "--report-dir",
                str(tmp_path),
                "--project-id",
                "90",
                "--target-ref",
                "main",
                "--api-url",
                "https://api.example/v4",
                "--token",
                "t",
            ]
        )
        assert rc == 1
        assert "FAIL" in capsys.readouterr().out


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


class TestTargetArchiveExtraction:
    def test_sboms_are_pulled_from_the_job_archive_zip(self, tmp_path):
        """The target side reads each gemnasium job's artifacts ARCHIVE zip and
        extracts its gl-sbom members — the transport verified live (the DS
        report is typed-only and 404s through the single-file route)."""
        zip_path = tmp_path / "410379.zip"
        with zipfile.ZipFile(zip_path, "w") as zf:
            zf.writestr(
                "components/pii-service/gl-sbom-pypi-pip.cdx.json", json.dumps(CDX_SBOM)
            )
            zf.writestr("reports/gl-dependency-scanning-report.json", "{}")
        payload = zip_path.read_bytes()

        carriers = mod.extract_sboms_from_zip(payload)
        assert carriers["AGPL-3.0"] == {"some-agpl-lib@2.0.0"}
        assert carriers["MIT OR Apache-2.0"] == {"dual-licensed@0.5"}

    def test_zip_without_sboms_is_an_empty_read(self):
        buf_io = __import__("io").BytesIO()
        with zipfile.ZipFile(buf_io, "w") as zf:
            zf.writestr("other.txt", "nothing")
        assert mod.extract_sboms_from_zip(buf_io.getvalue()) == {}


class TestNeedsContract:
    """The needs: list of licence:new-type-detector is the source-side
    transport contract (fix review I3): a future gemnasium* job added to
    .gitlab-ci.yml without extending the needs list drops its licences from
    the diff with zero signal. Pinned by a config test — stdlib-only
    (text, not yaml), so the bare pytest job can run it."""

    CI_FILE = Path(__file__).resolve().parents[2] / ".gitlab-ci.yml"

    def test_detector_needs_covers_every_gemnasium_job(self):
        import re

        text = self.CI_FILE.read_text(encoding="utf-8")
        defined = set(re.findall(r"^(gemnasium[\w-]*):\s*$", text, re.MULTILINE))
        assert defined, "no gemnasium jobs found — the contract test is blind"

        block = re.search(
            r"^licence:new-type-detector:.*?(?=^\S)", text, re.MULTILINE | re.DOTALL
        )
        assert block, "licence:new-type-detector job not found"
        needed = set(re.findall(r"- job: (gemnasium[\w-]*)", block.group(0)))
        missing = defined - needed
        assert not missing, (
            f"gemnasium jobs {sorted(missing)} are defined but not in the detector's "
            f"needs: list — their SBOMs never reach the diff (silent false pass)"
        )
