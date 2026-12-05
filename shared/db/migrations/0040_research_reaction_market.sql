-- Reaction and Market research models (replacing the generic social_reaction and market_simulation), and the cache of public World Bank figures the Market model uses.

-- Other research models are renamed or added in parallel migrations, so this rewrites whatever list the current check
-- holds, swapping only social_reaction -> reaction and market_simulation -> market, instead of writing the whole list.
-- Old rows hold the generic inputs, which the new models can't run or show. They are ended, not converted: their jobs
-- are dropped and they read as failed, with a message asking the business to set the experiment up again.
do $$
declare
  def text;
  models text[];
begin
  select pg_get_constraintdef(oid) into def from pg_constraint
   where conrelid = 'research.experiments'::regclass and conname = 'experiments_model_type_check';
  -- Works whether the check is written as IN ('a','b') or = ANY ('{a,b}'::text[]).
  select coalesce(array_agg(distinct m[1]) filter (where m[1] not in ('check', 'model_type', 'any', 'array', 'text', 'in')),
                  array['buyer_panel','scenario_simulation'])
    into models from regexp_matches(coalesce(def, ''), '([a-z][a-z_]+)', 'g') as m;
  models := array_remove(array_remove(models, 'social_reaction'), 'market_simulation') || array['reaction', 'market'];
  select array_agg(distinct x order by x) into models from unnest(models) as x;
  alter table research.experiments drop constraint if exists experiments_model_type_check;
  delete from research.jobs where experiment_id in (select id from research.experiments where model_type in ('social_reaction','market_simulation'));
  update research.experiments
     set model_type = case model_type when 'social_reaction' then 'reaction' else 'market' end,
         status = 'failed', percent = 0, result = null, error = 'This research model has changed. Set the experiment up again.',
         finished_at = coalesce(finished_at, now()), updated_at = now()
   where model_type in ('social_reaction','market_simulation');
  execute format('alter table research.experiments add constraint experiments_model_type_check check (model_type = any (%L::text[]))', models);
end $$;

-- World Bank, World Development Indicators (CC BY 4.0): public figures, no business data, so no tenant_id.
-- Anyone signed in may read them; only the platform (the background job) writes them. A null value records
-- "the World Bank has no figure", so the job doesn't ask again on every run.
create table research.public_figures (
  country_code text not null check (country_code ~ '^[A-Z]{2}$'),
  indicator text not null check (indicator ~ '^[A-Z0-9.]{3,40}$'),
  value double precision,
  year int check (year between 1960 and 2100),
  country_name text check (char_length(country_name) <= 120),
  fetched_at timestamptz not null,
  primary key (country_code, indicator)
);
alter table research.public_figures enable row level security;
alter table research.public_figures force row level security;
create policy read_all on research.public_figures for select using (true);
create policy platform_insert on research.public_figures for insert with check (app.is_platform());
create policy platform_update on research.public_figures for update using (app.is_platform()) with check (app.is_platform());
grant select, insert on research.public_figures to proveandlaunch_app;
grant update (value, year, country_name, fetched_at) on research.public_figures to proveandlaunch_app;
