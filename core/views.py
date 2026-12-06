from django.contrib.auth.decorators import login_required, permission_required
from django.core.paginator import Paginator
from django.shortcuts import render

from .models import AuditLog


@login_required
def home(request):
    return render(request, "core/home.html")


@permission_required("core.view_auditlog", raise_exception=True)
def audit_log(request):
    qs = AuditLog.objects.select_related("actor")
    object_type = request.GET.get("type")
    object_id = request.GET.get("id")
    if object_type:
        qs = qs.filter(object_type=object_type)
    if object_id:
        qs = qs.filter(object_id=object_id)
    page = Paginator(qs, 50).get_page(request.GET.get("page"))
    return render(request, "core/audit_log.html", {"page": page})
