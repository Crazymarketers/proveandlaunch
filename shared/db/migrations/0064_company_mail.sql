-- Company email account (2026-12-06): a business connects its Google Workspace or Microsoft 365 once, and every person's
-- CRM email then goes out from their own address through that company account (platform/integrations/company-mail.ts).
--
-- No tokens are stored here. Microsoft: app-only tokens are fetched per organisation with the platform app's secret.
-- Google: per-person tokens are minted with the platform's service account (domain-wide delegation). `directory` is the
-- Microsoft organisation id or the Google Workspace domain, proven by the owner's own sign-in, never typed in.
--
-- One company account per business, and one organisation/domain per business across the whole platform (a unique index
-- applies across businesses even though RLS hides other businesses' rows), so no business can send as another company.
-- Everyone in the business may read its row (the send path runs as the person sending); only the owner may change it.
-- Staff only during an owner-approved support session (support gate), and never write.

create table integrations.company_mail (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null unique references identity.tenants(id),
  provider_key text not null check (provider_key in ('GoogleWorkspaceMail','Microsoft365Mail')),
  directory text not null check (length(directory) between 3 and 253 and directory = lower(directory)),
  status text not null default 'pending' check (status in ('pending','active','needs_reconnect')),
  connected_by uuid not null references identity.users(id),
  connected_at timestamptz not null default now(),
  checked_at timestamptz,
  last_error text check (last_error is null or length(last_error) <= 200)
);
create unique index company_mail_one_business_per_directory on integrations.company_mail(provider_key, directory);

alter table integrations.company_mail enable row level security;
alter table integrations.company_mail force row level security;
create policy tenant_isolation on integrations.company_mail
  using (app.is_platform() or tenant_id = app.current_tenant()) with check (app.is_platform() or tenant_id = app.current_tenant());
-- Only the owner (or the platform) changes it; everyone in the business may read it.
create policy owner_writes on integrations.company_mail as restrictive for insert to public with check (app.is_platform() or app.current_role() = 'owner');
create policy owner_updates on integrations.company_mail as restrictive for update to public using (app.is_platform() or app.current_role() = 'owner') with check (app.is_platform() or app.current_role() = 'owner');
create policy owner_deletes on integrations.company_mail as restrictive for delete to public using (app.is_platform() or app.current_role() = 'owner');
create policy support_gate on integrations.company_mail as restrictive for all to public
  using (not app.is_staff() or app.support_open(tenant_id)) with check (not app.is_staff());
grant select, insert, update, delete on integrations.company_mail to proveandlaunch_app;

-- The provider rows the job runtime keys on (businesses see their own account's brand on their Email page only).
insert into integrations.providers(key, display_name, category, status, pillar, business_label, key_type, used_for, backup, sort)
values ('GoogleWorkspaceMail', 'Google Workspace (company email)', 'outreach', 'disconnected', 'Sales', 'Their company email', 'Customer sign-in',
        'Sending each person''s email from their own work address through the business''s Google Workspace (gmail.send by domain-wide delegation)', 'None', 53),
       ('Microsoft365Mail', 'Microsoft 365 (company email)', 'outreach', 'disconnected', 'Sales', 'Their company email', 'Customer sign-in',
        'Sending each person''s email from their own work address through the business''s Microsoft 365, reading replies (admin consent)', 'None', 54)
on conflict (key) do nothing;
