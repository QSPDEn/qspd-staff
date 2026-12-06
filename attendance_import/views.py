import datetime

from django.contrib import messages
from django.contrib.auth.decorators import login_required, permission_required
from django.core.paginator import Paginator
from django.shortcuts import get_object_or_404, redirect, render
from django.views.decorators.http import require_POST

from employees.models import Employee

from . import services
from .forms import CancelForm, ConfirmForm, ResolveForm, UploadForm
from .models import DailySummaryRecord, ImportBatch, ImportConflict

R = DailySummaryRecord


@login_required
@permission_required("attendance_import.view_importbatch", raise_exception=True)
def batch_list(request):
    page = Paginator(ImportBatch.objects.select_related("file", "file__uploaded_by"), 30).get_page(request.GET.get("page"))
    pending = ImportConflict.objects.filter(status=ImportConflict.Status.PENDING).count()
    return render(request, "attendance_import/batch_list.html", {"page": page, "pending_conflicts": pending})


@login_required
@permission_required("attendance_import.add_importbatch", raise_exception=True)
def upload(request):
    form = UploadForm(request.POST or None, request.FILES or None)
    if request.method == "POST" and form.is_valid():
        f = form.cleaned_data["file"]
        try:
            batch = services.upload_and_parse(request.user, f.name, f.read())
        except services.ImportRejected as exc:
            form.add_error("file", str(exc))
        else:
            return redirect("attendance_import:batch", pk=batch.pk)
    return render(request, "attendance_import/upload.html", {"form": form})


@login_required
@permission_required("attendance_import.view_importbatch", raise_exception=True)
def batch_detail(request, pk):
    batch = get_object_or_404(ImportBatch.objects.select_related("file"), pk=pk)
    records = batch.records.select_related("employee").order_by("sheet", "row_number")
    confirm_form = ConfirmForm(initial={"data_date": batch.suggested_date})
    return render(request, "attendance_import/batch_detail.html", {
        "batch": batch,
        "records": records,
        "unmatched": records.filter(employee__isnull=True),
        "truncated": records.filter(name_truncated=True).count(),
        "confirm_form": confirm_form,
        "cancel_form": CancelForm(),
        "conflicts": ImportConflict.objects.filter(incoming__batch=batch).select_related("existing", "incoming"),
    })


@require_POST
@login_required
@permission_required("attendance_import.confirm_importbatch", raise_exception=True)
def batch_confirm(request, pk):
    form = ConfirmForm(request.POST)
    if not form.is_valid():
        messages.error(request, "กรุณาระบุวันที่และติ๊กยืนยัน")
        return redirect("attendance_import:batch", pk=pk)
    try:
        batch = services.confirm_batch(request.user, pk, form.cleaned_data["data_date"])
    except services.ImportRejected as exc:
        messages.error(request, str(exc))
    else:
        s = batch.result_summary
        messages.success(request, f"ยืนยันแล้ว: ใช้งาน {s['active']} รายการ, ซ้ำ {s['duplicate']}, ขัดแย้งรอตัดสิน {s['pending_conflict']}")
    return redirect("attendance_import:batch", pk=pk)


@require_POST
@login_required
@permission_required("attendance_import.cancel_importbatch", raise_exception=True)
def batch_cancel(request, pk):
    form = CancelForm(request.POST)
    if not form.is_valid():
        messages.error(request, "ต้องระบุเหตุผลการยกเลิก")
        return redirect("attendance_import:batch", pk=pk)
    try:
        services.cancel_batch(request.user, pk, form.cleaned_data["reason"])
    except services.ImportRejected as exc:
        messages.error(request, str(exc))
    else:
        messages.success(request, "ยกเลิกชุดนำเข้าแล้ว")
    return redirect("attendance_import:batch", pk=pk)


@login_required
@permission_required("attendance_import.resolve_importconflict", raise_exception=True)
def conflict_list(request):
    status = request.GET.get("status", ImportConflict.Status.PENDING)
    qs = ImportConflict.objects.select_related("existing", "incoming", "existing__employee", "incoming__batch")
    if status in ImportConflict.Status.values:
        qs = qs.filter(status=status)
    page = Paginator(qs, 50).get_page(request.GET.get("page"))
    return render(request, "attendance_import/conflict_list.html", {"page": page, "status": status})


@require_POST
@login_required
@permission_required("attendance_import.resolve_importconflict", raise_exception=True)
def conflict_resolve(request, pk):
    form = ResolveForm(request.POST)
    if form.is_valid():
        try:
            services.resolve_conflict(request.user, pk, form.cleaned_data["decision"] == "new", form.cleaned_data["note"])
            messages.success(request, "บันทึกการตัดสินแล้ว")
        except services.ImportRejected as exc:
            messages.error(request, str(exc))
    return redirect("attendance_import:conflicts")


@login_required
@permission_required("attendance_import.view_dailysummaryrecord", raise_exception=True)
def daily_view(request):
    """What the confirmed daily summary files say for one date. This is not an absence report."""
    try:
        day = datetime.date.fromisoformat(request.GET.get("date", ""))
    except ValueError:
        day = R.objects.filter(state=R.State.ACTIVE).order_by("-data_date").values_list("data_date", flat=True).first()
    qs = R.objects.filter(state=R.State.ACTIVE, data_date=day).select_related("employee", "employee__department")
    if not request.user.has_perm("attendance_import.view_all_attendance"):
        qs = qs.filter(employee__in=Employee.objects.visible_to(request.user))
    return render(request, "attendance_import/daily.html", {
        "day": day,
        "scanned": qs.filter(kind=R.Kind.SCANNED).order_by("in_time"),
        "not_scanned": qs.filter(kind=R.Kind.NOT_SCANNED).order_by("scanner_code"),
        "late": qs.filter(kind=R.Kind.LATE).order_by("scanner_code"),
        "pending_conflicts": ImportConflict.objects.filter(status=ImportConflict.Status.PENDING, existing__data_date=day).count(),
    })
