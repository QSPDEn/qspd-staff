from django.conf import settings
from django.db import models
from django.db.models import Q


class PayPeriodQuerySet(models.QuerySet):
    def closed_covering(self, day):
        return self.filter(status=PayPeriod.Status.CLOSED, start_date__lte=day, end_date__gte=day)


class PayPeriod(models.Model):
    """A pay cut-off window. Only the window and its lock state exist in phase A.

    Confirmed cut-offs: 26-10 (paid on the 16th) and 11-25 (paid on the 1st of the next month).
    Moving the pay date earlier for holidays waits for the holiday definition (question P2),
    so actual_pay_date is set by HR, not computed.
    """

    class Status(models.TextChoices):
        OPEN = "open", "เปิด"
        CLOSED = "closed", "ปิดแล้ว"

    start_date = models.DateField("ตัดยอดตั้งแต่")
    end_date = models.DateField("ตัดยอดถึง")
    scheduled_pay_date = models.DateField("วันจ่ายตามกำหนด")
    actual_pay_date = models.DateField("วันจ่ายจริง", null=True, blank=True)
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.OPEN)
    closed_at = models.DateTimeField(null=True, blank=True)
    closed_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT)

    objects = PayPeriodQuerySet.as_manager()

    class Meta:
        ordering = ["-start_date"]
        verbose_name = "งวดค่าจ้าง"
        verbose_name_plural = "งวดค่าจ้าง"
        permissions = [("close_payperiod", "ปิดงวดค่าจ้าง")]
        constraints = [
            models.UniqueConstraint(fields=["start_date", "end_date"], name="payperiod_unique_window"),
            models.CheckConstraint(condition=Q(end_date__gte=models.F("start_date")), name="payperiod_end_after_start"),
        ]

    def __str__(self):
        return f"{self.start_date:%d/%m/%Y}–{self.end_date:%d/%m/%Y}"


def is_date_locked(day):
    """True when the day falls inside a closed pay period; such data must not change."""
    return PayPeriod.objects.closed_covering(day).exists()
