"""Pay-period windows from the confirmed cut-off rule."""

import datetime


def _add_months(year, month, delta):
    index = year * 12 + (month - 1) + delta
    return index // 12, index % 12 + 1


def periods_for_month(year, month):
    """The two cut-off windows whose scheduled pay date falls in the given month.

    Confirmed rule: 11..25 is paid on the 1st of the following month, and 26..10 is paid
    on the 16th of the month that contains the 10th. Returned as
    (start, end, scheduled_pay_date) tuples in pay-date order.
    """
    prev_y, prev_m = _add_months(year, month, -1)
    first = (
        datetime.date(prev_y, prev_m, 11),
        datetime.date(prev_y, prev_m, 25),
        datetime.date(year, month, 1),
    )
    second = (
        datetime.date(prev_y, prev_m, 26),
        datetime.date(year, month, 10),
        datetime.date(year, month, 16),
    )
    return [first, second]


def window_containing(day):
    """(start, end, scheduled_pay_date) of the cut-off window that contains day."""
    if 11 <= day.day <= 25:
        start = day.replace(day=11)
        end = day.replace(day=25)
        y, m = _add_months(day.year, day.month, 1)
        return start, end, datetime.date(y, m, 1)
    if day.day >= 26:
        start = day.replace(day=26)
        y, m = _add_months(day.year, day.month, 1)
        end = datetime.date(y, m, 10)
        return start, end, datetime.date(y, m, 16)
    y, m = _add_months(day.year, day.month, -1)
    return datetime.date(y, m, 26), day.replace(day=10), day.replace(day=16)
