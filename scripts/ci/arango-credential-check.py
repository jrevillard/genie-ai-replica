#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The chart's ArangoDB credential gate: no service holds a foreign grant.

ADR agentic-017 D19 / agentic-018 T15 (#2457): every served workload
authenticates with its OWN ArangoDB user, and only the migrate tier's Jobs
(readers of the root Secret) may carry the root credential.

Reads ONE rendered chart and, per workload (Deployment / StatefulSet /
Job), per container:

  - FOREIGN  when the container reads ``arango-root-secret`` (an
             ``ARANGO_PASSWORD`` row or an ``envFrom`` secretRef) and the
             workload is not a migrate-tier Job;
  - FOREIGN  when the container carries an ``ARANGO_PASSWORD`` row but no
             ``ARANGO_USER`` row, or ``ARANGO_USER=root``, outside the
             migrate tier (a bare root default is the same grant);
  - no foreign grants otherwise.

A workload with NO Arango credential at all (the frontend, a model server)
is not judged: it holds no grant to judge.

WHAT IT CANNOT SEE: a root password delivered under another Secret name than
arango-root-secret, or under another env name than ARANGO_USER/ARANGO_USERNAME.
The gate reads the render's names, not the live grants - the provisioner's
corrective sweep is what actually bounds a user's grants.

Usage:
    python3 scripts/ci/arango-credential-check.py <render.yaml>
Exit 0 when every workload reads "no foreign grants", 1 otherwise.
"""

import sys

import yaml

# libyaml when it is there: this gate parses chart-sized renders and the
# pure Python loader is ~9x slower on them.
LOADER = getattr(yaml, "CSafeLoader", yaml.SafeLoader)

ROOT_SECRET = "arango-root-secret"

# The migrate-tier Jobs: their provisioner credential IS root (they create
# the users and the schema). Named exactly, never by prefix - a served
# service whose name merely starts with a migrate name is still served.
MIGRATE_WORKLOADS = (
    "-db-migrations",
    "-agent-run-store-migrations",
    "-provision-service-users",
)

JUDGED_KINDS = ("Deployment", "StatefulSet", "Job", "DaemonSet")


def _env_rows(container: dict) -> dict:
    return {row.get("name"): row for row in container.get("env") or [] if isinstance(row, dict)}


def _secret_name(row: dict) -> str:
    return (((row or {}).get("valueFrom") or {}).get("secretKeyRef") or {}).get("name") or ""


def _env_from_secrets(container: dict) -> list:
    """The Secret names envFrom mounts - every key of each Secret lands in
    the environment, arango-root-secret's included."""
    return [
        (entry.get("secretRef") or {}).get("name") or ""
        for entry in container.get("envFrom") or []
        if isinstance(entry, dict) and entry.get("secretRef")
    ]


def _is_migrate(name: str) -> bool:
    return any(name.endswith(suffix) for suffix in MIGRATE_WORKLOADS)


def _containers(doc: dict) -> list:
    spec = ((doc.get("spec") or {}).get("template") or {}).get("spec") or {}
    return list(spec.get("containers") or []) + list(spec.get("initContainers") or [])


def check(docs) -> dict:
    """{workload name: 'no foreign grants' | 'FOREIGN'}; judged workloads only."""
    verdicts = {}
    for doc in docs:
        if not isinstance(doc, dict) or doc.get("kind") not in JUDGED_KINDS:
            continue
        name = (doc.get("metadata") or {}).get("name") or "?"
        judged = False
        foreign = False
        for container in _containers(doc):
            rows = _env_rows(container)
            password = rows.get("ARANGO_PASSWORD")
            user_row = rows.get("ARANGO_USER") or rows.get("ARANGO_USERNAME")
            reads_root = _secret_name(password) == ROOT_SECRET or ROOT_SECRET in _env_from_secrets(container)
            if not (password or user_row or reads_root):
                continue
            judged = True
            if _is_migrate(name):
                continue
            if reads_root:
                foreign = True
            elif password is not None:
                user = (user_row or {}).get("value")
                if user_row is None or user in (None, "", "root"):
                    foreign = True
        if judged:
            verdicts[name] = "FOREIGN" if foreign else "no foreign grants"
    return verdicts


def main(argv) -> int:
    if len(argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    with open(argv[1]) as handle:
        docs = [d for d in yaml.load_all(handle, Loader=LOADER) if d]
    verdicts = check(docs)
    failed = False
    for name, verdict in sorted(verdicts.items()):
        print(f"{name}: {verdict}")
        failed = failed or verdict == "FOREIGN"
    if not verdicts:
        # A gate that reads nothing passes vacuously - refuse it.
        print("no workload carries an ArangoDB credential: the render is not the judged one", file=sys.stderr)
        return 1
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
