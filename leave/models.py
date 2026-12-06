"""Leave types and leave requests.

Core rule from the user: "how much leave is allowed" is separate from "how many days are paid".
A type therefore never caps how many days can be taken; it only says how many are paid.
"""

from django.conf import settings
from django.db import models
from django.db.models import Q


class LeaveType(models.Model):
    class Category(models.TextChoices):
        STATUTORY = "statutory", "ตามกฎหมาย"
        COMPANY = "company", "นโยบายบริษัท"

    code = models.CharField("รหัส", max_length=30, unique=True)
    name = models.CharField("ชื่อการลา", max_length=100)
    category = models.CharField("ที่มา", max_length=20, choices=Category.choices)
    entitlement_text = models.CharField("สิทธิ์ลา", max_length=255, help_text="ลาได้เท่าไร (ข้อความ)")
    yearly_paid_days = models.DecimalField("วันได้รับค่าจ้างต่อปี", max_digits=5, decimal_places=1, null=True, blank=True)
    event_max_days = models.DecimalField("ลาได้สูงสุดต่อครั้ง", max_digits=5, decimal_places=1, null=True, blank=True)
    event_paid_days = models.DecimalField("วันได้รับค่าจ้างต่อครั้ง", max_digits=5, decimal_places=1, null=True, blank=True)
    paid_ratio = models.DecimalField("สัดส่วนค่าจ้าง", max_digits=3, decimal_places=2, null=True, blank=True,
                                     help_text="1 = เต็ม, 0.5 = ครึ่งหนึ่ง, 0 = ไม่ได้รับ, ว่าง = ยังไม่ยืนยัน")
    evidence_after_days = models.PositiveSmallIntegerField("ขอหลักฐานได้เมื่อลาตั้งแต่ (วันทำงาน)", null=True, blank=True)
    needs_hr_decision = models.BooleanField("ไม่ใช่สิทธิ์อัตโนมัติ HR ต้องพิจารณา", default=False)
    open_questions = models.CharField("ยังรอยืนยัน", max_length=255, blank=True)
    source_note = models.CharField("ที่มาของกติกา", max_length=255, blank=True)
    is_active = models.BooleanField("ใช้งาน", default=True)
    sort_order = models.PositiveSmallIntegerField(default=100)

    class Meta:
        ordering = ["sort_order", "name"]
        verbose_name = "ประเภทการลา"
        verbose_name_plural = "ประเภทการลา"

    def __str__(self):
        return self.name


class LeaveRequestQuerySet(models.QuerySet):
    def visible_to(self, user):
        from employees.models import Employee

        return self.filter(employee__in=Employee.objects.visible_to(user))

    def holding_days(self):
        return self.filter(status__in=[LeaveRequest.Status.PENDING, LeaveRequest.Status.APPROVED])


class LeaveRequest(models.Model):
    class Status(models.TextChoices):
        PENDING = "pending", "รออนุมัติ"
        APPROVED = "approved", "อนุมัติ"
        REJECTED = "rejected", "ไม่อนุมัติ"
        CANCELLED = "cancelled", "ยกเลิก"

    class Evidence(models.TextChoices):
        NONE = "none", "ยังไม่มี"
        PROVIDED = "provided", "มีหลักฐาน (เช่น ใบรับรองแพทย์)"
        EXPLAINED = "explained", "ไม่มีหลักฐาน พนักงานชี้แจงแล้ว"

    employee = models.ForeignKey("employees.Employee", on_delete=models.PROTECT, related_name="leave_requests",
                                 verbose_name="พนักงาน")
    leave_type = models.ForeignKey(LeaveType, on_delete=models.PROTECT, verbose_name="ประเภทการลา")
    start_date = models.DateField("ตั้งแต่วันที่")
    end_date = models.DateField("ถึงวันที่")
    working_days = models.DecimalField("จำนวนวันทำงาน", max_digits=5, decimal_places=1)
    reason = models.TextField("เหตุผล", blank=True)
    work_related = models.BooleanField("เจ็บป่วยจากการทำงาน", default=False,
                                       help_text="แยกจากลาป่วยปกติ ไม่นับรวมวันลาป่วยที่ได้รับค่าจ้าง")
    evidence = models.CharField("หลักฐาน", max_length=20, choices=Evidence.choices, default=Evidence.NONE)
    evidence_note = models.CharField("รายละเอียดหลักฐาน / คำชี้แจง", max_length=255, blank=True)
    status = models.CharField("สถานะ", max_length=20, choices=Status.choices, default=Status.PENDING)
    requested_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="+")
    requested_at = models.DateTimeField(auto_now_add=True)
    decided_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
                                   related_name="+")
    decided_at = models.DateTimeField(null=True, blank=True)
    decision_note = models.CharField("หมายเหตุการพิจารณา", max_length=255, blank=True)

    objects = LeaveRequestQuerySet.as_manager()

    class Meta:
        ordering = ["-start_date", "-pk"]
        verbose_name = "ใบลา"
        verbose_name_plural = "ใบลา"
        permissions = [("decide_leaverequest", "อนุมัติ/ไม่อนุมัติใบลา"), ("view_all_leave", "ดูใบลาทุกแผนก")]
        constraints = [
            models.CheckConstraint(condition=Q(end_date__gte=models.F("start_date")), name="leave_end_after_start"),
        ]

    def __str__(self):
        return f"{self.employee} {self.leave_type} {self.start_date:%d/%m/%Y}"
