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
import io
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

MIT_SBOM = {
    "components": [
        {"name": "a", "version": "1", "licenses": [{"license": {"id": "MIT"}}]}
    ],
}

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

    def test_ds_report_string_and_name_only_licence_shapes(self):
        """The DS-report branches the docstring promises: bare-string entries
        and {name}-only dicts (no SPDX id)."""
        report = {
            "dependency_files": [
                {
                    "path": "requirements.txt",
                    "dependencies": [
                        {
                            "package": {"name": "p1"},
                            "version": "1",
                            "licenses": ["BlueOak-1.0.0"],
                        },
                        {
                            "package": {"name": "p2"},
                            "version": "2",
                            "licenses": [{"name": "MIT License"}],
                        },
                    ],
                }
            ]
        }
        assert mod.extract_licence_types(report) == {
            "BlueOak-1.0.0": {"p1@1"},
            "MIT License": {"p2@2"},
        }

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


class TestCollectLicences:
    """Both sides collect through the SAME API shape — per-JOB identity.

    Fix review round 2, live-proven: needs: delivery extracts every job's
    SBOM onto ONE colliding workspace path (the six per-lock jobs carry the
    identical member path genie-ai-overlay/dataprep/gl-sbom-pypi-pip.cdx.json
    with distinct bytes — five of six lost silently), and path keys never
    match the target's job names, so the introduced branch was unreachable.
    Both pipelines are therefore fetched through the same per-job artifacts
    zip the target side already used.
    """

    @staticmethod
    def _zip_with(sbom_json):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr(
                "genie-ai-overlay/dataprep/gl-sbom-pypi-pip.cdx.json",
                json.dumps(sbom_json),
            )
        return buf.getvalue()

    @staticmethod
    def _stub_fetch(pipelines, zips):
        """pipelines: {pipeline_id: [job dicts]}; zips: {job_id: bytes}."""

        def fetch(url, token):
            if "/pipelines?" in url:
                ref = url.split("ref=")[1].split("&")[0]
                pid = 100 if ref in ("fix%2Fsome-branch", "some-branch") else 200
                return json.dumps([{"id": pid}]).encode(), None
            if "/pipelines/" in url and "/jobs" in url:
                pid = int(url.split("/pipelines/")[1].split("/")[0])
                return json.dumps(pipelines[pid]).encode(), None
            if url.endswith("/artifacts"):
                job_id = int(url.split("/jobs/")[1].split("/")[0])
                return zips[job_id], None
            raise AssertionError(f"unexpected url: {url}")

        return fetch

    def test_source_and_target_collect_through_the_same_shape(self, monkeypatch):
        pipelines = {
            100: [
                {"name": "gemnasium-python-dataprep-slim", "id": 1},
                {"name": "gemnasium-python-dataprep-cpu", "id": 2},
            ],
            200: [
                {"name": "gemnasium-python-dataprep-slim", "id": 3},
                {"name": "gemnasium-python-dataprep-cpu", "id": 4},
            ],
        }
        zips = {
            1: self._zip_with(CDX_SBOM),
            2: self._zip_with({"components": []}),
            3: self._zip_with(MIT_SBOM),
            4: self._zip_with({"components": []}),
        }
        fetch = self._stub_fetch(pipelines, zips)

        monkeypatch.setattr(mod, "_fetch_pair", fetch)
        source, source_skipped, source_jobs = mod.collect_licences(
            "https://api/v4", 90, 100, "tok"
        )
        assert source_jobs == {
            "gemnasium-python-dataprep-slim",
            "gemnasium-python-dataprep-cpu",
        }
        assert source["gemnasium-python-dataprep-slim"]["AGPL-3.0"] == {
            "some-agpl-lib@2.0.0"
        }
        # The cpu job's SBOM member carries an empty components list — ReportFormatError
        # quarantines the member, the job yields nothing healthy, it is skipped AND named.
        assert source_skipped == ["gemnasium-python-dataprep-cpu"]

        target, _, target_jobs = mod.collect_licences("https://api/v4", 90, 200, "tok")
        assert target_jobs == {
            "gemnasium-python-dataprep-slim",
            "gemnasium-python-dataprep-cpu",
        }

        introduced, visible, known = mod.classify_new_licences(
            source, target, target_jobs
        )
        # Both source-only types ride a job the target pipeline HAS —
        # introductions, exit 1 territory.
        assert introduced == {
            "AGPL-3.0": {"some-agpl-lib@2.0.0"},
            "MIT OR Apache-2.0": {"dual-licensed@0.5"},
        }
        assert visible == {}
        assert known == {"MIT": {"a@1"}}

    def test_zip_without_sbom_member_is_skipped_and_named(self, monkeypatch):
        """The cpu-job shape: the zip fetch succeeds but carries no gl-sbom
        member (the job failed before its SBOM, or wrote none) — an unhealthy
        artifact, named in the skip list, not conflated with licence-free."""
        pipelines = {100: [{"name": "gemnasium-python-dataprep-cpu", "id": 2}]}
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("other.txt", "nothing")
        zips = {2: buf.getvalue()}
        fetch = self._stub_fetch(pipelines, zips)

        monkeypatch.setattr(mod, "_fetch_pair", fetch)
        per_job, skipped, _ = mod.collect_licences("https://api/v4", 90, 100, "tok")
        assert per_job == {}
        assert skipped == ["gemnasium-python-dataprep-cpu"]

    def test_per_member_quarantine_keeps_sibling_carriers(self):
        """One corrupt zip member must not discard the other members' carriers."""
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("m/gl-sbom-pypi-pip.cdx.json", json.dumps(CDX_SBOM))
            zf.writestr("m/gl-sbom-npm-npm.cdx.json", b"{ corrupt json")
        carriers, healthy = mod.extract_sboms_from_zip(buf.getvalue())
        assert healthy
        assert carriers["AGPL-3.0"] == {"some-agpl-lib@2.0.0"}


