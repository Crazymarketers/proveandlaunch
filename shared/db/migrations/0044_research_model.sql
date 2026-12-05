-- The one AI model all four research engines use. The super admin pastes its key on the console card
-- "Research AI model"; the key goes into the vault like any provider key (integrations.vault_secrets, only the last
-- four characters in the clear). The address and model names are not secret and live in research_model_settings.
-- The app sends all of it to an engine service with each run; the services keep no key of their own.
-- Platform-only: no business can read either row. Numbered 0044, after the research branches (0033-0043).

insert into integrations.providers(key, display_name, category, status, pillar, business_label, key_type, used_for, backup, sort)
values ('research_llm', 'Research AI model', 'research', 'disconnected', 'Research engine', 'Research', 'Platform key',
        'The AI model every research engine uses (ad, idea, reaction and market tests)', 'None', 80)
on conflict (key) do nothing;

create table integrations.research_model_settings (
  id boolean primary key default true check (id),  -- a single row
  base_url text not null check (base_url ~ '^https://[^/@?#\s]+(/[^?#\s]*)?$' and length(base_url) <= 300),
  chat_model text not null check (chat_model ~ '^[A-Za-z0-9][A-Za-z0-9._:/@-]*$' and length(chat_model) <= 100),
  embedding_model text not null default '' check (embedding_model = '' or (embedding_model ~ '^[A-Za-z0-9][A-Za-z0-9._:/@-]*$' and length(embedding_model) <= 100)),
  updated_at timestamptz not null default now(),
  updated_by uuid
);

alter table integrations.research_model_settings enable row level security;
alter table integrations.research_model_settings force row level security;
create policy platform_only on integrations.research_model_settings using (app.is_platform()) with check (app.is_platform());
grant select, insert, update, delete on integrations.research_model_settings to proveandlaunch_app;
