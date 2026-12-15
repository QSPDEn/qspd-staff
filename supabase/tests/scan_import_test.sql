-- Local SQL checks for 20261215000100_scan_imports.sql (run on a throw-away database, never on production).
-- Usage: psql -v ON_ERROR_STOP=1 -f scan_import_test.sql   (after all migrations; one transaction, rolled back)
-- All codes, names and times are synthetic.
\set QUIET on
\pset tuples_only on
\pset format unaligned
begin;
create or replace function pg_temp.as_user(p uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p::text, ''), false);
end $$;
create or replace function pg_temp.expect_error(p_sql text, p_like text) returns void language plpgsql as $$
begin
  execute p_sql;
  raise exception 'expected error like "%" but statement succeeded: %', p_like, p_sql;
exception when others then
  if sqlerrm like 'expected error%' then raise; end if;
  if sqlerrm not like '%' || p_like || '%' then
    raise exception 'expected error like "%" got "%" for %', p_like, sqlerrm, p_sql;
  end if;
end $$;
create or replace function pg_temp.eq(a anyelement, b anyelement, what text) returns void language plpgsql as $$
begin
  if a is distinct from b then raise exception 'FAIL %: got % expected %', what, a, b; end if;
  raise notice 'ok  %', what;
end $$;
create or replace function pg_temp.sha(p text) returns text language sql as $$ select encode(sha256(convert_to(p, 'UTF8')), 'hex') $$;
-- One attendance-report row (synthetic).
create or replace function pg_temp.rep(p_row int, p_code text, p_date text, p_in text, p_out text, p_absent boolean default false)
returns jsonb language sql as $$
  select jsonb_build_object('row', p_row, 'group', 'report_day', 'kind', 'report_day', 'code', p_code, 'date', p_date,
    'scheduled_in', '08:30', 'scheduled_out', '17:30', 'in_time', p_in, 'out_time', p_out, 'absent_flag', p_absent,
    'raw', jsonb_build_array(p_code, 'Synthetic', p_date, '08:30', '17:30', p_in, p_out))
$$;
create or replace function pg_temp.imp(p_type text, p_file text, p_rows jsonb, p_date date, p_from date, p_to date, p_dry boolean)
returns jsonb language sql as $$
  select staff.import_scan_file(p_type, p_file || '.xlsx', pg_temp.sha(p_file), 1000, p_rows, p_date, p_from, p_to,
    '{}'::jsonb, '[]'::jsonb, '{}'::jsonb, p_dry)
$$;

insert into auth.users (id) values ('00000000-0000-0000-0000-0000000000a1'), ('00000000-0000-0000-0000-0000000000a2'),
  ('00000000-0000-0000-0000-0000000000a3'), ('00000000-0000-0000-0000-0000000000a4');
insert into staff.employees (employee_code, full_name, role, user_id, can_payroll, department) values
  ('99000001', 'HR Test', 'hr', '00000000-0000-0000-0000-0000000000a1', false, 'Office'),
  ('99000002', 'Worker A', 'employee', '00000000-0000-0000-0000-0000000000a2', false, 'Line'),
  ('99000003', 'Worker B', 'employee', null, false, 'Other'),
  ('99000004', 'Payroll', 'employee', '00000000-0000-0000-0000-0000000000a3', true, 'Office'),
  ('99000005', 'Lead', 'supervisor', '00000000-0000-0000-0000-0000000000a4', false, 'Line');

-- Start from empty scanner tables inside this transaction (other test suites may have imported first; rolled back at the end).
truncate staff.scan_import_conflicts, staff.scan_import_rows, staff.scan_import_batches;

set role authenticated;

-- Rights ------------------------------------------------------------------------
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a2');
select pg_temp.expect_error($$select pg_temp.imp('attendance_report', 'f0',
  jsonb_build_array(pg_temp.rep(3, '99000002', '2026-11-02', '08:10', '17:40')), null, '2026-11-02', '2026-11-02', false)$$, 'only HR');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a3');
select pg_temp.expect_error($$select pg_temp.imp('attendance_report', 'f0',
  jsonb_build_array(pg_temp.rep(3, '99000002', '2026-11-02', '08:10', '17:40')), null, '2026-11-02', '2026-11-02', false)$$, 'only HR');

