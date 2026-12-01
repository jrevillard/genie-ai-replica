#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""New-licence-type detector: diff an MR's licence set against the target branch's.

Usage (the CI job wires these):

    new_licence_type_detector.py \
        --project-id "$CI_PROJECT_ID" \
        --source-pipeline "$CI_PIPELINE_ID" \
        --target-ref "$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" \
        --api-url "$CI_API_V4_URL" \
        --job-token "$CI_JOB_TOKEN"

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

DATA SOURCE AND ITS KNOWN GAP
-----------------------------
The diff runs over the `gl-dependency-scanning-report.json` artifacts of
every `gemnasium*` job of the two pipelines. GitLab resolves licences from
its own package-metadata DB, so a component whose licence the DB does not
know carries an EMPTY licences array — a licence-less component is
invisible to this diff (the gap is disclosed in THIRD_PARTY.md and tracked
by the per-lock scanner jobs, which widen the DB's coverage).

A missing target-side report set (the merge target has no successful
pipeline yet, or none carrying dependency-scanning reports) SKIPS the diff
with a loud notice and exits 0: with nothing to compare against, "new"
has no meaning. Every skipped source job is named in the output, so a
report that silently vanished cannot read as a clean result.
"""

import argparse
import json
import sys
import urllib.parse
import urllib.request

REPORT_NAME = "gl-dependency-scanning-report.json"
JOB_NAME_PREFIX = "gemnasium"


class ReportFormatError(Exception):
    """The report carries none of the dependency shapes this script knows."""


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


def diff_licence_sets(source, target):
    """Licence types present in `source` and absent from `target`, with carriers."""
    return {
        licence: carriers
        for licence, carriers in source.items()
        if licence not in target
    }


def filter_gemnasium_jobs(jobs):
    """The jobs whose reports this diff consumes: every `gemnasium*` job.

    Status is not a filter: the template jobs are advisory (allow_failure),
    so a job that failed after writing its report must still be read, and
    one that failed before it is skipped (and named) by the artifact fetch.
    """
    if not jobs:
        return []
    return [job for job in jobs if str(job.get("name", "")).startswith(JOB_NAME_PREFIX)]


def summarize(new_licences, known_types, skipped_jobs):
    """Print the verdict and return the process exit code (1 = new licence type).

    `known_types` is the target branch's licence-type map — printed so the
    reviewer judges a new type against what the branch already carries.
    """
    for job in skipped_jobs:
        print(
            f"NOTE: no {REPORT_NAME} artifact from {job} (job failed before the report, or wrote none)"
        )
    print(
        f"Target branch carries {len(known_types)} licence type(s): "
        + (", ".join(sorted(known_types)) or "none")
    )
    if not new_licences:
        print("No new licence type.")
        return 0
    print("NEW LICENCE TYPE(S) introduced by this merge request — review required:")
    for licence, carriers in sorted(new_licences.items()):
        print(f"  {licence}:")
        for carrier in sorted(carriers):
            print(f"    - {carrier}")
    print(
        "A licence type appearing for the first time is a review decision, whatever its "
        "terms: the deny-list rule cannot see it unless it matches a denied name exactly."
    )
    return 1


# --- GitLab API layer (thin; tests stub it) -----------------------------------


def _request(url, token):
    request = urllib.request.Request(
        url, headers={"JOB-TOKEN": token, "PRIVATE-TOKEN": token}
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read()


def _fetch_json(url, token):
    return json.loads(_request(url, token))


def _fetch_bytes(url, token):
    return _request(url, token)


def _latest_successful_pipeline(api_url, project_id, ref, token):
    url = f"{api_url}/projects/{project_id}/pipelines?ref={urllib.parse.quote(ref, safe='')}&status=success&per_page=1"
    pipelines = _fetch_json(url, token)
    return pipelines[0]["id"] if pipelines else None


def _pipeline_jobs(api_url, project_id, pipeline_id, token):
    url = f"{api_url}/projects/{project_id}/pipelines/{pipeline_id}/jobs?per_page=100"
    return _fetch_json(url, token)


def _job_report(api_url, project_id, job_id, token):
    """Return the report bytes of a job, or None when the job wrote none."""
    url = f"{api_url}/projects/{project_id}/jobs/{job_id}/artifacts/{REPORT_NAME}"
    try:
        return _fetch_bytes(url, token)
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return None
        raise


def collect_report_licences(api_url, project_id, pipeline_id, token):
    """Union the licence carriers of every gemnasium report of a pipeline.

    Returns (carriers, skipped_jobs): carriers maps licence type -> carrier
    set across the whole pipeline; skipped_jobs names every gemnasium job
    whose report artifact could not be fetched.
    """
    carriers = {}
    skipped = []
    for job in filter_gemnasium_jobs(
        _pipeline_jobs(api_url, project_id, pipeline_id, token)
    ):
        payload = _job_report(api_url, project_id, job["id"], token)
        if payload is None:
            skipped.append(job["name"])
            continue
        for licence, jobs_carriers in extract_licence_types(
            json.loads(payload)
        ).items():
            carriers.setdefault(licence, set()).update(jobs_carriers)
    return carriers, skipped


def main(argv=None):
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--project-id", type=int, required=True)
    parser.add_argument("--source-pipeline", type=int, required=True)
    parser.add_argument(
        "--target-ref", required=True, help="the merge target branch (e.g. main)"
    )
    parser.add_argument("--api-url", default="https://gitlab.example.com/api/v4")
    parser.add_argument("--job-token", required=True)
    args = parser.parse_args(argv)

    source_carriers, source_skipped = collect_report_licences(
        args.api_url, args.project_id, args.source_pipeline, args.job_token
    )

    target_pipeline = _latest_successful_pipeline(
        args.api_url, args.project_id, args.target_ref, args.job_token
    )
    if target_pipeline is None:
        print(
            f"SKIP: no successful pipeline on '{args.target_ref}' — nothing to diff against. "
            f"The check is meaningful only once the target carries dependency-scanning reports."
        )
        return 0
    target_carriers, target_skipped = collect_report_licences(
        args.api_url, args.project_id, target_pipeline, args.job_token
    )

    if not source_carriers and not target_carriers:
        print(
            "SKIP: neither side carries licence data (the package-metadata DB has resolved nothing yet). "
            "The diff is vacuous — widen the scanned dependency roots, do not trust this as a pass."
        )
        return 0

    new = diff_licence_sets(source_carriers, target_carriers)
    return summarize(
        new,
        target_carriers,
        skipped_jobs=source_skipped + target_skipped,
    )


if __name__ == "__main__":
    sys.exit(main())
