"""Leave request workflow and paid-day balances. Every write is audited."""

import datetime
from decimal import Decimal

from django.db import transaction
from django.utils import timezone

from company_calendar.services import working_days
from core import audit
from employees.models import Employee
from payroll.models import PayPeriod

from .models import LeaveRequest, LeaveType


class LeaveRejected(Exception):
    pass


def _check_locked(start, end):
    closed = PayPeriod.objects.filter(status=PayPeriod.Status.CLOSED, start_date__lte=end, end_date__gte=start)
    if closed.exists():
        raise LeaveRejected(f"ช่วงวันลาทับงวดค่าจ้างที่ปิดแล้ว ({closed.first()}) แก้ไขไม่ได้")


def _visible_employee(actor, employee_id):
    try:
        return Employee.objects.visible_to(actor).get(pk=employee_id)
    except Employee.DoesNotExist as exc:
        raise LeaveRejected("ไม่มีสิทธิ์จัดการใบลาของพนักงานคนนี้") from exc


def warnings_for(req):
    """Things HR should look at; none of them block the request."""
    out = []
    lt = req.leave_type
    if lt.evidence_after_days and req.working_days >= lt.evidence_after_days and req.evidence == LeaveRequest.Evidence.NONE \
            and not req.work_related:
        out.append(f"ลาตั้งแต่ {lt.evidence_after_days} วันทำงาน บริษัทขอใบรับรองแพทย์ได้ ถ้าไม่มี ให้พนักงานชี้แจง (ไม่ปฏิเสธอัตโนมัติ)")
    if lt.event_max_days and req.working_days > lt.event_max_days:
        out.append(f"เกินสิทธิ์ต่อครั้ง {lt.event_max_days} วัน")
    if lt.needs_hr_decision:
        out.append("ไม่ใช่สิทธิ์อัตโนมัติ HR ต้องพิจารณาตามหลักเกณฑ์")
    if lt.open_questions:
        out.append(f"กติกาที่ยังรอยืนยัน: {lt.open_questions}")
    return out


@transaction.atomic
def create_request(actor, form):
    data = form.cleaned_data
    employee = _visible_employee(actor, data["employee"].pk)
    start, end = data["start_date"], data["end_date"]
    if not (employee.is_employed_on(start) and employee.is_employed_on(end)):
        raise LeaveRejected("วันลาอยู่นอกช่วงวันเริ่มงาน/วันสิ้นสุดงานของพนักงาน")
    _check_locked(start, end)
    Employee.objects.select_for_update().get(pk=employee.pk)  # serialise overlap checks per employee
    overlap = LeaveRequest.objects.holding_days().filter(employee=employee, start_date__lte=end, end_date__gte=start)
    if overlap.exists():
        raise LeaveRejected(f"ทับกับใบลาเดิม: {overlap.first()}")
    days = working_days(start, end)
    if not days:
        raise LeaveRejected("ช่วงที่เลือกไม่มีวันทำงานตามปฏิทินบริษัท")
    req = form.save(commit=False)
    req.employee = employee
    req.working_days = Decimal(len(days))
    req.requested_by = actor
    req.save()
    audit.record(actor, "leave.create", req, after=audit.snapshot(req))
    return req


@transaction.atomic
def decide(actor, request_id, approve, note=""):
    req = LeaveRequest.objects.select_for_update().get(pk=request_id)
    _visible_employee(actor, req.employee_id)
    if req.status != LeaveRequest.Status.PENDING:
        raise LeaveRejected("ใบลานี้ไม่ได้อยู่ในสถานะรออนุมัติ")
    if req.requested_by_id == actor.pk and not actor.has_perm("leave.view_all_leave"):
        raise LeaveRejected("หัวหน้างานอนุมัติใบลาที่ตัวเองยื่นไม่ได้")
    _check_locked(req.start_date, req.end_date)
    before = audit.snapshot(req)
    req.status = LeaveRequest.Status.APPROVED if approve else LeaveRequest.Status.REJECTED
    req.decided_by, req.decided_at, req.decision_note = actor, timezone.now(), note
    req.save()
    audit.record(actor, "leave.approve" if approve else "leave.reject", req, before=before, after=audit.snapshot(req))
    return req


@transaction.atomic
def cancel(actor, request_id, note):
    req = LeaveRequest.objects.select_for_update().get(pk=request_id)
    _visible_employee(actor, req.employee_id)
    if req.status not in (LeaveRequest.Status.PENDING, LeaveRequest.Status.APPROVED):
        raise LeaveRejected("ยกเลิกได้เฉพาะใบลาที่รออนุมัติหรืออนุมัติแล้ว")
    _check_locked(req.start_date, req.end_date)
    before = audit.snapshot(req)
    req.status = LeaveRequest.Status.CANCELLED
    req.decision_note = note
    req.save()
    audit.record(actor, "leave.cancel", req, before=before, after=audit.snapshot(req), note=note)
    return req


def _days_in_year(req, year):
    start = max(req.start_date, datetime.date(year, 1, 1))
    end = min(req.end_date, datetime.date(year, 12, 31))
    return Decimal(len(working_days(start, end))) if start <= end else Decimal(0)


def balances(employee, year, today=None):
    """Per leave type: days taken (approved) in the calendar year and paid days left.

    Days over the paid cap are shown, never blocked: the user's rule is that the cap limits
    pay, not leave. The leave year basis is still open, so this uses the calendar year.
    """
    today = today or datetime.date.today()
    reqs = list(LeaveRequest.objects.filter(employee=employee, status=LeaveRequest.Status.APPROVED,
                                            start_date__lte=datetime.date(year, 12, 31),
                                            end_date__gte=datetime.date(year, 1, 1)).select_related("leave_type"))
    pending = list(LeaveRequest.objects.filter(employee=employee, status=LeaveRequest.Status.PENDING,
                                               start_date__lte=datetime.date(year, 12, 31),
                                               end_date__gte=datetime.date(year, 1, 1)).select_related("leave_type"))
    rows = []
    for lt in LeaveType.objects.filter(is_active=True):
        counted = [r for r in reqs if r.leave_type_id == lt.pk and not r.work_related]
        used = sum((_days_in_year(r, year) for r in counted), Decimal(0))
        work_related = sum((_days_in_year(r, year) for r in reqs if r.leave_type_id == lt.pk and r.work_related), Decimal(0))
        waiting = sum((_days_in_year(r, year) for r in pending if r.leave_type_id == lt.pk), Decimal(0))
        cap, note = lt.yearly_paid_days, ""
        if lt.code == "annual":
            anniversary = _add_year(employee.hire_date)
            if anniversary > today:
                cap, note = None, f"ยังทำงานไม่ครบ 1 ปี (ครบ {anniversary:%d/%m/%Y}) สูตรเฉลี่ยตามสัดส่วนยังรอยืนยัน"
        row = {"type": lt, "used": used, "pending": waiting, "work_related": work_related, "cap": cap, "note": note,
               "paid_left": None, "over_cap": None}
        if cap is not None:
            row["paid_left"] = max(cap - used, Decimal(0))
            row["over_cap"] = max(used - cap, Decimal(0))
        rows.append(row)
    return rows


def _add_year(day):
    try:
        return day.replace(year=day.year + 1)
    except ValueError:  # 29 Feb
        return day.replace(year=day.year + 1, day=28)
