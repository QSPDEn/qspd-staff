"""Role definitions. Roles are Django groups; this module is the single source of
which permissions each role carries. Groups are synced after every migrate."""

ROLE_HR = "HR"
ROLE_SUPERVISOR = "หัวหน้างาน"
ROLE_SYSTEM_ADMIN = "ผู้ดูแลระบบ"

ROLE_PERMISSIONS = {
    ROLE_HR: [
        "employees.view_employee",
        "employees.add_employee",
        "employees.change_employee",
        "employees.view_all_employees",
        "employees.view_department",
        "employees.add_department",
        "employees.change_department",
        "employees.view_position",
        "employees.add_position",
        "employees.change_position",
        "attendance_import.view_importbatch",
        "attendance_import.add_importbatch",
        "attendance_import.confirm_importbatch",
        "attendance_import.cancel_importbatch",
        "attendance_import.resolve_importconflict",
        "attendance_import.view_dailysummaryrecord",
        "attendance_import.view_all_attendance",
        "core.view_auditlog",
        "payroll.view_payperiod",
        "company_calendar.view_holiday",
        "company_calendar.add_holiday",
        "company_calendar.delete_holiday",
        "company_calendar.change_weeklyrestday",
        "leave.view_leavetype",
        "leave.view_leaverequest",
        "leave.add_leaverequest",
        "leave.change_leaverequest",
        "leave.decide_leaverequest",
        "leave.view_all_leave",
    ],
    ROLE_SUPERVISOR: [
        # Scoped to the departments the user supervises (see Employee.objects.visible_to).
        "employees.view_employee",
        "attendance_import.view_dailysummaryrecord",
        # Inferred, not yet confirmed by the user: supervisors file and decide leave for their own departments.
        "company_calendar.view_holiday",
        "leave.view_leavetype",
        "leave.view_leaverequest",
        "leave.add_leaverequest",
        "leave.decide_leaverequest",
    ],
    ROLE_SYSTEM_ADMIN: [
        "auth.view_user",
        "auth.add_user",
        "auth.change_user",
        "core.view_auditlog",
        "payroll.view_payperiod",
        "payroll.add_payperiod",
        "payroll.close_payperiod",
    ],
}


def sync_roles(**kwargs):
    from django.contrib.auth.models import Group, Permission

    for role, perm_names in ROLE_PERMISSIONS.items():
        group, _ = Group.objects.get_or_create(name=role)
        perms = []
        for name in perm_names:
            app_label, codename = name.split(".")
            try:
                perms.append(Permission.objects.get(content_type__app_label=app_label, codename=codename))
            except Permission.DoesNotExist:
                # Permissions are created per app during migrate; the final post_migrate pass fills gaps.
                continue
        group.permissions.set(perms)