class TestMainEndToEnd:
    """The production shape end to end — the suite whose fixtures fed job
    names on the source side is exactly how round 2's Critical survived green."""

    def _run(self, fetch, monkeypatch, capsys):
        monkeypatch.setattr(mod, "_fetch_pair", fetch)
        return mod.main(
            [
                "--source-pipeline",
                "100",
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

    def test_no_source_artifacts_at_all_exits_one(self, monkeypatch, capsys):
        """The check must be able to run: a source pipeline whose gemnasium jobs
        all produced nothing cannot be waved through."""
        pipelines = {100: [{"name": "gemnasium-python-dataprep-cpu", "id": 2}]}

        def fetch(url, token):
            if "ref=" in url:
                return json.dumps([{"id": 200}]).encode(), None
            if "/pipelines/100/jobs" in url:
                return json.dumps(pipelines[100]).encode(), None
            import urllib.error

            raise urllib.error.HTTPError(url, 404, "not found", None, None)

        rc = self._run(fetch, monkeypatch, capsys)
        assert rc == 1
        assert "FAIL" in capsys.readouterr().out

    def test_introduced_licence_from_real_pipeline_shape_exits_one(
        self, monkeypatch, capsys
    ):
        """AGPL carried by a source job the target pipeline also has must exit 1
        — the exact downgrade fix review round 2 proved live."""
        pipelines = {
            100: [{"name": "gemnasium-python-dataprep-slim", "id": 1}],
            200: [{"name": "gemnasium-python-dataprep-slim", "id": 3}],
        }
        zips = {
            1: TestCollectLicences._zip_with(CDX_SBOM),
            3: TestCollectLicences._zip_with(MIT_SBOM),
        }

        def fetch(url, token):
            if "ref=main" in url:
                return json.dumps([{"id": 200}]).encode(), None
            if "/pipelines/100/jobs" in url:
                return json.dumps(pipelines[100]).encode(), None
            if "/pipelines/200/jobs" in url:
                return json.dumps(pipelines[200]).encode(), None
            job_id = int(url.split("/jobs/")[1].split("/")[0])
            return zips[job_id], None

        rc = self._run(fetch, monkeypatch, capsys)
        assert rc == 1
        assert "AGPL-3.0" in capsys.readouterr().out

    @staticmethod
    def _zip_with_mit():
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr(
                "x/gl-sbom-pypi-pip.cdx.json",
                json.dumps(
                    {
                        "components": [
                            {
                                "name": "a",
                                "version": "1",
                                "licenses": [{"license": {"id": "MIT"}}],
                            }
                        ]
                    }
                ),
            )
        return buf.getvalue()


class TestPagination:
    def test_follows_next_page_header(self, monkeypatch):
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

        monkeypatch.setattr(mod, "_fetch_pair", fake_fetch)
        jobs = mod.fetch_pipeline_jobs("https://api/v4", 90, 1, "tok")
        assert [j["id"] for j in jobs] == [1, 2]
        assert "page=2" in calls[1]

    def test_single_page_has_no_second_call(self, monkeypatch):
        calls = []

        def fake_fetch(url, token):
            calls.append(url)
            return (b'[{"name": "gemnasium-dependency_scanning", "id": 1}]', None)

        monkeypatch.setattr(mod, "_fetch_pair", fake_fetch)
        jobs = mod.fetch_pipeline_jobs("https://api/v4", 90, 1, "tok")
        assert [j["id"] for j in jobs] == [1]
        assert len(calls) == 1


class TestAuthFailureIsALoudSkip:
    def test_403_raises_auth_error_naming_the_remedy(self, monkeypatch):
        import urllib.error

        def fake_fetch(url, token):
            raise urllib.error.HTTPError(url, 403, "403 Forbidden", None, None)

        monkeypatch.setattr(mod, "_fetch_pair", fake_fetch)
        with pytest.raises(mod.AuthError, match="GITLAB_API_TOKEN"):
            mod.fetch_pipeline_jobs("https://api/v4", 90, 1, "job-token")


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

        carriers, healthy = mod.extract_sboms_from_zip(payload)
        assert healthy
        assert carriers["AGPL-3.0"] == {"some-agpl-lib@2.0.0"}
        assert carriers["MIT OR Apache-2.0"] == {"dual-licensed@0.5"}

    def test_zip_without_sboms_is_an_empty_read(self):
        buf_io = io.BytesIO()
        with zipfile.ZipFile(buf_io, "w") as zf:
            zf.writestr("other.txt", "nothing")
        assert mod.extract_sboms_from_zip(buf_io.getvalue()) == ({}, False)


class TestOutputHonesty:
    """The two fix-review-round-3 Important findings, with the reviewer's
    prescribed fixes: the INERT verdict must still NAME skipped jobs, and a
    source pipeline with no gemnasium jobs at all is cannot-verify (exit 1),
    not INERT."""

    def test_inert_verdict_still_names_skipped_jobs(self, monkeypatch, capsys):
        pipelines = {
            100: [
                {"name": "gemnasium-python-dataprep-cpu", "id": 1},
                {"name": "gemnasium-python-dataprep-slim", "id": 2},
            ],
            200: [{"name": "gemnasium-python-dataprep-slim", "id": 3}],
        }
        licence_free = {"components": [{"name": "a", "version": "1"}]}
        zips = {
            1: None,  # artifact 404: skipped, and the INERT verdict must say so
            2: TestCollectLicences._zip_with(licence_free),
            3: TestCollectLicences._zip_with(licence_free),
        }

        def fetch(url, token):
            if "ref=main" in url:
                return json.dumps([{"id": 200}]).encode(), None
            if "/pipelines/100/jobs" in url:
                return json.dumps(pipelines[100]).encode(), None
            if "/pipelines/200/jobs" in url:
                return json.dumps(pipelines[200]).encode(), None
            job_id = int(url.split("/jobs/")[1].split("/")[0])
            if zips[job_id] is None:
                import urllib.error

                raise urllib.error.HTTPError(url, 404, "not found", None, None)
            return zips[job_id], None

        rc = TestMainEndToEnd()._run(fetch, monkeypatch, capsys)
        out = capsys.readouterr().out
        assert rc == 0
        assert "INERT" in out
        assert "gemnasium-python-dataprep-cpu" in out, (
            "a skipped job must be NAMED even under INERT"
        )

    def test_zero_gemnasium_jobs_is_fail_not_inert(self, monkeypatch, capsys):
        """A source pipeline listing zero gemnasium* jobs (DS disabled or the
        template removed) is cannot-verify, not a vacuous pass — the config
        regression is exactly what this gate watches."""
        pipelines = {100: [{"name": "semgrep-sast", "id": 1}]}

        def fetch(url, token):
            if "ref=main" in url:
                return json.dumps([{"id": 200}]).encode(), None
            if "/pipelines/100/jobs" in url:
                return json.dumps(pipelines[100]).encode(), None
            raise AssertionError(
                f"no gemnasium jobs exist; unexpected artifact fetch {url}"
            )

        rc = TestMainEndToEnd()._run(fetch, monkeypatch, capsys)
        out = capsys.readouterr().out
        assert rc == 1
        assert "FAIL" in out
        assert "no gemnasium" in out.lower()

    def test_inert_verdict_names_target_side_skips_too(self, monkeypatch, capsys):
        """Closing-review minor: the skipped NOTE list covers the TARGET side's
        unreadable artifacts as well, not only the source's."""
        pipelines = {
            100: [{"name": "gemnasium-python-dataprep-slim", "id": 1}],
            200: [
                {"name": "gemnasium-python-dataprep-slim", "id": 2},
                {"name": "gemnasium-python-dataprep-cpu", "id": 3},
            ],
        }
        licence_free = {"components": [{"name": "a", "version": "1"}]}
        zips = {
            1: TestCollectLicences._zip_with(licence_free),
            2: TestCollectLicences._zip_with(licence_free),
            3: None,
        }

        def fetch(url, token):
            if "ref=main" in url:
                return json.dumps([{"id": 200}]).encode(), None
            if "/pipelines/100/jobs" in url:
                return json.dumps(pipelines[100]).encode(), None
            if "/pipelines/200/jobs" in url:
                return json.dumps(pipelines[200]).encode(), None
            job_id = int(url.split("/jobs/")[1].split("/")[0])
            if zips[job_id] is None:
                import urllib.error

                raise urllib.error.HTTPError(url, 404, "not found", None, None)
            return zips[job_id], None

        rc = TestMainEndToEnd()._run(fetch, monkeypatch, capsys)
        out = capsys.readouterr().out
        assert rc == 0
        assert "INERT" in out
        assert "gemnasium-python-dataprep-cpu" in out
