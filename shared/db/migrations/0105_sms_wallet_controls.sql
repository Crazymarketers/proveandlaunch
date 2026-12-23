-- Wallet controls the owner decided on 21 Dec 2026 (findings S-251 and S-253, BetaSMS spec phase 2 follow-up):
--
--  * Referral rewards are HELD for a while (billing.wallet_settings.referral_hold_days, 30 by default, 0 to 90) and only
--    then paid to the referrer, and TAKEN BACK if the payment that earned them is reversed. Before this, the reward was
--    paid the moment the referred business's first top-up was confirmed, so a card payment charged back the next day
--    still left the referrer with free credits (S-251, owner: "Yes").
--  * A top-up can now end REVERSED: the partner reports the payment reversed (a chargeback or refund), or a super admin
--    marks it so with their authenticator code. billing.reverse_topup takes the credits and bonus back from the
--    business, cancels a held referral reward or takes back a paid one, all in one transaction.
--  * LOOSENING the wallet settings needs a SECOND platform staff member (S-253, owner: "Yes"). A change that raises
--    the largest top-up, lowers the smallest, raises the referral share or cap, raises the amount one person may credit,
--    or shortens the referral hold waits in billing.wallet_settings_requests until someone else approves it with their
--    own code. Tightening applies at once. The table itself refuses a loosening from the app that no second person
--    approved in the same transaction (guard_wallet_settings), so a bug in the app can't skip the second person.
--
-- Undo (take a backup of billing.referrals and billing.topups first if any reward was held or top-up reversed):
--   drop function billing.reverse_topup(uuid, text, text), billing.release_referral(uuid), billing.hold_referral_longer(uuid, text);
--   drop trigger guard_wallet_settings on billing.wallet_settings; drop function billing.guard_wallet_settings();
--   drop function billing.guard_wallet_settings_request() cascade;
--   drop table billing.wallet_settings_requests;
--   restore billing.reward_referral, billing.guard_topup and billing.my_wallet_rules from 0096;
--   update billing.topups set status = 'paid' where status = 'reversed' (their credits were already taken back);
--   alter table billing.topups drop constraint topups_status_check, drop constraint topups_reversed_check,
--     drop constraint topups_check, drop column reversed_at, drop column reversed_why, then add 0096's two checks back;
--   alter table billing.referrals drop column state, drop column release_at, drop column paid_at, drop column undone_at;
--   alter table billing.wallet_settings drop column referral_hold_days.

-- ---------- Settings: how long a referral reward is held ----------

alter table billing.wallet_settings
  add column referral_hold_days int not null default 30 check (referral_hold_days between 0 and 90);

-- ---------- Referrals: held, paid, cancelled or taken back ----------

-- state is null until the referred business's first paid top-up decides the reward. Then:
--   held        the reward waits until release_at (a reversal in that time cancels it, nothing is paid);
--   paid        the referrer has the credits (a later reversal takes them back);
--   cancelled   the payment was reversed while the reward was held: nothing was ever paid;
--   taken_back  the payment was reversed after the reward was paid: the credits were taken back.
-- A cancelled or taken-back reward is final: a later top-up by the same business doesn't earn a new one, so nobody can
-- earn a reward, reverse the payment and earn it again.
alter table billing.referrals
  add column state text check (state in ('held', 'paid', 'cancelled', 'taken_back')),
  add column release_at timestamptz,
  add column paid_at timestamptz,
  add column undone_at timestamptz;
update billing.referrals set state = 'paid', paid_at = rewarded_at where rewarded_at is not null;
alter table billing.referrals
  add constraint referrals_state_decided check ((state is null) = (rewarded_at is null)),
  add constraint referrals_state_held check (state is distinct from 'held' or release_at is not null),
  add constraint referrals_state_paid check ((state in ('paid', 'taken_back')) = (paid_at is not null)),
  add constraint referrals_state_undone check ((state in ('cancelled', 'taken_back')) = (undone_at is not null));
create index referrals_held on billing.referrals(release_at) where state = 'held';
create index referrals_topup on billing.referrals(topup_id) where topup_id is not null;

-- ---------- Top-ups: a paid one can be reversed ----------

alter table billing.topups
  add column reversed_at timestamptz,
  add column reversed_why text check (char_length(reversed_why) between 3 and 300);
