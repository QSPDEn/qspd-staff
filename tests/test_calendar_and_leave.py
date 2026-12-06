import datetime
from decimal import Decimal

import pytest
from django.urls import reverse

from company_calendar import services as cal
from company_calendar.models import Holiday, WeeklyRestDay
from core.models import AuditLog
from employees.models import Department, Employee
from leave import services
from leave.forms import LeaveRequestForm
from leave.models import LeaveRequest, LeaveType
from payroll.models import PayPeriod

pytestmark = pytest.mark.django_db
D = datetime.date


@pytest.fixture
def emp(db):
    dept = Department.objects.create(code="OF", name="ออฟฟิศ")
    return Employee.objects.create(employee_code="E1", scanner_code="25500001", first_name="ทดสอบ",
                                   department=dept, hire_date=D(2024, 1, 1))


def _req(actor, emp, code, start, end, **extra):
    form = LeaveRequestForm(dict({"employee": emp.pk, "leave_type": LeaveType.objects.get(code=code).pk,
                                  "start_date": start, "end_date": end, "evidence": "none"}, **extra), user=actor)
    assert form.is_valid(), form.errors
    return services.create_request(actor, form)


def test_seeded_types_separate_leave_from_pay():
    sick = LeaveType.objects.get(code="sick")
    assert sick.yearly_paid_days == 30 and sick.event_max_days is None  # sick leave is never capped at 30
    assert not LeaveType.objects.filter(category=LeaveType.Category.COMPANY).exists()


def test_pay_date_moves_one_day_only_for_announced_holiday(hr):
    assert cal.pay_date_for(D(2027, 1, 1)) == (D(2027, 1, 1), [])
    Holiday.objects.create(date=D(2027, 1, 1), name="วันขึ้นปีใหม่")
    day, notes = cal.pay_date_for(D(2027, 1, 1))
    assert day == D(2026, 12, 31) and notes
    WeeklyRestDay.objects.create(weekday=6)
    assert cal.pay_date_for(D(2026, 8, 16))[0] == D(2026, 8, 15)  # Sunday -> Saturday (confirmed 6 Dec 2026)
    Holiday.objects.create(date=D(2026, 11, 30), name="ทดสอบ")
    assert cal.pay_date_for(D(2026, 12, 1))[0] == D(2026, 12, 1)
    Holiday.objects.create(date=D(2026, 12, 1), name="ทดสอบ 2")
    assert cal.pay_date_for(D(2026, 12, 1))[0] == D(2026, 11, 28)  # keeps moving back past the Sunday 29th


def test_working_days_skip_holidays_and_rest_days():
    WeeklyRestDay.objects.create(weekday=6)
    Holiday.objects.create(date=D(2026, 12, 10), name="วันรัฐธรรมนูญ")
    assert len(cal.working_days(D(2026, 12, 7), D(2026, 12, 13))) == 5


def test_sick_over_30_days_is_allowed_but_shown_over_cap(hr, emp):
    for start in (D(2026, 1, 5), D(2026, 3, 2)):
        r = _req(hr, emp, "sick", start, start + datetime.timedelta(days=19), evidence="provided")
        services.decide(hr, r.pk, True)
    row = next(r for r in services.balances(emp, D(2026, 6, 1))["rows"] if r["type"].code == "sick")
    assert row["used"] == 40 and row["paid_left"] == 0 and row["over_cap"] == 10


def test_work_related_sickness_not_counted_against_paid_sick_days(hr, emp):
    r = _req(hr, emp, "sick", D(2026, 6, 1), D(2026, 6, 3), work_related="on")
    services.decide(hr, r.pk, True)
    row = next(r for r in services.balances(emp, D(2026, 6, 1))["rows"] if r["type"].code == "sick")
    assert row["used"] == 0 and row["work_related"] == 3


def test_long_sick_leave_without_certificate_warns_but_is_not_rejected(hr, emp):
    r = _req(hr, emp, "sick", D(2026, 6, 1), D(2026, 6, 3))
    assert r.status == LeaveRequest.Status.PENDING
    assert any("ใบรับรองแพทย์" in w for w in services.warnings_for(r))


