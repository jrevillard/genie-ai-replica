#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""New-licence-type detector: diff an MR's licence set against the target branch's.

Usage (the CI job wires these):

    new_licence_type_detector.py \
        --report-dir "$CI_PROJECT_DIR" \
        --project-id "$CI_PROJECT_ID" \
        --target-ref "$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" \
        --api-url "$CI_API_V4_URL" \
        --token "$DETECTOR_TOKEN"

WHY IT EXISTS (issue #2241)
---------------------------
The licence approval rule in the security policy project is a DENY-list
(`match_on_inclusion_license: true`): it bites on the denied families
(AGPL, GPL, SSPL/BUSL/Elastic-class, unknown). A deny-list matches exact
names only, so it can no longer promise "nothing but permissive ships" —
a licence invented in the future, or a licence the package DB cannot
resolve, escapes it. The missing guarantee is exactly this job: collect
the licence TYPES the merge request's dependency-scanning reports carry,
collect the target branch's, and FAIL when a type appears for the first
time — whatever it is. A new licence type is a review, even a permissive
one.

This inverts the plan of #2182 (retire the custom licence gate), which
assumed a redundant allow-list gate; with the deny-list policy the custom
check becomes the one thing the rule cannot express. #2182 stays open with
the new disposition.

DATA SOURCES
------------
Source side: the `gl-dependency-scanning-report.json` files the CI job
receives through `needs:` on every gemnasium* job of THIS pipeline
(GitLab delivers report artifacts to the needing job's workspace — no API
call, no token). Every `*gl-dependency-scanning-report.json` under
--report-dir is read.

Target side: the GitLab API of the last successful pipeline on the target
ref, authenticated with --token. A CI job token is NOT sufficient for the
pipelines/jobs read endpoints on this instance — the job therefore wants a
project access token in a `GITLAB_API_TOKEN` CI variable (api scope). A
401/403 is a LOUD SKIP naming the remedy, never a clean pass.

VERDICT CLASSES
---------------
- introduced — the type is carried by a job the target pipeline also has:
  a genuine first appearance in what the branch ships. Exit 1.
- newly visible — EVERY source job carrying the type is absent from the
  target's job set: the type was always there, the MR only grew the scan
  coverage (the MR that adds the per-lock jobs is exactly this case).
  Printed loudly, exit 0.
- vacuous — neither side carries licence data (the package-metadata DB has
  resolved nothing): the gate is INERT until reports carry licences, and
  the output says so instead of reading as a pass. Exit 0.
- cannot verify — the MR's own pipeline produced NO dependency-scanning
  report at all. Exit 1: the check must be able to run.

Every skipped job (failed before its report, wrote none, unparseable
shape) is NAMED in the output, so a vanished report cannot read as clean.
"""

import argparse
import glob
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

REPORT_NAME = "gl-dependency-scanning-report.json"
JOB_NAME_PREFIX = "gemnasium"


class ReportFormatError(Exception):
    """The report carries none of the dependency shapes this script knows."""


class AuthError(Exception):
    """The API rejected the token: the detector cannot read the target side."""


# --- pure functions (unit-tested against fixture reports) ---------------------


def _iter_dependency_lists(report):
    """Yield every dependency list the report carries, whatever the emitter shape.

    v14/v15 dependency-scanning reports nest dependencies under
    `dependency_files[].dependencies[]`; some emitters place a flat
    `components` array at the top level.
    """
    for entry in report.get("dependency_files", []) or []:
        deps = entry.get("dependencies") or []
        if deps:
            yield deps
    components = report.get("components") or []
    if components:
        yield components


def extract_licence_types(report):
    """Map licence type -> set of `name@version` carriers.

    A licence entry is normalised to its SPDX id when the report carries
    one, and to its catalogue name otherwise — both spellings designate
    the same type, and a report may carry either. A component with an
    empty (unresolved) licences array is invisible to the diff by design:
    that gap belongs to the package-metadata DB, not to this script.
    """
    carriers = {}
    known = False
    for deps in _iter_dependency_lists(report):
        known = True
        for dep in deps:
            package = dep.get("package") or {}
            name = package.get("name") or dep.get("name") or "?"
            version = dep.get("version") or "?"
            carrier = f"{name}@{version}"
            for licence in dep.get("licenses") or []:
                if isinstance(licence, str):
                    key = licence
                else:
                    key = licence.get("id") or licence.get("name")
                if key:
                    carriers.setdefault(key, set()).add(carrier)
    if not known:
        raise ReportFormatError(
            "no dependency_files[].dependencies[] or components[] in the report — "
            "unsupported report shape; re-derive the parser"
        )
    return carriers


def filter_gemnasium_jobs(jobs):
    """The jobs whose reports this diff consumes: every `gemnasium*` job.

    Status is not a filter: the template jobs are advisory (allow_failure),
    so a job that failed after writing its report must still be read, and
    one that failed before it is skipped (and named) by the artifact fetch.
    """
    if not jobs:
        return []
    return [job for job in jobs if str(job.get("name", "")).startswith(JOB_NAME_PREFIX)]


def classify_new_licences(source_per_job, target_per_job):
    """Split the source-only licence types into introduced and newly visible.

    `source_per_job` / `target_per_job` map job name -> the licence-type map
    that job's report carried. A source-only type is INTRODUCED when at least
    one source job carrying it also exists on the target side (that job's
    target-branch twin demonstrably lacked the type); a type carried ONLY by
    jobs the target pipeline does not have is NEWLY VISIBLE — the MR grew the
    scan coverage, it did not grow what ships.
    """
    target_licences = set()
    for carriers in target_per_job.values():
        target_licences.update(carriers)
    target_jobs = set(target_per_job)

    introduced = {}
    newly_visible = {}
    per_type_jobs = {}
    for job, carriers in source_per_job.items():
        for licence, job_carriers in carriers.items():
            if licence in target_licences:
                continue
            per_type_jobs.setdefault(licence, {}).setdefault(job, set()).update(
                job_carriers
            )

    for licence, jobs in per_type_jobs.items():
        known_jobs = [job for job in jobs if job in target_jobs]
        merged_carriers = set()
        for job_carriers in jobs.values():
            merged_carriers.update(job_carriers)
        if known_jobs:
            introduced[licence] = merged_carriers
        else:
            newly_visible[licence] = merged_carriers
    return introduced, newly_visible


def summarize(introduced, newly_visible, known_types, skipped_jobs):
    """Print the verdict and return the process exit code (1 = introduced type)."""
    for job in skipped_jobs:
        print(
            f"NOTE: no usable {REPORT_NAME} from {job} (job failed before the report, wrote none, or carried an unknown shape)"
        )
    print(
        f"Target branch carries {len(known_types)} licence type(s): "
        + (", ".join(sorted(known_types)) or "none")
    )
    if newly_visible:
        print(
            "NEWLY VISIBLE licence type(s) — carried only by scanner jobs the target pipeline does not have (coverage growth, not an introduction):"
        )
        for licence, carriers in sorted(newly_visible.items()):
            print(f"  {licence}: {', '.join(sorted(carriers))}")
    if not introduced:
        print("No new licence type.")
        return 0
    print("NEW LICENCE TYPE(S) introduced by this merge request — review required:")
    for licence, carriers in sorted(introduced.items()):
        print(f"  {licence}:")
        for carrier in sorted(carriers):
            print(f"    - {carrier}")
    print(
        "A licence type appearing for the first time is a review decision, whatever its "
        "terms: the deny-list rule cannot see it unless it matches a denied name exactly."
    )
    return 1


# --- GitLab API layer (thin; tests stub it) -----------------------------------


def _fetch_pair(url, token):
    """GET a JSON body plus its Link header (for pagination)."""
    request = urllib.request.Request(
        url, headers={"JOB-TOKEN": token, "PRIVATE-TOKEN": token}
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read(), response.headers.get("Link")


def fetch_pipeline_jobs(
    api_url, project_id, pipeline_id, token, fetch_pair=_fetch_pair
):
    """Every job of a pipeline, following x-next-page until exhausted.

    A 401/403 becomes AuthError naming the remedy: a CI job token cannot read
    the pipelines/jobs endpoints on this instance — the job wants a project
    access token in the GITLAB_API_TOKEN CI variable (api scope).
    """
    jobs = []
    url = f"{api_url}/projects/{project_id}/pipelines/{pipeline_id}/jobs?per_page=100"
    while url:
        try:
            body, link = fetch_pair(url, token)
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):
                raise AuthError(
                    f"the API rejected the token at {url.split('?')[0]} (HTTP {exc.code}). "
                    f"A CI job token cannot read the pipelines/jobs endpoints — wire a project "
                    f"access token into the GITLAB_API_TOKEN CI variable (api scope) or accept the "
                    f"loud skip; never silence it."
                ) from exc
            raise
        page_jobs = json.loads(body)
        if not isinstance(page_jobs, list):
            raise ReportFormatError(f"unexpected jobs payload from {url}")
        jobs.extend(page_jobs)
        url = None
        for part in (link or "").split(","):
            if 'rel="next"' in part:
                url = part[part.find("<") + 1 : part.find(">")]
    return jobs


def _latest_successful_pipeline(api_url, project_id, ref, token):
    url = f"{api_url}/projects/{project_id}/pipelines?ref={urllib.parse.quote(ref, safe='')}&status=success&per_page=1"
    body, _ = _fetch_pair(url, token)
    pipelines = json.loads(body)
    return pipelines[0]["id"] if pipelines else None


def _job_report(api_url, project_id, job_id, token):
    """Return the report bytes of a job, or None when the job wrote none."""
    url = f"{api_url}/projects/{project_id}/jobs/{job_id}/artifacts/{REPORT_NAME}"
    try:
        body, _ = _fetch_pair(url, token)
        return body
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            raise AuthError(
                f"the API rejected the token at {url.split('?')[0]} (HTTP {exc.code}). "
                f"A CI job token cannot read job artifacts cross-pipeline — wire a project "
                f"access token into the GITLAB_API_TOKEN CI variable (api scope)."
            ) from exc
        if exc.code == 404:
            return None
        raise


def collect_report_licences(api_url, project_id, pipeline_id, token):
    """Licence carriers per gemnasium job name, plus the skipped-job list.

    Returns ({job_name: {licence: {carriers}}}, skipped_jobs, job_names).
    """
    per_job = {}
    skipped = []
    for job in filter_gemnasium_jobs(
        fetch_pipeline_jobs(api_url, project_id, pipeline_id, token)
    ):
        payload = _job_report(api_url, project_id, job["id"], token)
        if payload is None:
            skipped.append(job["name"])
            continue
        try:
            per_job[job["name"]] = extract_licence_types(json.loads(payload))
        except ReportFormatError:
            skipped.append(job["name"])
    return per_job, skipped, set(per_job)


def read_source_reports(report_dir):
    """Licence carriers per report file, from the needs-delivered workspace.

    Report artifacts land under the job's artifacts directory tree; the
    filename is the stable marker, the directory the job's. Returns the same
    per-job map shape as collect_report_licences (keyed by report path), plus
    the list of files that could not be parsed.
    """
    per_job = {}
    skipped = []
    pattern = os.path.join(report_dir, "**", f"*{REPORT_NAME}")
    files = sorted(glob.glob(pattern, recursive=True))
    for path in files:
        try:
            with open(path, encoding="utf-8") as handle:
                report = json.load(handle)
            per_job[os.path.relpath(path, report_dir)] = extract_licence_types(report)
        except (ReportFormatError, json.JSONDecodeError, UnicodeDecodeError, OSError):
            skipped.append(os.path.relpath(path, report_dir))
    return per_job, skipped, set(per_job)


def main(argv=None):
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--report-dir",
        required=True,
        help="directory holding this pipeline's needs-delivered *gl-dependency-scanning-report.json files",
    )
    parser.add_argument("--project-id", type=int, required=True)
    parser.add_argument(
        "--target-ref", required=True, help="the merge target branch (e.g. main)"
    )
    parser.add_argument("--api-url", default="https://gitlab.example.com/api/v4")
    parser.add_argument(
        "--token",
        required=True,
        help="project access token (api scope) or CI job token",
    )
    args = parser.parse_args(argv)

    source_per_job, source_skipped, source_files = read_source_reports(args.report_dir)
    if not source_files:
        print(
            f"FAIL: no {REPORT_NAME} found under {args.report_dir} — this pipeline produced no "
            f"dependency-scanning report at all, so there is nothing to diff. Check the gemnasium* "
            f"jobs of this pipeline before trusting anything about licences."
        )
        return 1

    try:
        target_pipeline = _latest_successful_pipeline(
            args.api_url, args.project_id, args.target_ref, args.token
        )
    except AuthError as exc:
        print(f"SKIP: {exc}")
        return 0
    if target_pipeline is None:
        print(
            f"SKIP: no successful pipeline on '{args.target_ref}' — nothing to diff against. "
            f"The check is meaningful only once the target carries dependency-scanning reports."
        )
        return 0

    try:
        target_per_job, target_skipped, _ = collect_report_licences(
            args.api_url, args.project_id, target_pipeline, args.token
        )
    except AuthError as exc:
        print(f"SKIP: {exc}")
        return 0

    total_licences = sum(len(carriers) for carriers in source_per_job.values()) + sum(
        len(carriers) for carriers in target_per_job.values()
    )
    if total_licences == 0:
        print(
            "SKIP: INERT — no report on either side carries licence data yet (the package-metadata DB "
            "has resolved nothing). The gate activates when GitLab starts attaching licences to the "
            "scanned components; until then the licence posture is carried by the policy rule and "
            "THIRD_PARTY.md. Do not read this as a pass."
        )
        return 0

    introduced, newly_visible = classify_new_licences(source_per_job, target_per_job)
    known_types = {}
    for carriers in target_per_job.values():
        for licence, job_carriers in carriers.items():
            known_types.setdefault(licence, set()).update(job_carriers)
    return summarize(
        introduced,
        newly_visible,
        known_types,
        skipped_jobs=source_skipped + target_skipped,
    )


if __name__ == "__main__":
    sys.exit(main())