select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');   -- HR from here on
-- HR must confirm the date range the file shows
select pg_temp.expect_error($$select pg_temp.imp('attendance_report', 'f1',
  jsonb_build_array(pg_temp.rep(3, '99000002', '2026-11-02', '08:10', '17:40'), pg_temp.rep(4, '99000002', '2026-11-03', '08:12', null)),
  null, '2026-11-02', '2026-11-02', true)$$, 'ไม่ตรงกับไฟล์');
select pg_temp.expect_error($$select pg_temp.imp('daily_summary', 'd0',
  '[{"row":2,"sheet":"Report","group":"presence","kind":"scanned","code":"99000002","in_time":"08:00","raw":[]}]', null, null, null, true)$$, 'ต้องระบุวันที่');

-- Bad rows: every problem is listed, nothing is stored
select pg_temp.eq((pg_temp.imp('attendance_report', 'bad',
  jsonb_build_array(pg_temp.rep(3, '9900', '2026-11-02', '08:10', '17:40'), pg_temp.rep(4, '99000002', '2026-11-02', '25:10', null)),
  null, '2026-11-02', '2026-11-02', false) -> 'errors' -> 0 ->> 'message') like 'รหัสต้องเป็นตัวเลข 8 หลัก%', true, 'code must be 8 digits');
select pg_temp.eq(jsonb_array_length(pg_temp.imp('attendance_report', 'bad',
  jsonb_build_array(pg_temp.rep(3, '9900', '2026-11-02', '08:10', '17:40'), pg_temp.rep(4, '99000002', '2026-11-02', '25:10', null)),
  null, '2026-11-02', '2026-11-02', false) -> 'errors'), 2, 'all row errors are listed');
select pg_temp.eq((select count(*) from staff.scan_import_batches)::int, 0, 'nothing stored after errors');

-- Dry run: full preview, then rolled back
select pg_temp.eq((pg_temp.imp('attendance_report', 'f1',
  jsonb_build_array(pg_temp.rep(3, '99000002', '2026-11-02', '08:10', '17:40'), pg_temp.rep(4, '99000002', '2026-11-03', '08:12', null),
                    pg_temp.rep(5, '99000003', '2026-11-02', null, null, true), pg_temp.rep(6, '12345678', '2026-11-02', '08:00', '17:31')),
  null, '2026-11-02', '2026-11-03', true) -> 'summary') @> '{"active": 4, "duplicate": 0, "pending_conflict": 0,
  "unmatched_codes": ["12345678"], "scanner_absent_flags": 1, "in_without_out": 1}', true, 'dry run summary');
select pg_temp.eq((select count(*) from staff.scan_import_rows)::int, 0, 'dry run stores nothing');

-- Real import
select pg_temp.eq((pg_temp.imp('attendance_report', 'f1',
  jsonb_build_array(pg_temp.rep(3, '99000002', '2026-11-02', '08:10', '17:40'), pg_temp.rep(4, '99000002', '2026-11-03', '08:12', null),
                    pg_temp.rep(5, '99000003', '2026-11-02', null, null, true), pg_temp.rep(6, '12345678', '2026-11-02', '08:00', '17:31')),
  null, '2026-11-02', '2026-11-03', false) ->> 'ok'), 'true', 'report imported');
select pg_temp.eq((select count(*) from staff.scan_import_rows where state = 'active')::int, 4, 'four active rows');
select pg_temp.eq((select absent_flag from staff.scan_import_rows where scanner_code = '99000003'), true, 'scanner absent flag stored as stated');
select pg_temp.eq((select count(*) from staff.day_statuses d join staff.employees e on e.id = d.employee_id where e.employee_code like '990000%')::int, 0, 'no day status (absence) is written');
select pg_temp.eq((select count(*) from staff.attendance_logs a join staff.employees e on e.id = a.employee_id where e.employee_code like '990000%')::int, 0, 'no clock-in rows are created');
select pg_temp.eq((select employee_id is null from staff.scan_import_rows where scanner_code = '12345678'), true, 'unknown code kept unmatched (no name matching)');
-- File-level duplicate
select pg_temp.eq((pg_temp.imp('attendance_report', 'f1', jsonb_build_array(pg_temp.rep(3, '99000002', '2026-11-02', '08:10', '17:40')),
  null, '2026-11-02', '2026-11-02', false) -> 'errors' -> 0 ->> 'message') like 'ไฟล์นี้นำเข้าแล้ว%', true, 'same bytes refused');

