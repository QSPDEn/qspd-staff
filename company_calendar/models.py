"""Company holidays and weekly rest days, entered by HR.

Nothing here is pre-filled: which days the company announces as holidays is company data,
so the calendar starts empty and HR adds each day.
"""

from django.conf import settings
from django.db import models

WEEKDAYS = [(0, "จันทร์"), (1, "อังคาร"), (2, "พุธ"), (3, "พฤหัสบดี"), (4, "ศุกร์"), (5, "เสาร์"), (6, "อาทิตย์")]


class Holiday(models.Model):
    class Kind(models.TextChoices):
        TRADITIONAL = "traditional", "วันหยุดตามประเพณีที่บริษัทประกาศ"
        COMPANY = "company", "วันหยุดพิเศษของบริษัท"

    date = models.DateField("วันที่", unique=True)
    name = models.CharField("ชื่อวันหยุด", max_length=120)
    kind = models.CharField("ประเภท", max_length=20, choices=Kind.choices, default=Kind.TRADITIONAL)
    note = models.CharField("หมายเหตุ", max_length=255, blank=True)
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.PROTECT, related_name="+")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["date"]
        verbose_name = "วันหยุด"
        verbose_name_plural = "วันหยุด"

    def __str__(self):
        return f"{self.date:%d/%m/%Y} {self.name}"


class WeeklyRestDay(models.Model):
    weekday = models.PositiveSmallIntegerField("วันหยุดประจำสัปดาห์", choices=WEEKDAYS, unique=True)

    class Meta:
        ordering = ["weekday"]
        verbose_name = "วันหยุดประจำสัปดาห์"
        verbose_name_plural = "วันหยุดประจำสัปดาห์"

    def __str__(self):
        return self.get_weekday_display()
