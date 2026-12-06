"""Day-off lookups and the pay-date rule, plus audited writes."""

import datetime

from django.db import transaction

from core import audit
from payroll.models import is_date_locked
from payroll.periods import periods_for_month

from .models import Holiday, WeeklyRestDay


class CalendarRejected(Exception):
    pass


def holidays_between(start, end):
    return dict(Holiday.objects.filter(date__range=(start, end)).values_list("date", "name"))


def rest_weekdays():
    return set(WeeklyRestDay.objects.values_list("weekday", flat=True))


def working_days(start, end):
    """Dates in [start, end] that are neither a holiday nor a weekly rest day."""
    holidays = holidays_between(start, end)
    rest = rest_weekdays()
    out, day = [], start
    while day <= end:
        if day not in holidays and day.weekday() not in rest:
            out.append(day)
        day += datetime.timedelta(days=1)
    return out


def pay_date_for(scheduled):
    """Confirmed rule: a pay date on a day off (announced holiday or weekly rest day) moves earlier.

    The user confirmed one day earlier for holidays and "move earlier" for Sundays (6 Dec 2026).
    When the day before is also a day off, the date keeps moving back to the nearest working day.
    Returns (suggested_date, notes).
    """
    notes = []
    holidays = holidays_between(scheduled - datetime.timedelta(days=14), scheduled)
    rest = rest_weekdays()
    suggested = scheduled
    while suggested in holidays or suggested.weekday() in rest:
        reason = holidays.get(suggested) or "วันหยุดประจำสัปดาห์"
        notes.append(f"{suggested:%d/%m} เป็นวันหยุด ({reason}) เลื่อนมาจ่ายก่อน")
        suggested -= datetime.timedelta(days=1)
        if scheduled - suggested > datetime.timedelta(days=14):
            notes.append("ไม่พบวันทำงานภายใน 14 วันก่อนวันจ่าย HR ต้องกำหนดเอง")
            return scheduled, notes
    return suggested, notes


def pay_schedule(year):
    rows = []
    for month in range(1, 13):
        for start, end, scheduled in periods_for_month(year, month):
            suggested, notes = pay_date_for(scheduled)
            rows.append({"start": start, "end": end, "scheduled": scheduled, "suggested": suggested, "notes": notes})
    return rows


@transaction.atomic
def add_holiday(actor, form):
    if is_date_locked(form.cleaned_data["date"]):
        raise CalendarRejected("วันที่นี้อยู่ในงวดค่าจ้างที่ปิดแล้ว")
    holiday = form.save(commit=False)
    holiday.created_by = actor
    holiday.save()
    audit.record(actor, "holiday.create", holiday, after=audit.snapshot(holiday))
    return holiday


@transaction.atomic
def delete_holiday(actor, holiday_id):
    holiday = Holiday.objects.select_for_update().get(pk=holiday_id)
    if is_date_locked(holiday.date):
        raise CalendarRejected("วันที่นี้อยู่ในงวดค่าจ้างที่ปิดแล้ว ลบไม่ได้")
    audit.record(actor, "holiday.delete", holiday, before=audit.snapshot(holiday))
    holiday.delete()


@transaction.atomic
def set_rest_days(actor, weekdays):
    before = sorted(rest_weekdays())
    after = sorted({int(w) for w in weekdays})
    if before == after:
        return
    WeeklyRestDay.objects.exclude(weekday__in=after).delete()
    for w in after:
        WeeklyRestDay.objects.get_or_create(weekday=w)
    audit.record(actor, "calendar.rest_days", "company_calendar.weeklyrestday",
                 before={"weekdays": before}, after={"weekdays": after})
