-- QSPD Staff: HR imports of fingerprint-scanner files (ported from the old Django attendance_import app).
--
-- Rules confirmed by the user (4 Dec 2026) and kept here:
-- * HR confirms the data date of every file. A daily summary has no date column, so HR types the date.
--   An attendance report has a date per row, so HR confirms the date range shown before import.
-- * Rows are stored exactly as the file states them. Daily summary rows and attendance report rows are
--   separate source types, and nothing here creates raw scan events or clock-in rows.
-- * The Absent sheet means "had not scanned yet when the report ran" and the report's "ขาด"=Y is the
--   scanner software's flag. Neither is a confirmed absence: nothing here writes staff.day_statuses,
--   payroll inputs or deductions.
-- * Duplicates are caught per file (SHA-256) and per row (fingerprint of the stated values).
--   A row that differs from the active row for the same date + code + group becomes a conflict for HR;
--   the active row is never overwritten silently.
-- * Dates inside a pay period that is closed, paid or published cannot be imported, resolved or cancelled.
-- * People are matched by the 8-digit scanner code = staff.employees.employee_code, never by name.
--
-- Objects outside schema "staff": none. Writes go only through the SECURITY DEFINER functions below.

-- ---------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------
create table staff.scan_import_batches (
  id            uuid primary key default gen_random_uuid(),
  source_type   text not null check (source_type in ('attendance_report', 'daily_summary')),
  file_name     text not null check (length(trim(file_name)) > 0),
  file_sha256   text not null check (file_sha256 ~ '^[0-9a-f]{64}$'),
  file_size     integer not null check (file_size > 0),
  file_meta     jsonb not null default '{}',     -- format, sheet names, creator: observations only
  data_date     date,                            -- daily summary: the date HR typed
  date_from     date not null,                   -- attendance report: range HR confirmed (= first/last row date)
  date_to       date not null,
  sheet_counts  jsonb not null default '{}',
  warnings      jsonb not null default '[]',
  summary       jsonb,
  status        text not null default 'confirmed' check (status in ('confirmed', 'cancelled')),
  confirmed_by  uuid references staff.employees (id) default staff.current_employee_id(),
  confirmed_at  timestamptz not null default now(),
  cancelled_by  uuid references staff.employees (id),
  cancelled_at  timestamptz,
  cancel_reason text,
  check ((source_type = 'daily_summary') = (data_date is not null)),
  check (source_type <> 'daily_summary' or (date_from = data_date and date_to = data_date)),
  check (date_to >= date_from),
  check ((status = 'cancelled') = (cancelled_at is not null)),
  check (status <> 'cancelled' or length(trim(coalesce(cancel_reason, ''))) >= 5)
);
-- The same bytes can be imported only once while that import stands. After a cancel (for example a
-- wrong date was typed) the same file may be imported again.
create unique index scan_import_batches_one_live_file on staff.scan_import_batches (file_sha256) where status = 'confirmed';
create index on staff.scan_import_batches (date_from, date_to);

create table staff.scan_import_rows (
  id              uuid primary key default gen_random_uuid(),
  batch_id        uuid not null references staff.scan_import_batches (id),
  sheet           text not null default '',
  row_number      integer not null check (row_number > 0),
  row_group       text not null check (row_group in ('presence', 'late', 'report_day')),
  kind            text not null check (kind in ('scanned', 'not_scanned', 'late', 'report_day')),
  scanner_code    text not null check (scanner_code ~ '^[0-9]{8}$'),
  employee_id     uuid references staff.employees (id),
  data_date       date not null,
  in_time         time,
  out_time        time,
  scheduled_in    time,
  scheduled_out   time,
  late_minutes    integer check (late_minutes >= 0),
  early_minutes   integer check (early_minutes >= 0),
  ot_minutes      integer check (ot_minutes >= 0),
  total_minutes   integer check (total_minutes >= 0),
  actual_minutes  integer check (actual_minutes >= 0),
  ot_count        numeric(8, 2),
  absent_flag     boolean not null default false,   -- scanner software's "ขาด"=Y, NOT a confirmed absence
  other_text      text not null default '',
  late_raw        text not null default '',
  department_text text not null default '',
  shift_label     text not null default '',
  raw             jsonb not null,                   -- the cells as the file states them
  fingerprint     text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  state           text not null check (state in ('staged', 'active', 'duplicate', 'pending_conflict', 'superseded', 'rejected', 'cancelled')),
  duplicate_of    uuid references staff.scan_import_rows (id),
  superseded_by   uuid references staff.scan_import_rows (id),
  unique (batch_id, sheet, row_number),
  check ((row_group = 'report_day') = (kind = 'report_day')),
  check ((row_group = 'late') = (kind = 'late')),
  check ((state = 'duplicate') = (duplicate_of is not null)),
  check ((state = 'superseded') = (superseded_by is not null))
);
-- At most one ACTIVE row per date + scanner code + group. Everything else keeps a state that says why.
create unique index scan_import_rows_one_active on staff.scan_import_rows (data_date, scanner_code, row_group) where state = 'active';
create index on staff.scan_import_rows (batch_id);
create index on staff.scan_import_rows (employee_id, data_date);
create index on staff.scan_import_rows (duplicate_of) where duplicate_of is not null;
create index on staff.scan_import_rows (superseded_by) where superseded_by is not null;

