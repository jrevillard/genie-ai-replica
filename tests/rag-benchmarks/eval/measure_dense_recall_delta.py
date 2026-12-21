# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The dense leg's recall delta: approximate scan vs exact scan (#2459).

ADR agentic-018 T16: the flip to the approximate (IVF) scan happens only when
this delta is measured AND accepted by the operator. Nothing in this script
flips anything - it measures and reports.

WHERE IT MEASURES: the retrieval path the platform serves is
``components/retrieval-service`` - its ``ArangoCorpusAdapter.dense_search`` is
the exact scan the deployment answers with today. This script reads the
adapter's score function (``_score_func``) so the exact leg ranks exactly as
the served scan does, and runs the matching ``APPROX_NEAR_*`` over the same
collection for the approximate leg. The exact AQL here is a reduced copy of
the served one (no filter clause, no threshold): a change to the served
ranking must be mirrored here, and the metric agreement is pinned by
reading the adapter rather than restating it.

WHY nLists MATTERS (measured on the forge venue, 2026-12-12): the live
``GRAPH_SOURCE.vector_index`` carries ``nLists: 1, defaultNProbe: 1``. With
one list the approximate scan IS the exact scan - the overlap is 5/5 by
construction and the delta is 0. A meaningful delta needs an index trained
with many lists and a probe that reads fewer. This script reads the index's
params and reports them; ``--scratch-index`` builds a scratch index with a
swept nLists/nProbe and drops it in a ``finally`` (a DDL write: only on a
venue where this run owns a slot).

Usage:
    python measure_dense_recall_delta.py --graph GRAPH --queries queries.jsonl \
        --k 20 --out report.json [--sweep 1,2,4] [--scratch-index N_LISTS]

