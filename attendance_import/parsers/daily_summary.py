"""Reader for the fingerprint scanner's daily summary workbook (sheets Report / Absent / Late).

Structure observed in the 4 Dec 2026 sample (Report_04122026.xlsx):
  Report  header row: รหัส | ชื่อ | เข้า | ออก          -> one row per employee who has scanned
  Absent  no header:  ลำดับ | รหัส | ชื่อ               -> employees with no scan yet when the report ran
  Late    header row: แผนก | รหัส | ชื่อ | สาย (นาที)   -> name cell "(name) กะ (n)", value "สาย HH:MM"

The file carries no date column, so the reader only *suggests* a date from the file name;
HR must confirm it. The reader records exactly what the file states and never invents
scan events. Workbook metadata (e.g. creator "openpyxl") is kept as an observation only.
"""

import dataclasses
import datetime
import re
import unicodedata

import openpyxl

KIND_SCANNED = "scanned"
KIND_NOT_SCANNED = "not_scanned"
KIND_LATE = "late"

_TIME_RE = re.compile(r"^\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*$")
_LATE_RE = re.compile(r"(\d{1,3}):(\d{2})")
_LATE_NAME_RE = re.compile(r"^\s*\((?P<name>.*)\)\s*กะ\s*\((?P<shift>[^)]*)\)\s*$")
_FILENAME_DATE_RE = re.compile(r"(?<!\d)(\d{2})(\d{2})(\d{4})(?!\d)")


@dataclasses.dataclass
class ParsedRow:
    kind: str
    sheet: str
    row_number: int
    scanner_code: str
    name_raw: str = ""
    name_clean: str = ""
    name_truncated: bool = False
    in_time: datetime.time | None = None
    out_time: datetime.time | None = None
    late_minutes: int | None = None
    late_raw: str = ""
    department_text: str = ""
    shift_label: str = ""
    raw: list = dataclasses.field(default_factory=list)


@dataclasses.dataclass
class ParseResult:
    rows: list
    errors: list
    warnings: list
    observations: list
    metadata: dict
    suggested_date: datetime.date | None
    sheet_counts: dict


class NotDailySummary(Exception):
    pass


def clean_name(value):
    """Remove the padding the scanner adds (U+2002 etc.) and the '^' truncation marker."""
    text = "" if value is None else str(value)
    text = "".join(" " if unicodedata.category(ch) == "Zs" else ch for ch in text)
    text = re.sub(r"\s+", " ", text).strip()
    truncated = text.endswith("^")
    if truncated:
        text = text[:-1].rstrip()
    return text, truncated


def parse_time(value):
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    if isinstance(value, datetime.datetime):
        return value.time().replace(microsecond=0)
    if isinstance(value, datetime.time):
        return value.replace(microsecond=0)
    m = _TIME_RE.match(str(value))
    if not m:
        raise ValueError(f"เวลาไม่ถูกต้อง: {value!r}")
    h, mi, s = int(m.group(1)), int(m.group(2)), int(m.group(3) or 0)
    return datetime.time(h, mi, s)


def parse_code(value):
    if value is None:
        raise ValueError("ไม่มีรหัส")
    if isinstance(value, float):
        if not value.is_integer():
            raise ValueError(f"รหัสไม่ถูกต้อง: {value!r}")
        value = int(value)
    text = str(value).strip()
    if not text.isdigit():
        raise ValueError(f"รหัสไม่ถูกต้อง: {value!r}")
    return text


def parse_late(value):
    """'สาย 00:03' -> 3. The sheet header says minutes; the value is read as HH:MM."""
    text = "" if value is None else str(value)
    m = _LATE_RE.search(text)
    if not m:
        raise ValueError(f"ค่าสายไม่ถูกต้อง: {value!r}")
    return int(m.group(1)) * 60 + int(m.group(2)), text.strip()


def suggest_date_from_filename(filename):
    """Report_04122026.xlsx -> 2026-12-04 (DDMMYYYY; a Buddhist-era year is converted)."""
    for m in _FILENAME_DATE_RE.finditer(filename or ""):
        d, mo, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if y > 2400:
            y -= 543
        try:
            return datetime.date(y, mo, d)
        except ValueError:
            continue
    return None


def _is_blank_row(values):
    return all(v is None or (isinstance(v, str) and not v.strip()) for v in values)


def _header_matches(values, expected):
    got = [clean_name(v)[0] for v in values[: len(expected)]]
    return got == expected


def _sheet(wb, name):
    for ws in wb.worksheets:
        if ws.title.strip().lower() == name.lower():
            return ws
    return None


