import datetime

import pytest

from attendance_import.parsers import daily_summary as ds

from .conftest import build_daily_summary


def _parse(tmp_path, data, name="Report_04122026.xlsx"):
    p = tmp_path / "f.xlsx"
    p.write_bytes(data)
    return ds.parse_workbook(p, name)


def test_sample_shape_counts_and_kinds(tmp_path, sample_bytes):
    r = _parse(tmp_path, sample_bytes)
    assert r.errors == []
    assert r.sheet_counts == {"Report": 32, "Absent": 9, "Late": 1}
    kinds = [row.kind for row in r.rows]
    assert kinds.count(ds.KIND_SCANNED) == 32
    assert kinds.count(ds.KIND_NOT_SCANNED) == 9
    assert kinds.count(ds.KIND_LATE) == 1


def test_date_is_only_suggested_from_filename(tmp_path, sample_bytes):
    assert _parse(tmp_path, sample_bytes).suggested_date == datetime.date(2026, 12, 4)
    assert _parse(tmp_path, sample_bytes, "report.xlsx").suggested_date is None
    assert ds.suggest_date_from_filename("Report_04122569.xlsx") == datetime.date(2026, 12, 4)
    assert ds.suggest_date_from_filename("Report_31022026.xlsx") is None


def test_names_are_cleaned_and_truncation_flagged(tmp_path, sample_bytes):
    rows = {r.scanner_code: r for r in _parse(tmp_path, sample_bytes).rows if r.kind == ds.KIND_SCANNED}
    assert rows["25500001"].name_clean == "พนักงาน0"
    assert rows["25500102"].name_clean == "ชื่อยาวมากจนถูกตัด"
    assert rows["25500102"].name_truncated is True


def test_values_are_kept_as_the_file_states(tmp_path, sample_bytes):
    rows = _parse(tmp_path, sample_bytes).rows
    dup = next(r for r in rows if r.scanner_code == "25500101")
    assert dup.in_time == datetime.time(8, 6) and dup.out_time == datetime.time(8, 7)
    late = next(r for r in rows if r.kind == ds.KIND_LATE)
    assert (late.late_minutes, late.late_raw, late.shift_label, late.department_text) == (3, "สาย 00:03", "0", "พนักงานออฟฟิศ")


def test_openpyxl_creator_is_an_observation_not_an_error(tmp_path, sample_bytes):
    r = _parse(tmp_path, sample_bytes)
    assert r.metadata["creator"] == "openpyxl"
    assert any("openpyxl" in o for o in r.observations)
    assert r.errors == [] and r.warnings == []


def test_bad_rows_are_errors(tmp_path):
    data = build_daily_summary(report=[("ABC", "x", "08:00", None), (25500001, "y", "8h", None)])
    r = _parse(tmp_path, data)
    assert len(r.errors) == 2
    assert {e["sheet"] for e in r.errors} == {"Report"}


def test_not_a_daily_summary(tmp_path):
    import io

    import openpyxl

    wb = openpyxl.Workbook()
    wb.active.title = "Log"
    buf = io.BytesIO()
    wb.save(buf)
    with pytest.raises(ds.NotDailySummary):
        _parse(tmp_path, buf.getvalue())


def test_unknown_sheets_warn(tmp_path):
    r = _parse(tmp_path, build_daily_summary(extra_sheets=["Summary"]))
    assert any("Summary" in w for w in r.warnings)
