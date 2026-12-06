"""Import workflow: upload -> parse (staged) -> HR confirms date -> place rows -> resolve conflicts.

Rules (confirmed with the user, 4 Dec 2026):
- The same file bytes are rejected (SHA-256, file level).
- A row identical to the active row for the same date/code/group is kept as DUPLICATE (row level).
- A row that differs becomes PENDING_CONFLICT; the active row is never overwritten silently.
- Intraday and updated same-day reports are allowed; their differences go through conflicts.
- Nothing may change for a date inside a closed pay period, including cancelling a batch.
- Daily summary rows are never converted into raw scan events.
"""

import hashlib
import os
import tempfile

from django.db import transaction
from django.db.models import Q
from django.utils import timezone

from core import audit
from employees.models import Employee
from payroll.models import is_date_locked

from .models import DailySummaryRecord, _plain, ImportBatch, ImportConflict, ImportFile, SourceType
from .parsers import attendance_report, daily_summary

R = DailySummaryRecord


class ImportRejected(Exception):
    pass


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


@transaction.atomic
def upload_and_parse(actor, filename, data):
    digest = _sha256(data)
    existing = ImportFile.objects.filter(sha256=digest).select_related("batch").first()
    if existing is not None:
        raise ImportRejected(
            f"ไฟล์นี้เคยนำเข้าแล้ว (ชุด #{existing.batch.pk} ชื่อไฟล์ {existing.original_name}) จึงไม่นำเข้าซ้ำ"
        )

    ext = ".xls" if data[:4] == b"\xd0\xcf\x11\xe0" else ".xlsx"
    import_file = ImportFile.objects.create(sha256=digest, original_name=filename, size=len(data), uploaded_by=actor,
                                            content=data)
    # Parsers read from a path; the copy is temporary because the database holds the original.
    fd, path = tempfile.mkstemp(suffix=ext)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        return _parse_and_stage(actor, import_file, path, filename)
    finally:
        os.unlink(path)


def _parse_and_stage(actor, import_file, path, filename):
    failures = []
    try:
        return _stage_daily_summary(actor, import_file, daily_summary.parse_workbook(path, filename))
    except daily_summary.NotDailySummary as exc:
        failures.append(f"ไฟล์สรุปรายวัน: {exc}")
    try:
        return _stage_report(actor, import_file, attendance_report.parse_report(path))
    except attendance_report.NotAttendanceReport as exc:
        failures.append(f"รายงานเข้าออก: {exc}")

    batch = ImportBatch.objects.create(
        file=import_file, source_type=SourceType.DAILY_SUMMARY, status=ImportBatch.Status.FAILED,
        errors=[{"sheet": "", "row": None, "message": "ไม่รู้จักรูปแบบไฟล์ " + " / ".join(failures)}],
    )
    audit.record(actor, "import.upload_failed", batch, after={"errors": failures, "file": filename})
    return batch


def _employee_ids(codes):
    return dict(Employee.objects.filter(scanner_code__in=set(codes)).values_list("scanner_code", "pk"))


def _stage_daily_summary(actor, import_file, result):
    import_file.file_metadata = result.metadata
    import_file.observations = result.observations
    import_file.save(update_fields=["file_metadata", "observations"])

    status = ImportBatch.Status.FAILED if result.errors else ImportBatch.Status.PARSED
    batch = ImportBatch.objects.create(
        file=import_file, source_type=SourceType.DAILY_SUMMARY, status=status,
        suggested_date=result.suggested_date, errors=result.errors, warnings=result.warnings,
        sheet_counts=result.sheet_counts,
    )
    if not result.errors:
        employees = _employee_ids(r.scanner_code for r in result.rows)
        R.objects.bulk_create([
            R(
                batch=batch, sheet=r.sheet, row_number=r.row_number, kind=r.kind,
                group=R.Group.LATE if r.kind == daily_summary.KIND_LATE else R.Group.PRESENCE,
                scanner_code=r.scanner_code, employee_id=employees.get(r.scanner_code),
                name_raw=r.name_raw, name_clean=r.name_clean, name_truncated=r.name_truncated,
                in_time=r.in_time, out_time=r.out_time, late_minutes=r.late_minutes, late_raw=r.late_raw,
                department_text=r.department_text, shift_label=r.shift_label, raw=r.raw,
            )
            for r in result.rows
        ])
    audit.record(actor, "import.upload", batch, after={
        "file": import_file.original_name, "sha256": import_file.sha256, "source_type": batch.source_type,
        "status": status, "sheet_counts": result.sheet_counts, "errors": len(result.errors),
    })
    return batch