-- Row-level duplicate and a later report of the same day (progression -> conflict, not overwrite)
select pg_temp.eq((pg_temp.imp('attendance_report', 'f2',
  jsonb_build_array(pg_temp.rep(3, '99000002', '2026-11-02', '08:10', '17:40'), pg_temp.rep(4, '99000002', '2026-11-03', '08:12', '17:35')),
  null, '2026-11-02', '2026-11-03', false) -> 'summary') @> '{"active": 0, "duplicate": 1, "pending_conflict": 1}', true, 'duplicate + conflict');
select pg_temp.eq((select out_time from staff.scan_import_rows where scanner_code = '99000002' and data_date = '2026-11-03' and state = 'active'),
  null::time, 'active row not overwritten');
select pg_temp.eq((select kind || ':' || (differences ? 'out_time')::text from staff.scan_import_conflicts where status = 'pending'),
  'progression:true', 'conflict kind and difference');
-- Direct writes are refused
select pg_temp.expect_error($$update staff.scan_import_rows set in_time = '07:00'$$, 'permission denied');
select pg_temp.expect_error($$delete from staff.scan_import_batches$$, 'permission denied');
select pg_temp.expect_error($$insert into staff.scan_import_conflicts (existing_id, incoming_id, kind, differences)
  select id, id, 'contradiction', '{}' from staff.scan_import_rows limit 1$$, 'permission denied');
-- HR accepts the new row
select null from staff.resolve_scan_conflict((select id from staff.scan_import_conflicts where status = 'pending'), true, 'รายงานหลังเลิกงาน');
select pg_temp.eq((select out_time from staff.scan_import_rows where scanner_code = '99000002' and data_date = '2026-11-03' and state = 'active'),
  '17:35'::time, 'accepted row is active');
select pg_temp.eq((select count(*) from staff.scan_import_rows where state = 'superseded')::int, 1, 'old row kept as superseded');
select pg_temp.expect_error($$select null from staff.resolve_scan_conflict((select id from staff.scan_import_conflicts limit 1), false)$$, 'ตัดสินไปแล้ว');

-- Cancel f2: the superseded row comes back, f2's rows are kept as cancelled
select pg_temp.expect_error($$select staff.cancel_scan_batch((select id from staff.scan_import_batches where file_name = 'f2.xlsx'), 'x')$$, 'เหตุผล');
select null from staff.cancel_scan_batch((select id from staff.scan_import_batches where file_name = 'f2.xlsx'), 'นำเข้าผิดไฟล์');
select pg_temp.eq((select out_time from staff.scan_import_rows where scanner_code = '99000002' and data_date = '2026-11-03' and state = 'active'),
  null::time, 'cancel restores the earlier row');
select pg_temp.eq((select count(*) from staff.scan_import_rows r join staff.scan_import_batches b on b.id = r.batch_id
  where b.file_name = 'f2.xlsx' and r.state = 'cancelled')::int, 2, 'cancelled rows are kept');
-- The same file can come back after a cancel
select pg_temp.eq((pg_temp.imp('attendance_report', 'f2',
  jsonb_build_array(pg_temp.rep(3, '99000002', '2026-11-02', '08:10', '17:40'), pg_temp.rep(4, '99000002', '2026-11-03', '08:12', '17:35')),
  null, '2026-11-02', '2026-11-03', true) ->> 'ok'), 'true', 'cancelled file may be imported again');

-- Daily summary: HR date, Absent = not scanned yet, a later file that shows a scan is a conflict
select pg_temp.eq((pg_temp.imp('daily_summary', 'd1', '[
  {"row":2,"sheet":"Report","group":"presence","kind":"scanned","code":"99000002","in_time":"07:58","raw":["99000002","x","07:58",null]},
  {"row":1,"sheet":"Absent","group":"presence","kind":"not_scanned","code":"99000003","raw":[1,"99000003","x"]},
  {"row":2,"sheet":"Late","group":"late","kind":"late","code":"99000002","late_minutes":"3","late_raw":"สาย 00:03","raw":[]}]',
  '2026-11-05', null, null, false) -> 'summary') @> '{"active": 3}', true, 'daily summary imported with HR date');
