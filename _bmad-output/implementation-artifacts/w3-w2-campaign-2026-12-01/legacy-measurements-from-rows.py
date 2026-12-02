#!/usr/bin/env python3
"""A config-B rows file -> the coexistence measurement mapping ({case_id:
{ok, wall_ms}}).

The rows carry the honest terminal already (status/outcome + wall_ms);
this is the spelling change only. The consumer (protocol.coexistence)
validates every entry and refuses anything that is not a measurement —
the gate lives there, never here.
"""
import json
import sys
from pathlib import Path


def measurements_from_rows(rows: dict) -> dict:
    # The input is a config-B rows file, written by config_b_driver.py with
    # a `status` field only ("ok"/"failure") — the C rows carry `outcome`
    # and have their own counting in e02.py, never this converter.
    return {
        cid: {"ok": row.get("status") == "ok", "wall_ms": row.get("wall_ms")}
        for cid, row in (rows.get("cases") or {}).items()
    }


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: legacy-measurements-from-rows.py <rows.json> <out.json>", file=sys.stderr)
        return 2
    rows_path, out_path = Path(sys.argv[1]), Path(sys.argv[2])
    rows = json.loads(rows_path.read_text(encoding="utf-8"))
    measurements = measurements_from_rows(rows)
    out_path.write_text(
        json.dumps(measurements, indent=1, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    ok = sum(1 for m in measurements.values() if m["ok"])
    print(f"{out_path}: {len(measurements)} measurements ({ok} ok)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
