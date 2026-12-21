#!/usr/bin/env python3
"""Authorization-QPS probe — the okf-server resolver under fleet-scale concurrency.

WHY (ADR agentic-018 T13): okf-server is the single authorization authority.
The scope is derived ONCE per agent run through its resolver, so the resolver
sits on the admission critical path: a slow or failing resolver costs every
concurrent run (a failure degrades to the BFF's fail-closed default — the run
refuses, it does not proceed unguarded). The platform needs a MEASURED
ceiling under fleet-scale concurrency and an SLO to hold it to; this probe is
how the number is taken.

WHAT IT MEASURES: GET /api/okf/authz/graphs — the derivation every agent run
performs — driven by N concurrent workers for DURATION seconds. It reports the
achieved QPS, the latency percentiles, and the status/error census. The
SLO (no 5xx, p99 within the run's latency budget) is judged against the
census, not against a throughput number the venue happens to reach.

PROCEDURE (the venue run is the orchestrator's to schedule — this probe never
repoints or deploys the shared stack):

  1. Point OKF_SERVER at the okf-server address under test
     (in-cluster: http://okf-server:3002; through the edge: the public URL).
  2. Provide a realm token: OKF_TOKEN, or leave it unset and let the probe
     mint one through the venue's temp-ROPC dance (scripts/acceptance/_venue.py).
  3. Run it at the fleet's concurrency:
       N=64 DURATION=60 python3 scripts/acceptance/probe_okf_authz_qps.py
     N is the number of CONCURRENT agent runs the fleet can hold (the
     admission lane's slots x the agent replicas); DURATION covers the
     derivation burst of a full run cycle.
  4. Read the JSON summary: `qps`, the latency percentiles, and
     `status_counts`. A 5xx in the census FAILS the objective (the resolver
     degraded the runs to the fail-closed default); a p99 above the budget
     FAILS the latency objective.
  5. Record the measured ceiling in docs/adr/agentic-018-agentic-platform-target.md
     (T13) and the ADR-017 NOT-settled line.

Env:
  OKF_SERVER  base URL (default http://okf-server:3002)
  OKF_TOKEN   the caller's bearer (unset = mint one through the venue helper)
  N           concurrent workers (default 16)
  DURATION    seconds (default 30)
  TIMEOUT     per-request timeout, seconds (default 10)
  OKF_PATH    the derivation endpoint (default /api/okf/authz/graphs)
  P99_BUDGET_MS  the latency budget the p99 must stay inside (default 100 —
                  the SLO ADR agentic-018 T13 states)

WHAT BUDGET THIS MEASURES (#2486, #2498, #2629): a bodyless GET on the
derivation path is exempt from okf-server's surface limit, which protects
the expensive write surfaces (the 50 MB ingest batches, the conversions,
the crawls). The exemption is the derivation's OWN shape (a bodyless GET):
the JSON body is parsed before the authentication, so an exemption that
accepted a body would be an unbounded read-and-parse for an unauthenticated
caller. The derivation answers to its OWN dedicated budget instead
(#2629: OKF_AUTHZ_RATE_LIMIT_MAX, default 20000 requests per CALLER per
15 minutes per POD, keyed on the verified subject —
components/okf-server/src/host/http/middleware/derivation-rate-limit.js). THIS PROBE
MUST RUN WITH THAT BUDGET
DISABLED — set OKF_AUTHZ_RATE_LIMIT_MAX=0 on the pod under test (compose
carries the passthrough; on the chart path it needs the chart to wire the
knob) — or the census measures the budget, not the resolver. This probe
drives a bodyless GET, so with the budget off it measures the resolver:
the number it reports is the RESOLVER's own capacity under that
concurrency — ONE pod's, not the deployment's (the fleet's ceiling is the
sum over the pods behind the Service). The surface limit itself is a
PER-POD budget (1000 requests per 15 minutes per client IP —
components/okf-server/src/host/main.js), so a deployment of N replicas allows
N x that on the write surfaces.

READ THE CENSUS BEFORE THE THROUGHPUT: a 429 (and every other 4xx) FAILS
the objective — a limiter-shaped or auth-shaped ceiling must never be
recorded as the authorization authority's capacity. With the derivation's
own budget disabled, a 429 here means something ELSE answered (a proxy, an
edge) — read it as the venue's shape, not as the resolver's.
"""
import http.client
import json
import os
import sys
import threading
import time
from urllib.parse import urlparse

OKF_SERVER = os.environ.get("OKF_SERVER", "http://okf-server:3002").rstrip("/")
OKF_PATH = os.environ.get("OKF_PATH", "/api/okf/authz/graphs")
N = int(os.environ.get("N", "16"))
DURATION = float(os.environ.get("DURATION", "30"))
TIMEOUT = float(os.environ.get("TIMEOUT", "10"))
# The latency budget the SLO states (ADR agentic-018 T13): the resolver is
# a memoized read, so a p99 in the hundreds of milliseconds means the
# derivation is inheriting store contention.
P99_BUDGET_MS = float(os.environ.get("P99_BUDGET_MS", "100"))


