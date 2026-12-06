from django.contrib import messages
from django.contrib.auth.decorators import login_required, permission_required
from django.core.paginator import Paginator
from django.db.models import Q
from django.shortcuts import get_object_or_404, redirect, render

from core.models import AuditLog

from . import services
from .forms import EmployeeForm
from .models import Employee


@login_required
@permission_required("employees.view_employee", raise_exception=True)
def employee_list(request):
    qs = Employee.objects.visible_to(request.user).select_related("department", "position")
    q = request.GET.get("q", "").strip()
    status = request.GET.get("status", "active")
    if q:
        qs = qs.filter(
            Q(employee_code__icontains=q) | Q(scanner_code__icontains=q)
            | Q(first_name__icontains=q) | Q(last_name__icontains=q) | Q(nickname__icontains=q)
        )
    if status in Employee.Status.values:
        qs = qs.filter(status=status)
    page = Paginator(qs, 50).get_page(request.GET.get("page"))
    return render(request, "employees/list.html", {"page": page, "q": q, "status": status})


@login_required
@permission_required("employees.view_employee", raise_exception=True)
def employee_detail(request, pk):
    employee = get_object_or_404(Employee.objects.visible_to(request.user), pk=pk)
    history = None
    if request.user.has_perm("core.view_auditlog"):
        history = AuditLog.objects.filter(object_type="employees.employee", object_id=str(pk)).select_related("actor")[:50]
    return render(request, "employees/detail.html", {"employee": employee, "history": history})


@login_required
@permission_required("employees.add_employee", raise_exception=True)
def employee_create(request):
    initial = None
    if request.GET.get("scanner_code"):
        # Prefill from what the scanner file says; HR still checks and completes every field.
        initial = {"scanner_code": request.GET["scanner_code"], "first_name": request.GET.get("first_name", ""),
                   "last_name": request.GET.get("last_name", "")}
    form = EmployeeForm(request.POST or None, initial=initial)
    if request.method == "POST" and form.is_valid():
        employee = services.create_employee(request.user, form)
        messages.success(request, f"เพิ่มพนักงาน {employee} แล้ว")
        return redirect("employees:detail", pk=employee.pk)
    return render(request, "employees/form.html", {"form": form, "title": "เพิ่มพนักงาน"})


@login_required
@permission_required("employees.change_employee", raise_exception=True)
def employee_edit(request, pk):
    employee = get_object_or_404(Employee.objects.visible_to(request.user), pk=pk)
    form = EmployeeForm(request.POST or None, instance=employee)
    if request.method == "POST" and form.is_valid():
        services.update_employee(request.user, pk, form)
        messages.success(request, "บันทึกการแก้ไขแล้ว")
        return redirect("employees:detail", pk=pk)
    return render(request, "employees/form.html", {"form": form, "title": f"แก้ไข {employee}"})