def parse_workbook(path, filename=""):
    try:
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    except Exception as exc:  # openpyxl raises several types for non-xlsx input
        raise NotDailySummary(f"เปิดไฟล์ Excel ไม่ได้: {exc}") from exc

    try:
        report_ws = _sheet(wb, "Report")
        if report_ws is None:
            raise NotDailySummary("ไม่พบชีต Report จึงไม่ใช่ไฟล์สรุปรายวันจากเครื่องสแกน")

        props = wb.properties
        metadata = {
            "creator": props.creator,
            "last_modified_by": props.lastModifiedBy,
            "created": props.created.isoformat() if props.created else None,
            "modified": props.modified.isoformat() if props.modified else None,
            "sheets": [ws.title for ws in wb.worksheets],
        }
        observations = []
        if props.creator:
            observations.append(f"ผู้สร้างไฟล์ตาม metadata: {props.creator} (ข้อสังเกตเท่านั้น)")

        rows, errors, warnings = [], [], []
        counts = {"Report": 0, "Absent": 0, "Late": 0}

        def add_error(sheet, row_number, message):
            errors.append({"sheet": sheet, "row": row_number, "message": message})

        # Report
        it = report_ws.iter_rows(values_only=True)
        first = next(it, None)
        if first is None or not _header_matches(list(first), ["รหัส", "ชื่อ", "เข้า", "ออก"]):
            raise NotDailySummary("หัวตารางชีต Report ไม่ตรงรูปแบบ (รหัส, ชื่อ, เข้า, ออก)")
        for i, values in enumerate(it, start=2):
            values = list(values) + [None] * 4
            if _is_blank_row(values[:4]):
                continue
            try:
                name, truncated = clean_name(values[1])
                rows.append(ParsedRow(
                    kind=KIND_SCANNED, sheet="Report", row_number=i,
                    scanner_code=parse_code(values[0]), name_raw=str(values[1] or ""),
                    name_clean=name, name_truncated=truncated,
                    in_time=parse_time(values[2]), out_time=parse_time(values[3]),
                    raw=[_raw(v) for v in values[:4]],
                ))
                counts["Report"] += 1
            except ValueError as exc:
                add_error("Report", i, str(exc))

        # Absent (no header row in the sample; a header row is tolerated)
        absent_ws = _sheet(wb, "Absent")
        if absent_ws is None:
            warnings.append("ไม่พบชีต Absent")
        else:
            for i, values in enumerate(absent_ws.iter_rows(values_only=True), start=1):
                values = list(values) + [None] * 3
                if _is_blank_row(values[:3]):
                    continue
                if i == 1 and not str(values[1] or "").strip().isdigit() and not isinstance(values[1], (int, float)):
                    continue  # header row
                try:
                    name, truncated = clean_name(values[2])
                    rows.append(ParsedRow(
                        kind=KIND_NOT_SCANNED, sheet="Absent", row_number=i,
                        scanner_code=parse_code(values[1]), name_raw=str(values[2] or ""),
                        name_clean=name, name_truncated=truncated,
                        raw=[_raw(v) for v in values[:3]],
                    ))
                    counts["Absent"] += 1
                except ValueError as exc:
                    add_error("Absent", i, str(exc))

        # Late
        late_ws = _sheet(wb, "Late")
        if late_ws is None:
            warnings.append("ไม่พบชีต Late")
        else:
            it = late_ws.iter_rows(values_only=True)
            first = next(it, None)
            if first is not None and not _header_matches(list(first), ["แผนก", "รหัส", "ชื่อ"]):
                add_error("Late", 1, "หัวตารางชีต Late ไม่ตรงรูปแบบ (แผนก, รหัส, ชื่อ, สาย)")
            else:
                for i, values in enumerate(it, start=2):
                    values = list(values) + [None] * 4
                    if _is_blank_row(values[:4]):
                        continue
                    try:
                        name_cell, _ = clean_name(values[2])
                        m = _LATE_NAME_RE.match(name_cell)
                        name, shift = (m.group("name"), m.group("shift").strip()) if m else (name_cell, "")
                        name, truncated = clean_name(name)
                        minutes, late_raw = parse_late(values[3])
                        rows.append(ParsedRow(
                            kind=KIND_LATE, sheet="Late", row_number=i,
                            scanner_code=parse_code(values[1]), name_raw=str(values[2] or ""),
                            name_clean=name, name_truncated=truncated,
                            late_minutes=minutes, late_raw=late_raw,
                            department_text=clean_name(values[0])[0], shift_label=shift,
                            raw=[_raw(v) for v in values[:4]],
                        ))
                        counts["Late"] += 1
                    except ValueError as exc:
                        add_error("Late", i, str(exc))

        other = [ws.title for ws in wb.worksheets if ws.title.strip().lower() not in {"report", "absent", "late"}]
        if other:
            warnings.append(f"มีชีตที่ไม่ได้อ่าน: {', '.join(other)}")

        return ParseResult(
            rows=rows, errors=errors, warnings=warnings, observations=observations,
            metadata=metadata, suggested_date=suggest_date_from_filename(filename), sheet_counts=counts,
        )
    finally:
        wb.close()


def _raw(value):
    if isinstance(value, (datetime.date, datetime.time)):
        return value.isoformat()
    return value