def _stage_report(actor, import_file, result):
    import_file.file_metadata = result.metadata
    import_file.observations = result.observations
    import_file.save(update_fields=["file_metadata", "observations"])

    status = ImportBatch.Status.FAILED if result.errors else ImportBatch.Status.PARSED
    batch = ImportBatch.objects.create(
        file=import_file, source_type=SourceType.ATTENDANCE_REPORT, status=status,
        errors=result.errors, warnings=result.warnings, date_from=result.date_from, date_to=result.date_to,
        sheet_counts={"rows": len(result.rows)},
    )
    if not result.errors:
        employees = _employee_ids(r.scanner_code for r in result.rows)
        R.objects.bulk_create([
            R(
                batch=batch, sheet="", row_number=r.row_number, kind=R.Kind.REPORT_DAY, group=R.Group.REPORT,
                scanner_code=r.scanner_code, employee_id=employees.get(r.scanner_code), data_date=r.date,
                name_raw=r.name_raw, name_clean=r.name_clean, name_truncated=r.name_truncated,
                scheduled_in=r.scheduled_in, scheduled_out=r.scheduled_out, in_time=r.in_time, out_time=r.out_time,
                late_minutes=r.late_minutes, early_minutes=r.early_minutes, ot_minutes=r.ot_minutes,
                total_minutes=r.total_minutes, actual_minutes=r.actual_minutes, ot_count=r.ot_count,
                absent_flag=r.absent_flag, other_text=r.other_text, raw=r.raw,
            )
            for r in result.rows
        ], batch_size=1000)
    audit.record(actor, "import.upload", batch, after={
        "file": import_file.original_name, "sha256": import_file.sha256, "source_type": batch.source_type,
        "status": status, "rows": len(result.rows), "errors": len(result.errors),
        "date_from": result.date_from.isoformat() if result.date_from else None,
        "date_to": result.date_to.isoformat() if result.date_to else None,
    })
    return batch


def _differences(existing, incoming):
    out = {}
    for f in existing.value_fields:
        a, b = getattr(existing, f), getattr(incoming, f)
        if a != b:
            out[f] = {"existing": _plain(a), "incoming": _plain(b)}
    return out


def _classify(existing, incoming):
    """Progression = the later report only adds information to the earlier one."""
    if existing.group == R.Group.PRESENCE:
        if existing.kind == R.Kind.NOT_SCANNED and incoming.kind == R.Kind.SCANNED:
            return ImportConflict.Kind.PROGRESSION
        if (existing.kind == incoming.kind == R.Kind.SCANNED and existing.in_time == incoming.in_time
                and existing.out_time is None and incoming.out_time is not None):
            return ImportConflict.Kind.PROGRESSION
    return ImportConflict.Kind.CONTRADICTION


def _place(record):
    """Give a dated record its state relative to the current active row. Caller holds the lock."""
    active = (R.objects.select_for_update()
              .filter(data_date=record.data_date, scanner_code=record.scanner_code, group=record.group, state=R.State.ACTIVE)
              .exclude(pk=record.pk).first())
    record.duplicate_of = None
    if active is None:
        record.state = R.State.ACTIVE
    elif active.fingerprint == record.fingerprint:
        record.state = R.State.DUPLICATE
        record.duplicate_of = active
    else:
        record.state = R.State.PENDING_CONFLICT
        ImportConflict.objects.create(
            existing=active, incoming=record, kind=_classify(active, record), differences=_differences(active, record)
        )
    record.save(update_fields=["state", "duplicate_of"])
    return record.state


def _locked_dates(dates):
    return sorted(d for d in set(dates) if d is not None and is_date_locked(d))


@transaction.atomic
def confirm_batch(actor, batch_id, data_date=None):
    """Daily summary: HR supplies the date. Attendance report: each row carries its own date."""
    batch = ImportBatch.objects.select_for_update().get(pk=batch_id)
    if batch.status != ImportBatch.Status.PARSED:
        raise ImportRejected("ยืนยันได้เฉพาะชุดที่อ่านไฟล์ผ่านและยังไม่ยืนยัน")
    is_report = batch.source_type == SourceType.ATTENDANCE_REPORT
    if not is_report and data_date is None:
        raise ImportRejected("ต้องระบุวันที่ของข้อมูล")

    if is_report:
        locked = _locked_dates(batch.records.values_list("data_date", flat=True).distinct())
    else:
        locked = _locked_dates([data_date])
    if locked:
        raise ImportRejected(
            "มีวันที่อยู่ในงวดค่าจ้างที่ปิดแล้ว จึงนำเข้าไม่ได้: " + ", ".join(d.strftime("%d/%m/%Y") for d in locked[:10])
        )

    counts = {state: 0 for state in R.State.values}
    for record in batch.records.order_by("data_date", "sheet", "row_number"):
        if not is_report:
            record.data_date = data_date
        record.fingerprint = record.compute_fingerprint()
        record.save(update_fields=["data_date", "fingerprint"])
        counts[_place(record)] += 1

    summary = {
        "active": counts[R.State.ACTIVE],
        "duplicate": counts[R.State.DUPLICATE],
        "pending_conflict": counts[R.State.PENDING_CONFLICT],
        "unmatched_codes": sorted(set(batch.records.filter(employee__isnull=True).values_list("scanner_code", flat=True))),
    }
    if not is_report:
        previous_codes = set(
            R.objects.filter(data_date=data_date, state=R.State.ACTIVE, group=R.Group.PRESENCE)
            .exclude(batch=batch).values_list("scanner_code", flat=True)
        )
        summary["codes_in_earlier_data_but_not_in_this_file"] = sorted(
            previous_codes - set(batch.records.values_list("scanner_code", flat=True))
        )
        batch.data_date = data_date

    batch.status = ImportBatch.Status.CONFIRMED
    batch.confirmed_by = actor
    batch.confirmed_at = timezone.now()
    batch.result_summary = summary
    batch.save()
    audit.record(actor, "import.confirm", batch, after={
        "data_date": data_date.isoformat() if data_date else None, **summary,
    })
    return batch


