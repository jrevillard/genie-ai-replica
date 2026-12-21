# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Config B driver — executed INSIDE the agent-service environment.

The harness ships this file into the agent-service container (via the
docker-exec transport, see ``drivers.run_config_b``) and runs it there, where
``measurement.noagent.pipeline`` and the component's dependency set are importable and
the vLLM/TEI/doc-repo network position is the serving position. The driver is
the caller the harness defined — it NEVER re-implements noagent behavior:

* it imports ``measurement.noagent.pipeline`` (:class:`NoAgentPipeline`,
  :class:`NoAgentResult`) and consumes the result's fields verbatim;
* it assembles the pipeline through the same knobs config C's seam reads
  (``NoAgentConfig.load`` for the lane, ``OrchestratorConfig.load`` for the
  operation budget — the shared admission/budget policy is what makes the
  E02 attribution honest);
* one case = one ``pipeline.run`` pass, admitted through the lane like every
  other request mode.

I/O (positional argv, matching the eval toolchain's convention)::

    python3 config_b_driver.py cases.json rows.json

``cases.json`` — ``{"cases": [{"id", "query", "language", "context": {...}}, ...]}``
(a multi-turn case arrives pre-expanded by the harness into per-turn entries
with turn-indexed ids ``<case_id>#t<n>`` and a ``turn`` field;
the driver runs each entry as the single case it is)
``rows.json``  — ``{"cases": {case_id: row}, "resolved": {...}}`` written
ATOMICALLY (tmp + ``os.replace``) ONCE, at the end of the driver's pass.
The DURABILITY lives one level up: the harness merges the driver's rows
into the stable rows file after every SUB-BATCH (atomically, the same
tmp + ``os.replace``), so the write granularity is the BATCH — a kill
inside a batch loses that batch's rows and the harness's resume re-runs
those case ids, while the completed batches stay on disk. A per-case
write is NOT implemented: the harness reads the rows file back only after
a successful exec, so a per-case write would buy nothing without a new
failure path of its own.

A per-case failure (lane busy, transport refused, any exception) becomes a
typed failure row and the run CONTINUES — one broken case never loses the
set. A BATCH-level failure (the exec dying, the container gone) is NOT a
typed row: the harness's exec raises and that batch's cases stay pending
for the resume. The typed failure vocabulary covers the per-case failures
the driver catches, not the container's death. The driver's OWN refusals
(:class:`DriverRefusal` — the leg did not run) carry the typed
``driver_refusal`` flag on the failure row, so the counter-metrics read
the refusal as a refusal instead of error prose.

A row carries the ``NoAgentResult`` fields unchanged (answer, abstained,
abstention_reason, source_documents, metadata) plus the wall time. A per-case
failure (lane busy, transport refused, any exception) becomes a typed failure
row and the run CONTINUES — one broken case never loses the set.

The module-level helpers (row assembly, atomic write, argument shaping) are
importable WITHOUT the agent-service tree — the protocol suite exercises them
against a fake pipeline — while the imports of ``measurement.noagent.pipeline`` and the
assembly stay inside :func:`build_pipeline`, executed only in-container.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time

# The component root inside the serving image (the Dockerfile's WORKDIR).
AGENT_SERVICE_HOME = os.environ.get("AGENT_SERVICE_HOME", "/app")

# The bearer the corpus read carries. The driver resolves the documents it
# cites through the document repository, and that read is AUTHORIZED: the
# repository refuses an unauthenticated one, so an unauthenticated leg
# resolves nothing, cites nothing and reports itself ungrounded — a false
# quality regression, not a measurement. The knob is the deployment's own
# (the probe's corpus bearer), read per case so a deployment change takes
# effect without a re-import.
#
# UNSET is therefore a REFUSAL, not a degraded run: an unauthorised leg
# that answered "ok" with no sources would be measured as a quality
# regression by the E01 comparison, and every threshold derived from it
# would be an artefact of a missing credential. The driver refuses to
# start without it, and a bearer that disappears mid-run fails the case
# instead of measuring it.
BEARER_ENV_KEY = "AGENT_PROBE_BEARER"


class DriverRefusal(ValueError):
    """The driver's OWN refusal — the leg did not run: the pipeline was never
    invoked for the case, so the failure row records a refusal, never a
    measured answer and never a model verdict. ``reason`` is the typed
    refusal kind the row carries as its ``driver_refusal`` flag, which is
    what makes the refusal readable by the counter-metrics (the prose in
    ``error`` alone was invisible to them)."""

    def __init__(self, reason: str, message: str):
        self.reason = reason
        super().__init__(message)


def resolve_bearer() -> str:
    """The corpus bearer, or the typed refusal that says why there is none
    (:class:`DriverRefusal`, reason ``corpus_bearer_missing``).

    A leg without a bearer is not a measurement — it is an unauthorised
    read that resolves nothing and cites nothing. Refusing is the only
    honest answer: an "ok" row with no sources is indistinguishable from
    a quality regression.
    """
    bearer = os.environ.get(BEARER_ENV_KEY) or ""
    if not bearer.strip():
        raise DriverRefusal(
            "corpus_bearer_missing",
            f"{BEARER_ENV_KEY} is not set: the config-B leg's corpus read is authorized, "
            "and an unauthenticated leg measures nothing (it would report itself ungrounded)",
        )
    return bearer


# The resolved-env keys the driver records in ``resolved`` — the noagent /
# port knobs plus the eval knobs (EVAL_DEFAULT_GRAPH: the two legs'
# graph agreement must be visible in the snapshot). The prefix list DOES
# capture credential-named keys (VLLM_API_KEY rides VLLM_): the harness
# redacts credential-named keys at the rows-file write (the protocol's
# redaction rule) — this snapshot is never trusted secret-free.
RESOLVED_ENV_PREFIXES = (
    "AGENT_",
    "NOAGENT_",
    "RERANKER_",
    "EMBEDDING_",
    "VLLM_",
    "EVAL_",
)

_ERROR_PREVIEW_CHARS = 300


def atomic_write_json(path: str, obj) -> None:
    """tmp + ``os.replace`` — ``path`` only ever sees a complete file (a crash
    mid-write leaves the tmp behind, which the next write overwrites).

    Deliberately NOT ``eval/harness.write_json`` (whose contract this
    duplicates): the driver ships STANDALONE into the agent-service container,
    where the eval tree is absent — the duplication is recorded here so the
    next reader does not "fix" one side only."""
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(obj, fh, indent=2, ensure_ascii=False)
    os.replace(tmp, path)


def default_graph() -> str:
    """The public-access caller's graph — the legacy graph the case's
    silence means (the restricted and security cases declare their own
    sets and never read this default). The venue's legacy graph name rides
    the eval env (the same GRAPH the corpus fingerprint collects)."""
    return os.environ.get("EVAL_DEFAULT_GRAPH", "GRAPH")


def build_context(case: dict):
    """The case's trusted caller context (the shape ``RunRequestBody.context``
    carries on the C seam — the same fields, so B and C run under the same
    authorization shape). A case that declares NO graph set is a
    public-access caller over the default graph — the capability refuses an
    empty set, so the silence means the default, never nothing."""
    from capabilities.contract import CallerContext

    raw = case.get("context") or {}
    graphs = tuple(raw.get("authorized_graph_names") or ()) or (default_graph(),)
    # AUTHORIZATION only (#2502): the context carries NO identity. Config B
    # runs below the serving seam (no run request, no bearer-derived
    # identity); its bearer is the corpus-read credential only.
    return CallerContext(
        authorized_graph_names=graphs,
        # The repo→graph mapping the contract carries — the OKF read scope
        # (dicts coerce into the pydantic AuthorizedRepo; a mapping naming a
        # graph outside the authorized set fails the model's own validator).
        authorized_repos=tuple(
            {"repo_id": str(repo["repo_id"]), "graph_name": str(repo["graph_name"])}
            for repo in (raw.get("authorized_repos") or [])
            if isinstance(repo, dict) and repo.get("repo_id") and repo.get("graph_name")
        ),
        requested_labels=tuple(raw.get("requested_labels") or ()),
    )


def build_history(case: dict) -> list[dict]:
    """The case's history: one user turn (the eval toolchain's drive_query shape)."""
    return [{"role": "user", "content": case["query"]}]


def _turn_field(entry: dict) -> dict:
    """The row's turn stamp (or nothing) — this driver ships standalone into
    the container, so the helper lives here rather than in the package."""
    if entry.get("turn") is not None:
        return {"turn": entry["turn"]}
    return {}


def row_from_result(case: dict, result, wall_ms: float) -> dict:
    """Consume the ``NoAgentResult`` unchanged — the row carries its fields
    verbatim (the contract this driver exists to keep: zero noagent behavior
    duplicated in the harness). A per-turn entry carries its
    1-based ``turn`` index onto the row."""
    row = {
        "case_id": case["id"],
        "status": "ok",
        "answer": result.answer,
        "abstained": bool(result.abstained),
        "abstention_reason": result.abstention_reason,
        "source_documents": list(result.source_documents),
        "metadata": dict(result.metadata),
        "wall_ms": round(wall_ms, 1),
    }
    row.update(_turn_field(case))
    return row


def row_from_failure(case: dict, failed: BaseException, wall_ms: float) -> dict:
    """The typed per-case failure row (run continues — the set is not lost).
    The driver's OWN refusal (:class:`DriverRefusal`) carries the typed
    ``driver_refusal`` flag beside the prose — the refusal is readable as a
    refusal by the counter-metrics, not only as error text. A per-turn
    entry carries its turn index like an ok row."""
    row = {
        "case_id": case["id"],
        "status": "failure",
        "error_type": type(failed).__name__,
        "error": str(failed)[:_ERROR_PREVIEW_CHARS],
        "wall_ms": round(wall_ms, 1),
    }
    if isinstance(failed, DriverRefusal):
        row["driver_refusal"] = failed.reason
    row.update(_turn_field(case))
    return row


async def run_case(case: dict, pipeline) -> dict:
    """One case through the pipeline: timed, result-consumed, failure-typed."""
    started = time.monotonic()
    try:
        context = build_context(case)
        history = build_history(case)
        result = await pipeline.run(
            history,
            context,
            target_language=case.get("language") or None,
            bearer=resolve_bearer(),
        )
        wall_ms = (time.monotonic() - started) * 1000.0
        return row_from_result(case, result, wall_ms)
    except Exception as failed:  # noqa: BLE001 — a per-case failure is a row, not a crash
        wall_ms = (time.monotonic() - started) * 1000.0
        return row_from_failure(case, failed, wall_ms)


def run_cases(cases: list[dict], pipeline) -> dict:
    """Every case, one run each (serial — the lane bounds concurrency and the
    eval measures quality, not throughput)."""
    rows = {}
    for case in cases:
        rows[case["id"]] = asyncio.run(run_case(case, pipeline))
    return rows


def resolve_model_id(generation):
    """The generation client's model id, in whatever spelling the deployed
    client carries (the deployed client reads it ASYNC; a property-shaped
    client returns the value directly). The sync assembly resolves the async
    read in its own loop — a bound method JSON-encoded by mistake is the bug
    that killed the B leg's rows file on its first live run."""
    reader = getattr(generation, "model_id", None)
    if reader is None:
        return None
    if callable(reader):
        return asyncio.run(reader())
    return reader


def build_pipeline():
    """The in-container assembly — the ONLY place the agent-service imports happen.

    The pipeline is the noagent pipeline, assembled from the deployment's own knobs:
    the lane from the host's own assembly (``build_admission_lane`` — the
    store-backed pool the run surface admits through, ADR-017 D7), the budget
    from ``OrchestratorConfig.load`` (the same
    fail-closed read — the shared admission/budget policy of E02), and the
    capability via the host's assembly — the SAME capability object the
    governed run's port assembly wires (called directly by the no-agent
    pipeline, whose own authorized-set check refuses an empty set and
    validates graph names).

    The core composes nothing: the transport, the lane, the capability and
    the document resolver are supplied here, the way the composition root
    supplies them.
    """
    sys.path.insert(0, AGENT_SERVICE_HOME)
    from agent.orchestrator import OrchestratorConfig
    from assembly import build_admission_lane, build_stateless_adapters
    from capabilities.adapters.http.httpx import HttpxTransport
    from agent.config import NoAgentConfig
    from measurement.noagent.pipeline import NoAgentPipeline

    env = dict(os.environ)
    # The corpus bearer, checked BEFORE anything is built: a leg without
    # it is not a measurement (see ``resolve_bearer``), and the refusal
    # must come before a rows file is written.
    resolve_bearer()
    orchestrator_config = OrchestratorConfig.load(env)
    noagent_config = NoAgentConfig.load(env)
    budget = orchestrator_config.operation_budget
    transport = HttpxTransport(noagent_config.tls_verify)
    lane = build_admission_lane(env)
    # The host's port assembly — the SAME assembly the governed run's port
    # builds: the search capability, the document repository's port (the
    # documents' names) and the OKF server's port (the concepts' names, read
    # from the card the server served — ADR agentic-009, F5) come from one
    # place, so the driver cannot wire one of them differently from the
    # deployment it measures.
    adapters = build_stateless_adapters(env)

    pipeline = NoAgentPipeline.create(
        noagent_config,
        adapters.search_port,
        budget,
        transport,
        lane,
        env,
        metadata_source=adapters.docrepo,
        concept_source=adapters.okf,
    )
    generation = getattr(pipeline, "_generation", None)
    model_id = resolve_model_id(generation)
    return pipeline, model_id


def resolved_snapshot(model_id) -> dict:
    """The resolved-config record the rows file carries back to the harness
    (feeds the run manifest's configuration snapshot; credential-named keys
    are redacted before any manifest records it)."""
    resolved = {}
    for key, value in sorted(os.environ.items()):
        if key.startswith(RESOLVED_ENV_PREFIXES):
            resolved[key] = value
    return {"model_id": model_id, "env": resolved}


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if len(argv) != 2:
        print("usage: config_b_driver.py <cases.json> <rows.json>", file=sys.stderr)
        return 2
    cases_path, rows_path = argv
    with open(cases_path, encoding="utf-8") as fh:
        payload = json.load(fh)
    cases = payload.get("cases") or []

    pipeline, model_id = build_pipeline()
    rows = run_cases(cases, pipeline)

    atomic_write_json(
        rows_path, {"cases": rows, "resolved": resolved_snapshot(model_id)}
    )
    print(f"config B rows → {rows_path} ({len(rows)} case(s))", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
