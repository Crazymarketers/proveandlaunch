-- Each person's own mailbox (Gmail, Outlook / Microsoft 365, or IMAP/SMTP with an app password), for sending one-to-one
-- outreach from their own address and reading the replies. The sign-in itself lives in integrations.user_connections
-- (0025), encrypted per business + person + provider. This adds the provider rows the job runtime keys on, a log of the
-- emails sent and replies found (ids and a recipient fingerprint only: no address, subject or text is stored), and when
-- each mailbox was last checked for replies.

-- ---------- Providers, as the super admin console lists them (businesses never see these names as data providers) ----------
insert into integrations.providers(key, display_name, category, status, pillar, business_label, key_type, used_for, backup, sort)
values ('Gmail', 'Gmail', 'outreach', 'disconnected', 'Sales', 'Their own mailbox', 'Customer sign-in', 'Sending email from their own address (replies after Google''s security assessment)', 'None', 50),
       ('Outlook', 'Outlook / Microsoft 365', 'outreach', 'disconnected', 'Sales', 'Their own mailbox', 'Customer sign-in', 'Sending email from their own address, reading replies', 'None', 51),
       ('ImapSmtp', 'Email (IMAP/SMTP)', 'outreach', 'disconnected', 'Sales', 'Their own mailbox', 'Customer sign-in', 'Yahoo, iCloud, Zoho, AOL, Fastmail, GMX and others: sending and replies', 'None', 52)
on conflict (key) do nothing;

-- ---------- What went out and what came back ----------
-- thread_key: our own id for the conversation (the first message's id row). message_id: the RFC 5322 Message-ID.
-- provider_*: the provider's ids (Gmail id/threadId, Graph id/conversationId; null for SMTP). recipient_hash: the privacy
-- fingerprint of the prospect's address (privacy.hashSubject), so erasure removes these rows and a reply can be checked
-- against who we wrote to without keeping the address. lead_id is the sales module's lead (no foreign key across modules).
create table integrations.mailbox_messages (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  user_id uuid not null references identity.users(id),
  provider_key text not null check (length(provider_key) <= 60),
  direction text not null check (direction in ('out','in')),
  lead_id uuid,
  thread_key uuid not null,
  message_id text check (message_id is null or (length(message_id) <= 300 and message_id like '<%@%>')),
  provider_message_id text check (length(provider_message_id) <= 400),
  provider_thread_id text check (length(provider_thread_id) <= 400),
  recipient_hash text check (recipient_hash is null or recipient_hash ~ '^[0-9a-f]{64}$'),
  opt_out boolean not null default false,
  created_at timestamptz not null default now()
);
create index on integrations.mailbox_messages(tenant_id, user_id, created_at desc);
create index on integrations.mailbox_messages(tenant_id, thread_key);
create index on integrations.mailbox_messages(recipient_hash);
-- A reply is recorded once, however many times the provider shows it to us.
create unique index mailbox_reply_once on integrations.mailbox_messages(tenant_id, user_id, provider_key, coalesce(message_id, provider_message_id)) where direction = 'in';
alter table integrations.mailbox_messages enable row level security;
alter table integrations.mailbox_messages force row level security;
-- Only the person whose mailbox it is (and the platform's own jobs) can see or write these rows. The owner sees counts
-- through mailbox_team_status(), never the rows.
create policy own_mailbox_messages on integrations.mailbox_messages
  using (app.is_platform() or (tenant_id = app.current_tenant() and user_id = app.current_user_id()))
  with check (app.is_platform() or (tenant_id = app.current_tenant() and user_id = app.current_user_id()));
grant select, insert on integrations.mailbox_messages to proveandlaunch_app;
grant delete on integrations.mailbox_messages to proveandlaunch_app;   -- retention (180 days) and erasure

-- ---------- When each mailbox was last checked for replies, and failed app-password checks ----------
-- connect_failures / connect_window_start: at most 5 failed sign-in checks per person per 15 minutes, so the connect form
-- can't be used to guess passwords against someone's mail server through us.
create table integrations.mailbox_state (
  tenant_id uuid not null references identity.tenants(id),
  user_id uuid not null references identity.users(id),
  provider_key text not null check (length(provider_key) <= 60),
  replies_checked_at timestamptz,
  last_error text check (length(last_error) <= 200),
  connect_failures int not null default 0 check (connect_failures >= 0),
  connect_window_start timestamptz,
  primary key (tenant_id, user_id, provider_key)
);
alter table integrations.mailbox_state enable row level security;
alter table integrations.mailbox_state force row level security;
create policy own_mailbox_state on integrations.mailbox_state
  using (app.is_platform() or (tenant_id = app.current_tenant() and user_id = app.current_user_id()))
  with check (app.is_platform() or (tenant_id = app.current_tenant() and user_id = app.current_user_id()));
grant select, insert, update, delete on integrations.mailbox_state to proveandlaunch_app;

-- ---------- The owner's view of the team's mailboxes: who is connected, does it work, how much went out today ----------
-- No secret, no message ids, no recipients. Owners only (the same rule as user_connection_status).
create or replace function integrations.mailbox_team_status()
returns table (user_id uuid, provider_key text, status text, account_label text, sent_today int)
language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select c.user_id, c.provider_key, c.status, c.account_label,
    (select count(*)::int from integrations.mailbox_messages m where m.tenant_id = c.tenant_id and m.user_id = c.user_id and m.direction = 'out'
       and m.created_at >= date_trunc('day', now()))
  from integrations.user_connections c
  where app.current_tenant() is not null and c.tenant_id = app.current_tenant() and app.current_role() = 'owner'
    and c.provider_key in ('Gmail','Outlook','ImapSmtp') and c.status <> 'disconnected'
$$;
revoke all on function integrations.mailbox_team_status() from public;
grant execute on function integrations.mailbox_team_status() to proveandlaunch_app;

-- ---------- Replies read from a mailbox land on the lead's timeline with no person attached (like sequence events) ----------
-- Keep every kind earlier migrations allow here (0024: sequence/call/text, 0047: invoice).
alter table sales.activities drop constraint activities_person_or_system;
alter table sales.activities add constraint activities_person_or_system check (user_id is not null or kind in ('sequence','call','text','invoice','email'));
