"""Attendance report ("รายงาน เข้าออก") import. Data is synthetic; the real file stays out of the repo."""

import datetime
import io

import openpyxl
import pytest
from django.urls import reverse

from attendance_import import services
from attendance_import.models import DailySummaryRecord as R
from attendance_import.models import ImportBatch, ImportConflict, RawScanEvent, SourceType
from attendance_import.parsers.attendance_report import HEADER, parse_report
from payroll.models import PayPeriod

pytestmark = pytest.mark.django_db

D1 = datetime.date(2026, 5, 1)
D2 = datetime.date(2026, 12, 4)


def row(code, day, inn="", out="", late="", early="", ot="", absent="", other=""):
    return [code, " ชื่อทดสอบ", day.strftime("%d/%m/%Y"), "08:30", "17:30", inn, out,
            late, early, ot, "", "", "", absent, other]


def build_report(rows):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["รายงาน เข้าออก"])
    ws.append(HEADER)
    for r in rows:
        ws.append(r)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


ROWS = [
    row("25500001", D1, absent="Y"),  # software flags a public holiday as ขาด
    row("25500001", D2, "08:33", "", late="00:03"),
    row("25500002", D2, "08:10", "19:00", ot="01:30"),
    row("25500003", D2, early="04:00", other="ลา"),
]


def test_parser_reads_values_as_stated(tmp_path):
    p = tmp_path / "r.xlsx"
    p.write_bytes(build_report(ROWS))
    res = parse_report(p)
    assert not res.errors
    assert (res.date_from, res.date_to) == (D1, D2)
    late = res.rows[1]
    assert late.late_minutes == 3 and late.in_time == datetime.time(8, 33) and late.out_time is None
    assert res.rows[2].ot_minutes == 90
    assert res.rows[3].early_minutes == 240 and res.rows[3].other_text == "ลา"
    assert res.rows[0].absent_flag is True
    assert any("ขาด" in o for o in res.observations)


def test_parser_rejects_bad_absent_value(tmp_path):
    p = tmp_path / "r.xlsx"
    p.write_bytes(build_report([row("25500001", D2, absent="maybe")]))
    res = parse_report(p)
    assert len(res.errors) == 1 and not res.rows


def test_import_uses_row_dates_and_creates_no_scan_events(hr, media):
    batch = services.upload_and_parse(hr, "ปี 2026.xlsx", build_report(ROWS))
    assert batch.status == ImportBatch.Status.PARSED, batch.errors
    assert batch.source_type == SourceType.ATTENDANCE_REPORT
    assert (batch.date_from, batch.date_to) == (D1, D2)
    services.confirm_batch(hr, batch.pk)
    active = R.objects.filter(state=R.State.ACTIVE, group=R.Group.REPORT)
    assert active.count() == 4
    assert active.filter(data_date=D1).get().absent_flag is True
    assert RawScanEvent.objects.count() == 0
    # Report rows never land in the daily-summary groups, so they can't be read as "not scanned".
    assert not R.objects.filter(kind=R.Kind.NOT_SCANNED).exists()


def test_same_file_rejected_and_changed_row_becomes_conflict(hr, media):
    services.confirm_batch(hr, services.upload_and_parse(hr, "a.xlsx", build_report(ROWS)).pk)
    with pytest.raises(services.ImportRejected):
        services.upload_and_parse(hr, "a-copy.xlsx", build_report(ROWS))

    updated = ROWS[:2] + [row("25500002", D2, "08:10", "20:00", ot="02:30")] + ROWS[3:] + [row("25500004", D2, "08:00", "17:30")]
    b2 = services.confirm_batch(hr, services.upload_and_parse(hr, "b.xlsx", build_report(updated)).pk)
    assert b2.result_summary["duplicate"] == 3
    assert b2.result_summary["active"] == 1
    assert b2.result_summary["pending_conflict"] == 1
    conflict = ImportConflict.objects.get(status=ImportConflict.Status.PENDING)
    assert conflict.existing.ot_minutes == 90 and conflict.incoming.ot_minutes == 150
    # the earlier value stays in use until HR decides
    assert R.objects.get(state=R.State.ACTIVE, scanner_code="25500002", data_date=D2).ot_minutes == 90


def test_confirm_blocked_when_any_row_date_is_in_closed_period(hr, media):
    PayPeriod.objects.create(start_date=datetime.date(2026, 4, 26), end_date=datetime.date(2026, 5, 10),
                             scheduled_pay_date=datetime.date(2026, 5, 16), status=PayPeriod.Status.CLOSED)
    batch = services.upload_and_parse(hr, "r.xlsx", build_report(ROWS))
    with pytest.raises(services.ImportRejected):
        services.confirm_batch(hr, batch.pk)
    assert not R.objects.filter(state=R.State.ACTIVE).exists()


def test_cancel_blocked_after_period_closes(hr, media):
    batch = services.confirm_batch(hr, services.upload_and_parse(hr, "r.xlsx", build_report(ROWS)).pk)
    PayPeriod.objects.create(start_date=datetime.date(2026, 11, 26), end_date=datetime.date(2026, 12, 10),
                             scheduled_pay_date=datetime.date(2026, 12, 16), status=PayPeriod.Status.CLOSED)
    with pytest.raises(services.ImportRejected):
        services.cancel_batch(hr, batch.pk, "ทดสอบ")


def test_pages_render(client, hr, media):
    batch = services.upload_and_parse(hr, "r.xlsx", build_report(ROWS))
    client.force_login(hr)
    assert "ขาด" in client.get(reverse("attendance_import:batch", args=[batch.pk])).content.decode()
    resp = client.post(reverse("attendance_import:confirm", args=[batch.pk]), {"confirm": "on"})
    assert resp.status_code == 302
    batch.refresh_from_db()
    assert batch.status == ImportBatch.Status.CONFIRMED
    page = client.get(reverse("attendance_import:daily") + "?date=2026-12-04").content.decode()
    assert "ยังไม่ยืนยัน" in page and "25500003" in page
    assert client.get(reverse("attendance_import:people")).status_code == 200
    assert "ลา" in client.get(reverse("attendance_import:person", args=["25500003"])).content.decode()


def test_original_bytes_kept_in_database_and_downloadable(client, hr, media):
    data = build_report(ROWS)
    batch = services.upload_and_parse(hr, "ปี 2026.xlsx", data)
    assert bytes(batch.file.content) == data
    assert not any(media.iterdir())  # nothing written to the media folder
    client.force_login(hr)
    resp = client.get(reverse("attendance_import:download", args=[batch.pk]))
    assert resp.status_code == 200 and resp.content == data