alter table billing.topups drop constraint topups_status_check;
alter table billing.topups add constraint topups_status_check check (status in ('pending', 'paid', 'failed', 'expired', 'mismatch', 'reversed'));
alter table billing.topups drop constraint topups_check;
-- A reversed top-up was paid first, so it keeps when it was paid.
alter table billing.topups add constraint topups_check check ((status in ('paid', 'reversed')) = (paid_at is not null));
alter table billing.topups add constraint topups_reversed_check check ((status = 'reversed') = (reversed_at is not null and reversed_why is not null));
-- The app role has no grant on reversed_at or reversed_why, so only billing.reverse_topup (below) can reverse a top-up.

-- As in 0096, plus: a paid top-up may become reversed (only its status and the reversal columns change), and
-- reversed is final.
create or replace function billing.guard_topup() returns trigger language plpgsql as $$
begin
  if (new.tenant_id, new.gateway, new.reference, new.currency, new.amount_minor, new.credits, new.created_by, new.created_at, new.promo_code)
     is distinct from (old.tenant_id, old.gateway, old.reference, old.currency, old.amount_minor, old.credits, old.created_by, old.created_at, old.promo_code) then
    raise exception 'only a top-up''s outcome can change' using errcode = '42501';
  end if;
  if old.status in ('mismatch', 'reversed') then raise exception 'a finished top-up can''t change' using errcode = '42501'; end if;
  if old.status = 'paid' then
    if new.status = 'paid' and old.promo_id is null and old.bonus_credits = 0
       and (new.provider_ref, new.paid_at, new.reversed_at) is not distinct from (old.provider_ref, old.paid_at, old.reversed_at) then return new; end if;
    if new.status = 'reversed'
       and (new.promo_id, new.bonus_credits, new.provider_ref, new.paid_at) is not distinct from (old.promo_id, old.bonus_credits, old.provider_ref, old.paid_at) then return new; end if;
    raise exception 'a finished top-up can''t change' using errcode = '42501';
  end if;
  if new.status = 'reversed' then raise exception 'only a paid top-up can be reversed' using errcode = '42501'; end if;
  if old.status in ('failed', 'expired') and new.status not in ('paid', old.status) then
    raise exception 'a finished top-up can''t change' using errcode = '42501';
  end if;
  if new.status <> 'paid' and (new.promo_id is not null or new.bonus_credits <> 0) then
    raise exception 'only a paid top-up records a promo' using errcode = '42501';
  end if;
  return new;
end $$;

-- ---------- Rewarding, releasing and reversing ----------

-- As in 0096, but the reward is HELD for the hold days instead of paid at once (0 days pays at once, as before). The
-- ledger line carries ref 'referral:<referred business>', so it can only ever be added once.
create or replace function billing.reward_referral(p_tenant uuid, p_topup uuid) returns int
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare r billing.referrals; t billing.topups; s billing.wallet_settings; c int;
begin
  if not (app.is_platform() or p_tenant = app.current_tenant()) then raise exception 'not your business' using errcode = '42501'; end if;
  select * into r from billing.referrals where tenant_id = p_tenant for update;
  if r.tenant_id is null or r.rewarded_at is not null then return 0; end if;
  select * into t from billing.topups where id = p_topup and tenant_id = p_tenant and status = 'paid';
  if t.id is null then return 0; end if;
  if not exists (select 1 from billing.credit_ledger where tenant_id = p_tenant and ref = 'topup:' || t.reference and kind = 'purchase') then return 0; end if;
  select * into s from billing.wallet_settings;
  if s.referral_pct <= 0 then return 0; end if;
  c := greatest(least(floor(t.credits::numeric * s.referral_pct / 100)::int, s.referral_cap_credits), 0);
  if c > 0 and s.referral_hold_days > 0 then
    update billing.referrals set rewarded_at = now(), reward_credits = c, topup_id = t.id, state = 'held',
           release_at = now() + make_interval(days => s.referral_hold_days) where tenant_id = p_tenant;
    insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
      values (r.referrer_tenant_id, app.current_user_id(), app.current_role(), 'wallet.referral_held', 'topup', t.reference,
              jsonb_build_object('field', 'Credits', 'before', '—', 'after', c || ' on hold', 'referred', p_tenant,
                                 'label', 'Referral reward on hold until ' || to_char(now() + make_interval(days => s.referral_hold_days), 'YYYY-MM-DD') || ', when the payment has cleared'));
    return c;
  end if;
  update billing.referrals set rewarded_at = now(), reward_credits = c, topup_id = t.id, state = 'paid', paid_at = now() where tenant_id = p_tenant;
  if c <= 0 then return 0; end if;
  insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id, ref)
    values (r.referrer_tenant_id, c, 'Referral reward: a business you referred made its first top-up', 'promo', null, 'referral:' || p_tenant);
  -- Recorded in the referrer's own audit log too, so the business that receives the credits can see why.
  insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
    values (r.referrer_tenant_id, app.current_user_id(), app.current_role(), 'wallet.referral_rewarded', 'topup', t.reference,
            jsonb_build_object('field', 'Credits', 'before', '—', 'after', '+' || c, 'label', 'Referral reward: a business you referred made its first top-up', 'referred', p_tenant));
  return c;
