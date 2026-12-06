"""Write operations on employees. Views and imports call these so every change is audited."""

from django.db import transaction

from core import audit

from .models import Employee

TRACKED = None  # all concrete fields


@transaction.atomic
def create_employee(actor, form):
    employee = form.save()
    audit.record(actor, "employee.create", employee, after=audit.snapshot(employee))
    _link_import_records(actor, employee)
    return employee


@transaction.atomic
def update_employee(actor, employee_id, form):
    before = audit.snapshot(Employee.objects.select_for_update().get(pk=employee_id))
    employee = form.save()
    after = audit.snapshot(employee)
    changes = audit.diff(before, after)
    changes.pop("updated_at", None)
    if changes:
        audit.record(actor, "employee.update", employee, before=before, after=after)
    if "scanner_code" in changes:
        _link_import_records(actor, employee)
    return employee


def _link_import_records(actor, employee):
    """Attach imported rows that arrived before this scanner code was registered."""
    if not employee.scanner_code:
        return 0
    from attendance_import.models import DailySummaryRecord

    linked = DailySummaryRecord.objects.filter(scanner_code=employee.scanner_code, employee__isnull=True).update(
        employee=employee
    )
    if linked:
        audit.record(actor, "employee.link_import_records", employee, after={"records_linked": linked})
    return linked
