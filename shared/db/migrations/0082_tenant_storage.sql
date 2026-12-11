-- How much data each business holds, for Console → Businesses (super admin only).
--
-- platform.tenant_storage() walks every app table that has a tenant_id column and adds up, per business, the number of
-- rows and their size on disk (pg_column_size of each row: table data, not indexes, so "about"), plus the files the
-- business has stored (ad images, uploaded research files, call recordings) from the byte counts kept with them.
-- It returns numbers only, never content, and only to a platform context; a business gets an empty result.
--
-- Why a function, not a query in the app: the app module (admin) may not read other modules' tables (rule 6), and the
-- answer needs every tenant table, including ones added later. Walking the catalog means a new module's tables are
-- counted without changing this function. Security definer so it can see every row; it checks the caller itself.
--
-- Numbered 0082: 0081 is taken by an open pull request. Additive only and safe to apply before the code ships.
-- Undo: drop function platform.tenant_storage();

create or replace function platform.tenant_storage()
returns table (tenant_id uuid, row_count bigint, data_bytes bigint, file_bytes bigint)
language plpgsql stable security definer set search_path = pg_catalog, public
as $$
declare
  parts text[] := '{}';
  r record;
begin
  if not app.is_platform() then return; end if;
  -- Every ordinary or partitioned table (not a partition, so nothing is counted twice) owned by the app's owner role
  -- that has a tenant_id column. Supabase's own schemas are owned by other roles, so they are never walked.
  for r in
    select n.nspname s, c.relname t
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped
    where c.relkind in ('r','p') and not c.relispartition and c.relowner = 'proveandlaunch_owner'::regrole
  loop
    parts := parts || format('select x.tenant_id, count(*)::bigint n, coalesce(sum(pg_column_size(x.*)), 0)::bigint b from %I.%I x where x.tenant_id is not null group by 1', r.s, r.t);
  end loop;
  if cardinality(parts) = 0 then parts := array['select null::uuid tenant_id, 0::bigint n, 0::bigint b where false']; end if;
  return query execute format($q$
    with d as (select tenant_id, sum(n)::bigint n, sum(b)::bigint b from (%s) u group by 1),
    -- Files: the bytes each stored file takes, from the size recorded with it (the files themselves live in R2).
    f as (
      select tenant_id, sum(bytes)::bigint fb from (
        select tenant_id, bytes::bigint from research.ad_assets
        union all select tenant_id, bytes from research.media_assets where status <> 'uploading'
        union all select tenant_id, coalesce(recording_bytes, 0)::bigint from integrations.calls where recording_status = 'stored'
      ) files group by 1)
    select t.id, coalesce(d.n, 0) + 1, coalesce(d.b, 0) + pg_column_size(t.*), coalesce(f.fb, 0)
    from identity.tenants t left join d on d.tenant_id = t.id left join f on f.tenant_id = t.id
  $q$, array_to_string(parts, ' union all '));
end $$;
revoke all on function platform.tenant_storage() from public;
grant execute on function platform.tenant_storage() to proveandlaunch_app;
