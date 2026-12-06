"""Reader for the scanner software's "รายงาน เข้าออก" export (e.g. ปี 2026.xls).

Structure observed in the file the user sent on 6 Dec 2026 (Excel 97 .xls, one sheet):
  row 1: title "รายงาน เข้าออก"
  row 2: รหัส | ชื่อ | วันที่ | เวลาเข้า | เวลาออก | ลงเข้า | ลงออก | สาย | ออกก่อน | OT | เวลารวม | เวลาจริง | นับ OT | ขาด | อื่น
  then one row per employee per listed date.

Every value is a figure the scanner software computed. This reader stores them exactly as stated
and does not recompute or interpret them:
- "ขาด" = Y is the software's flag only. The software also flags public holidays (e.g. 1 May 2026),
  so it is never treated as a confirmed absence.
- Not every date appears for every employee; a missing row is not evidence of anything.
- This is not a raw scan log, so no scan events are created from it.
"""

import dataclasses
import datetime
import io
import decimal
import re

from .daily_summary import clean_name, parse_code

HEADER = ["รหัส", "ชื่อ", "วันที่", "เวลาเข้า", "เวลาออก", "ลงเข้า", "ลงออก", "สาย", "ออกก่อน",
          "OT", "เวลารวม", "เวลาจริง", "นับ OT", "ขาด", "อื่น"]
REQUIRED = HEADER[:7]

_HHMM = re.compile(r"^\s*(\d{1,3}):(\d{2})\s*$")
_DMY = re.compile(r"^\s*(\d{1,2})/(\d{1,2})/(\d{4})\s*$")


class NotAttendanceReport(Exception):
    pass


@dataclasses.dataclass
class ReportRow:
    row_number: int
    scanner_code: str
    name_raw: str
    name_clean: str
    name_truncated: bool
    date: datetime.date
    scheduled_in: datetime.time | None
    scheduled_out: datetime.time | None
    in_time: datetime.time | None
    out_time: datetime.time | None
    late_minutes: int | None
    early_minutes: int | None
    ot_minutes: int | None
    total_minutes: int | None
    actual_minutes: int | None
    ot_count: decimal.Decimal | None
    absent_flag: bool
    other_text: str
    raw: list


@dataclasses.dataclass
class ReportResult:
    rows: list
    errors: list
    warnings: list
    observations: list
    metadata: dict
    date_from: datetime.date | None
    date_to: datetime.date | None


def _text(v):
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v).strip()


def _time(v):
    t = _text(v)
    if not t:
        return None
    m = _HHMM.match(t)
    if not m or int(m.group(1)) > 23:
        raise ValueError(f"เวลาไม่ถูกต้อง: {v!r}")
    return datetime.time(int(m.group(1)), int(m.group(2)))


def _minutes(v):
    t = _text(v)
    if not t:
        return None
    m = _HHMM.match(t)
    if not m:
        raise ValueError(f"ช่วงเวลาไม่ถูกต้อง: {v!r}")
    return int(m.group(1)) * 60 + int(m.group(2))


def _decimal(v):
    t = _text(v)
    if not t:
        return None
    try:
        return decimal.Decimal(t)
    except decimal.InvalidOperation as exc:
        raise ValueError(f"ตัวเลขไม่ถูกต้อง: {v!r}") from exc


def _date(v, datemode):
    if isinstance(v, datetime.datetime):
        return v.date()
    if isinstance(v, datetime.date):
        return v
    if isinstance(v, float):
        import xlrd

        return datetime.datetime(*xlrd.xldate_as_tuple(v, datemode)).date()
    m = _DMY.match(_text(v))
    if m:
        d, mo, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if y > 2400:
            y -= 543
        return datetime.date(y, mo, d)
    raise ValueError(f"วันที่ไม่ถูกต้อง: {v!r}")


