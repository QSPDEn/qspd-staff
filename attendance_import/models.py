import decimal
import hashlib
import json

from django.conf import settings
from django.db import models
from django.db.models import Q


def _plain(value):
    if hasattr(value, "isoformat"):
        return value.isoformat()
    if isinstance(value, decimal.Decimal):
        return str(value.normalize())
    return value


class SourceType(models.TextChoices):
    DAILY_SUMMARY = "daily_summary", "ไฟล์สรุปรายวัน (Report/Absent/Late)"
    RAW_SCAN_LOG = "raw_scan_log", "ไฟล์บันทึกการสแกนดิบ"
    ATTENDANCE_REPORT = "attendance_report", "รายงานเข้าออกจากโปรแกรมเครื่องสแกน"


class ImportFile(models.Model):
    """One uploaded file. SHA-256 is unique: the same bytes can never be imported twice."""

    sha256 = models.CharField(max_length=64, unique=True)
    original_name = models.CharField(max_length=255)
    size = models.PositiveIntegerField()
    # The original bytes live in the database, so evidence survives on hosts without a persistent disk
    # and is covered by database backups. Files are capped by QSPD_MAX_IMPORT_BYTES (10 MB default).
    content = models.BinaryField(editable=False, default=bytes)
    uploaded_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="+")
    uploaded_at = models.DateTimeField(auto_now_add=True)
    file_metadata = models.JSONField(default=dict, blank=True)
    observations = models.JSONField(default=list, blank=True)

    def __str__(self):
        return self.original_name


class ImportBatch(models.Model):
    class Status(models.TextChoices):
        PARSED = "parsed", "รอตรวจและยืนยันวันที่"
        CONFIRMED = "confirmed", "ยืนยันแล้ว"
        CANCELLED = "cancelled", "ยกเลิกแล้ว"
        FAILED = "failed", "อ่านไฟล์ไม่ผ่าน"

    file = models.OneToOneField(ImportFile, on_delete=models.PROTECT, related_name="batch")
    source_type = models.CharField(max_length=20, choices=SourceType.choices)
    status = models.CharField(max_length=20, choices=Status.choices)
    suggested_date = models.DateField(null=True, blank=True)
    data_date = models.DateField("วันที่ของข้อมูล (HR ยืนยัน)", null=True, blank=True, db_index=True)
    # A report file carries its own dates per row; the range is recorded for display and locking checks.
    date_from = models.DateField(null=True, blank=True)
    date_to = models.DateField(null=True, blank=True)
    errors = models.JSONField(default=list, blank=True)
    warnings = models.JSONField(default=list, blank=True)
    sheet_counts = models.JSONField(default=dict, blank=True)
    result_summary = models.JSONField(default=dict, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    confirmed_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT, related_name="+"
    )
    confirmed_at = models.DateTimeField(null=True, blank=True)
    cancelled_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT, related_name="+"
    )
    cancelled_at = models.DateTimeField(null=True, blank=True)
    cancel_reason = models.TextField(blank=True)

    class Meta:
        ordering = ["-created_at"]
        verbose_name = "ชุดนำเข้า"
        verbose_name_plural = "ชุดนำเข้า"
        permissions = [
            ("confirm_importbatch", "ยืนยันชุดนำเข้า"),
            ("cancel_importbatch", "ยกเลิกชุดนำเข้า"),
        ]

    def __str__(self):
        return f"#{self.pk} {self.file.original_name}"