create table staff.scan_import_conflicts (
  id           uuid primary key default gen_random_uuid(),
  existing_id  uuid not null references staff.scan_import_rows (id),
  incoming_id  uuid not null references staff.scan_import_rows (id),
  kind         text not null check (kind in ('progression', 'contradiction')),
  -- import  = a new file differs from the row in use.
  -- recheck = HR chose another row (or cancelled an import), and this row, which had matched the old row,
  --           now differs from the row in use. It is shown to HR again; it never replaces anything by itself.
  origin       text not null default 'import' check (origin in ('import', 'recheck')),
  differences  jsonb not null,
  status       text not null default 'pending' check (status in ('pending', 'accepted_new', 'kept_existing', 'void')),
  created_at   timestamptz not null default now(),
  resolved_by  uuid references staff.employees (id),
  resolved_at  timestamptz,
  note         text,
  check ((status = 'pending') = (resolved_at is null))
);
create unique index scan_import_conflicts_one_pending on staff.scan_import_conflicts (incoming_id) where status = 'pending';
create index on staff.scan_import_conflicts (existing_id);
create index on staff.scan_import_conflicts (status);

-- ---------------------------------------------------------------------------
-- 2. Guards: rows are never deleted; only state columns change, and only through the functions below.
-- ---------------------------------------------------------------------------
create trigger no_delete before delete on staff.scan_import_batches for each row execute function staff.block_change();
create trigger no_delete before delete on staff.scan_import_rows    for each row execute function staff.block_change();
create trigger no_delete before delete on staff.scan_import_conflicts for each row execute function staff.block_change();

create function staff.scan_import_guard() returns trigger
language plpgsql set search_path = '' as $$
declare
  v_free text[];
begin
  v_free := case tg_table_name
    -- A staged row (inside the import transaction) still gets its fingerprint.
    when 'scan_import_rows'      then array['state', 'duplicate_of', 'superseded_by']
                                      || case when to_jsonb(old) ->> 'state' = 'staged' then array['fingerprint'] else '{}'::text[] end
    when 'scan_import_batches'   then array['summary', 'status', 'cancelled_by', 'cancelled_at', 'cancel_reason']
    when 'scan_import_conflicts' then array['status', 'resolved_by', 'resolved_at', 'note']
  end;
  if (to_jsonb(new) - v_free) <> (to_jsonb(old) - v_free) then
    raise exception 'imported scanner data is stored as stated and cannot be edited' using errcode = '42501';
  end if;
  if tg_table_name = 'scan_import_batches' and to_jsonb(old) ->> 'status' = 'cancelled' then
    raise exception 'a cancelled import cannot change' using errcode = '42501';
  end if;
  if tg_table_name = 'scan_import_conflicts' and to_jsonb(old) ->> 'status' <> 'pending' then
    raise exception 'a decided conflict cannot change' using errcode = '42501';
  end if;
  return new;
end
$$;
create trigger guard before update on staff.scan_import_batches   for each row execute function staff.scan_import_guard();
create trigger guard before update on staff.scan_import_rows      for each row execute function staff.scan_import_guard();
create trigger guard before update on staff.scan_import_conflicts for each row execute function staff.scan_import_guard();

