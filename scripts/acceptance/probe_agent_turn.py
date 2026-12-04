#!/usr/bin/env python3
"""Acceptance probe — one agentic chat turn against the running venue.

Mints a realm token (temp ROPC on genie-app, reverted immediately), POSTs a
question to the backend's SSE entry, and reports the frames, the timings and
the answer. The raw SSE is written next to the report so the evidence is
re-readable.

The request language travels at ``context.language`` — a top-level
``language`` key is IGNORED by the backend and the answer streams
untranslated (the contract this probe once got wrong, and the reason a
French row can return English with status 200).

Usage: probe_agent_turn.py <question> <out-prefix> [lang]
"""
import json
import os
import sys
import time
import urllib.request

BACKEND = os.environ.get("BACKEND", "http://127.0.0.1:13000")

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _venue import mint  # noqa: E402
from _sse import iter_frames  # noqa: E402


def main():
    question = sys.argv[1]
    prefix = sys.argv[2]
    lang = sys.argv[3] if len(sys.argv) > 3 else "en"
    tok = mint()
    payload = {"sessionId": f"acceptance-{int(time.time())}",
               "messages": [{"role": "user", "content": question}],
               "context": {"language": lang}}
    req = urllib.request.Request(
        BACKEND + "/api/queries/stream", method="POST",
        data=json.dumps(payload).encode(),
        headers={"Authorization": "Bearer " + tok, "Content-Type": "application/json",
                 "Accept": "text/event-stream"})
    t0 = time.time()
    frames, first_byte, answer = [], None, []
    with urllib.request.urlopen(req, timeout=900) as r:
        status = r.status
        ctype = r.headers.get("Content-Type")
        for elapsed, block in iter_frames(r, t0):
            if first_byte is None:
                first_byte = elapsed
            frames.append((elapsed, block))
            for line in block.splitlines():
                if line.startswith("data:"):
                    body = line[5:].strip()
                    try:
                        obj = json.loads(body)
                    except Exception:
                        continue
                    if isinstance(obj, dict):
                        for key in ("content", "text", "chunk"):
                            if isinstance(obj.get(key), str):
                                answer.append(obj[key])
                                break
    total = time.time() - t0
    sse_path = f"{prefix}.sse"
    with open(sse_path, "w") as fh:
        for t, block in frames:
            fh.write(f"--- t={t}s\n{block}\n")
    report = {"status": status, "content_type": ctype,
              "time_to_first_byte_s": round(first_byte, 3) if first_byte else None,
              "total_s": round(total, 3), "frames": len(frames),
              "answer": "".join(answer), "sse": sse_path}
    with open(f"{prefix}.json", "w") as fh:
        json.dump(report, fh, indent=2)
    print(json.dumps(report, indent=2, ensure_ascii=False)[:4000])


if __name__ == "__main__":
    main()
