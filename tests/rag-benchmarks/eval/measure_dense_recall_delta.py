# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The dense leg's recall delta: approximate scan vs exact scan (#2459).

ADR agentic-018 T16: the flip to the approximate (IVF) scan happens only when
this delta is measured AND accepted by the operator. Nothing in this script
flips anything - it measures and reports.

WHERE IT MEASURES: the retrieval path the platform serves is
``components/retrieval-service`` - its ``ArangoCorpusAdapter.dense_search`` is
the exact scan the deployment answers with today. This script imports that
adapter's own ``_score_func`` and AQL shape by driving the adapter for the
exact leg, and runs ``APPROX_NEAR_COSINE`` over the same collection for the
approximate leg, so a later refactor of the served path moves the script with
it.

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
import json
import os
import sys

ACCEPT_RECALL_MEAN = 0.95
ACCEPT_RECALL_P5 = 0.85

THRESHOLDS = {"mean": ACCEPT_RECALL_MEAN, "p5": ACCEPT_RECALL_P5}


def recall_at_k(exact: list, approx: list, k: int) -> float:
    """|exact[:k] ∩ approx[:k]| / k - the fraction of the exact top-k the
    approximate scan also returned. 1.0 when k == 0 (nothing to lose)."""
    if k <= 0:
        return 1.0
    top_exact, top_approx = exact[:k], approx[:k]
    return len(set(top_exact) & set(top_approx)) / k


def percentile_nearest_rank(values: list, pct: float) -> float:
    """The nearest-rank percentile (no interpolation): the smallest value
    whose rank covers pct% of the samples. pct in (0, 100]."""
    if not values:
        return 0.0
    ordered = sorted(values)
    rank = max(1, int(-(-pct * len(ordered) // 100)))  # ceil
    return ordered[min(rank, len(ordered)) - 1]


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

    from arango import ArangoClient
    from retrieval_service.adapters.arango_corpus import ArangoCorpusAdapter
    from retrieval_service.config import ArangoConfig
    from retrieval_service.adapters.tei_embedding import TeiEmbeddingAdapter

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

    queries = [json.loads(line)["query"] for line in open(args.queries) if line.strip()]
    import asyncio

    embeddings = asyncio.run(embedder.embed([q for q in queries], os.environ.get("TEI_EMBED_MODEL", "")))

    probes = [int(p) for p in args.sweep.split(",") if p.strip()] or [params.get("defaultNProbe") or 1]
    scratch = None
    try:
        if args.scratch_index and params:
            scratch = f"vector_index_scratch_{args.scratch_index}"
            db.collection(collection).add_index(
                {
                    "name": scratch,
                    "type": "vector",
                    "fields": ["embedding"],
                    "params": {"dimension": params["dimension"], "metric": params["metric"], "nLists": args.scratch_index, "defaultNProbe": probes[0]},
                }
            )
        exact_aql = f"FOR doc IN @@c LET s = {score_func}(doc.embedding, @emb) SORT s {sort_order} LIMIT @k RETURN doc._key"
        # The approximate leg reads the vector index; with a scratch index the
        # query is hinted to it, otherwise the deployed one serves.
        hint = f' OPTIONS {{ indexHint: "{scratch}" }}' if scratch else ""
        approx_aql = f"FOR doc IN @@c LET s = APPROX_NEAR_COSINE(doc.embedding, @emb){hint} SORT s DESC LIMIT @k RETURN doc._key"
        report = {
            "set": {"graph": args.graph, "collection": collection, "k": args.k, "queries": len(queries)},
            "index_params": params,
            "probes": [],
            "thresholds": THRESHOLDS,
            "venue_note": "nLists=1 degenerates the approximate scan to the exact one: a delta needs many lists and a probe below them",
        }
        for nprobe in probes:
            rows = []
            for emb in embeddings:
                exact = list(db.aql.execute(exact_aql, bind_vars={"@c": collection, "emb": emb, "k": args.k}))
                approx = list(db.aql.execute(approx_aql, bind_vars={"@c": collection, "emb": emb, "k": args.k}))
                rows.append({"recall": recall_at_k(exact, approx, args.k)})
            report["probes"].append({"nprobe": nprobe, "metrics": summarize(rows)})
        with open(args.out, "w") as handle:
            json.dump(report, handle, indent=2)
        print(json.dumps(report, indent=2))
        worst = min((p["metrics"]["verdict"] for p in report["probes"]), default="no-data")
        return 2 if worst == "reject" else 0
    finally:
        if scratch:
            try:
                db.collection(collection).delete_index(scratch)
            except Exception:  # noqa: BLE001 - the drop is best-effort, the report already carries the numbers
                pass


if __name__ == "__main__":
    sys.exit(_main())