def test_overlap_and_closed_period_rejected(hr, emp):
    _req(hr, emp, "business", D(2026, 6, 1), D(2026, 6, 2))
    with pytest.raises(services.LeaveRejected):
        _req(hr, emp, "sick", D(2026, 6, 2), D(2026, 6, 2))
    PayPeriod.objects.create(start_date=D(2026, 5, 11), end_date=D(2026, 5, 25), scheduled_pay_date=D(2026, 6, 1),
                             status=PayPeriod.Status.CLOSED)
    with pytest.raises(services.LeaveRejected):
        _req(hr, emp, "sick", D(2026, 5, 20), D(2026, 5, 20))


def test_annual_leave_before_one_year_waits_for_formula(hr, emp):
    emp.hire_date = D(2026, 3, 1)
    emp.save()
    row = next(r for r in services.balances(emp, D(2026, 12, 6))["rows"] if r["type"].code == "annual")
    assert row["cap"] is None and "รอยืนยัน" in row["note"]


def test_supervisor_limited_to_own_department(supervisor, emp):
    with pytest.raises(services.LeaveRejected):
        form = LeaveRequestForm({"employee": emp.pk, "leave_type": LeaveType.objects.get(code="sick").pk,
                                 "start_date": D(2026, 6, 1), "end_date": D(2026, 6, 1), "evidence": "none"},
                                user=supervisor)
        if not form.is_valid():
            raise services.LeaveRejected("employee not selectable")
        services.create_request(supervisor, form)
    emp.department.supervisors.add(supervisor)
    r = _req(supervisor, emp, "sick", D(2026, 6, 1), D(2026, 6, 1))
    assert services.decide(supervisor, r.pk, True).status == LeaveRequest.Status.APPROVED  # confirmed 6 Dec 2026


def test_every_change_audited_and_pages_render(client, hr, emp):
    r = _req(hr, emp, "business", D(2026, 6, 1), D(2026, 6, 1))
    services.decide(hr, r.pk, True)
    services.cancel(hr, r.pk, "ยื่นผิดวัน")
    assert list(AuditLog.objects.filter(object_type="leave.leaverequest").values_list("action", flat=True).order_by("pk")) \
        == ["leave.create", "leave.approve", "leave.cancel"]
    client.force_login(hr)
    for url in [reverse("leave:list") + "?status=all", reverse("leave:detail", args=[r.pk]), reverse("leave:types"),
                reverse("leave:balance", args=[emp.pk]), reverse("company_calendar:index") + "?year=2026",
                reverse("leave:create")]:
        assert client.get(url).status_code == 200, url
    resp = client.post(reverse("company_calendar:index"), {"date": "2026-12-31", "name": "วันสิ้นปี", "kind": "traditional"})
    assert resp.status_code == 302 and Holiday.objects.filter(date=D(2026, 12, 31)).exists()
    assert AuditLog.objects.filter(action="holiday.create").exists()
    client.post(reverse("company_calendar:rest_days"), {"weekdays": ["6"]})
    assert list(WeeklyRestDay.objects.values_list("weekday", flat=True)) == [6]


def test_decimal_days_stored(hr, emp):
    r = _req(hr, emp, "business", D(2026, 6, 1), D(2026, 6, 5))
    assert r.working_days == Decimal(5)


def test_leave_year_runs_from_start_date(hr, emp):
    emp.hire_date = D(2025, 3, 15)
    emp.save()
    assert services.leave_year(emp, D(2026, 3, 14)) == (1, D(2025, 3, 15), D(2026, 3, 14))
    assert services.leave_year(emp, D(2026, 3, 15)) == (2, D(2026, 3, 15), D(2027, 3, 14))
    r = _req(hr, emp, "sick", D(2026, 3, 9), D(2026, 3, 20))  # spans two leave years
    services.decide(hr, r.pk, True)
    first = next(x for x in services.balances(emp, D(2026, 1, 1))["rows"] if x["type"].code == "sick")
    second = next(x for x in services.balances(emp, D(2026, 6, 1))["rows"] if x["type"].code == "sick")
    assert first["used"] == 6 and second["used"] == 6  # no rest days configured, so every date counts