end $$;

-- Pays one held reward whose hold is over and whose top-up is still paid (scheduled job only: the platform acting as
-- the system user). The job asks the partner about the payment once more first (platform/billing/wallet.ts).
create or replace function billing.release_referral(p_tenant uuid) returns int
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare r billing.referrals; t billing.topups;
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the scheduled job releases referral rewards' using errcode = '42501';
  end if;
  select * into r from billing.referrals where tenant_id = p_tenant for update;
  if r.state is distinct from 'held' or r.release_at > now() then return 0; end if;
  select * into t from billing.topups where id = r.topup_id and status = 'paid';
  if t.id is null then return 0; end if;
  insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id, ref)
    values (r.referrer_tenant_id, r.reward_credits, 'Referral reward: a business you referred made its first top-up', 'promo', null, 'referral:' || p_tenant)
    on conflict (tenant_id, ref) where ref is not null do nothing;
  update billing.referrals set state = 'paid', paid_at = now() where tenant_id = p_tenant;
  insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
    values (r.referrer_tenant_id, app.current_user_id(), app.current_role(), 'wallet.referral_rewarded', 'topup', t.reference,
            jsonb_build_object('field', 'Credits', 'before', r.reward_credits || ' on hold', 'after', '+' || r.reward_credits,
                               'label', 'Referral reward paid: the payment cleared', 'referred', p_tenant));
  return r.reward_credits;
end $$;

-- Reverses one paid top-up: marks it reversed, takes its credits and bonus back from the business, and cancels the
-- referral reward it earned (held) or takes it back from the referrer (paid). Called by the platform (a super admin,
-- after their code) or by the system inside the business (the partner reported the payment reversed). Returns no row
-- when the top-up isn't paid. The business's balance can go below zero: the money never arrived, so what was used
-- of it is owed, and sending stops until it is topped up again. Take-back lines carry a ref, so they happen once.
create or replace function billing.reverse_topup(p_tenant uuid, p_reference text, p_why text)
returns table(credits_back int, referral text, referral_credits int)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare t billing.topups; r billing.referrals; back int := 0; actor uuid := nullif(app.current_user_id(), '00000000-0000-0000-0000-000000000000'::uuid);
begin
  if not (app.is_platform() or (p_tenant = app.current_tenant() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid)) then
    raise exception 'only the platform or the payment check reverses a top-up' using errcode = '42501';
  end if;
  if char_length(btrim(coalesce(p_why, ''))) < 3 then raise exception 'say why the payment was reversed' using errcode = '22023'; end if;
  select * into t from billing.topups where reference = p_reference and tenant_id = p_tenant for update;
  if t.id is null or t.status <> 'paid' then return; end if;
  update billing.topups set status = 'reversed', reversed_at = now(), reversed_why = left(btrim(p_why), 300) where id = t.id;
  -- Only what was really credited is taken back: the purchase line is the proof, and the bonus came with it.
  if exists (select 1 from billing.credit_ledger where tenant_id = p_tenant and ref = 'topup:' || t.reference and kind = 'purchase') then
    back := t.credits + t.bonus_credits;
    insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id, ref)
      values (p_tenant, -back, 'Payment reversed: top-up ' || t.reference, 'correction', actor, 'topup-reversed:' || t.reference)
      on conflict (tenant_id, ref) where ref is not null do nothing;
  end if;
  select * into r from billing.referrals where tenant_id = p_tenant and topup_id = t.id for update;
  if r.state = 'held' then
    update billing.referrals set state = 'cancelled', undone_at = now() where tenant_id = p_tenant;
    insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
      values (r.referrer_tenant_id, app.current_user_id(), app.current_role(), 'wallet.referral_cancelled', 'topup', t.reference,
              jsonb_build_object('field', 'Credits', 'before', r.reward_credits || ' on hold', 'after', 'Cancelled', 'referred', p_tenant,
                                 'label', 'Referral reward cancelled: the payment that earned it was reversed'));
    return query select back, 'cancelled'::text, r.reward_credits;
    return;
  end if;
  if r.state = 'paid' then
    update billing.referrals set state = 'taken_back', undone_at = now() where tenant_id = p_tenant;
    if r.reward_credits > 0 then
      insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id, ref)
        values (r.referrer_tenant_id, -r.reward_credits, 'Referral reward taken back: the payment that earned it was reversed', 'correction', actor, 'referral-back:' || p_tenant)
        on conflict (tenant_id, ref) where ref is not null do nothing;
    end if;
    insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
      values (r.referrer_tenant_id, app.current_user_id(), app.current_role(), 'wallet.referral_taken_back', 'topup', t.reference,
              jsonb_build_object('field', 'Credits', 'before', '+' || r.reward_credits, 'after', '-' || r.reward_credits, 'referred', p_tenant,
                                 'label', 'Referral reward taken back: the payment that earned it was reversed'));
    return query select back, 'taken_back'::text, r.reward_credits;
    return;
  end if;
  return query select back, 'none'::text, 0;
