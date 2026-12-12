#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for the ArangoDB credential gate (#2457).

The gate answers ONE question per served workload: does it hold a grant
nobody granted it? A served workload on the root Secret, on a bare root
default, or carrying a password with no user row is FOREIGN; a
per-service Secret is not; the migrate-tier Jobs may use root (they are
the provisioners). A workload with no Arango credential is not judged.

The gate is a hyphenated script, so the tests drive it as the pipeline
does - a subprocess over temp render files - and assert its exit code
and its own words.
"""

import subprocess
import sys
from pathlib import Path

import yaml

SCRIPT = Path(__file__).with_name("arango-credential-check.py")


def _render(env_rows, name="genieai-umbrella-backend", kind="Deployment"):
    return [
        {
            "kind": kind,
            "metadata": {"name": name},
            "spec": {"template": {"spec": {"containers": [{"name": "c", "env": env_rows}]}}},
        }
    ]


def _secret(name, key="password"):
    return {"name": "ARANGO_PASSWORD", "valueFrom": {"secretKeyRef": {"name": name, "key": key}}}


def _run(tmp_path, docs):
    target = tmp_path / "render.yaml"
    target.write_text(yaml.safe_dump_all(docs))
    return subprocess.run(
        [sys.executable, str(SCRIPT), str(target)], capture_output=True, text=True, timeout=60, check=False
    )


def test_a_service_on_the_root_secret_is_foreign(tmp_path):
    result = _run(tmp_path, _render([{"name": "ARANGO_USER", "value": "root"}, _secret("arango-root-secret")]))
    assert result.returncode == 1
    assert "genieai-umbrella-backend: FOREIGN" in result.stdout


def test_a_service_on_its_own_secret_has_no_foreign_grants(tmp_path):
    docs = _render([{"name": "ARANGO_USER", "value": "backend"}, _secret("arango-backend-secret", "BACKEND_ARANGO_PASSWORD")])
    result = _run(tmp_path, docs)
    assert result.returncode == 0
    assert "genieai-umbrella-backend: no foreign grants" in result.stdout


def test_a_password_without_a_user_row_is_foreign(tmp_path):
    # The omitted user row means the code default applies - root.
    result = _run(tmp_path, _render([_secret("arango-backend-secret")]))
    assert result.returncode == 1


def test_a_bare_root_default_is_foreign_even_on_another_secret(tmp_path):
    docs = _render([{"name": "ARANGO_USER", "value": "root"}, _secret("arango-some-other-secret")])
    assert _run(tmp_path, docs).returncode == 1


def test_the_migrate_jobs_may_use_root(tmp_path):
    docs = _render(
        [{"name": "ARANGO_USER", "value": "root"}, _secret("arango-root-secret")],
        name="genieai-umbrella-db-migrations",
        kind="Job",
    )
    result = _run(tmp_path, docs)
    assert result.returncode == 0
    assert "genieai-umbrella-db-migrations: no foreign grants" in result.stdout


def test_a_migrate_lookalike_is_still_served(tmp_path):
    # The exemption matches the real Job names exactly: a served workload
    # that merely CONTAINS a migrate name is judged normally.
    docs = _render(
        [{"name": "ARANGO_USER", "value": "root"}, _secret("arango-root-secret")],
        name="genieai-umbrella-db-migrations-proxy",
    )
    assert _run(tmp_path, docs).returncode == 1


def test_root_through_env_from_is_foreign(tmp_path):
    # envFrom mounts EVERY key of the Secret: root's password arrives without
    # an ARANGO_PASSWORD row, so the row-only check would pass it.
    docs = [
        {
            "kind": "Deployment",
            "metadata": {"name": "genieai-umbrella-backend"},
            "spec": {
                "template": {
                    "spec": {
                        "containers": [
                            {"name": "c", "env": [{"name": "ARANGO_USER", "value": "backend"}], "envFrom": [{"secretRef": {"name": "arango-root-secret"}}]}
                        ]
                    }
                }
            },
        }
    ]
    result = _run(tmp_path, docs)
    assert result.returncode == 1
    assert "genieai-umbrella-backend: FOREIGN" in result.stdout


def test_a_workload_with_no_arango_credential_is_not_judged(tmp_path):
    # The frontend holds no grant: not judged - and a render where NOTHING is
    # judged is refused rather than passed vacuously.
    result = _run(tmp_path, _render([{"name": "LOG_LEVEL", "value": "INFO"}], name="genieai-umbrella-frontend"))
    assert result.returncode == 1
    assert "not the judged one" in result.stderr
