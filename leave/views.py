import datetime

from django.contrib import messages
from django.contrib.auth.decorators import login_required, permission_required
from django.core.paginator import Paginator
from django.shortcuts import get_object_or_404, redirect, render
from django.views.decorators.http import require_POST

from core.models import AuditLog
from employees.models import Employee

from . import services
from .forms import CancelForm, DecisionForm, LeaveRequestForm
from .models import LeaveRequest, LeaveType


@login_required
@permission_required("leave.view_leaverequest", raise_exception=True)
def request_list(request):
    qs = LeaveRequest.objects.visible_to(request.user).select_related("employee", "leave_type")
    status = request.GET.get("status", "pending")
    if status in LeaveRequest.Status.values:
        qs = qs.filter(status=status)
    page = Paginator(qs, 50).get_page(request.GET.get("page"))
    return render(request, "leave/list.html", {"page": page, "status": status, "statuses": LeaveRequest.Status.choices})


@login_required
@permission_required("leave.add_leaverequest", raise_exception=True)
def request_create(request):
    initial = {"employee": request.GET.get("employee")} if request.GET.get("employee") else None
    form = LeaveRequestForm(request.POST or None, user=request.user, initial=initial)
    if request.method == "POST" and form.is_valid():
        try:
            req = services.create_request(request.user, form)
            messages.success(request, f"บันทึกใบลา {req.working_days} วันทำงานแล้ว")
            return redirect("leave:detail", pk=req.pk)
        except services.LeaveRejected as exc:
            messages.error(request, str(exc))
    return render(request, "leave/form.html", {"form": form})


@login_required
@permission_required("leave.view_leaverequest", raise_exception=True)
def request_detail(request, pk):
    req = get_object_or_404(LeaveRequest.objects.visible_to(request.user).select_related("employee", "leave_type"), pk=pk)
    history = AuditLog.objects.filter(object_type="leave.leaverequest", object_id=str(pk)).select_related("actor")
    return render(request, "leave/detail.html", {
        "req": req, "warnings": services.warnings_for(req), "history": history,
        "decision_form": DecisionForm(), "cancel_form": CancelForm(),
    })


@require_POST
@login_required
@permission_required("leave.decide_leaverequest", raise_exception=True)
def request_decide(request, pk):
    form = DecisionForm(request.POST)
    if form.is_valid():
        try:
            services.decide(request.user, pk, form.cleaned_data["decision"] == "approve", form.cleaned_data["note"])
            messages.success(request, "บันทึกผลการพิจารณาแล้ว")
        except services.LeaveRejected as exc:
            messages.error(request, str(exc))
    return redirect("leave:detail", pk=pk)


@require_POST
@login_required
@permission_required("leave.change_leaverequest", raise_exception=True)
def request_cancel(request, pk):
    form = CancelForm(request.POST)
    if not form.is_valid():
        messages.error(request, "กรุณาระบุเหตุผลที่ยกเลิก")
    else:
        try:
            services.cancel(request.user, pk, form.cleaned_data["note"])
            messages.success(request, "ยกเลิกใบลาแล้ว")
        except services.LeaveRejected as exc:
            messages.error(request, str(exc))
    return redirect("leave:detail", pk=pk)


@login_required
@permission_required("leave.view_leaverequest", raise_exception=True)
def employee_balance(request, employee_id):
    employee = get_object_or_404(Employee.objects.visible_to(request.user), pk=employee_id)
    try:
        on = datetime.date.fromisoformat(request.GET.get("on", ""))
    except ValueError:
        on = datetime.date.today()
    info = services.balances(employee, on)
    reqs = LeaveRequest.objects.filter(employee=employee, start_date__lte=info["end"], end_date__gte=info["start"])
    return render(request, "leave/balance.html", {
        "employee": employee, "info": info, "rows": info["rows"], "requests": reqs.select_related("leave_type"),
        "prev_on": info["start"] - datetime.timedelta(days=1), "next_on": info["end"] + datetime.timedelta(days=1),
    })


@login_required
@permission_required("leave.view_leavetype", raise_exception=True)
def type_list(request):
    return render(request, "leave/types.html", {"types": LeaveType.objects.all()})
