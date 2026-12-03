# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""xlsx format tests — the compatibility contract with tests/rag-benchmarks.

These pin the layouts VERBATIM: the suite format must survive a round trip
through OUR writer->reader AND be shaped exactly as xlsx_to_gold.py reads;
the results workbook must carry his NEW_COLS / COMPARE_HEADERS /
CALIBRATE_HEADERS names in his order.
"""

from __future__ import annotations

import io

from openpyxl import Workbook, load_workbook

import xlsx_io


def _suite_fixture():
    return {
        "name": "Agri + Legal benchmark",
        "entries": [
            {
                "id": "new-1",
                "query": "What is the tomato planting season?",
                "reference_answer": "Tomatoes are planted after the last frost, typically early spring.",
                "reference_passages": [
                    "Plant tomatoes after the last frost date.",
                    "Season: early spring in temperate zones.",
                ],
                "source_doc": "agri-concepts/tomato-basics.md",
                "difficulty": "single_hop_specific",
                "language": "en",
                "oos": False,
            },
            {
                "id": "new-2",
                "query": "What is the capital of France?",
                "reference_answer": "",
                "reference_passages": [],
                "source_doc": "",
                "difficulty": "off_domain",
                "language": "en",
                "oos": True,
            },
        ],
    }


def test_suite_roundtrip_preserves_entries():
    suite = _suite_fixture()
    data = xlsx_io.write_suite_workbook(suite["name"], suite["entries"])
    parsed = xlsx_io.read_suite_workbook(data)
    entries = parsed["entries"]
    assert len(entries) == 2
    assert entries[0]["id"] == "new-1"
    assert entries[0]["query"] == "What is the tomato planting season?"
    assert entries[0]["reference_answer"].startswith("Tomatoes are planted")
    assert entries[0]["reference_passages"] == [
        "Plant tomatoes after the last frost date.",
        "Season: early spring in temperate zones.",
    ]
    assert entries[0]["source_doc"] == "agri-concepts/tomato-basics.md"
    assert entries[0]["oos"] is False
    assert entries[1]["oos"] is True
    assert entries[1]["reference_passages"] == []
    assert parsed["n_skipped_no_query"] == 0


def test_suite_layout_is_his_input_format():
    data = xlsx_io.write_suite_workbook("x", _suite_fixture()["entries"])
    wb = load_workbook(io.BytesIO(data), data_only=True)
    ws = wb[xlsx_io.SUITE_SHEET]
    rows = list(ws.iter_rows(values_only=True))
    assert rows[0] == tuple(xlsx_io.SUITE_HEADERS)  # header row 1, his names/order
    assert rows[1][0] == 1  # int id — his =ROW()-1 equivalence under data_only
    assert rows[1][2] == "What is the tomato planting season?"
    assert "Plant tomatoes after the last frost date.\n\nSeason:" in rows[1][4]  # blank-line separator
    assert rows[2][4] == "N/A"  # his OOS marker


def test_import_reads_his_hand_authored_sheet():
    """A sheet built the way his operators build them: sentinel-separated
    passages, an N/A out-of-scope row, a blank row, and a no-query row."""
    wb = Workbook()
    ws = wb.active
    ws.title = "Test Dataset"
    ws.append(["id", "difficulty", "query", "answer", "passages", "source"])
    ws.append([1, "easy", "Q one?", "A one.", "Passage one.@@@@@Passage two.", "doc-a"])
    ws.append([2, "", "Q two (out of scope)?", "", "N/A", ""])
    ws.append([None, None, None, None, None, None])  # blank row — skipped silently
    ws.append([4, "", "", "", "", ""])  # no query — skipped and counted
    ws.append([5, "", "Q five?", "", "Single passage", "doc-c"])
    buf = io.BytesIO()
    wb.save(buf)
    parsed = xlsx_io.read_suite_workbook(buf.getvalue())
    entries = parsed["entries"]
    assert [e["id"] for e in entries] == ["new-1", "new-2", "new-5"]
    assert entries[0]["reference_passages"] == ["Passage one.", "Passage two."]
    assert entries[1]["oos"] is True
    assert entries[2]["reference_passages"] == ["Single passage"]
    assert parsed["n_skipped_no_query"] == 1


def test_import_accepts_non_test_dataset_sheet_via_active():
    wb = Workbook()
    ws = wb.active  # not named Test Dataset — active fallback
    ws.append(["id", "difficulty", "query", "answer", "passages", "source"])
    ws.append([1, "", "Only question", "Ref", "P", "s"])
    buf = io.BytesIO()
    wb.save(buf)
    parsed = xlsx_io.read_suite_workbook(buf.getvalue())
    assert len(parsed["entries"]) == 1


def _run_fixture(extra_metric=None):
    result = {
        "id": "new-1",
        "answer": "Tomatoes are planted in early spring after the last frost.",
        "abstained": False,
        "context_keys": [f"chunk_{i}" for i in range(10)],
        "candidate_keys": ["c1", "c2"],
        "metrics": {
            "faithfulness": 0.92,
            "context_precision": 0.75,
            "context_recall": 0.5,
            "answer_relevancy": 0.88,
        },
    }
    if extra_metric:
        result["metrics"][extra_metric] = 0.64
    return {
        "label": "baseline",
        "params": {"judge": "granite"},
        "note": "first run",
        "results": [result],
        "summary": {"n_evaluable": 1, "n_abstained": 0, "n_unresolved": 0},
    }


def test_results_workbook_headers_are_his_verbatim():
    data = xlsx_io.write_results_workbook(_suite_fixture(), [_run_fixture()])
    wb = load_workbook(io.BytesIO(data))
    assert wb.sheetnames == ["Gold", "Run_baseline", "Compare", "Calibrate"]
    run = wb["Run_baseline"]
    # row 1: config block; row 2: header; row 3: data (his 2-row preamble)
    assert run.cell(row=1, column=1).value == "params"
    assert run.cell(row=1, column=4).value == "note"
    header = [
        run.cell(row=2, column=c).value for c in range(1, len(xlsx_io.SUITE_HEADERS_BASE) + len(xlsx_io.NEW_COLS) + 1)
    ]
    assert header == xlsx_io.SUITE_HEADERS_BASE + xlsx_io.NEW_COLS
    comp = [c.value for c in wb["Compare"][1]]
    assert comp == xlsx_io.COMPARE_HEADERS
    cal = [c.value for c in wb["Calibrate"][1]]
    assert cal == xlsx_io.CALIBRATE_HEADERS


def test_results_extended_metrics_append_after_his_22():
    data = xlsx_io.write_results_workbook(_suite_fixture(), [_run_fixture(extra_metric="answer_correctness")])
    wb = load_workbook(io.BytesIO(data))
    run = wb["Run_baseline"]
    ncols = len(xlsx_io.SUITE_HEADERS_BASE) + len(xlsx_io.NEW_COLS) + 1
    assert run.cell(row=2, column=ncols).value == "ragas_answer_correctness"
    assert run.cell(row=3, column=ncols).value == 0.64


def test_results_row_values_follow_his_conventions():
    data = xlsx_io.write_results_workbook(_suite_fixture(), [_run_fixture()])
    wb = load_workbook(io.BytesIO(data))
    run = wb["Run_baseline"]
    by_name = {run.cell(row=2, column=c).value: run.cell(row=3, column=c).value for c in range(1, 40)}
    assert by_name["ragas_faithfulness"] == 0.92
    assert by_name["gold_recall"] in (None, "")  # anchor columns blank (openpyxl reads "" back as None)
    assert by_name["abstained"] == "no"
    assert by_name["answer_first_200"].startswith("Tomatoes are planted")
    assert by_name["n_evaluable_helper"] == 1
    assert by_name["is_unresolved"] is False
    # keys cell: ';'-joined, 8 entries then ...(+N)
    assert by_name["selected_keys"] == ";".join(f"chunk_{i}" for i in range(8)) + "...(+2)"


def test_results_nan_metric_is_blank_cell():
    run = _run_fixture()
    run["results"][0]["metrics"]["faithfulness"] = None
    data = xlsx_io.write_results_workbook(_suite_fixture(), [run])
    wb = load_workbook(io.BytesIO(data))
    row = wb["Run_baseline"]
    by_name = {row.cell(row=2, column=c).value: row.cell(row=3, column=c).value for c in range(1, 40)}
    assert by_name["ragas_faithfulness"] in (None, "")  # blank cell either way


def test_export_neutralizes_formula_injection():
    # !622 round 21: openpyxl types '='-prefixed strings as FORMULAS — a
    # curator query starting '=' would execute when the workbook opens in
    # Excel/LibreOffice. The guard forces the string type with the content
    # preserved byte-for-byte. Discriminator: with data_only=True a stored
    # formula reads back as None (no cached value) — a forced string reads
    # back as its text.
    suite = _suite_fixture()
    suite["entries"][0]["query"] = '=HYPERLINK("http://evil.example","click me")'
    suite["entries"][0]["reference_answer"] = "=1+1"
    data = xlsx_io.write_suite_workbook(suite["name"], suite["entries"])
    wb = load_workbook(io.BytesIO(data), data_only=True)
    ws = wb[xlsx_io.SUITE_SHEET]
    queries = [ws.cell(row=r, column=3).value for r in range(2, ws.max_row + 1)]
    answers = [ws.cell(row=r, column=4).value for r in range(2, ws.max_row + 1)]
    assert queries[0] == '=HYPERLINK("http://evil.example","click me")'
    assert answers[0] == "=1+1"

    # The results workbook's Gold tab carries the same guard.
    run = _run_fixture()
    run["results"][0].setdefault("metrics", {})
    data2 = xlsx_io.write_results_workbook(suite, [run])
    wb2 = load_workbook(io.BytesIO(data2), data_only=True)
    gold = wb2["Gold"]
    assert gold.cell(row=2, column=3).value == '=HYPERLINK("http://evil.example","click me")'


# --- extended suite columns (class / expected_repo / reason) --------------


def _classified_fixture():
    """The RAGAS fixture + two classified rows: a confusable probe and an
    abstention probe, shaped as the okf-server export maps them."""
    entries = _suite_fixture()["entries"]
    entries.append(
        {
            "id": "new-3",
            "query": "Who handles pesticide licensing?",
            "reference_answer": "",
            "reference_passages": [],
            "source_doc": "",
            "difficulty": "",
            "language": "en",
            "oos": False,
            "cls": "confusable",
            "expected_repo": "agriconnect",
            "reason": "routes to the licensing service, not this repo",
        }
    )
    entries.append(
        {
            "id": "new-4",
            "query": "What is the ministry's phone number?",
            "reference_answer": "",
            "reference_passages": [],
            "source_doc": "",
            "difficulty": "",
            "language": "en",
            "oos": False,
            "cls": "abstention",
            "expected_repo": "mmdl",
            "reason": "out-of-carrier contact detail",
        }
    )
    return entries


def test_suite_roundtrip_carries_class_columns():
    entries = _classified_fixture()
    data = xlsx_io.write_suite_workbook("classified", entries)
    parsed = xlsx_io.read_suite_workbook(data)
    e = parsed["entries"]
    assert len(e) == 4
    # positives carry blank class/repo/reason (his six-column semantics intact)
    assert e[0]["cls"] == ""
    assert e[0]["expected_repo"] == ""
    assert e[0]["reason"] == ""
    # classified rows survive with their three columns
    assert e[2]["cls"] == "confusable"
    assert e[2]["expected_repo"] == "agriconnect"
    assert e[2]["reason"] == "routes to the licensing service, not this repo"
    assert e[3]["cls"] == "abstention"
    assert e[3]["expected_repo"] == "mmdl"
    assert parsed["n_skipped_no_query"] == 0


def test_suite_layout_extended_header_is_base_plus_three():
    data = xlsx_io.write_suite_workbook("x", _classified_fixture())
    wb = load_workbook(io.BytesIO(data), data_only=True)
    ws = wb[xlsx_io.SUITE_SHEET]
    rows = list(ws.iter_rows(values_only=True))
    # his six stay positional and verbatim; the three append AFTER source
    assert rows[0][0:6] == tuple(xlsx_io.SUITE_HEADERS_BASE)
    assert rows[0] == tuple(xlsx_io.SUITE_HEADERS_BASE + ["class", "expected_repo", "reason"])
    assert rows[1][6] in ("", None)  # positive row: blank class (openpyxl reads '' back as None)
    assert rows[3][6] == "confusable"
    assert rows[3][7] == "agriconnect"
    assert rows[4][6] == "abstention"
    assert rows[4][7] == "mmdl"


def test_legacy_six_column_sheet_imports_with_blank_class():
    """A sheet written before this change (or by his toolchain): the reader
    returns the three new fields as empty strings, nothing else moves."""
    wb = Workbook()
    ws = wb.active
    ws.title = "Test Dataset"
    ws.append(["id", "difficulty", "query", "answer", "passages", "source"])
    ws.append([1, "", "Legacy row", "", "", ""])
    buf = io.BytesIO()
    wb.save(buf)
    parsed = xlsx_io.read_suite_workbook(buf.getvalue())
    e = parsed["entries"]
    assert len(e) == 1
    assert e[0]["cls"] == ""
    assert e[0]["expected_repo"] == ""
    assert e[0]["reason"] == ""


def test_class_columns_neutralize_formula_injection():
    # the round-21 guard extends to the three new columns: a '='-prefixed
    # reason/expected_repo from a curator-typed suite doc must land as a
    # STRING (data_only=True: a stored formula reads None — no cached value;
    # a forced string reads back as its text).
    entries = _classified_fixture()
    entries[2]["reason"] = "=cmd|' /c calc!A0"
    entries[3]["expected_repo"] = "=1+1"
    data = xlsx_io.write_suite_workbook("guard", entries)
    wb = load_workbook(io.BytesIO(data), data_only=True)
    ws = wb[xlsx_io.SUITE_SHEET]
    assert ws.cell(row=4, column=9).value == "=cmd|' /c calc!A0"
    assert ws.cell(row=5, column=8).value == "=1+1"


def test_results_workbook_stays_legacy_six():
    """The results workbook is a ONE-WAY artifact: his Gold/Run tabs keep the
    verbatim six-column suite layout — the extended columns live only on the
    suite + template writers."""
    data = xlsx_io.write_results_workbook(_suite_fixture(), [_run_fixture()])
    wb = load_workbook(io.BytesIO(data))
    gold = wb["Gold"]
    header = [gold.cell(row=1, column=c).value for c in range(1, 10)]
    assert header[:6] == xlsx_io.SUITE_HEADERS_BASE
    assert header[6:] == [None, None, None]  # six columns only
    run = wb["Run_baseline"]
    header2 = [run.cell(row=2, column=c).value for c in range(1, 10)]
    assert header2[:6] == xlsx_io.SUITE_HEADERS_BASE
    assert header2[6] == "gold_recall"  # his NEW_COLS follow the base six


# --- the fill-in template ---------------------------------------------------


def test_reader_carries_physical_sheet_rows():
    """#2322 review round: the rejection messages downstream name rows the
    curator sees in Excel — the reader owns worksheet geometry, so every
    entry carries its physical sheet row (header = row 1; blank and
    query-less rows occupy sheet rows even though they are skipped)."""
    wb = Workbook()
    ws = wb.active
    ws.title = "Test Dataset"
    ws.append(["id", "difficulty", "query", "answer", "passages", "source"])
    ws.append([1, "", "Row two", "", "", ""])
    ws.append([None, None, None, None, None, None])  # blank sheet row 3
    ws.append([4, "", "", "", "", ""])  # no query — sheet row 4, skipped
    ws.append([5, "", "Row five", "", "", ""])
    buf = io.BytesIO()
    wb.save(buf)
    parsed = xlsx_io.read_suite_workbook(buf.getvalue())
    e = parsed["entries"]
    assert [r["sheet_row"] for r in e] == [2, 5]


def test_template_carries_readme_and_example():
    data = xlsx_io.write_template_workbook()
    wb = load_workbook(io.BytesIO(data))
    # David (2026-12-03): the template OPENS on the fillable grid — the SAME
    # sheet the export opens on — with the documentation one click away.
    assert wb.sheetnames == ["Test Dataset", "Read me"]
    assert wb.active.title == "Test Dataset"
    # the Read me documents every column and the full class vocabulary
    text = " ".join(str(v) for row in wb["Read me"].iter_rows(values_only=True) for v in row if v)
    for col in ("id", "difficulty", "query", "answer", "passages", "source", "class", "expected_repo", "reason"):
        assert col in text, col
    for cls in xlsx_io.SUITE_CLASSES:
        assert cls in text, cls
    assert "N/A" in text  # the out-of-scope marker convention


def test_template_dataset_row_imports_as_one_example_entry():
    data = xlsx_io.write_template_workbook()
    parsed = xlsx_io.read_suite_workbook(data)
    entries = parsed["entries"]
    assert len(entries) == 1
    # the EXAMPLE id is a non-numeric string — it passes the reader's new-N
    # spine through unchanged (the admin sees exactly what they downloaded)
    assert entries[0]["id"] == "EXAMPLE"
    assert entries[0]["query"]
    assert entries[0]["cls"] == ""
    assert parsed["n_skipped_no_query"] == 0


def test_template_example_row_is_clearly_marked():
    wb = load_workbook(io.BytesIO(xlsx_io.write_template_workbook()))
    ws = wb["Test Dataset"]
    assert [ws.cell(row=1, column=c).value for c in range(1, 10)] == xlsx_io.SUITE_HEADERS
    assert ws.cell(row=2, column=1).value == "EXAMPLE"
    assert ws.cell(row=2, column=3).value  # a real query the admin replaces
    # everything else in the example row is blank — the admin fills it
    assert not ws.cell(row=2, column=4).value
    assert not ws.cell(row=2, column=5).value
