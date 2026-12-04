#!/usr/bin/env python3
"""Acceptance probe — one agentic chat turn against the running venue.

Mints a realm token (temp ROPC on genie-app, reverted immediately), POSTs a
question to the backend's SSE entry, and reports the frames, the timings and
the answer. The raw SSE is written next to the report so the evidence is
re-readable.

Usage: agent_probe.py <question> <out-prefix> [lang]
"""
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

KC_URL = os.environ.get("KEYCLOAK_ADMIN_URL", "http://127.0.0.1:18080")
KC_REALM = os.environ.get("KC_REALM", "genie")
KC_WEB_CLIENT = "genie-app"
BACKEND = os.environ.get("BACKEND", "http://127.0.0.1:13000")
ADMIN_USER = os.environ.get("KC_ADMIN_USER", "admin")
ADMIN_PASS = os.environ["KC_ADMIN_PASS"]
DEMO_USER = os.environ.get("DEMO_ADMIN_USER", "genie-admin")
DEMO_PASS = os.environ["DEMO_ADMIN_PASS"]


def admin_token():
    data = urllib.parse.urlencode({"client_id": "admin-cli", "grant_type": "password",
                                    "username": ADMIN_USER, "password": ADMIN_PASS}).encode()
    with urllib.request.urlopen(urllib.request.Request(
            f"{KC_URL}/auth/realms/master/protocol/openid-connect/token", data=data),
            timeout=30) as r:
        return json.loads(r.read().decode())["access_token"]


def mint():
    atok = admin_token()
    with urllib.request.urlopen(urllib.request.Request(
            f"{KC_URL}/auth/admin/realms/{KC_REALM}/clients?clientId={KC_WEB_CLIENT}",
            headers={"Authorization": "Bearer " + atok}), timeout=30) as r:
        cid = json.loads(r.read().decode())[0]["id"]
    req = urllib.request.Request(
        f"{KC_URL}/auth/admin/realms/{KC_REALM}/clients/{cid}", method="PUT",
        data=json.dumps({"directAccessGrantsEnabled": True}).encode(),
        headers={"Authorization": "Bearer " + atok, "Content-Type": "application/json"})
    urllib.request.urlopen(req, timeout=30)
    try:
        data = urllib.parse.urlencode({"grant_type": "password", "client_id": KC_WEB_CLIENT,
                                        "username": DEMO_USER, "password": DEMO_PASS}).encode()
        with urllib.request.urlopen(urllib.request.Request(
                f"{KC_URL}/auth/realms/{KC_REALM}/protocol/openid-connect/token", data=data),
                timeout=30) as r:
            tok = json.loads(r.read().decode())["access_token"]
    finally:
        req = urllib.request.Request(
            f"{KC_URL}/auth/admin/realms/{KC_REALM}/clients/{cid}", method="PUT",
            data=json.dumps({"directAccessGrantsEnabled": False}).encode(),
            headers={"Authorization": "Bearer " + atok, "Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=30)
    return tok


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
        buf = b""
        while True:
            chunk = r.read1(65536) if hasattr(r, "read1") else r.read(65536)
            if not chunk:
                break
            if first_byte is None:
                first_byte = time.time() - t0
            buf += chunk
            while b"\n\n" in buf:
                raw, buf = buf.split(b"\n\n", 1)
                block = raw.decode(errors="replace")
                if not block.strip():
                    continue
                frames.append((round(time.time() - t0, 3), block))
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
              "answer": "".join(answer), "sse": sse_path,
              "frame_kinds": sorted({block.split(":", 1)[0].replace("data:", "").strip()
                                     for _, block in frames if block.startswith("data:")})}
    with open(f"{prefix}.json", "w") as fh:
        json.dump(report, fh, indent=2)
    print(json.dumps(report, indent=2, ensure_ascii=False)[:4000])


if __name__ == "__main__":
    main()
