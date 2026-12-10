-- READ-ONLY inspection for an existing Supabase project (impact check before any migration).
-- Paste into Supabase Dashboard -> SQL Editor and run. It changes nothing.

-- 1. Schemas and table counts (spare-parts tables usually live in "public")
select n.nspname as schema, count(c.oid) filter (where c.relkind in ('r','p')) as tables
from pg_namespace n left join pg_class c on c.relnamespace = n.oid
where n.nspname not in ('pg_catalog','information_schema','pg_toast') and n.nspname not like 'pg_temp%'
group by 1 order by 1;

-- 2. Tables with RLS status and row estimates
select schemaname, tablename, rowsecurity as rls_enabled,
       (select reltuples::bigint from pg_class where oid = format('%I.%I', schemaname, tablename)::regclass) as approx_rows
from pg_tables where schemaname not in ('pg_catalog','information_schema') order by 1, 2;

-- 3. All RLS policies (including storage.objects)
select schemaname, tablename, policyname, cmd, roles, qual, with_check
from pg_policies order by 1, 2, 3;

-- 4. Auth users (count only, no personal data)
select count(*) as auth_users, count(*) filter (where email_confirmed_at is not null) as confirmed
from auth.users;

-- 5. Storage buckets and object counts
select b.id, b.public, b.file_size_limit, count(o.id) as objects
from storage.buckets b left join storage.objects o on o.bucket_id = b.id
group by 1, 2, 3 order by 1;

-- 6. Triggers on auth.users / storage.objects (a change here affects every app in the project)
select event_object_schema, event_object_table, trigger_name, action_statement
from information_schema.triggers
where event_object_schema in ('auth','storage') order by 1, 2, 3;

-- 7. Would QSPD Staff collide with anything? (expect zero rows)
select 'schema staff exists' as conflict from pg_namespace where nspname = 'staff'
union all select 'bucket staff-selfies exists' from storage.buckets where id = 'staff-selfies'
union all select 'policy ' || policyname from pg_policies where policyname like 'qspd_staff_%';