@transaction.atomic
def resolve_conflict(actor, conflict_id, accept_new, note=""):
    conflict = ImportConflict.objects.select_for_update().select_related("existing", "incoming").get(pk=conflict_id)
    if conflict.status != ImportConflict.Status.PENDING:
        raise ImportRejected("รายการนี้ตัดสินไปแล้ว")
    existing, incoming = conflict.existing, conflict.incoming
    if is_date_locked(existing.data_date):
        raise ImportRejected("วันที่นี้อยู่ในงวดค่าจ้างที่ปิดแล้ว จึงแก้ไม่ได้")

    if accept_new:
        existing.state = R.State.SUPERSEDED
        existing.superseded_by = incoming
        existing.save(update_fields=["state", "superseded_by"])
        incoming.state = R.State.ACTIVE
        incoming.save(update_fields=["state"])
        conflict.status = ImportConflict.Status.ACCEPTED_NEW
        # Other pending rows that were compared with the old row are compared again with the new one.
        for other in ImportConflict.objects.select_for_update().filter(existing=existing, status=ImportConflict.Status.PENDING):
            other.status = ImportConflict.Status.VOID
            other.note = f"เทียบใหม่กับรายการ #{incoming.pk}"
            other.save(update_fields=["status", "note"])
            _place(other.incoming)
        for dup in R.objects.select_for_update().filter(duplicate_of=existing, state=R.State.DUPLICATE):
            _place(dup)
    else:
        incoming.state = R.State.REJECTED
        incoming.save(update_fields=["state"])
        conflict.status = ImportConflict.Status.KEPT_EXISTING

    conflict.resolved_by = actor
    conflict.resolved_at = timezone.now()
    conflict.note = note
    conflict.save()
    audit.record(actor, "import.resolve_conflict", conflict, after={
        "decision": conflict.status, "existing": existing.pk, "incoming": incoming.pk, "note": note,
    })
    return conflict


@transaction.atomic
def cancel_batch(actor, batch_id, reason):
    if not reason.strip():
        raise ImportRejected("ต้องระบุเหตุผลการยกเลิก")
    batch = ImportBatch.objects.select_for_update().get(pk=batch_id)
    if batch.status == ImportBatch.Status.CANCELLED:
        raise ImportRejected("ชุดนี้ถูกยกเลิกไปแล้ว")
    if _locked_dates(batch.records.exclude(data_date=None).values_list("data_date", flat=True).distinct()):
        raise ImportRejected("ชุดนี้มีข้อมูลในงวดค่าจ้างที่ปิดแล้ว จึงยกเลิกไม่ได้")

    records = list(R.objects.select_for_update().filter(batch=batch))
    ids = {r.pk for r in records}
    to_replace = []

    pending = ImportConflict.objects.select_for_update().filter(
        Q(existing_id__in=ids) | Q(incoming_id__in=ids), status=ImportConflict.Status.PENDING
    )
    for conflict in pending:
        conflict.status = ImportConflict.Status.VOID
        conflict.note = f"ชุดนำเข้า #{batch.pk} ถูกยกเลิก"
        conflict.save(update_fields=["status", "note"])
        if conflict.incoming_id not in ids:
            to_replace.append(conflict.incoming_id)

    for record in records:
        was_active = record.state == R.State.ACTIVE
        record.state = R.State.CANCELLED
        record.save(update_fields=["state"])
        if was_active:
            # Bring back what this row had replaced, then re-place rows that depended on it.
            for prior in R.objects.select_for_update().filter(superseded_by=record, state=R.State.SUPERSEDED):
                prior.state = R.State.ACTIVE
                prior.superseded_by = None
                prior.save(update_fields=["state", "superseded_by"])
            to_replace.extend(
                R.objects.filter(duplicate_of=record, state=R.State.DUPLICATE).values_list("pk", flat=True)
            )

    replaced = 0
    for pk in to_replace:
        rec = R.objects.select_for_update().get(pk=pk)
        if rec.batch_id != batch.pk and rec.state in (R.State.DUPLICATE, R.State.PENDING_CONFLICT):
            _place(rec)
            replaced += 1

    batch.status = ImportBatch.Status.CANCELLED
    batch.cancelled_by = actor
    batch.cancelled_at = timezone.now()
    batch.cancel_reason = reason
    batch.save()
    audit.record(actor, "import.cancel", batch, after={"reason": reason, "records": len(records), "re_placed": replaced})
    return batch
