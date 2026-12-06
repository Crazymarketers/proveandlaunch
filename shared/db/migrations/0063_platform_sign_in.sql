-- "Sign in with <partner>" on Console → Integrations (2026-12-06).
--
-- Some partners let the platform's own account be connected by signing in (OAuth 2 authorization code with PKCE) instead
-- of pasting an API key: Resend and Telnyx today, Apollo once Apollo approves us as a partner app. The super admin
-- signs in once; the tokens the partner hands back are kept here, encrypted with VAULT_ENCRYPTION_KEY and bound to the
-- partner and column (so a ciphertext copied to another row or column doesn't open), and refreshed on the server.
--
-- One row per partner. Platform-only like the vault: businesses, salespeople and support staff never see it (forced RLS,
-- platform_only policy), and the app role can't delete rows: signing out wipes the ciphertext and keeps the row as a record.

create table integrations.platform_connections (
  id uuid primary key default gen_random_uuid(),
  provider_key text not null unique references integrations.providers(key),
  account_label text not null default '' check (length(account_label) <= 120),
  access_ct text not null default '',
  refresh_ct text,
  expires_at timestamptz,
  refresh_expires_at timestamptz,
  scopes text[] not null default '{}' check (cardinality(scopes) <= 50),
  status text not null default 'active' check (status in ('active','needs_reconnect','signed_out')),
  connected_by uuid references identity.users(id),
  connected_at timestamptz not null default now(),
  refreshed_at timestamptz,
  -- The last time the partner confirmed the sign-in still works (a token refresh), and what it said, in our own words.
  checked_at timestamptz,
  check_ok boolean,
  check_note text check (check_note is null or length(check_note) <= 300),
  constraint platform_connections_check_complete check ((checked_at is null) = (check_ok is null)),
  -- A signed-out row holds no secret at all.
  constraint platform_connections_signed_out_empty check (status <> 'signed_out' or (access_ct = '' and refresh_ct is null))
);

alter table integrations.platform_connections enable row level security;
alter table integrations.platform_connections force row level security;
create policy platform_only on integrations.platform_connections using (app.is_platform()) with check (app.is_platform());
grant select, insert, update on integrations.platform_connections to proveandlaunch_app;
