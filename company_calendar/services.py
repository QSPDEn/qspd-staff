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
    """Apply the confirmed rule "if the pay date is a holiday, pay one day earlier".

    Returns (suggested_date, notes). Only announced holidays move the date. A weekly rest day,
    or a day before that is also a day off, is reported for HR to decide, because the user
    has not said how those cases work.
    """
    notes = []
    holidays = holidays_between(scheduled - datetime.timedelta(days=1), scheduled)
    rest = rest_weekdays()
    suggested = scheduled
    if scheduled in holidays:
        suggested = scheduled - datetime.timedelta(days=1)
        notes.append(f"วันจ่ายตรงวันหยุด ({holidays[scheduled]}) จึงเลื่อนมาจ่ายก่อน 1 วัน")
        if suggested in holidays or suggested.weekday() in rest:
            notes.append("วันก่อนหน้าก็เป็นวันหยุดด้วย ยังไม่มีกติกาสำหรับกรณีนี้ HR ต้องเลือกวันจ่ายเอง")
    elif scheduled.weekday() in rest:
        notes.append("วันจ่ายตรงวันหยุดประจำสัปดาห์ ยังไม่ได้ยืนยันว่าต้องเลื่อนหรือไม่")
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