end $$;

-- The business's wallet page also says how long a referral reward is held (the return type changes, so drop first).
drop function billing.my_wallet_rules();
create function billing.my_wallet_rules() returns table(min_topup_minor bigint, max_topup_minor bigint, referral_pct numeric, referral_hold_days int)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select s.min_topup_minor, s.max_topup_minor, s.referral_pct, s.referral_hold_days from billing.wallet_settings s
   where app.current_tenant() is not null or app.is_platform()
$$;

do $$ declare f text; begin
  foreach f in array array['billing.my_wallet_rules()', 'billing.release_referral(uuid)', 'billing.reverse_topup(uuid, text, text)'] loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to proveandlaunch_app', f);
  end loop;
end $$;

-- ---------- Wallet settings changes that wait for a second person (S-253) ----------

create table billing.wallet_settings_requests (
  id uuid primary key default gen_random_uuid(),
  -- The whole new settings, as asked for: approving applies exactly these.
  min_topup_minor bigint not null check (min_topup_minor > 0),
  max_topup_minor bigint not null check (max_topup_minor >= min_topup_minor),
  referral_pct numeric(5,2) not null check (referral_pct between 0 and 50),
  referral_cap_credits int not null check (referral_cap_credits >= 0),
  second_approval_over int not null check (second_approval_over between 0 and 1000000),
  referral_hold_days int not null check (referral_hold_days between 0 and 90),
  -- The settings' updated_at when it was asked: if they changed since, the request is out of date and can't be
  -- approved, so nobody approves a change against settings they didn't see.
  based_on timestamptz not null,
  maker uuid not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'refused', 'cancelled')),
  checker uuid,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  -- A waiting change can't be approved after 7 days; it has to be asked again (S-337).
  expires_at timestamptz not null default now() + interval '7 days',
  check (checker is null or checker <> maker),
  check ((status = 'pending') = (decided_at is null)),
  check (status <> 'approved' or checker is not null)
);
create index wallet_settings_requests_pending on billing.wallet_settings_requests(created_at) where status = 'pending';

alter table billing.wallet_settings_requests enable row level security;
alter table billing.wallet_settings_requests force row level security;
create policy platform_only on billing.wallet_settings_requests using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert (min_topup_minor, max_topup_minor, referral_pct, referral_cap_credits, second_approval_over, referral_hold_days, based_on, maker)
  on billing.wallet_settings_requests to proveandlaunch_app;
grant update (status, checker, decided_at) on billing.wallet_settings_requests to proveandlaunch_app;

