-- Sender name status per network and registry, and consent kept per number (findings IND-024 G11 and G12,
-- docs/industry/sms/RULES.md, 2026-12-21).
--
-- G11. In Nigeria each network approves a sender name on its own, so a name can be live on one network and still
-- waiting on another. Ireland (ComReg) and the UK (MEF registry) keep a registry of names. The business used to see
-- one status per country, so when texts to one network failed it couldn't tell why. messaging.sender_networks keeps
-- the status per network, written only by the super admin, read by the business. Sender names also gain:
--   loa_signed_on: the date on the letter of authorisation (UK networks want one under 30 days old when asked);
--   registry, registry_ref: which registry the name is listed in, and its reference there.
-- The country-level status (sender_ids.status) stays the switch that lets a name send; the per-network rows only
-- explain it. A route that carries only listed names (route_senders, 0085) is still how a network is held back.
--
-- G12. US (TCPA, claims up to 4 years), UK (PECR) and Nigerian (NDPA) rules expect proof of when and how each person
-- agreed. Consent was kept per group only (consent_source, 0095). Each number now keeps when it was confirmed
-- (consent_at), how (consent_how) and the wording the person agreed to (consent_words). Numbers saved before this
-- migration keep null and are shown as "recorded for the group". How long proof is kept once a number is deleted is
-- the owner's decision (finding S-373); until then it goes with the number.
--
-- Numbered 0116, after 0114 (main ends at 0114).
-- New nullable columns and a new table: catalog-only, no rewrite of messaging.contacts (the new index is built once).
-- Undo: drop index messaging.contacts_msisdn; drop table messaging.sender_networks; drop function messaging.stamp_sender_network();
--   alter table messaging.sender_ids drop constraint sender_ids_id_tenant;
--   put tenant_request on messaging.sender_ids back as in 0085 (without the three registry fields);
--   alter table messaging.sender_ids drop constraint sender_ids_registry_valid, drop column loa_signed_on,
--     drop column registry, drop column registry_ref;
--   revoke insert (consent_at, consent_how, consent_words) on messaging.contacts from proveandlaunch_app;
--   alter table messaging.contacts drop constraint contacts_consent_valid, drop column consent_at,
--     drop column consent_how, drop column consent_words;

-- A sender name keeps its business for good (S-378): the composite key lets each network row carry the same business,
-- and on update cascade keeps them equal even if the platform ever moved a name.
alter table messaging.sender_ids add constraint sender_ids_id_tenant unique (id, tenant_id);

create table messaging.sender_networks (
  sender_id uuid not null,
  tenant_id uuid not null references identity.tenants(id),
  -- One of the networks the super admin routes to in the name's country (checked by the app, S-375); never a partner.
  network text not null check (network ~ '^[a-z0-9_]{1,20}$'),
  status text not null check (status in ('submitted','approved','refused')),
  -- Read by the business word for word, so the app refuses a partner's name or code in it (rule 4, S-183).
  note text check (char_length(note) <= 300),
  updated_by uuid references identity.users(id),
  updated_at timestamptz not null default now(),
  primary key (sender_id, network),
  foreign key (sender_id, tenant_id) references messaging.sender_ids(id, tenant_id) on delete cascade on update cascade
);
create index on messaging.sender_networks(tenant_id);

-- Who changed a row and when come from the signed session, never from the caller (accountability rule, S-379).
create or replace function messaging.stamp_sender_network() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  new.updated_by := app.current_user_id();
  new.updated_at := now();
  return new;
end $$;
create trigger stamp_sender_network before insert or update on messaging.sender_networks
  for each row execute function messaging.stamp_sender_network();

alter table messaging.sender_networks enable row level security;
alter table messaging.sender_networks force row level security;
create policy tenant_read on messaging.sender_networks for select
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
create policy platform_write on messaging.sender_networks for all
  using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update, delete on messaging.sender_networks to proveandlaunch_app;

alter table messaging.sender_ids
  add column loa_signed_on date,
  add column registry text,
  add column registry_ref text;
-- A business's own request can't claim a letter date or a registry listing: only the super admin records them (S-374,
-- the same rule as S-138 for the other decision fields).
drop policy tenant_request on messaging.sender_ids;
create policy tenant_request on messaging.sender_ids for insert
  with check (tenant_id = (select app.current_tenant()) and status = 'requested' and decided_by is null and decided_at is null
              and not transactional and documents = '{}' and transactional_by is null and transactional_at is null
              and note is null and requested_by = (select app.current_user_id())
              and loa_signed_on is null and registry is null and registry_ref is null);
alter table messaging.sender_ids add constraint sender_ids_registry_valid check (
  (registry is null or registry in ('mef','comreg'))
  and (registry_ref is null or (registry is not null and registry_ref ~ '^[A-Za-z0-9 ./-]{1,40}$'))
);

alter table messaging.contacts
  add column consent_at timestamptz,
  add column consent_how text,
  add column consent_words text;
alter table messaging.contacts add constraint contacts_consent_valid check (
  (consent_how is null or consent_how in ('web_form','in_store','text_reply','call','in_writing','other'))
  and (consent_words is null or char_length(consent_words) <= 500)
  and (consent_at is not null or (consent_how is null and consent_words is null))
);
grant insert (consent_at, consent_how, consent_words) on messaging.contacts to proveandlaunch_app;
-- "Why did you text me?": the business looks one number up across its groups (contactConsent). Builds over the live
-- address book once and blocks writes to contacts while it builds (no CONCURRENTLY inside a transaction); it is small
-- today. Re-run in a quiet window if this migration is ever applied to a large address book.
create index contacts_msisdn on messaging.contacts(tenant_id, msisdn);
