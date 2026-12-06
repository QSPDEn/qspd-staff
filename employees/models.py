from django.conf import settings
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q

scanner_code_validator = RegexValidator(r"^\d{1,20}$", "รหัสเครื่องสแกนต้องเป็นตัวเลขเท่านั้น")


class Department(models.Model):
    code = models.CharField("รหัสแผนก", max_length=20, unique=True)
    name = models.CharField("ชื่อแผนก", max_length=100, unique=True)
    supervisors = models.ManyToManyField(
        settings.AUTH_USER_MODEL, blank=True, related_name="supervised_departments", verbose_name="หัวหน้างาน"
    )
    is_active = models.BooleanField("ใช้งาน", default=True)

    class Meta:
        ordering = ["name"]
        verbose_name = "แผนก"
        verbose_name_plural = "แผนก"

    def __str__(self):
        return self.name


class Position(models.Model):
    name = models.CharField("ตำแหน่ง", max_length=100, unique=True)
    is_active = models.BooleanField("ใช้งาน", default=True)

    class Meta:
        ordering = ["name"]
        verbose_name = "ตำแหน่ง"
        verbose_name_plural = "ตำแหน่ง"

    def __str__(self):
        return self.name


class EmployeeQuerySet(models.QuerySet):
    def visible_to(self, user):
        """HR sees everyone; a supervisor sees only the departments they supervise."""
        if not user.is_authenticated:
            return self.none()
        if user.has_perm("employees.view_all_employees"):
            return self
        if user.has_perm("employees.view_employee"):
            return self.filter(department__supervisors=user).distinct()
        return self.none()


class Employee(models.Model):
    class Status(models.TextChoices):
        ACTIVE = "active", "ทำงานอยู่"
        TERMINATED = "terminated", "พ้นสภาพ"

    employee_code = models.CharField("รหัสพนักงาน", max_length=20, unique=True)
    scanner_code = models.CharField(
        "รหัสเครื่องสแกน", max_length=20, unique=True, null=True, blank=True,
        validators=[scanner_code_validator],
        help_text="รหัสตัวเลขที่เครื่องสแกนนิ้วใช้ ใช้จับคู่ตอนนำเข้าไฟล์",
    )
    first_name = models.CharField("ชื่อ", max_length=100)
    last_name = models.CharField("นามสกุล", max_length=100, blank=True)
    nickname = models.CharField("ชื่อเล่น", max_length=50, blank=True)
    department = models.ForeignKey(Department, on_delete=models.PROTECT, null=True, blank=True, verbose_name="แผนก")
    position = models.ForeignKey(Position, on_delete=models.PROTECT, null=True, blank=True, verbose_name="ตำแหน่ง")
    hire_date = models.DateField("วันเริ่มงาน")
    termination_date = models.DateField("วันสิ้นสุดงาน", null=True, blank=True)
    status = models.CharField("สถานะ", max_length=20, choices=Status.choices, default=Status.ACTIVE)
    line_user_id = models.CharField("LINE user id", max_length=64, unique=True, null=True, blank=True)
    note = models.TextField("หมายเหตุ", blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    objects = EmployeeQuerySet.as_manager()

    class Meta:
        ordering = ["employee_code"]
        verbose_name = "พนักงาน"
        verbose_name_plural = "พนักงาน"
        permissions = [("view_all_employees", "ดูพนักงานทุกแผนก")]
        constraints = [
            models.CheckConstraint(
                condition=Q(termination_date__isnull=True) | Q(termination_date__gte=models.F("hire_date")),
                name="employee_termination_after_hire",
            ),
            models.CheckConstraint(
                condition=~Q(status="terminated") | Q(termination_date__isnull=False),
                name="employee_terminated_has_date",
            ),
        ]

    def __str__(self):
        return f"{self.employee_code} {self.full_name}"

    @property
    def full_name(self):
        return f"{self.first_name} {self.last_name}".strip()

    def is_employed_on(self, day):
        if day < self.hire_date:
            return False
        return self.termination_date is None or day <= self.termination_date