-- S-333: the people on a request come from the signed session, never from what the app writes. The maker is whoever
-- asks; only a pending request can be decided, once, by the person deciding, now; a decided request never changes.
create or replace function billing.guard_wallet_settings_request() returns trigger language plpgsql as $$
begin
  if current_user <> 'proveandlaunch_app' then return new; end if;
  if tg_op = 'INSERT' then
    if new.maker is distinct from app.current_user_id() or new.status <> 'pending' then
      raise exception 'a settings change is asked in your own name' using errcode = '42501';
    end if;
    return new;
  end if;
  if old.status <> 'pending' then raise exception 'a decided settings change can''t change' using errcode = '42501'; end if;
  if (new.min_topup_minor, new.max_topup_minor, new.referral_pct, new.referral_cap_credits, new.second_approval_over, new.referral_hold_days, new.based_on, new.maker, new.created_at, new.expires_at)
     is distinct from (old.min_topup_minor, old.max_topup_minor, old.referral_pct, old.referral_cap_credits, old.second_approval_over, old.referral_hold_days, old.based_on, old.maker, old.created_at, old.expires_at)
     or new.decided_at is distinct from now()
     or (new.status in ('approved', 'refused') and new.checker is distinct from app.current_user_id())
     or (new.status = 'cancelled' and (old.maker is distinct from app.current_user_id() or new.checker is not null)) then
    raise exception 'only the person deciding can decide a settings change, once' using errcode = '42501';
  end if;
  if new.status = 'approved' and old.expires_at <= now() then raise exception 'this settings change has expired; ask again' using errcode = '42501'; end if;
  return new;
end $$;
create trigger guard_wallet_settings_request before insert or update on billing.wallet_settings_requests
  for each row execute function billing.guard_wallet_settings_request();

-- The app may tighten the settings on its own, but loosening any of them needs a request that a second person
-- approved in this same transaction (decided_at = now(), which is the transaction's start time) for exactly these
-- values, and the change is recorded in that person's name. The table owner (migrations, a person at the database's
-- own SQL editor, with a backup first) is outside the app's controls, as for every other guard.
-- The row is changed in the signed-in person's name, who must be the approver of a loosening (S-333).
create or replace function billing.guard_wallet_settings() returns trigger language plpgsql as $$
begin
  if current_user <> 'proveandlaunch_app' then return new; end if;
  if new.updated_by is distinct from app.current_user_id() then
    raise exception 'wallet settings are changed in your own name' using errcode = '42501';
  end if;
  if new.max_topup_minor > old.max_topup_minor or new.min_topup_minor < old.min_topup_minor
     or new.referral_pct > old.referral_pct or new.referral_cap_credits > old.referral_cap_credits
     or new.second_approval_over > old.second_approval_over or new.referral_hold_days < old.referral_hold_days then
    if not exists (select 1 from billing.wallet_settings_requests w
                    where w.status = 'approved' and w.decided_at = now() and w.checker = new.updated_by and w.maker <> new.updated_by
                      and w.expires_at > now()
                      and (w.min_topup_minor, w.max_topup_minor, w.referral_pct, w.referral_cap_credits, w.second_approval_over, w.referral_hold_days)
                        = (new.min_topup_minor, new.max_topup_minor, new.referral_pct, new.referral_cap_credits, new.second_approval_over, new.referral_hold_days)) then
      raise exception 'loosening the wallet settings needs a second person' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;
create trigger guard_wallet_settings before update on billing.wallet_settings for each row execute function billing.guard_wallet_settings();

-- S-335: a partner's dispute or refund notice for a paid top-up (signed webhook) keeps its referral reward on hold for
-- another 30 days from now, so it isn't paid while a person checks the dispute. Platform, or the system inside the
-- business (the webhook). Returns whether a held reward was found.
create or replace function billing.hold_referral_longer(p_tenant uuid, p_reference text) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare n int;
begin
  if not (app.is_platform() or (p_tenant = app.current_tenant() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid)) then
    raise exception 'only the platform or the payment check holds a reward' using errcode = '42501';
  end if;
  update billing.referrals r set release_at = greatest(r.release_at, now() + interval '30 days')
    from billing.topups t where r.tenant_id = p_tenant and r.state = 'held' and t.id = r.topup_id and t.reference = p_reference;
  get diagnostics n = row_count;
  return n > 0;
end $$;
revoke all on function billing.hold_referral_longer(uuid, text) from public;
grant execute on function billing.hold_referral_longer(uuid, text) to proveandlaunch_app;
