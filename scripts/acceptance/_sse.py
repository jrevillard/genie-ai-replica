"""The SSE frame reader both acceptance probes share.

One framing rule, one home: a frame is a ``\\n\\n``-terminated block on the
wire. The reader accumulates chunks, splits on the terminator, and yields
each complete block with the seconds since ``t0`` — the per-frame arrival
timestamp the chat probe's report carries and the burst probe ignores. A
protocol fix (a terminator change, a chunk boundary fix) lands here, once.
"""
import time


def iter_frames(resp, t0, chunk_size=65536):
    """Yield ``(elapsed_s, block)`` per complete SSE block from ``resp``.

    ``resp`` is an urllib response; ``read1`` is used when available (it
    returns as soon as the socket has data, which keeps the timestamps
    honest on a streamed answer) with a plain ``read`` fallback.
    """
    buf = b""
    while True:
        chunk = resp.read1(chunk_size) if hasattr(resp, "read1") else resp.read(chunk_size)
        if not chunk:
            return
        buf += chunk
        while b"\n\n" in buf:
            raw, buf = buf.split(b"\n\n", 1)
            block = raw.decode(errors="replace")
            if block.strip():
                yield round(time.time() - t0, 3), block
