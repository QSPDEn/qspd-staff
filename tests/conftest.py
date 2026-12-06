import datetime
import io

import openpyxl
import pytest
from django.contrib.auth.models import Group, User

from core.roles import ROLE_HR, ROLE_SUPERVISOR

EN_SPACE = " "


def build_daily_summary(report=(), absent=(), late=(), creator="openpyxl", extra_sheets=()):
    """Build a workbook shaped like the scanner's daily summary (see Report_04122026.xlsx).

    report: (code, name, in, out); absent: (code, name); late: (dept, code, name, minutes_text)
    """
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Report"
    ws.append(["รหัส", "ชื่อ", "เข้า", "ออก"])
    for code, name, tin, tout in report:
        ws.append([code, f"{EN_SPACE} {name}", tin, tout])
    ws = wb.create_sheet("Absent")
    for i, (code, name) in enumerate(absent, start=1):
        ws.append([i, code, name])
    ws = wb.create_sheet("Late")
    ws.append(["แผนก", "รหัส", "ชื่อ", "สาย (นาที)"])
    for dept, code, name, text in late:
        ws.append([dept, code, f"({name}) กะ (0)", text])
    for title in extra_sheets:
        wb.create_sheet(title)
    wb.properties.creator = creator
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


SAMPLE_REPORT = [(25500001 + i, f"พนักงาน{i}", f"08:{i:02d}", None) for i in range(30)] + [
    (25500101, "ทดสอบ ออกซ้ำ", "08:06", "08:07"),
    (25500102, "ชื่อยาวมากจนถูกตัด^", "08:33", "08:33"),
]
SAMPLE_ABSENT = [(25500201 + i, f"ยังไม่สแกน{i}") for i in range(9)]
SAMPLE_LATE = [("พนักงานออฟฟิศ", 25500102, "ชื่อยาวมากจนถูกตัด", "สาย 00:03")]


@pytest.fixture
def sample_bytes():
    return build_daily_summary(SAMPLE_REPORT, SAMPLE_ABSENT, SAMPLE_LATE)


@pytest.fixture
def day():
    return datetime.date(2026, 12, 4)


@pytest.fixture
def media(tmp_path, settings):
    settings.MEDIA_ROOT = tmp_path
    return tmp_path


def _user(username, role):
    user = User.objects.create_user(username, password="pw-for-tests-123")
    user.groups.add(Group.objects.get(name=role))
    return User.objects.get(pk=user.pk)  # fresh instance so permission cache is empty


@pytest.fixture
def hr(db):
    return _user("hr", ROLE_HR)


@pytest.fixture
def supervisor(db):
    return _user("sup", ROLE_SUPERVISOR)
