import datetime

from django.contrib import messages
from django.contrib.auth.decorators import login_required, permission_required
from django.core.paginator import Paginator
from django.shortcuts import get_object_or_404, redirect, render
from django.views.decorators.http import require_POST

from employees.models import Employee

from . import services
from .forms import CancelForm, ConfirmForm, ReportConfirmForm, ResolveForm, UploadForm
from .models import DailySummaryRecord, ImportBatch, ImportConflict, SourceType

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
    records = batch.records.select_related("employee").order_by("data_date", "sheet", "row_number")
    is_report = batch.source_type == SourceType.ATTENDANCE_REPORT
    confirm_form = ReportConfirmForm() if is_report else ConfirmForm(initial={"data_date": batch.suggested_date})
    shown = 300
    report_stats = None
    if is_report:
        report_stats = {
            "rows": records.count(),
            "employees": records.order_by().values("scanner_code").distinct().count(),
            "dates": records.order_by().values("data_date").distinct().count(),
            "absent_flag": records.filter(absent_flag=True).count(),
            "late": records.filter(late_minutes__gt=0).count(),
            "ot": records.filter(ot_minutes__gt=0).count(),
            "other": records.exclude(other_text="").count(),
        }
    return render(request, "attendance_import/batch_detail.html", {
        "batch": batch,
        "is_report": is_report,
        "report_stats": report_stats,
        "records": records[:shown],
        "records_hidden": max(records.count() - shown, 0),
        "unmatched": records.filter(employee__isnull=True).order_by("scanner_code").values("scanner_code").distinct(),
        "truncated": records.filter(name_truncated=True).count(),
        "confirm_form": confirm_form,
        "cancel_form": CancelForm(),
        "conflicts": ImportConflict.objects.filter(incoming__batch=batch).select_related("existing", "incoming"),
    })


@require_POST
@login_required
@permission_required("attendance_import.confirm_importbatch", raise_exception=True)
def batch_confirm(request, pk):
    batch = get_object_or_404(ImportBatch, pk=pk)
    is_report = batch.source_type == SourceType.ATTENDANCE_REPORT
    form = ReportConfirmForm(request.POST) if is_report else ConfirmForm(request.POST)
    if not form.is_valid():
        messages.error(request, "กรุณาติ๊กยืนยัน" if is_report else "กรุณาระบุวันที่และติ๊กยืนยัน")
        return redirect("attendance_import:batch", pk=pk)
    try:
        batch = services.confirm_batch(request.user, pk, None if is_report else form.cleaned_data["data_date"])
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
        "report": qs.filter(kind=R.Kind.REPORT_DAY).order_by("scanner_code"),
        "scanned": qs.filter(kind=R.Kind.SCANNED).order_by("in_time"),
        "not_scanned": qs.filter(kind=R.Kind.NOT_SCANNED).order_by("scanner_code"),
        "late": qs.filter(kind=R.Kind.LATE).order_by("scanner_code"),
        "pending_conflicts": ImportConflict.objects.filter(status=ImportConflict.Status.PENDING, existing__data_date=day).count(),
    })


@login_required
@permission_required("attendance_import.view_dailysummaryrecord", raise_exception=True)
def person_view(request, code):
    """Everything the imported files say about one scanner code, newest first."""
    qs = R.objects.filter(state=R.State.ACTIVE, scanner_code=code).select_related("employee")
    if not request.user.has_perm("attendance_import.view_all_attendance"):
        qs = qs.filter(employee__in=Employee.objects.visible_to(request.user))
    month = request.GET.get("month", "")
    if month:
        try:
            y, m = (int(x) for x in month.split("-"))
            qs = qs.filter(data_date__year=y, data_date__month=m)
        except ValueError:
            month = ""
    rows = list(qs.order_by("-data_date", "group")[:500])
    name = next((r.employee.full_name if r.employee else r.name_clean for r in rows), "")
    return render(request, "attendance_import/person.html", {"code": code, "name": name, "rows": rows, "month": month})


@login_required
@permission_required("attendance_import.view_all_attendance", raise_exception=True)
def people_view(request):
    """Scanner codes seen in imported files, with or without an employee record."""
    from django.db.models import Count, Max, Q

    people = (R.objects.filter(state=R.State.ACTIVE)
              .values("scanner_code")
              .annotate(last=Max("data_date"), rows=Count("id"),
                        flagged_absent=Count("id", filter=Q(absent_flag=True)),
                        late=Count("id", filter=Q(late_minutes__gt=0)),
                        ot=Count("id", filter=Q(ot_minutes__gt=0)))
              .order_by("scanner_code"))
    names = {}
    for code, name in R.objects.filter(state=R.State.ACTIVE).values_list("scanner_code", "name_clean").order_by("data_date"):
        names[code] = name
    employees = {e.scanner_code: e for e in Employee.objects.filter(scanner_code__in=names.keys())}
    rows = []
    for p in people:
        name = names.get(p["scanner_code"], "")
        first, _, last = name.rstrip("^").partition(" ")
        rows.append(dict(p, name=name, first=first, last=last.strip(), employee=employees.get(p["scanner_code"])))
    return render(request, "attendance_import/people.html", {"rows": rows})


@login_required
@permission_required("attendance_import.view_importbatch", raise_exception=True)
def batch_download(request, pk):
    """The original uploaded bytes, exactly as received."""
    from urllib.parse import quote

    from django.http import HttpResponse

    batch = get_object_or_404(ImportBatch.objects.select_related("file"), pk=pk)
    response = HttpResponse(bytes(batch.file.content), content_type="application/octet-stream")
    response["Content-Disposition"] = f"attachment; filename*=UTF-8''{quote(batch.file.original_name)}"
    return response
