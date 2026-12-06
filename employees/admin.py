from django.contrib import admin

from .models import Department, Employee, Position


@admin.register(Department)
class DepartmentAdmin(admin.ModelAdmin):
    list_display = ("code", "name", "is_active")
    filter_horizontal = ("supervisors",)


@admin.register(Position)
class PositionAdmin(admin.ModelAdmin):
    list_display = ("name", "is_active")


@admin.register(Employee)
class EmployeeAdmin(admin.ModelAdmin):
    """Read-only here: employee edits go through the HR screens so they are audited."""

    list_display = ("employee_code", "scanner_code", "first_name", "last_name", "department", "status")
    search_fields = ("employee_code", "scanner_code", "first_name", "last_name")
    list_filter = ("status", "department")

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False