def bearer():
    token = os.environ.get("OKF_TOKEN", "").strip()
    if token:
        return token
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from _venue import (
        mint,  # the venue's temp-ROPC dance (a late import: _venue mints through the venue, not at probe import time)
    )

    return mint()


def _connect():
    """One keep-alive connection to the probe target."""
    target = urlparse(OKF_SERVER)
    if target.scheme == "https":
        return http.client.HTTPSConnection(target.hostname, target.port, timeout=TIMEOUT)
    return http.client.HTTPConnection(target.hostname, target.port, timeout=TIMEOUT)


def one_worker(token, deadline, latencies, statuses, error_stats, error_samples, lock):
    """One concurrent caller: hammer the derivation until the deadline.

    The connection is REUSED across requests (one keep-alive connection
    per worker): the probe measures the resolver, not TCP/TLS handshakes —
    a fresh connection per request would put connection setup inside every
    latency sample and flood the venue host with TIME_WAIT sockets at
    sustained QPS. A broken connection is discarded and recreated before
    the next request.
    """
    conn = None
    while time.time() < deadline:
        if conn is None:
            conn = _connect()
        t0 = time.time()
        try:
            conn.request("GET", OKF_PATH, headers={"Authorization": "Bearer " + token, "Accept": "application/json"})
            resp = conn.getresponse()
            resp.read()
            status = resp.status
        except Exception as e:  # transport / timeout — a FAILED derivation
            status = "error"
            try:
                conn.close()
            except Exception:
                pass
            conn = None
            with lock:
                # The census counts EVERY failure, class by class (bounded by
                # the number of distinct classes); only the samples are
                # capped, so a long run against a dead server reports the
                # true count instead of the last N.
                error_stats[type(e).__name__] = error_stats.get(type(e).__name__, 0) + 1
                if len(error_samples) < 200:
                    error_samples.append(f"{type(e).__name__}: {str(e)[:120]}")
        elapsed = time.time() - t0
        with lock:
            statuses[str(status)] = statuses.get(str(status), 0) + 1
            latencies.append(elapsed)


def percentile(values, p):
    """Nearest-rank percentile, index round(p/100 * (n-1)) — this probe's
    own convention. Percentiles are NOT cross-tool comparable when the
    index conventions differ (the rag-benchmark suite indexes int(n*p));
    compare only within one tool."""
    if not values:
        return None
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, round((p / 100.0) * (len(ordered) - 1))))
    return round(ordered[idx] * 1000, 1)


def main():
    token = bearer()
    latencies = []
    statuses = {}
    error_stats = {}     # class -> count: the census counts EVERY failure
    error_samples = []   # capped, for the human-readable report
    lock = threading.Lock()
    deadline = time.time() + DURATION
    threads = [
        threading.Thread(target=one_worker, args=(token, deadline, latencies, statuses, error_stats, error_samples, lock))
        for _ in range(N)
    ]
    t0 = time.time()
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    elapsed = time.time() - t0

    calls = len(latencies)
    p99 = percentile(latencies, 99)
    summary = {
        "target": OKF_SERVER + OKF_PATH,
        "concurrency": N,
        "duration_s": round(elapsed, 1),
        "calls": calls,
        "qps": round(calls / elapsed, 1) if elapsed > 0 else 0,
        "latency_ms": {
            "p50": percentile(latencies, 50),
            "p90": percentile(latencies, 90),
            "p99": p99,
            "max": round(max(latencies) * 1000, 1) if latencies else None,
        },
        "p99_budget_ms": P99_BUDGET_MS,
        "status_counts": statuses,
        "errors": sum(error_stats.values()),
        "error_classes": error_stats,
        "error_samples": error_samples[:5],
        # The objective, judged from the census — not from the throughput:
        #   - a 5xx means the resolver degraded the runs to the fail-closed
        #     default, so the ceiling is NOT met whatever the throughput
        #     says;
        #   - ANY 4xx is a failed run: 401/403 is an expired token or a
        #     missing scope, and every one of them means the run measured
        #     nothing. A 429 is NOT the server's surface limit (the
        #     derivation is exempt): it means something else answered;
        #   - the p99 must stay inside the SLO's budget.
        "objective": {
            "no_5xx": not any(s.startswith("5") for s in statuses),
            "no_4xx": not any(s.startswith("4") for s in statuses),
            "no_transport_error": not error_stats,
            "p99_within_budget": p99 is not None and p99 <= P99_BUDGET_MS,
        },
    }
    print(json.dumps(summary, indent=2))
    ok = all(summary["objective"].values())
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