select pg_temp.eq((select count(*) from staff.day_statuses d join staff.employees e on e.id = d.employee_id where e.employee_code like '990000%')::int, 0, 'Absent sheet is not an absence');
select pg_temp.eq((pg_temp.imp('daily_summary', 'd9', '[
  {"row":1,"sheet":"Absent","group":"presence","kind":"not_scanned","code":"99000003","in_time":"08:00","raw":[]}]',
  '2026-11-05', null, null, true) -> 'errors' -> 0 ->> 'message') like '%ยังไม่สแกน%', true, 'not-scanned row may not carry a time');
select pg_temp.eq((pg_temp.imp('daily_summary', 'd2', '[
  {"row":2,"sheet":"Report","group":"presence","kind":"scanned","code":"99000002","in_time":"07:58","raw":["99000002","x","07:58",null]},
  {"row":3,"sheet":"Report","group":"presence","kind":"scanned","code":"99000003","in_time":"09:40","raw":["99000003","x","09:40",null]}]',
  '2026-11-05', null, null, false) -> 'summary') @> '{"duplicate": 1, "pending_conflict": 1}', true, 'intraday report -> conflict');
select null from staff.resolve_scan_conflict((select id from staff.scan_import_conflicts where status = 'pending'), false, 'ยึดรายงานแรก');
select pg_temp.eq((select kind from staff.scan_import_rows where scanner_code = '99000003' and data_date = '2026-11-05' and state = 'active'),
  'not_scanned', 'kept existing');
select pg_temp.eq((select count(*) from staff.scan_import_rows where state = 'rejected')::int, 1, 'rejected row kept');

-- Two later files for the same day: accepting one re-compares the other with it
select null from pg_temp.imp('attendance_report', 'g1', jsonb_build_array(pg_temp.rep(3, '99000003', '2026-11-10', '08:00', null)), null, '2026-11-10', '2026-11-10', false);
select null from pg_temp.imp('attendance_report', 'g2', jsonb_build_array(pg_temp.rep(3, '99000003', '2026-11-10', '08:00', '17:31')), null, '2026-11-10', '2026-11-10', false);
select null from pg_temp.imp('attendance_report', 'g3', jsonb_build_array(pg_temp.rep(3, '99000003', '2026-11-10', '08:00', '17:31')), null, '2026-11-10', '2026-11-10', false);
select pg_temp.eq((select count(*) from staff.scan_import_conflicts where status = 'pending')::int, 2, 'two pending conflicts against the first file');
select null from staff.resolve_scan_conflict((select c.id from staff.scan_import_conflicts c join staff.scan_import_rows r on r.id = c.incoming_id
  join staff.scan_import_batches b on b.id = r.batch_id where c.status = 'pending' and b.file_name = 'g2.xlsx'), true, 'ใช้รายงานเย็น');
select pg_temp.eq((select r.state from staff.scan_import_rows r join staff.scan_import_batches b on b.id = r.batch_id where b.file_name = 'g3.xlsx'),
  'duplicate', 'third file re-compared: now a duplicate of the accepted row');
select pg_temp.eq((select count(*) from staff.scan_import_conflicts where status = 'pending')::int, 0, 'no pending left');
-- Cancelling the file that holds the active row: what it replaced comes back, its duplicates are re-placed
select null from staff.cancel_scan_batch((select id from staff.scan_import_batches where file_name = 'g2.xlsx'), 'ทดสอบยกเลิก');
select pg_temp.eq((select r.state from staff.scan_import_rows r join staff.scan_import_batches b on b.id = r.batch_id where b.file_name = 'g1.xlsx'),
  'active', 'first file active again');
select pg_temp.eq((select r.state from staff.scan_import_rows r join staff.scan_import_batches b on b.id = r.batch_id where b.file_name = 'g3.xlsx'),
  'pending_conflict', 'third file goes back to HR as a conflict');

