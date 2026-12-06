import datetime

import pytest
from django.db import IntegrityError
from django.urls import reverse

from core.models import AuditLog
from employees.forms import EmployeeForm
from employees.models import Department, Employee
from employees.services import update_employee
from payroll.periods import periods_for_month, window_containing

pytestmark = pytest.mark.django_db


def _emp(code, dept=None, scanner=None):
    return Employee.objects.create(
        employee_code=code, scanner_code=scanner, first_name=code, hire_date=datetime.date(2025, 1, 1), department=dept
    )


def test_supervisor_sees_only_own_departments(hr, supervisor):
    a = Department.objects.create(code="A", name="ผลิต")
    b = Department.objects.create(code="B", name="ออฟฟิศ")
    a.supervisors.add(supervisor)
    _emp("1", a), _emp("2", b)
    assert list(Employee.objects.visible_to(supervisor).values_list("employee_code", flat=True)) == ["1"]
    assert Employee.objects.visible_to(hr).count() == 2


def test_scanner_code_is_unique():
    _emp("1", scanner="25500001")
    with pytest.raises(IntegrityError):
        _emp("2", scanner="25500001")


def test_terminated_needs_date_and_date_order():
    form = EmployeeForm({"employee_code": "1", "first_name": "a", "hire_date": "2025-05-01",
                         "termination_date": "2025-04-01", "status": "terminated"})
    assert not form.is_valid()
    assert "termination_date" in form.errors
    form = EmployeeForm({"employee_code": "1", "first_name": "a", "hire_date": "2025-05-01", "status": "terminated"})
    assert not form.is_valid()


def test_update_is_audited_with_before_and_after(hr):
    emp = _emp("1")
    form = EmployeeForm({"employee_code": "1", "first_name": "ใหม่", "hire_date": "2025-01-01", "status": "active"},
                        instance=emp)
    assert form.is_valid()
    update_employee(hr, emp.pk, form)
    log = AuditLog.objects.get(action="employee.update")
    assert log.before["first_name"] == "1" and log.after["first_name"] == "ใหม่"
    with pytest.raises(RuntimeError):
        log.delete()


def test_role_access(client, hr, supervisor):
    client.force_login(supervisor)
    assert client.get(reverse("attendance_import:upload")).status_code == 403
    assert client.get(reverse("employees:create")).status_code == 403
    assert client.get(reverse("employees:list")).status_code == 200
    client.force_login(hr)
    assert client.get(reverse("attendance_import:upload")).status_code == 200
    assert client.get(reverse("employees:create")).status_code == 200


def test_upload_page_end_to_end(client, hr, media, sample_bytes, day):
    from django.core.files.uploadedfile import SimpleUploadedFile

    client.force_login(hr)
    resp = client.post(reverse("attendance_import:upload"),
                       {"file": SimpleUploadedFile("Report_04122026.xlsx", sample_bytes)})
    assert resp.status_code == 302
    batch_url = resp["Location"]
    page = client.get(batch_url)
    assert "04/12/2026" in page.content.decode()
    pk = int(batch_url.rstrip("/").split("/")[-1])
    resp = client.post(reverse("attendance_import:confirm", args=[pk]), {"data_date": "2026-12-04", "confirm": "on"})
    assert resp.status_code == 302
    daily = client.get(reverse("attendance_import:daily") + "?date=2026-12-04").content.decode()
    assert "สแกนแล้ว (32)" in daily and "ยังไม่สแกน ณ เวลาที่ออกรายงาน (9)" in daily and "สายตามรายงาน (1)" in daily
    again = client.post(reverse("attendance_import:upload"),
                        {"file": SimpleUploadedFile("copy.xlsx", sample_bytes)})
    assert "เคยนำเข้าแล้ว" in again.content.decode()


def test_pay_period_windows_follow_confirmed_cutoffs():
    assert periods_for_month(2027, 1) == [
        (datetime.date(2026, 12, 11), datetime.date(2026, 12, 25), datetime.date(2027, 1, 1)),
        (datetime.date(2026, 12, 26), datetime.date(2027, 1, 10), datetime.date(2027, 1, 16)),
    ]
    assert window_containing(datetime.date(2026, 12, 4)) == (
        datetime.date(2026, 11, 26), datetime.date(2026, 12, 10), datetime.date(2026, 12, 16))
    assert window_containing(datetime.date(2026, 12, 31)) == (
        datetime.date(2026, 12, 26), datetime.date(2027, 1, 10), datetime.date(2027, 1, 16))
    assert window_containing(datetime.date(2026, 12, 25))[2] == datetime.date(2027, 1, 1)


def test_bootstrap_admin_creates_first_user_once(db, monkeypatch):
    from django.contrib.auth import get_user_model
    from django.core.management import call_command

    User = get_user_model()
    monkeypatch.setenv("QSPD_ADMIN_USERNAME", "owner")
    monkeypatch.setenv("QSPD_ADMIN_PASSWORD", "long-enough-pass")
    call_command("bootstrap_admin")
    user = User.objects.get(username="owner")
    assert user.has_perm("employees.add_employee") and user.check_password("long-enough-pass")
    monkeypatch.setenv("QSPD_ADMIN_PASSWORD", "another-password-1")
    call_command("bootstrap_admin")
    user.refresh_from_db()
    assert user.check_password("long-enough-pass")  # never resets an existing password
