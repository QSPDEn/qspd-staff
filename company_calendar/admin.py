from django.contrib import admin

from .models import Holiday, WeeklyRestDay


@admin.register(Holiday)
class HolidayAdmin(admin.ModelAdmin):
    """Read-only: holiday changes go through the HR screen so they are audited."""

    list_display = ("date", "name", "kind")

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


admin.site.register(WeeklyRestDay)
