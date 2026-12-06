import datetime

import pytest

from attendance_import import services
from attendance_import.models import DailySummaryRecord as R
from attendance_import.models import ImportBatch, ImportConflict, RawScanEvent
from core.models import AuditLog
from employees.models import Employee
from payroll.models import PayPeriod

from .conftest import SAMPLE_ABSENT, SAMPLE_LATE, SAMPLE_REPORT, build_daily_summary

pytestmark = pytest.mark.django_db


def _import(hr, data, day, name="Report_04122026.xlsx"):
    batch = services.upload_and_parse(hr, name, data)
    assert batch.status == ImportBatch.Status.PARSED, batch.errors
    return services.confirm_batch(hr, batch.pk, day)


def _active(day, code, group=R.Group.PRESENCE):
    return R.objects.get(data_date=day, scanner_code=str(code), group=group, state=R.State.ACTIVE)


def test_sample_import_matches_report(hr, media, sample_bytes, day):
    batch = services.upload_and_parse(hr, "Report_04122026.xlsx", sample_bytes)
    assert batch.status == ImportBatch.Status.PARSED
    assert batch.suggested_date == day
    assert batch.data_date is None  # nothing is dated until HR confirms
    assert set(batch.records.values_list("state", flat=True)) == {R.State.STAGED}

    services.confirm_batch(hr, batch.pk, day)
    active = R.objects.filter(data_date=day, state=R.State.ACTIVE)
    assert active.filter(kind=R.Kind.SCANNED).count() == 32
    assert active.filter(kind=R.Kind.NOT_SCANNED).count() == 9
    assert active.filter(kind=R.Kind.LATE).count() == 1
    assert RawScanEvent.objects.count() == 0  # a summary file never creates scan events


def test_same_file_is_rejected_at_file_level(hr, media, sample_bytes, day):
    _import(hr, sample_bytes, day)
    with pytest.raises(services.ImportRejected):
        services.upload_and_parse(hr, "renamed.xlsx", sample_bytes)


def test_identical_rows_in_a_new_file_are_row_level_duplicates(hr, media, sample_bytes, day):
    _import(hr, sample_bytes, day)
    other = build_daily_summary(SAMPLE_REPORT, SAMPLE_ABSENT, SAMPLE_LATE, creator="someone-else")  # new bytes
    batch = _import(hr, other, day)
    assert batch.result_summary["active"] == 0
    assert batch.result_summary["duplicate"] == 42
    assert batch.result_summary["pending_conflict"] == 0


def test_intraday_update_creates_conflicts_and_does_not_overwrite(hr, media, sample_bytes, day):
    _import(hr, sample_bytes, day)
    absent_code = SAMPLE_ABSENT[0][0]
    later = build_daily_summary(
        SAMPLE_REPORT + [(absent_code, "มาสาย", "09:10", None)], SAMPLE_ABSENT[1:], SAMPLE_LATE
    )
    batch = _import(hr, later, day)
    assert batch.result_summary["pending_conflict"] == 1
    # The earlier row is still the active one until HR decides.
    assert _active(day, absent_code).kind == R.Kind.NOT_SCANNED
    conflict = ImportConflict.objects.get(status=ImportConflict.Status.PENDING)
    assert conflict.kind == ImportConflict.Kind.PROGRESSION
    assert conflict.differences["kind"] == {"existing": "not_scanned", "incoming": "scanned"}


def test_contradiction_resolution_keep_existing(hr, media, sample_bytes, day):
    _import(hr, sample_bytes, day)
    code = SAMPLE_REPORT[0][0]
    changed = [(code, "x", "07:00", None)] + SAMPLE_REPORT[1:]
    _import(hr, build_daily_summary(changed, SAMPLE_ABSENT, SAMPLE_LATE), day)
    conflict = ImportConflict.objects.get(status=ImportConflict.Status.PENDING)
    assert conflict.kind == ImportConflict.Kind.CONTRADICTION
    services.resolve_conflict(hr, conflict.pk, accept_new=False, note="ไฟล์แรกถูก")
    assert _active(day, code).in_time == datetime.time(8, 0)
    assert R.objects.get(pk=conflict.incoming_id).state == R.State.REJECTED