-- Same file again, a re-saved copy, then an updated file: after HR picks the updated rows, the re-saved copy
-- (which matched the old rows) comes back to HR as 'recheck' conflicts; nothing is replaced automatically.
select pg_temp.eq((pg_temp.imp('attendance_report', 'h1', jsonb_build_array(pg_temp.rep(3, '99000002', '2026-11-12', '08:00', null),
  pg_temp.rep(4, '99000003', '2026-11-12', '08:05', null)), null, '2026-11-12', '2026-11-12', false) -> 'summary') @> '{"active": 2}', true, 'h1 imported');
select pg_temp.eq((pg_temp.imp('attendance_report', 'h1', jsonb_build_array(pg_temp.rep(3, '99000002', '2026-11-12', '08:00', null),
  pg_temp.rep(4, '99000003', '2026-11-12', '08:05', null)), null, '2026-11-12', '2026-11-12', false) ->> 'ok'), 'false', 'same file again refused');
select pg_temp.eq((pg_temp.imp('attendance_report', 'h2', jsonb_build_array(pg_temp.rep(3, '99000002', '2026-11-12', '08:00', null),
  pg_temp.rep(4, '99000003', '2026-11-12', '08:05', null)), null, '2026-11-12', '2026-11-12', false) -> 'summary') @> '{"active": 0, "duplicate": 2}', true, 're-saved copy = duplicates');
select pg_temp.eq((pg_temp.imp('attendance_report', 'h3', jsonb_build_array(pg_temp.rep(3, '99000002', '2026-11-12', '08:00', '17:40'),
  pg_temp.rep(4, '99000003', '2026-11-12', '08:05', '17:35')), null, '2026-11-12', '2026-11-12', false) -> 'summary') @> '{"active": 0, "pending_conflict": 2}', true, 'updated file -> 2 conflicts');
select pg_temp.eq((select string_agg(distinct c.origin || ':' || c.kind, ',') from staff.scan_import_conflicts c
  join staff.scan_import_rows r on r.id = c.incoming_id where c.status = 'pending' and r.data_date = '2026-11-12'), 'import:progression', 'conflicts from the import');
do $$ declare v uuid; begin
  for v in select c.id from staff.scan_import_conflicts c
  join staff.scan_import_rows r on r.id = c.incoming_id where c.status = 'pending' and r.data_date = '2026-11-12' loop
    perform staff.resolve_scan_conflict(v, true, 'รายงานเย็น');
  end loop;
end $$;
create temp table h_states on commit drop as
  select b.file_name, r.scanner_code, r.state from staff.scan_import_rows r join staff.scan_import_batches b on b.id = r.batch_id
  where r.data_date = '2026-11-12';
select pg_temp.eq((select string_agg(file_name || '/' || state, ',' order by file_name) from h_states where scanner_code = '99000002'),
  'h1.xlsx/superseded,h2.xlsx/pending_conflict,h3.xlsx/active', 'after choosing h3: h1 superseded, copy h2 waits for HR');
select pg_temp.eq((select string_agg(c.origin || ':' || c.kind || ':' || eb.file_name || '>' || ib.file_name, ',') from staff.scan_import_conflicts c
  join staff.scan_import_rows e on e.id = c.existing_id join staff.scan_import_batches eb on eb.id = e.batch_id
  join staff.scan_import_rows i on i.id = c.incoming_id join staff.scan_import_batches ib on ib.id = i.batch_id
  where c.status = 'pending' and i.scanner_code = '99000002' and i.data_date = '2026-11-12'), 'recheck:contradiction:h3.xlsx>h2.xlsx', 'recheck conflict against the chosen row');
select pg_temp.eq((select count(*) from staff.scan_import_conflicts c join staff.scan_import_rows i on i.id = c.incoming_id
  where c.status = 'pending' and c.origin = 'recheck' and i.data_date = '2026-11-12')::int, 2, 'both copies wait for HR');
-- HR keeps the updated row for one person, and goes back to the copy for the other
do $$ declare v uuid; begin
  for v in select c.id from staff.scan_import_conflicts c
  join staff.scan_import_rows i on i.id = c.incoming_id where c.status = 'pending' and i.scanner_code = '99000002' and i.data_date = '2026-11-12' loop
    perform staff.resolve_scan_conflict(v, false, 'ใช้รายงานเย็น');
  end loop;