-- Audit: batches and decisions in full, rows on every state change (the insert itself is covered by the batch).
create trigger audit after insert or update on staff.scan_import_batches   for each row execute function staff.write_audit();
create trigger audit after insert or update on staff.scan_import_conflicts for each row execute function staff.write_audit();
create trigger audit after update on staff.scan_import_rows for each row
  when (old.state <> 'staged') execute function staff.write_audit();

-- ---------------------------------------------------------------------------
-- 3. Helpers (internal)
-- ---------------------------------------------------------------------------
-- A date is locked once a pay period covering it is closed, paid or has published slips.
create function staff.scan_date_locked(p_date date) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from staff.pay_periods p
    where p_date between p.start_date and p.end_date
      and (p.payroll_status in ('closed', 'paid') or p.status = 'published')
  )
$$;

-- The values that define what a file said about one person on one day (used for duplicates and diffs).
create function staff.scan_row_values(r staff.scan_import_rows) returns jsonb
language sql immutable set search_path = '' as $$
  select case when r.row_group = 'report_day' then jsonb_build_object(
      'kind', r.kind, 'scheduled_in', r.scheduled_in, 'scheduled_out', r.scheduled_out,
      'in_time', r.in_time, 'out_time', r.out_time, 'late_minutes', r.late_minutes,
      'early_minutes', r.early_minutes, 'ot_minutes', r.ot_minutes, 'total_minutes', r.total_minutes,
      'actual_minutes', r.actual_minutes, 'ot_count', r.ot_count, 'absent_flag', r.absent_flag,
      'other_text', r.other_text)
    else jsonb_build_object('kind', r.kind, 'in_time', r.in_time, 'out_time', r.out_time, 'late_minutes', r.late_minutes)
  end
$$;

create function staff.scan_row_fingerprint(r staff.scan_import_rows) returns text
language sql immutable set search_path = '' as $$
  select encode(sha256(convert_to((staff.scan_row_values(r) || jsonb_build_object(
    'date', r.data_date, 'code', r.scanner_code, 'group', r.row_group))::text, 'UTF8')), 'hex')
$$;

create function staff.scan_lock() returns void
language sql volatile set search_path = '' as $$
  select pg_advisory_xact_lock(hashtextextended('staff.scan_import', 0))
$$;

-- Give one row its state relative to the current active row of the same date + code + group.
-- Caller holds staff.scan_lock().
create function staff.scan_place(p_row_id uuid, p_origin text default 'import') returns text
language plpgsql security definer set search_path = '' as $$
declare
  r staff.scan_import_rows;
  a staff.scan_import_rows;
  v_kind text := 'contradiction';
  v_diff jsonb := '{}';
  k text;
begin
  select * into r from staff.scan_import_rows where id = p_row_id for update;
  select * into a from staff.scan_import_rows
   where data_date = r.data_date and scanner_code = r.scanner_code and row_group = r.row_group
     and state = 'active' and id <> r.id
   for update;
  if a.id is null then
    update staff.scan_import_rows set state = 'active', duplicate_of = null where id = r.id;
    return 'active';
  end if;
  if a.fingerprint = r.fingerprint then
    update staff.scan_import_rows set state = 'duplicate', duplicate_of = a.id where id = r.id;
    return 'duplicate';
  end if;

  -- A progression only adds information (a later report of the same day); it still needs HR's decision.
  if r.row_group = 'presence' then
    if a.kind = 'not_scanned' and r.kind = 'scanned' then v_kind := 'progression';
    elsif a.kind = 'scanned' and r.kind = 'scanned' and a.in_time is not distinct from r.in_time
          and a.out_time is null and r.out_time is not null then v_kind := 'progression';
    end if;
  elsif r.row_group = 'report_day' then
    if a.in_time is not distinct from r.in_time and a.out_time is null and r.out_time is not null then v_kind := 'progression'; end if;
  end if;
  for k in select jsonb_object_keys(staff.scan_row_values(r)) loop
    if staff.scan_row_values(a) -> k is distinct from staff.scan_row_values(r) -> k then
      v_diff := v_diff || jsonb_build_object(k, jsonb_build_object('existing', staff.scan_row_values(a) -> k, 'incoming', staff.scan_row_values(r) -> k));
    end if;
  end loop;
  update staff.scan_import_rows set state = 'pending_conflict', duplicate_of = null where id = r.id;
  insert into staff.scan_import_conflicts (existing_id, incoming_id, kind, differences, origin) values (a.id, r.id, v_kind, v_diff, p_origin);
  return 'pending_conflict';
