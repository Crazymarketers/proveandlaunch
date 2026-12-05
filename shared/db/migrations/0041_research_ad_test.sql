-- Ad test research model: a fifth model type, and the images businesses upload for their ads.
-- Images are encrypted with the business's own key before they are stored. In production the encrypted bytes go to
-- the private R2 bucket (storage = 'r2', key research/<tenant_id>/<id>); without the bucket (local and tests) they
-- are kept in ciphertext. Either way this table is the only way to find an image, and it is row-level secured.

-- Other research models are renamed or added in parallel migrations, so this adds ad_test to whatever list the current
-- check holds instead of writing the whole list out (same approach as 0037 and 0039).
do $$
declare
  def text;
  models text[];
begin
  select pg_get_constraintdef(oid) into def from pg_constraint
   where conrelid = 'research.experiments'::regclass and conname = 'experiments_model_type_check';
  -- Works whether the check is written as IN ('a','b') or = ANY ('{a,b}'::text[]).
  select coalesce(array_agg(distinct m[1]) filter (where m[1] not in ('check', 'model_type', 'any', 'array', 'text', 'in')),
                  array['buyer_panel','scenario_simulation','social_reaction','market_simulation'])
    into models from regexp_matches(coalesce(def, ''), '([a-z][a-z_]+)', 'g') as m;
  select array_agg(distinct x order by x) into models from unnest(array_append(models, 'ad_test')) as x;
  alter table research.experiments drop constraint if exists experiments_model_type_check;
  execute format('alter table research.experiments add constraint experiments_model_type_check check (model_type = any (%L::text[]))', models);
end $$;

create table research.ad_assets (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  created_by uuid not null references identity.users(id),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  mime text not null check (mime in ('image/png','image/jpeg','image/webp')),
  bytes int not null check (bytes between 1 and 1572864),          -- 1.5 MB
  storage text not null check (storage in ('r2','db')),
  ciphertext bytea check (octet_length(ciphertext) <= 1572864 + 64),
  created_at timestamptz not null default now(),
  delete_after timestamptz not null default now() + interval '90 days',
  check ((storage = 'db') = (ciphertext is not null)),
  unique (tenant_id, id)
);
create index on research.ad_assets(tenant_id, created_at desc);
create index on research.ad_assets(delete_after);

alter table research.ad_assets enable row level security;
alter table research.ad_assets force row level security;
create policy tenant_isolation on research.ad_assets
  using (app.is_platform() or tenant_id = app.current_tenant())
  with check (app.is_platform() or tenant_id = app.current_tenant());
create policy no_sales on research.ad_assets as restrictive for all using (not app.is_sales()) with check (not app.is_sales());

-- Added, kept for 90 days after use, then removed by the cleanup job (as the platform). Never edited.
grant select, insert on research.ad_assets to proveandlaunch_app;
grant update (delete_after) on research.ad_assets to proveandlaunch_app;
grant delete on research.ad_assets to proveandlaunch_app;
