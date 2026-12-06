from django.contrib import admin

from .models import PayPeriod


@admin.register(PayPeriod)
class PayPeriodAdmin(admin.ModelAdmin):
    list_display = ("start_date", "end_date", "scheduled_pay_date", "actual_pay_date", "status")
    list_filter = ("status",)