queries.jsonl: one JSON object per line, {"query": "..."} - the embedding is
computed by the deployment's own TEI embedder (the served embedding path).
"""

import argparse
import functools
import json
import os
import sys

ACCEPT_RECALL_MEAN = 0.95
ACCEPT_RECALL_P5 = 0.85

THRESHOLDS = {"mean": ACCEPT_RECALL_MEAN, "p5": ACCEPT_RECALL_P5}


def recall_at_k(exact: list, approx: list, k: int) -> float:
    """|exact[:k] ∩ approx[:k]| / |exact[:k]| - the fraction of the exact
    top-k the approximate scan also returned. The denominator is what the
    exact scan could actually return: a collection smaller than k has fewer
    than k neighbours, and dividing by k would cap a perfect match below 1.0.
    1.0 when the exact set is empty (nothing to lose)."""
    top_exact, top_approx = exact[:k], approx[:k]
    if not top_exact:
        return 1.0
    return len(set(top_exact) & set(top_approx)) / len(set(top_exact))


def _local_percentile(ordered: list, pct: float):
    """The venue's copy: the SAME nearest-rank formula as the protocol
    harness's, used only when protocol/ is not beside eval/ - the venue
    deploys eval/ alone (tests/rag-benchmarks/CLAUDE.md rsyncs only that
    directory). The two are pinned equal by the eval suite, which has both."""
    if not ordered:
        return None
    rank = max(1, min(len(ordered), int(-(-pct * len(ordered) // 100))))
    return ordered[rank - 1]


@functools.cache
def _protocol_percentile():
    """The protocol harness's nearest-rank percentile when it is importable,
    else the venue's local copy. Imported lazily: a module-level import of
    protocol would break every path on the eval-only venue."""
    # tests/rag-benchmarks (the protocol package's root) is one level up.
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    try:
        from protocol.coexistence import _percentile
    except ModuleNotFoundError:
        return _local_percentile
    return _percentile


def percentile_nearest_rank(values: list, pct: float) -> float:
    """The nearest-rank percentile (no interpolation): the smallest value
    whose rank covers pct% of the samples. pct in (0, 100]. The ONE
    implementation lives in the protocol harness; this only adapts its
    None-for-empty to 0.0 (the summary's neutral value)."""
    return _protocol_percentile()(sorted(values), pct) or 0.0


def summarize(rows: list, thresholds: dict = THRESHOLDS) -> dict:
    """Aggregate per-query recalls: mean, p5, min, the below-threshold count
    and the verdict (accept only when mean AND p5 clear their lines)."""
    recalls = [float(row["recall"]) for row in rows]
    if not recalls:
        return {"n": 0, "mean": 0.0, "p5": 0.0, "min": 0.0, "below_threshold": 0, "verdict": "no-data"}
    mean = sum(recalls) / len(recalls)
    p5 = percentile_nearest_rank(recalls, 5)
    below = sum(1 for r in recalls if r < thresholds["mean"])
    verdict = "accept" if mean >= thresholds["mean"] and p5 >= thresholds["p5"] else "reject"
    return {"n": len(recalls), "mean": round(mean, 4), "p5": round(p5, 4), "min": round(min(recalls), 4), "below_threshold": below, "verdict": verdict}


_VERDICT_RANK = {"accept": 0, "no-data": 1, "reject": 2}


def worst_verdict(probes: list, measured_params: dict) -> tuple:
    """The run's verdict: the WORST probe by severity (min() over the strings
    would rank them alphabetically and pick the best), with a degenerate
    index (nLists <= 1) demoted from accept to no-data - its recall 1.0 is a
    tautology, not a measured delta. measured_params describes the index the
    probes actually read (the scratch one in sweep mode).
    Returns (verdict, degenerate)."""
    verdicts = [p["metrics"]["verdict"] for p in probes] or ["no-data"]
    worst = max(verdicts, key=lambda v: _VERDICT_RANK.get(v, 1))
    degenerate = False
    n_lists = measured_params.get("nLists")
    # A MISSING nLists is unknown (the server's own default), not degenerate.
    if n_lists is not None and n_lists <= 1 and worst == "accept":
        worst = "no-data"
        degenerate = True
    return worst, degenerate


def index_params(db, collection: str) -> dict:
    """The vector index's params as deployed (nLists, defaultNProbe, metric,
    dimension) - the facts that decide whether a delta can exist at all."""
    indexes = db.collection(collection).indexes()
    for idx in indexes:
        if idx.get("type") == "vector":
            params = idx.get("params") or {}
            return {
                "name": idx.get("name"),
                "nLists": params.get("nLists"),
                "defaultNProbe": params.get("defaultNProbe"),
                "metric": params.get("metric"),
                "dimension": params.get("dimension"),
            }
    return {}


def _main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Measure the dense recall delta (approximate vs exact), #2459")
    parser.add_argument("--graph", required=True, help="graph name (the <graph>_SOURCE collection is read)")
    parser.add_argument("--queries", required=True, help="JSONL, one {\"query\": ...} per line")
    parser.add_argument("--k", type=int, default=20)
    parser.add_argument("--out", required=True, help="the JSON report path")
    parser.add_argument("--sweep", default="", help="comma-separated nProbe values to report against (read-only)")
    parser.add_argument("--scratch-index", type=int, default=0, help="nLists for a scratch index (DDL: drops afterwards)")
    args = parser.parse_args(argv)
    if args.sweep.strip() and not args.scratch_index:
        parser.error(
            "--sweep needs --scratch-index: defaultNProbe is an index ATTRIBUTE (set at creation), "
            "not a query knob - sweeping it over one index would report one measurement under several labels"
        )

    from arango import ArangoClient
    from retrieval_service.adapters.arangodb.arango_corpus import ArangoCorpusAdapter
    from retrieval_service.adapters.tei.tei_embedding import TeiEmbeddingAdapter
    from retrieval_service.config import ArangoConfig

    cfg = ArangoConfig.load(os.environ)
    client = ArangoClient(hosts=cfg.url)
    db = client.db(name=cfg.database, username=cfg.username, password=cfg.password, verify=True)
    collection = f"{args.graph}_SOURCE"
    params = index_params(db, collection)
    adapter = ArangoCorpusAdapter(db)
    embedder = TeiEmbeddingAdapter(
        endpoint=os.environ["TEI_EMBEDDING_ENDPOINT"],
        connect_timeout_seconds=30,
        total_timeout_seconds=600,
        tls_verify=False,
        bearer=os.environ.get("VLLM_API_KEY"),
    )
    score_func, sort_order = adapter._score_func()

    with open(args.queries) as handle:
        queries = [json.loads(line)["query"] for line in handle if line.strip()]
    import asyncio

    async def embed_all(texts):
        # The served embedder's own entry: one query at a time (TEI's native
        # body carries one input), the instruction prefix applied by the
        # adapter itself - the same text the deployment embeds.
        return [(await embedder.embed_query(text)).embedding for text in texts]

    embeddings = asyncio.run(embed_all(queries))

    probes = [int(p) for p in args.sweep.split(",") if p.strip()] or [params.get("defaultNProbe") or 1]
    if args.scratch_index and not params:
        parser.error("--scratch-index needs a deployed vector index to clone (none on this collection)")
    scratch = None
    try:
        if args.scratch_index and params:
            scratch = f"vector_index_scratch_{args.scratch_index}"
        exact_aql = f"FOR doc IN @@c LET s = {score_func}(doc.embedding, @emb) SORT s {sort_order} LIMIT @k RETURN doc._key"
        # The approximate leg reads the vector index with the SAME metric the
        # exact leg ranks by (comparing two metrics would attribute the
        # mismatch to the IVF approximation); with a scratch index the query
        # is hinted to it, otherwise the deployed one serves. OPTIONS belongs
        # to the FOR clause - AQL parses it there and nowhere else.
        approx_func = "APPROX_NEAR_L2" if score_func == "L2_DISTANCE" else "APPROX_NEAR_COSINE"
        approx_order = "ASC" if sort_order == "ASC" else "DESC"
        # Name the index explicitly in both paths: a leftover scratch index (a
        # killed earlier run skips its finally) would otherwise let the planner
        # pick an index the report's index_params does not describe.
        hint = f' OPTIONS {{ indexHint: "{scratch or params.get("name")}" }}' if (scratch or params.get("name")) else ""
        approx_aql = f"FOR doc IN @@c{hint} LET s = {approx_func}(doc.embedding, @emb) SORT s {approx_order} LIMIT @k RETURN doc._key"
        report = {
            "set": {"graph": args.graph, "collection": collection, "k": args.k, "queries": len(queries)},
            "index_params": params,
            "probes": [],
            "thresholds": THRESHOLDS,
            "venue_note": "nLists=1 degenerates the approximate scan to the exact one: a delta needs many lists and a probe below them",
        }
        for nprobe in probes:
            if scratch:
                # One index per probe: defaultNProbe is read from the index
                # at query time, so the probe is an index creation parameter.
                # The drop runs for the FIRST probe too: a killed earlier run
                # skips its finally and leaves the index behind.
                try:
                    db.collection(collection).delete_index(scratch)
                except Exception as drop_failure:  # noqa: BLE001 - absent is the normal case
                    print(f"note: no scratch index to drop ({drop_failure})", file=sys.stderr)
                db.collection(collection).add_index(
                    {
                        "name": scratch,
                        "type": "vector",
                        "fields": ["embedding"],
                        "params": {"dimension": params["dimension"], "metric": params["metric"], "nLists": args.scratch_index, "defaultNProbe": nprobe},
                    }
                )
            rows = []
            for emb in embeddings:
                exact = list(db.aql.execute(exact_aql, bind_vars={"@c": collection, "emb": emb, "k": args.k}))
                approx = list(db.aql.execute(approx_aql, bind_vars={"@c": collection, "emb": emb, "k": args.k}))
                rows.append({"recall": recall_at_k(exact, approx, args.k)})
            report["probes"].append({"nprobe": nprobe, "metrics": summarize(rows)})
        # The verdict judges the index the probes read: the scratch one
        # when sweeping (its nLists is args.scratch_index), the deployed one
        # otherwise.
        measured = dict(params) if not scratch else {**(params or {}), "nLists": args.scratch_index}
        worst, degenerate = worst_verdict(report["probes"], measured)
        report["verdict"] = worst
        if degenerate:
            report["degenerate"] = True
            print("degenerate index (nLists<=1): recall 1.0 is a tautology, verdict no-data", file=sys.stderr)
        from harness import write_json

        write_json(args.out, report)
        print(json.dumps(report, indent=2))
        # Distinct codes: a caller reading only the exit code must not take a
        # no-data (or degenerate) run for an accepted delta.
        return {"accept": 0, "no-data": 3}.get(worst, 2)
    finally:
        if scratch:
            try:
                db.collection(collection).delete_index(scratch)
            except Exception as drop_failure:  # noqa: BLE001 - the drop is best-effort, the report already carries the numbers
                print(f"warning: could not drop the scratch index {scratch}: {drop_failure}", file=sys.stderr)


if __name__ == "__main__":
    sys.exit(_main())