end $$;
do $$ declare v uuid; begin
  for v in select c.id from staff.scan_import_conflicts c
  join staff.scan_import_rows i on i.id = c.incoming_id where c.status = 'pending' and i.scanner_code = '99000003' and i.data_date = '2026-11-12' loop
    perform staff.resolve_scan_conflict(v, true, 'ยังไม่ได้ออกจริง');
  end loop;
end $$;
select pg_temp.eq((select string_agg(b.file_name || '/' || r.state, ',' order by b.file_name) from staff.scan_import_rows r
  join staff.scan_import_batches b on b.id = r.batch_id where r.data_date = '2026-11-12' and r.scanner_code = '99000002'),
  'h1.xlsx/superseded,h2.xlsx/rejected,h3.xlsx/active', 'kept the updated row');
select pg_temp.eq((select string_agg(b.file_name || '/' || r.state, ',' order by b.file_name) from staff.scan_import_rows r
  join staff.scan_import_batches b on b.id = r.batch_id where r.data_date = '2026-11-12' and r.scanner_code = '99000003'),
  'h1.xlsx/superseded,h2.xlsx/active,h3.xlsx/superseded', 'HR went back to the copy');
select pg_temp.eq((select count(*) from staff.scan_import_conflicts c join staff.scan_import_rows i on i.id = c.incoming_id
  where c.status = 'pending' and i.data_date = '2026-11-12')::int, 0, 'nothing left pending for 12 Nov');
select pg_temp.eq((select count(*) from staff.scan_import_rows where data_date = '2026-11-12' and state = 'active')::int, 2, 'one active row per person');

-- Read rights: employee sees own rows only, supervisor sees own department, payroll sees all
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a2');
select pg_temp.eq((select count(*) from staff.scan_import_rows where scanner_code <> '99000002')::int, 0, 'employee sees only own rows');
select pg_temp.eq((select count(*) from staff.scan_import_batches)::int, 0, 'employee sees no batches');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a4');
select pg_temp.eq((select count(distinct scanner_code) from staff.scan_import_rows)::int, 1, 'supervisor sees own department only');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a3');
select pg_temp.eq((select count(*) > 0 from staff.scan_import_batches), true, 'payroll reads batches');
select pg_temp.expect_error($$select staff.cancel_scan_batch((select id from staff.scan_import_batches limit 1), 'payroll ลอง')$$, 'only HR');

-- Closed pay period locks import, resolve and cancel
reset role;
insert into staff.pay_periods (name, period_type, start_date, end_date, pay_date, payroll_status)
values ('scan-test closed', 'custom', '2026-11-01', '2026-11-04', '2026-11-05', 'closed');
set role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select pg_temp.eq((pg_temp.imp('attendance_report', 'f3', jsonb_build_array(pg_temp.rep(3, '99000002', '2026-11-04', '08:10', '17:40')),
  null, '2026-11-04', '2026-11-04', true) -> 'errors' -> 0 ->> 'message') like '%งวดค่าจ้างที่ปิด%', true, 'import into closed period refused');
select pg_temp.expect_error($$select staff.cancel_scan_batch((select id from staff.scan_import_batches where file_name = 'f1.xlsx'), 'ลองยกเลิกงวดปิด')$$, 'ยกเลิกไม่ได้');
select pg_temp.eq((select status from staff.scan_import_batches where file_name = 'f1.xlsx'), 'confirmed', 'closed-period batch unchanged');
select pg_temp.eq((pg_temp.imp('daily_summary', 'd3', '[{"row":2,"sheet":"Report","group":"presence","kind":"scanned","code":"99000002","in_time":"08:00","raw":[]}]',
  '2026-11-06', null, null, true) ->> 'ok'), 'true', 'dates outside the closed period still import');

reset role;
select pg_temp.eq((select count(*) > 0 from staff.audit_log where table_name in ('scan_import_batches', 'scan_import_conflicts')), true, 'audit log written');
rollback;
\echo ALL SCAN IMPORT SQL CHECKS PASSED