end
$$;

-- jsonb time/number readers that raise a Thai message the import collects per row.
create function staff.scan_time(p jsonb, k text) returns time
language plpgsql immutable set search_path = '' as $$
declare v text := nullif(trim(coalesce(p ->> k, '')), '');
begin
  if v is null then return null; end if;
  if v !~ '^([01]?[0-9]|2[0-3]):[0-5][0-9]$' then raise exception 'เวลาไม่ถูกต้อง (%): %', k, v; end if;
  return v::time;
end
$$;
create function staff.scan_int(p jsonb, k text) returns integer
language plpgsql immutable set search_path = '' as $$
declare v text := nullif(trim(coalesce(p ->> k, '')), '');
begin
  if v is null then return null; end if;
  if v !~ '^[0-9]{1,6}$' then raise exception 'ตัวเลขนาทีไม่ถูกต้อง (%): %', k, v; end if;
  return v::integer;
end
$$;

-- ---------------------------------------------------------------------------
-- 4. Import (HR). p_dry_run = true checks everything and returns what WOULD happen, then rolls back.
-- ---------------------------------------------------------------------------
create function staff.import_scan_file(
  p_source_type  text,
  p_file_name    text,
  p_file_sha256  text,
  p_file_size    integer,
  p_rows         jsonb,
  p_data_date    date default null,      -- daily summary: date HR confirmed
  p_date_from    date default null,      -- attendance report: range HR confirmed
  p_date_to      date default null,
  p_file_meta    jsonb default '{}',
  p_warnings     jsonb default '[]',
  p_sheet_counts jsonb default '{}',
  p_dry_run      boolean default true
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_errors  jsonb := '[]';
  v_r       jsonb;
  v_n       integer := 0;
  v_rowno   text;
  v_group   text;
  v_kind    text;
  v_code    text;
  v_date    date;
  v_min     date;
  v_max     date;
  v_locked  date[];
  v_batch   uuid;
  v_id      uuid;
  v_state   text;
  v_counts  jsonb := '{"active": 0, "duplicate": 0, "pending_conflict": 0}';
  v_summary jsonb;
  v_prev    jsonb;
  v_dup     record;
begin
  if not staff.is_hr() then
    raise exception 'only HR may import scanner files' using errcode = '42501';
  end if;
  if p_source_type not in ('attendance_report', 'daily_summary') then raise exception 'unknown source type %', p_source_type; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) = 0 then raise exception 'ไม่มีแถวข้อมูล'; end if;
  if jsonb_array_length(p_rows) > 20000 then raise exception 'ไฟล์ใหญ่เกิน 20,000 แถว กรุณาแบ่งไฟล์'; end if;
  if coalesce(p_file_sha256, '') !~ '^[0-9a-f]{64}$' then raise exception 'invalid file hash'; end if;
  if coalesce(p_file_size, 0) <= 0 then raise exception 'invalid file size'; end if;
  perform staff.scan_lock();

  select b.id, b.file_name, b.confirmed_at into v_dup from staff.scan_import_batches b
   where b.file_sha256 = p_file_sha256 and b.status = 'confirmed';
  if v_dup.id is not null then
    return jsonb_build_object('ok', false, 'errors', jsonb_build_array(jsonb_build_object('row', null,
      'message', format('ไฟล์นี้นำเข้าแล้ว (ไฟล์เดียวกันทุกไบต์ ชื่อ %s นำเข้าเมื่อ %s) จึงไม่นำเข้าซ้ำ',
        v_dup.file_name, to_char(v_dup.confirmed_at at time zone 'Asia/Bangkok', 'DD/MM/YYYY HH24:MI')))),
      'summary', '{}'::jsonb);
  end if;

  -- Dates: HR confirms them; the server checks the confirmation matches the file.
  if p_source_type = 'daily_summary' then
    if p_data_date is null then raise exception 'ต้องระบุวันที่ของข้อมูล (HR ยืนยัน)'; end if;
    if p_data_date > staff.bangkok_today() then raise exception 'วันที่ของข้อมูลอยู่ในอนาคต'; end if;
    v_min := p_data_date; v_max := p_data_date;
  else
    if p_data_date is not null then raise exception 'รายงานเข้าออกใช้วันที่ในแต่ละแถว ไม่ต้องระบุวันที่เดียว'; end if;
    select min((e ->> 'date')::date), max((e ->> 'date')::date) into v_min, v_max
      from jsonb_array_elements(p_rows) e where (e ->> 'date') ~ '^\d{4}-\d{2}-\d{2}$';
    if v_min is null then raise exception 'ไม่มีวันที่ในแถวข้อมูล'; end if;
    if p_date_from is distinct from v_min or p_date_to is distinct from v_max then
      raise exception 'ช่วงวันที่ที่ยืนยัน (% ถึง %) ไม่ตรงกับไฟล์ (% ถึง %)', p_date_from, p_date_to, v_min, v_max;
    end if;
    if v_max > staff.bangkok_today() then raise exception 'มีวันที่ในไฟล์อยู่ในอนาคต (%)', v_max; end if;
  end if;

  -- Row checks (collect every problem; nothing is stored if any row fails).
  for v_r in select * from jsonb_array_elements(p_rows) loop
    v_n := v_n + 1;
    v_rowno := coalesce(nullif(v_r ->> 'sheet', '') || ' ', '') || coalesce(v_r ->> 'row', v_n::text);
    v_group := v_r ->> 'group'; v_kind := v_r ->> 'kind'; v_code := v_r ->> 'code';
    if coalesce(v_code, '') !~ '^[0-9]{8}$' then
      v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'รหัสต้องเป็นตัวเลข 8 หลัก: ' || coalesce(v_code, '(ว่าง)'));
      continue;
    end if;
    if p_source_type = 'daily_summary' then
      if not ((v_group = 'presence' and v_kind in ('scanned', 'not_scanned')) or (v_group = 'late' and v_kind = 'late')) then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'ชนิดแถวไม่ถูกต้องสำหรับไฟล์สรุปรายวัน'); continue;
      end if;
      if v_r ? 'date' then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'ไฟล์สรุปรายวันต้องใช้วันที่ที่ HR ยืนยันเท่านั้น'); continue;
      end if;
    else
      if not (v_group = 'report_day' and v_kind = 'report_day') then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'ชนิดแถวไม่ถูกต้องสำหรับรายงานเข้าออก'); continue;
      end if;
      if coalesce(v_r ->> 'date', '') !~ '^\d{4}-\d{2}-\d{2}$' then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'ไม่มีวันที่'); continue;
      end if;
    end if;
    begin
      perform staff.scan_time(v_r, 'in_time'), staff.scan_time(v_r, 'out_time'),
              staff.scan_time(v_r, 'scheduled_in'), staff.scan_time(v_r, 'scheduled_out'),
              staff.scan_int(v_r, 'late_minutes'), staff.scan_int(v_r, 'early_minutes'), staff.scan_int(v_r, 'ot_minutes'),
              staff.scan_int(v_r, 'total_minutes'), staff.scan_int(v_r, 'actual_minutes'),
              nullif(trim(coalesce(v_r ->> 'ot_count', '')), '')::numeric(8, 2);
      if v_kind = 'not_scanned' and (v_r ->> 'in_time' is not null or v_r ->> 'out_time' is not null) then
        raise exception 'แถว "ยังไม่สแกน" ต้องไม่มีเวลา';
      end if;
      if jsonb_typeof(v_r -> 'raw') is distinct from 'array' then raise exception 'ไม่มีค่าดิบของแถว'; end if;
    exception when others then
      v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', sqlerrm);
    end;
  end loop;

  select array_agg(x.d order by x.d) into v_locked from (
    select distinct coalesce(p_data_date, (e ->> 'date')::date) as d from jsonb_array_elements(p_rows) e
     where p_data_date is not null or (e ->> 'date') ~ '^\d{4}-\d{2}-\d{2}$') x
   where staff.scan_date_locked(x.d);
  if v_locked is not null then
    v_errors := v_errors || jsonb_build_object('row', null, 'message',
      'มีวันที่อยู่ในงวดค่าจ้างที่ปิด/จ่าย/เผยแพร่แล้ว จึงนำเข้าไม่ได้: ' || array_to_string(v_locked[1:10], ', '));
  end if;
  if jsonb_array_length(v_errors) > 0 then
    return jsonb_build_object('ok', false, 'errors', v_errors, 'summary', '{}'::jsonb);
  end if;

  -- Store and place. A dry run does the same work inside a sub-transaction and rolls it back.
  begin
    insert into staff.scan_import_batches (source_type, file_name, file_sha256, file_size, file_meta, data_date,
                                           date_from, date_to, sheet_counts, warnings)
    values (p_source_type, left(trim(coalesce(nullif(trim(p_file_name), ''), 'scan-file')), 255), p_file_sha256, p_file_size,
            coalesce(p_file_meta, '{}'), p_data_date, v_min, v_max, coalesce(p_sheet_counts, '{}'), coalesce(p_warnings, '[]'))
    returning id into v_batch;

    insert into staff.scan_import_rows (batch_id, sheet, row_number, row_group, kind, scanner_code, employee_id, data_date,
      in_time, out_time, scheduled_in, scheduled_out, late_minutes, early_minutes, ot_minutes, total_minutes, actual_minutes,
      ot_count, absent_flag, other_text, late_raw, department_text, shift_label, raw, fingerprint, state)
    select v_batch, coalesce(e ->> 'sheet', ''), coalesce((e ->> 'row')::integer, o::integer), e ->> 'group', e ->> 'kind', e ->> 'code',
      emp.id, coalesce(p_data_date, (e ->> 'date')::date),
      staff.scan_time(e, 'in_time'), staff.scan_time(e, 'out_time'), staff.scan_time(e, 'scheduled_in'), staff.scan_time(e, 'scheduled_out'),
      staff.scan_int(e, 'late_minutes'), staff.scan_int(e, 'early_minutes'), staff.scan_int(e, 'ot_minutes'),
      staff.scan_int(e, 'total_minutes'), staff.scan_int(e, 'actual_minutes'),
      nullif(trim(coalesce(e ->> 'ot_count', '')), '')::numeric(8, 2), coalesce((e ->> 'absent_flag')::boolean, false),
      coalesce(e ->> 'other_text', ''), coalesce(e ->> 'late_raw', ''), coalesce(e ->> 'department_text', ''),
      coalesce(e ->> 'shift_label', ''), e -> 'raw', repeat('0', 64), 'staged'
    from jsonb_array_elements(p_rows) with ordinality t(e, o)
    left join staff.employees emp on emp.employee_code = e ->> 'code';

    update staff.scan_import_rows r set fingerprint = staff.scan_row_fingerprint(r) where r.batch_id = v_batch;
    for v_id in select id from staff.scan_import_rows where batch_id = v_batch order by data_date, sheet, row_number loop
      v_state := staff.scan_place(v_id);
      v_counts := jsonb_set(v_counts, array[v_state], to_jsonb((v_counts ->> v_state)::integer + 1));
    end loop;

    v_summary := v_counts || jsonb_build_object(
      'rows', jsonb_array_length(p_rows),
      'people', (select count(distinct scanner_code) from staff.scan_import_rows where batch_id = v_batch),
      'unmatched_codes', coalesce((select jsonb_agg(distinct scanner_code) from staff.scan_import_rows where batch_id = v_batch and employee_id is null), '[]'),
      'scanner_absent_flags', (select count(*) from staff.scan_import_rows where batch_id = v_batch and (absent_flag or kind = 'not_scanned')),
      'in_without_out', (select count(*) from staff.scan_import_rows where batch_id = v_batch and in_time is not null and out_time is null),
      'date_from', v_min, 'date_to', v_max, 'data_date', p_data_date);
    if p_source_type = 'daily_summary' then
      -- People an earlier file of the same date listed but this one does not: shown, never inferred.
      select coalesce(jsonb_agg(distinct x.scanner_code), '[]') into v_prev from staff.scan_import_rows x
       where x.data_date = p_data_date and x.row_group = 'presence' and x.state = 'active' and x.batch_id <> v_batch
         and not exists (select 1 from staff.scan_import_rows y where y.batch_id = v_batch and y.scanner_code = x.scanner_code);
      v_summary := v_summary || jsonb_build_object('codes_in_earlier_data_but_not_in_this_file', v_prev);
    end if;
    update staff.scan_import_batches set summary = v_summary where id = v_batch;
    if p_dry_run then raise exception using errcode = 'QSPD1', message = 'dry run'; end if;
  exception when sqlstate 'QSPD1' then
    return jsonb_build_object('ok', true, 'dry_run', true, 'errors', '[]'::jsonb, 'summary', v_summary);
  end;
  return jsonb_build_object('ok', true, 'dry_run', false, 'batch_id', v_batch, 'errors', '[]'::jsonb, 'summary', v_summary);
