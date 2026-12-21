#!/usr/bin/env python3
"""The concurrent agentic load generator — the W2 loaded phase's partner.

Runs the assessment set's cases through the agent run surface (the same
``run_one_case_c`` seam the C leg drives, so the load is the path the
criterion measures) at N concurrent workers for a wall-clock window, and
writes the load's own record:

    {"requests": <int, counted at dispatch — the independent count the
                 saturation check needs>,
     "outcomes": {<row outcome>: <tally>},
     "workers": N, "duration_s": S,
     "window": {"start_utc": ..., "end_utc": ...}}

The coexistence report's ``_agent_load_summary`` validates this record
(the independent request count, the typed tally) and refuses anything
else — the gate lives there, never here.
"""
import json
import sys
import threading
import time
from datetime import UTC, datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
sys.path.insert(0, str(REPO / "tests/rag-benchmarks"))

from protocol.drivers import run_one_case_c  # noqa: E402
from protocol import evalset  # noqa: E402


def main() -> int:
    import argparse

    p = argparse.ArgumentParser()
    p.add_argument("--set", required=True)
    p.add_argument("--base-url", required=True)
    # WORKERS AND THE SHARED LANE (measured 2026-12-02): the agent service's
    # admission lane is flock-based and SHARED with the in-container legacy
    # driver — every worker holds a slot for the run's whole duration, so
    # --workers equal to AGENT_LANE_SLOTS starves the legacy measurement
    # completely (the 4-worker pass answered 72/72 'lane saturated' before
    # any stage ran). Keep workers strictly below the deployment's
    # AGENT_LANE_SLOTS: 2 workers over a 4-slot lane leaves the legacy path
    # slots to acquire, which is what the loaded phase exists to measure.
    p.add_argument("--workers", type=int, default=2)
    p.add_argument("--duration-s", type=int, default=1200)
    p.add_argument("--deadline-ms", type=int, default=300_000)
    p.add_argument("--out", required=True)
    args = p.parse_args()

    _, entries = evalset.load_set(Path(args.set), "assessment")
    cases = entries
    index = 0
    lock = threading.Lock()
    tally: dict[str, int] = {}
    requests = 0
    stop = time.monotonic() + args.duration_s
    start_utc = datetime.now(UTC).isoformat()

    def worker() -> None:
        nonlocal index, requests
        while time.monotonic() < stop:
            with lock:
                case = cases[index % len(cases)]
                index += 1
                requests += 1
            try:
                row = run_one_case_c(
                    case, base_url=args.base_url, deadline_ms=args.deadline_ms
                )
                outcome = str(row.get("outcome") or "unknown")
            except Exception as failed:  # a load worker never dies: tally and go on
                outcome = f"runner_error:{type(failed).__name__}"
            with lock:
                tally[outcome] = tally.get(outcome, 0) + 1

    threads = [
        threading.Thread(target=worker, name=f"load-{i}", daemon=True)
        for i in range(args.workers)
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    record = {
        "requests": requests,
        "outcomes": tally,
        "workers": args.workers,
        "duration_s": args.duration_s,
        "window": {"start_utc": start_utc, "end_utc": datetime.now(UTC).isoformat()},
    }
    Path(args.out).write_text(
        json.dumps(record, indent=1, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    print(f"{args.out}: {requests} requests, outcomes {tally}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