class DailySummaryRecord(models.Model):
    """One row exactly as a daily summary file states it.

    These rows are a separate source type from raw scan events and are never turned into scans.
    At most one ACTIVE row exists per (date, scanner code, group); everything else is kept with
    a state that explains why it is not active, so nothing is overwritten silently.
    """

    class Kind(models.TextChoices):
        SCANNED = "scanned", "สแกนแล้ว"
        NOT_SCANNED = "not_scanned", "ยังไม่สแกน"
        LATE = "late", "สายตามรายงาน"
        REPORT_DAY = "report_day", "รายงานเข้าออกรายวัน"

    class Group(models.TextChoices):
        PRESENCE = "presence", "การสแกน"
        LATE = "late", "สาย"
        REPORT = "report_day", "รายงานเข้าออก"

    class State(models.TextChoices):
        STAGED = "staged", "รอยืนยัน"
        ACTIVE = "active", "ใช้งาน"
        DUPLICATE = "duplicate", "ซ้ำกับข้อมูลเดิม"
        PENDING_CONFLICT = "pending_conflict", "ขัดแย้ง รอ HR ตัดสิน"
        SUPERSEDED = "superseded", "ถูกแทนด้วยข้อมูลใหม่"
        REJECTED = "rejected", "HR เลือกคงข้อมูลเดิม"
        CANCELLED = "cancelled", "ชุดนำเข้าถูกยกเลิก"

    batch = models.ForeignKey(ImportBatch, on_delete=models.PROTECT, related_name="records")
    sheet = models.CharField(max_length=20)
    row_number = models.PositiveIntegerField()
    kind = models.CharField(max_length=20, choices=Kind.choices)
    group = models.CharField(max_length=20, choices=Group.choices)
    scanner_code = models.CharField(max_length=20, db_index=True)
    employee = models.ForeignKey(
        "employees.Employee", null=True, blank=True, on_delete=models.PROTECT, related_name="daily_summary_records"
    )
    data_date = models.DateField(null=True, blank=True)
    name_raw = models.CharField(max_length=255, blank=True)
    name_clean = models.CharField(max_length=255, blank=True)
    name_truncated = models.BooleanField(default=False)
    in_time = models.TimeField(null=True, blank=True)
    out_time = models.TimeField(null=True, blank=True)
    late_minutes = models.PositiveIntegerField(null=True, blank=True)
    late_raw = models.CharField(max_length=50, blank=True)
    department_text = models.CharField(max_length=100, blank=True)
    shift_label = models.CharField(max_length=20, blank=True)
    # Figures from the scanner software's attendance report, stored as stated (never recomputed).
    scheduled_in = models.TimeField(null=True, blank=True)
    scheduled_out = models.TimeField(null=True, blank=True)
    early_minutes = models.PositiveIntegerField(null=True, blank=True)
    ot_minutes = models.PositiveIntegerField(null=True, blank=True)
    total_minutes = models.PositiveIntegerField(null=True, blank=True)
    actual_minutes = models.PositiveIntegerField(null=True, blank=True)
    ot_count = models.DecimalField(max_digits=6, decimal_places=2, null=True, blank=True)
    absent_flag = models.BooleanField("ขาดตามโปรแกรมเครื่องสแกน", default=False)
    other_text = models.CharField(max_length=100, blank=True)
    raw = models.JSONField(default=list)
    fingerprint = models.CharField(max_length=64, blank=True, db_index=True)
    state = models.CharField(max_length=20, choices=State.choices, default=State.STAGED)
    duplicate_of = models.ForeignKey("self", null=True, blank=True, on_delete=models.PROTECT, related_name="+")
    superseded_by = models.ForeignKey("self", null=True, blank=True, on_delete=models.PROTECT, related_name="+")

    class Meta:
        ordering = ["batch_id", "sheet", "row_number"]
        constraints = [
            models.UniqueConstraint(
                fields=["data_date", "scanner_code", "group"],
                condition=Q(state="active"),
                name="one_active_summary_record_per_day_code_group",
            ),
            models.CheckConstraint(
                condition=Q(state="staged") | Q(data_date__isnull=False),
                name="summary_record_dated_after_staging",
            ),
        ]

    # Fields that define what the file said; used for row-level duplicate detection.
    SUMMARY_VALUE_FIELDS = ("kind", "in_time", "out_time", "late_minutes")
    REPORT_VALUE_FIELDS = (
        "kind", "scheduled_in", "scheduled_out", "in_time", "out_time", "late_minutes", "early_minutes",
        "ot_minutes", "total_minutes", "actual_minutes", "ot_count", "absent_flag", "other_text",
    )

    @property
    def value_fields(self):
        return self.REPORT_VALUE_FIELDS if self.group == self.Group.REPORT else self.SUMMARY_VALUE_FIELDS

    def compute_fingerprint(self):
        payload = {
            "date": self.data_date.isoformat() if self.data_date else None,
            "group": self.group,
            "code": self.scanner_code,
            **{f: _plain(getattr(self, f)) for f in self.value_fields},
        }
        return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()

    def values(self):
        return {f: getattr(self, f) for f in self.value_fields}


class ImportConflict(models.Model):
    class Kind(models.TextChoices):
        PROGRESSION = "progression", "ข้อมูลเพิ่มขึ้นตามเวลา (เช่น ยังไม่สแกน → สแกนแล้ว)"
        CONTRADICTION = "contradiction", "ข้อมูลไม่ตรงกัน"

    class Status(models.TextChoices):
        PENDING = "pending", "รอตัดสิน"
        ACCEPTED_NEW = "accepted_new", "ใช้ข้อมูลใหม่"
        KEPT_EXISTING = "kept_existing", "คงข้อมูลเดิม"
        VOID = "void", "ไม่มีผลแล้ว (ชุดนำเข้าถูกยกเลิก)"

    existing = models.ForeignKey(DailySummaryRecord, on_delete=models.PROTECT, related_name="conflicts_as_existing")
    incoming = models.ForeignKey(DailySummaryRecord, on_delete=models.PROTECT, related_name="conflicts_as_incoming")
    kind = models.CharField(max_length=20, choices=Kind.choices)
    differences = models.JSONField(default=dict)
    status = models.CharField(max_length=20, choices=Status.choices, default=Status.PENDING, db_index=True)
    created_at = models.DateTimeField(auto_now_add=True)
    resolved_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT, related_name="+"
    )
    resolved_at = models.DateTimeField(null=True, blank=True)
    note = models.TextField(blank=True)

    class Meta:
        ordering = ["-created_at"]
        permissions = [("resolve_importconflict", "ตัดสินข้อมูลนำเข้าที่ขัดแย้ง")]


class RawScanEvent(models.Model):
    """One scan from a raw scan log. Only a raw scan log file may create these rows.

    The raw log reader waits for a sample export from the scanner (question F1a)."""

    batch = models.ForeignKey(ImportBatch, on_delete=models.PROTECT, related_name="scan_events")
    scanner_code = models.CharField(max_length=20, db_index=True)
    employee = models.ForeignKey("employees.Employee", null=True, blank=True, on_delete=models.PROTECT)
    scanned_at = models.DateTimeField()
    device_id = models.CharField(max_length=50, blank=True)
    raw = models.JSONField(default=list)
    fingerprint = models.CharField(max_length=64, db_index=True)
    is_active = models.BooleanField(default=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["fingerprint"], condition=Q(is_active=True), name="one_active_raw_scan_per_fingerprint"
            )
        ]


class AttendanceAccess(models.Model):
    """Permission holder for viewing attendance across all departments."""

    class Meta:
        managed = False
        default_permissions = ()
        permissions = [("view_all_attendance", "ดูข้อมูลเวลาทุกแผนก")]