end
$$;

-- ---------------------------------------------------------------------------
-- 5. HR decides a conflict: use the new row, or keep the existing one.
-- ---------------------------------------------------------------------------
create function staff.resolve_scan_conflict(p_conflict_id uuid, p_accept_new boolean, p_note text default null)
returns staff.scan_import_conflicts
language plpgsql security definer set search_path = '' as $$
declare
  c staff.scan_import_conflicts;
  ex staff.scan_import_rows;
  inc staff.scan_import_rows;
  v_other staff.scan_import_conflicts;
  v_dup uuid;
begin
  if not staff.is_hr() then raise exception 'only HR may decide scanner conflicts' using errcode = '42501'; end if;
  if p_accept_new is null then raise exception 'ต้องเลือกว่าจะใช้ข้อมูลใหม่หรือคงข้อมูลเดิม'; end if;
  perform staff.scan_lock();
  select * into c from staff.scan_import_conflicts where id = p_conflict_id for update;
  if c.id is null then raise exception 'ไม่พบรายการ'; end if;
  if c.status <> 'pending' then raise exception 'รายการนี้ตัดสินไปแล้ว'; end if;
  select * into ex from staff.scan_import_rows where id = c.existing_id for update;
  select * into inc from staff.scan_import_rows where id = c.incoming_id for update;
  if staff.scan_date_locked(ex.data_date) then raise exception 'วันที่นี้อยู่ในงวดค่าจ้างที่ปิดแล้ว จึงแก้ไม่ได้'; end if;

  if p_accept_new then
    update staff.scan_import_rows set state = 'superseded', superseded_by = inc.id where id = ex.id;
    update staff.scan_import_rows set state = 'active' where id = inc.id;
    update staff.scan_import_conflicts set status = 'accepted_new', resolved_by = staff.current_employee_id(), resolved_at = now(),
      note = nullif(trim(coalesce(p_note, '')), '') where id = c.id returning * into c;
    -- Rows that were compared with, or matched, the old row are compared again with the new one. A row that
    -- matched the old row now differs from the new one, so it goes back to HR as a 'recheck' conflict:
    -- nothing is overwritten or marked superseded without HR's decision.
    for v_other in select * from staff.scan_import_conflicts where existing_id = ex.id and status = 'pending' for update loop
      update staff.scan_import_conflicts set status = 'void', resolved_by = staff.current_employee_id(), resolved_at = now(),
        note = 'เทียบใหม่กับข้อมูลที่เลือกใช้' where id = v_other.id;
      perform staff.scan_place(v_other.incoming_id, 'recheck');
    end loop;
    for v_dup in select id from staff.scan_import_rows where duplicate_of = ex.id and state = 'duplicate' for update loop
      perform staff.scan_place(v_dup, 'recheck');
    end loop;
  else
    update staff.scan_import_rows set state = 'rejected' where id = inc.id;
    update staff.scan_import_conflicts set status = 'kept_existing', resolved_by = staff.current_employee_id(), resolved_at = now(),
      note = nullif(trim(coalesce(p_note, '')), '') where id = c.id returning * into c;
  end if;
  return c;
