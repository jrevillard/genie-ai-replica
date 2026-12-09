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

READ THE CENSUS BEFORE THE THROUGHPUT: okf-server applies a GLOBAL rate
limit (1000 requests per 15 minutes per client IP — components/okf-server/
index.js:38), and in-cluster every caller shares one bucket. A fleet-scale
run against ONE okf-server therefore measures THAT limiter, not the
resolver: the first 1000 requests answer 200 and every later one answers
429. The probe treats a 429 (and every other 4xx) as a FAILED objective for
exactly that reason — a limiter-shaped ceiling must never be recorded as the
authorization authority's capacity.
"""
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request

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
    from _venue import mint  # noqa: E402  (the venue's temp-ROPC dance)

    return mint()


def one_worker(token, deadline, latencies, statuses, error_stats, error_samples, lock):
    """One concurrent caller: hammer the derivation until the deadline."""
    url = OKF_SERVER + OKF_PATH
    while time.time() < deadline:
        t0 = time.time()
        req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token, "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
                r.read()
                status = r.status
        except urllib.error.HTTPError as e:
            status = e.code
            try:
                e.read()
            except Exception:
                pass
        except Exception as e:  # transport / timeout — a FAILED derivation
            status = "error"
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
    if not values:
        return None
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((p / 100.0) * (len(ordered) - 1)))))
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
        #     missing scope, 429 is the server's global rate limit, and
        #     every one of them means the run measured nothing;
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