def _load(path):
    """Return (rows as lists, datemode, metadata). Supports .xls (xlrd) and .xlsx (openpyxl)."""
    with open(path, "rb") as fh:
        magic = fh.read(4)
    if magic == b"\xd0\xcf\x11\xe0":  # OLE2 = Excel 97-2003
        import xlrd

        try:
            wb = xlrd.open_workbook(path, logfile=io.StringIO())
        except Exception as exc:
            raise NotAttendanceReport(f"เปิดไฟล์ .xls ไม่ได้: {exc}") from exc
        sheet = wb.sheet_by_index(0)
        rows = [sheet.row_values(i) for i in range(sheet.nrows)]
        return rows, wb.datemode, {"format": "xls", "sheets": wb.sheet_names(), "user_name": wb.user_name}
    import openpyxl

    try:
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    except Exception as exc:
        raise NotAttendanceReport(f"เปิดไฟล์ Excel ไม่ได้: {exc}") from exc
    try:
        ws = wb.worksheets[0]
        rows = [list(r) for r in ws.iter_rows(values_only=True)]
        return rows, 0, {"format": "xlsx", "sheets": wb.sheetnames, "creator": wb.properties.creator}
    finally:
        wb.close()


def parse_report(path):
    rows, datemode, metadata = _load(path)
    header_index = None
    for i, row in enumerate(rows[:10]):
        if [_text(c) for c in row[: len(REQUIRED)]] == REQUIRED:
            header_index = i
            break
    if header_index is None:
        raise NotAttendanceReport("ไม่พบหัวตาราง รหัส/ชื่อ/วันที่/เวลาเข้า/เวลาออก/ลงเข้า/ลงออก จึงไม่ใช่รายงานเข้าออก")

    header = [_text(c) for c in rows[header_index]]
    warnings, errors, observations = [], [], []
    if header[: len(HEADER)] != HEADER:
        warnings.append(f"หัวตารางต่างจากไฟล์ตัวอย่าง: {header}")
    title = " ".join(_text(c) for c in rows[0] if _text(c)) if header_index > 0 else ""
    if title:
        metadata["title"] = title

    out = []
    for i in range(header_index + 1, len(rows)):
        values = list(rows[i]) + [None] * len(HEADER)
        if all(_text(v) == "" for v in values[: len(HEADER)]):
            continue
        row_number = i + 1
        try:
            name, truncated = clean_name(values[1])
            absent = _text(values[13]).upper()
            if absent not in ("", "Y"):
                raise ValueError(f"ค่าช่องขาดไม่รู้จัก: {values[13]!r}")
            out.append(ReportRow(
                row_number=row_number, scanner_code=parse_code(_text(values[0])),
                name_raw=_text(values[1]), name_clean=name, name_truncated=truncated,
                date=_date(values[2], datemode),
                scheduled_in=_time(values[3]), scheduled_out=_time(values[4]),
                in_time=_time(values[5]), out_time=_time(values[6]),
                late_minutes=_minutes(values[7]), early_minutes=_minutes(values[8]), ot_minutes=_minutes(values[9]),
                total_minutes=_minutes(values[10]), actual_minutes=_minutes(values[11]),
                ot_count=_decimal(values[12]), absent_flag=absent == "Y", other_text=_text(values[14]),
                raw=[_raw(v) for v in values[: len(HEADER)]],
            ))
        except ValueError as exc:
            errors.append({"sheet": "", "row": row_number, "message": str(exc)})

    dates = [r.date for r in out]
    if any(r.absent_flag for r in out):
        observations.append("ช่อง 'ขาด' เป็นค่าที่โปรแกรมเครื่องสแกนคำนวณ ไม่ใช่การยืนยันขาดงาน")
    return ReportResult(
        rows=out, errors=errors, warnings=warnings, observations=observations, metadata=metadata,
        date_from=min(dates) if dates else None, date_to=max(dates) if dates else None,
    )


def _raw(v):
    if isinstance(v, (datetime.date, datetime.time)):
        return v.isoformat()
    if isinstance(v, decimal.Decimal):
        return str(v)
    return v