end
$$;

-- ---------------------------------------------------------------------------
-- 6. HR cancels a whole import. Refused if any of its dates is in a closed/paid/published pay period.
-- ---------------------------------------------------------------------------
create function staff.cancel_scan_batch(p_batch_id uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  b staff.scan_import_batches;
  v_locked date[];
  v_row staff.scan_import_rows;
  v_c staff.scan_import_conflicts;
  v_replace uuid[] := '{}';
  v_id uuid;
  v_re integer := 0;
  v_n integer := 0;
begin
  if not staff.is_hr() then raise exception 'only HR may cancel scanner imports' using errcode = '42501'; end if;
  if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'ต้องระบุเหตุผลการยกเลิกอย่างน้อย 5 ตัวอักษร'; end if;
  perform staff.scan_lock();
  select * into b from staff.scan_import_batches where id = p_batch_id for update;
  if b.id is null then raise exception 'ไม่พบชุดนำเข้า'; end if;
  if b.status = 'cancelled' then raise exception 'ชุดนี้ถูกยกเลิกไปแล้ว'; end if;
  select array_agg(distinct data_date order by data_date) into v_locked from staff.scan_import_rows
   where batch_id = b.id and staff.scan_date_locked(data_date);
  if v_locked is not null then
    raise exception 'ชุดนี้มีข้อมูลในงวดค่าจ้างที่ปิด/จ่าย/เผยแพร่แล้ว จึงยกเลิกไม่ได้: %', array_to_string(v_locked[1:10], ', ');
  end if;

  for v_c in select c.* from staff.scan_import_conflicts c
              where c.status = 'pending'
                and (c.existing_id in (select id from staff.scan_import_rows where batch_id = b.id)
                  or c.incoming_id in (select id from staff.scan_import_rows where batch_id = b.id))
              for update loop
    update staff.scan_import_conflicts set status = 'void', resolved_by = staff.current_employee_id(), resolved_at = now(),
      note = 'ชุดนำเข้าถูกยกเลิก' where id = v_c.id;
    v_replace := v_replace || v_c.incoming_id;
  end loop;

  for v_row in select * from staff.scan_import_rows where batch_id = b.id order by data_date, sheet, row_number for update loop
    v_n := v_n + 1;
    update staff.scan_import_rows set state = 'cancelled', duplicate_of = null, superseded_by = null where id = v_row.id;
    if v_row.state = 'active' then
      -- Bring back what this row had replaced, then re-place rows that depended on it.
      update staff.scan_import_rows set state = 'active', superseded_by = null
       where superseded_by = v_row.id and state = 'superseded' and batch_id <> b.id;
      v_replace := v_replace || array(select id from staff.scan_import_rows where duplicate_of = v_row.id and state = 'duplicate');
    end if;
  end loop;

  for v_id in select distinct u from unnest(v_replace) u loop
    if exists (select 1 from staff.scan_import_rows where id = v_id and batch_id <> b.id and state in ('duplicate', 'pending_conflict')) then
      perform staff.scan_place(v_id, 'recheck');
      v_re := v_re + 1;
    end if;
  end loop;

  update staff.scan_import_batches set status = 'cancelled', cancelled_by = staff.current_employee_id(), cancelled_at = now(),
    cancel_reason = trim(p_reason) where id = b.id;
  return jsonb_build_object('rows', v_n, 're_placed', v_re);
end
$$;

-- ---------------------------------------------------------------------------
-- 7. RLS and rights. HR and payroll read the import records; a supervisor or the employee sees only
--    rows of people they may already see (staff.can_view_employee). Nobody writes the tables directly.
-- ---------------------------------------------------------------------------
alter table staff.scan_import_batches   enable row level security;
alter table staff.scan_import_rows      enable row level security;
alter table staff.scan_import_conflicts enable row level security;
create policy scan_batches_read on staff.scan_import_batches for select to authenticated
  using (staff.is_hr() or staff.is_payroll());
create policy scan_conflicts_read on staff.scan_import_conflicts for select to authenticated
  using (staff.is_hr() or staff.is_payroll());
create policy scan_rows_read on staff.scan_import_rows for select to authenticated
  using (staff.is_hr() or staff.is_payroll() or (employee_id is not null and staff.can_view_employee(employee_id)));
revoke all on staff.scan_import_batches, staff.scan_import_rows, staff.scan_import_conflicts from public, anon, authenticated;
grant select on staff.scan_import_batches, staff.scan_import_rows, staff.scan_import_conflicts to authenticated;
grant all on staff.scan_import_batches, staff.scan_import_rows, staff.scan_import_conflicts to service_role;

revoke all on function staff.scan_import_guard(), staff.scan_row_values(staff.scan_import_rows),
  staff.scan_row_fingerprint(staff.scan_import_rows), staff.scan_lock(), staff.scan_place(uuid, text),
  staff.scan_time(jsonb, text), staff.scan_int(jsonb, text) from public, anon, authenticated;
revoke all on function staff.scan_date_locked(date),
  staff.import_scan_file(text, text, text, integer, jsonb, date, date, date, jsonb, jsonb, jsonb, boolean),
  staff.resolve_scan_conflict(uuid, boolean, text), staff.cancel_scan_batch(uuid, text) from public, anon;
grant execute on function staff.scan_date_locked(date),
  staff.import_scan_file(text, text, text, integer, jsonb, date, date, date, jsonb, jsonb, jsonb, boolean),
  staff.resolve_scan_conflict(uuid, boolean, text), staff.cancel_scan_batch(uuid, text) to authenticated;