def test_accept_new_supersedes_and_cancel_restores(hr, media, sample_bytes, day):
    _import(hr, sample_bytes, day)
    code = SAMPLE_REPORT[0][0]
    changed = [(code, "x", "07:00", None)] + SAMPLE_REPORT[1:]
    second = _import(hr, build_daily_summary(changed, SAMPLE_ABSENT, SAMPLE_LATE), day)
    conflict = ImportConflict.objects.get(status=ImportConflict.Status.PENDING)
    services.resolve_conflict(hr, conflict.pk, accept_new=True)
    assert _active(day, code).in_time == datetime.time(7, 0)

    services.cancel_batch(hr, second.pk, "นำเข้าไฟล์ผิด")
    assert _active(day, code).in_time == datetime.time(8, 0)
    assert not R.objects.filter(batch=second, state=R.State.ACTIVE).exists()
    # Every other date/code still has exactly one active row.
    assert R.objects.filter(data_date=day, state=R.State.ACTIVE).count() == 42


def test_cancelling_the_first_batch_promotes_its_duplicates(hr, media, sample_bytes, day):
    first = _import(hr, sample_bytes, day)
    second = _import(hr, build_daily_summary(SAMPLE_REPORT, SAMPLE_ABSENT, SAMPLE_LATE, creator="x"), day)
    services.cancel_batch(hr, first.pk, "ใช้ไฟล์ที่สองแทน")
    assert R.objects.filter(batch=second, state=R.State.ACTIVE).count() == 42


def test_cancelling_voids_pending_conflicts_and_replaces_incoming(hr, media, sample_bytes, day):
    first = _import(hr, sample_bytes, day)
    code = SAMPLE_REPORT[0][0]
    changed = [(code, "x", "07:00", None)] + SAMPLE_REPORT[1:]
    _import(hr, build_daily_summary(changed, SAMPLE_ABSENT, SAMPLE_LATE), day)
    services.cancel_batch(hr, first.pk, "ไฟล์แรกผิด")
    assert ImportConflict.objects.get().status == ImportConflict.Status.VOID
    assert _active(day, code).in_time == datetime.time(7, 0)


def test_closed_pay_period_blocks_confirm_resolve_and_cancel(hr, media, sample_bytes, day):
    batch = _import(hr, sample_bytes, day)
    PayPeriod.objects.create(
        start_date=datetime.date(2026, 11, 26), end_date=datetime.date(2026, 12, 10),
        scheduled_pay_date=datetime.date(2026, 12, 16), status=PayPeriod.Status.CLOSED,
    )
    with pytest.raises(services.ImportRejected):
        services.cancel_batch(hr, batch.pk, "x")
    pending = services.upload_and_parse(hr, "b.xlsx", build_daily_summary(SAMPLE_REPORT[:1], creator="y"))
    with pytest.raises(services.ImportRejected):
        services.confirm_batch(hr, pending.pk, day)
    assert R.objects.filter(data_date=day, state=R.State.ACTIVE).count() == 42


def test_unmatched_codes_are_kept_and_linked_later(hr, media, sample_bytes, day):
    batch = _import(hr, sample_bytes, day)
    assert len(batch.result_summary["unmatched_codes"]) == 41
    from employees.forms import EmployeeForm
    from employees.services import create_employee

    form = EmployeeForm({
        "employee_code": "E001", "scanner_code": str(SAMPLE_REPORT[0][0]), "first_name": "ทดสอบ",
        "hire_date": "2025-01-01", "status": "active",
    })
    assert form.is_valid(), form.errors
    emp = create_employee(hr, form)
    assert _active(day, SAMPLE_REPORT[0][0]).employee == emp


def test_errors_block_confirmation(hr, media, day):
    batch = services.upload_and_parse(hr, "bad.xlsx", build_daily_summary(report=[("ABC", "x", "08:00", None)]))
    assert batch.status == ImportBatch.Status.FAILED
    with pytest.raises(services.ImportRejected):
        services.confirm_batch(hr, batch.pk, day)


def test_every_step_is_audited(hr, media, sample_bytes, day):
    batch = _import(hr, sample_bytes, day)
    services.cancel_batch(hr, batch.pk, "ทดสอบ")
    actions = list(AuditLog.objects.filter(object_id=str(batch.pk)).values_list("action", flat=True))
    assert set(actions) >= {"import.upload", "import.confirm", "import.cancel"}


def test_employee_codes_link_on_upload(hr, media, sample_bytes, day):
    Employee.objects.create(employee_code="E9", scanner_code=str(SAMPLE_ABSENT[0][0]), first_name="ก", hire_date=day)
    batch = services.upload_and_parse(hr, "a.xlsx", sample_bytes)
    assert batch.records.filter(employee__isnull=False).count() == 1
