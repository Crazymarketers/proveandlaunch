-- Speed sweep 2026-12-07 (thread "Speed up the code and recheck security"). Numbered 0066, after 0065_assistant_tools.
-- Changes no rule: every policy allows and refuses exactly the same rows as before. It only changes how often Postgres
-- works the rules out.
--
-- 1. Row-level security checks once per query, not once per row.
--    Policies call app.current_tenant(), app.is_platform(), app.is_staff() and friends. Each of these reads the signed
--    request context through app.ctx(), which looks up the signing key and checks an HMAC. Written bare in a policy,
--    Postgres runs them again for every row it looks at: on a table with 20,000 rows for one business a count took about
--    500 ms. Wrapped as a sub-select, "(select app.current_tenant())", Postgres works each one out once per query (an
--    "initPlan") and the same count takes about 4 ms. This is Supabase's own advice for RLS performance.
--    The block below rewrites every policy that calls an app.<name>() function with no arguments. Functions that take
--    a column (app.support_open(tenant_id)) depend on the row, so they stay as they are; they only run once is_staff()
--    is true. Already-wrapped calls are left alone, so the block is safe to run twice.
--    tests/db/rls-initplan.test.ts fails if a later migration adds a policy with a bare call.
--
-- 2. Indexes the console and the lead import need.
--    integrations.provider_calls (one row per partner call, the fastest-growing table) had no index but its primary
--    key, yet the console header reads its last 24 hours on every console page, per partner.

do $$
declare
  p record;
  q text;
  c text;
  -- An app.<name>() call with no arguments that isn't already the body of a "SELECT ...".
  bare constant text := '(?<!SELECT )\m(app\.[a-z_]+)\(\)';
begin
  for p in
    select pol.polname, n.nspname, cl.relname, pg_get_expr(pol.polqual, pol.polrelid) qual, pg_get_expr(pol.polwithcheck, pol.polrelid) chk
    from pg_policy pol join pg_class cl on cl.oid = pol.polrelid join pg_namespace n on n.oid = cl.relnamespace
    where n.nspname not in ('pg_catalog', 'information_schema')
  loop
    q := case when p.qual is null then null else regexp_replace(p.qual, bare, '(SELECT \1())', 'g') end;
    c := case when p.chk is null then null else regexp_replace(p.chk, bare, '(SELECT \1())', 'g') end;
    if q is not distinct from p.qual and c is not distinct from p.chk then continue; end if;
    if q is not null and c is not null then
      execute format('alter policy %I on %I.%I using (%s) with check (%s)', p.polname, p.nspname, p.relname, q, c);
    elsif q is not null then
      execute format('alter policy %I on %I.%I using (%s)', p.polname, p.nspname, p.relname, q);
    else
      execute format('alter policy %I on %I.%I with check (%s)', p.polname, p.nspname, p.relname, c);
    end if;
  end loop;
end $$;

-- Console: calls, errors and latency per partner over the last 24 hours (integrations/live.ts) and this month's cost.
create index if not exists provider_calls_provider_at on integrations.provider_calls(provider_id, at desc);
-- Usage by business and by month (integrations/registry.ts, billing).
create index if not exists provider_calls_tenant_at on integrations.provider_calls(tenant_id, at) where tenant_id is not null;
-- Lead import and "already a lead?" checks look people up by email within one business.
create index if not exists contacts_tenant_email on sales.contacts(tenant_id, lower(email)) where email is not null;
