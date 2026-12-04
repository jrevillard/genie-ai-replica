#!/usr/bin/env python3
"""Capacity probe — N concurrent agentic turns against the admission lane.

The venue runs ONE replica with a flock slot pool (AGENT_LANE_SLOTS=1), so a
burst must show: one admitted run, the others refused with 429 (+Retry-After),
and the admitted run's latency. The refusals are the capacity CONTRACT, not a
defect — the BFF answers a saturated lane with 429 before any SSE byte.
"""
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request

BACKEND = os.environ.get("BACKEND", "http://127.0.0.1:13000")
N = int(sys.argv[1]) if len(sys.argv) > 1 else 3
QUESTION = sys.argv[2] if len(sys.argv) > 2 else "What is the knowledge base?"

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _venue import mint  # noqa: E402
from _sse import iter_frames  # noqa: E402


def one(idx, tok, out):
    t0 = time.time()
    payload = {"sessionId": f"capacity-{idx}-{int(t0)}",
               "messages": [{"role": "user", "content": QUESTION}],
               "context": {"language": "en"}}
    req = urllib.request.Request(
        BACKEND + "/api/queries/stream", method="POST", data=json.dumps(payload).encode(),
        headers={"Authorization": "Bearer " + tok, "Content-Type": "application/json",
                 "Accept": "text/event-stream"})
    rec = {"i": idx, "ttfb_s": None, "total_s": None, "status": None, "frames": 0, "body": ""}
    try:
        with urllib.request.urlopen(req, timeout=900) as r:
            rec["status"] = r.status
            rec["retry_after"] = r.headers.get("Retry-After")
            first = True
            for _elapsed, _block in iter_frames(r, t0):
                if first:
                    rec["ttfb_s"] = round(time.time() - t0, 3)
                    first = False
                rec["frames"] += 1
    except urllib.error.HTTPError as e:
        rec["status"] = e.code
        rec["retry_after"] = e.headers.get("Retry-After") if e.headers else None
        rec["body"] = e.read().decode()[:300]
    except Exception as e:
        rec["error"] = f"{type(e).__name__}: {str(e)[:200]}"
    rec["total_s"] = round(time.time() - t0, 3)
    out[idx] = rec


def main():
    tok = mint()
    out = {}
    threads = []
    barrier = threading.Barrier(N)

    def run(idx):
        barrier.wait()
        one(idx, tok, out)

    for i in range(N):
        t = threading.Thread(target=run, args=(i,))
        t.start()
        threads.append(t)
    for t in threads:
        t.join()
    print(json.dumps([out[i] for i in range(N)], indent=2))


if __name__ == "__main__":
    main()
