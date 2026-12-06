import datetime

from django.contrib import messages
from django.contrib.auth.decorators import login_required, permission_required
from django.shortcuts import redirect, render
from django.views.decorators.http import require_POST

from . import services
from .forms import HolidayForm, RestDaysForm
from .models import Holiday


def _year(request):
    try:
        return int(request.GET.get("year", ""))
    except ValueError:
        return datetime.date.today().year


@login_required
@permission_required("company_calendar.view_holiday", raise_exception=True)
def calendar_view(request):
    year = _year(request)
    form = HolidayForm(request.POST or None)
    if request.method == "POST":
        if not request.user.has_perm("company_calendar.add_holiday"):
            return redirect("company_calendar:index")
        if form.is_valid():
            try:
                services.add_holiday(request.user, form)
                messages.success(request, "เพิ่มวันหยุดแล้ว")
                return redirect(f"{request.path}?year={form.cleaned_data['date'].year}")
            except services.CalendarRejected as exc:
                messages.error(request, str(exc))
    holidays = Holiday.objects.filter(date__year=year)
    return render(request, "company_calendar/index.html", {
        "year": year,
        "holidays": holidays,
        "traditional_count": holidays.filter(kind=Holiday.Kind.TRADITIONAL).count(),
        "form": form,
        "rest_form": RestDaysForm(initial={"weekdays": [str(w) for w in services.rest_weekdays()]}),
        "schedule": services.pay_schedule(year),
    })


@require_POST
@login_required
@permission_required("company_calendar.delete_holiday", raise_exception=True)
def holiday_delete(request, pk):
    try:
        services.delete_holiday(request.user, pk)
        messages.success(request, "ลบวันหยุดแล้ว")
    except (services.CalendarRejected, Holiday.DoesNotExist) as exc:
        messages.error(request, str(exc))
    return redirect("company_calendar:index")


@require_POST
@login_required
@permission_required("company_calendar.change_weeklyrestday", raise_exception=True)
def rest_days(request):
    form = RestDaysForm(request.POST)
    if form.is_valid():
        services.set_rest_days(request.user, form.cleaned_data["weekdays"])
        messages.success(request, "บันทึกวันหยุดประจำสัปดาห์แล้ว")
    return redirect("company_calendar:index")
