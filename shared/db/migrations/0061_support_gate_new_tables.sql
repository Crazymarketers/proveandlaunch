-- Support access gate for the content tables added after 0053 (security review 2026-12-06, finding H1).
--
-- 0053 put a restrictive `support_gate` policy on every content table that existed then: platform staff (a person, not the
-- system user) read a business's content only while a support session its owner approved is open, and never write it.
-- Tables created later (0054 media, 0055 smart briefs, 0060 sales workspace) and a few older ones holding what a business
-- wrote or knows (sales setup and knowledge base, opt-out list, prospect companies, book transfers) never got it, so any
-- signed-in staff member could read them without the owner's consent.
--
-- From here on tests/security/support-gate-coverage.test.ts fails CI when a table with tenant_id has neither this gate
-- nor a place on its short list of operational tables, so a new table can't be missed again.

do $$
declare t text;
begin
  foreach t in array array[
    -- 0054 / 0055: the business's own pictures, video, sound, what the media service saw and heard, and smart briefs.
    'research.media_assets', 'research.media_parts', 'research.creative_evidence', 'research.briefs', 'research.brief_turns',
    -- 0060: Autopilot settings and runs, Inbox state, owner-written sequences, each person's own profile.
    'ai.autopilot', 'ai.autopilot_people', 'ai.auto_followups', 'sales.inbox_done', 'integrations.demo_sequences', 'identity.user_profiles',
    -- Older tables with business content: sales setup (contract, ROI, knowledge base, relationship memory), the business's
    -- own do-not-contact list (people's emails and phone numbers), prospect companies, and book transfers.
    'sales.setup', 'sales.suppressions', 'sales.companies', 'sales.transfers'
  ] loop
    if to_regclass(t) is null then continue; end if;
    execute format('drop policy if exists support_gate on %s', t);
    execute format(
      'create policy support_gate on %s as restrictive for all to public '
      'using (not app.is_staff() or app.support_open(tenant_id)) with check (not app.is_staff())', t);
  end loop;
end $$;

-- The console's "Seeing and listening" card needs counts per business, never a file, a transcript or a brief. Like
-- research.console_runs (0053) it reads through this function, which returns numbers only and only to platform users.
create or replace function research.console_media_usage(p_from timestamptz, p_to timestamptz)
returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  select case when not app.is_platform() then jsonb_build_object('files', '[]'::jsonb, 'briefs', '[]'::jsonb, 'storage', '[]'::jsonb, 'refusals', '[]'::jsonb)
  else jsonb_build_object(
    'files', coalesce((select jsonb_agg(f) from (
        select a.tenant_id,
          count(*) filter (where a.purpose = 'research' and a.status = 'ready')::int ready,
          count(*) filter (where a.status = 'refused')::int refused,
          count(*) filter (where a.purpose = 'research' and a.status in ('uploaded','checking'))::int waiting,
          count(*) filter (where a.purpose = 'voice')::int voice,
          (coalesce(sum(e.duration_ms), 0) / 1000.0)::text seconds, coalesce(sum(e.tokens), 0)::text tokens
        from research.media_assets a left join research.creative_evidence e on e.tenant_id = a.tenant_id and e.asset_id = a.id
        where a.created_at >= p_from and a.created_at < p_to group by 1) f), '[]'::jsonb),
    'briefs', coalesce((select jsonb_agg(b) from (
        select tenant_id, count(*)::int n, coalesce(sum(tokens), 0)::text tokens from research.briefs
        where suggested_at >= p_from and suggested_at < p_to group by 1) b), '[]'::jsonb),
    'storage', coalesce((select jsonb_agg(s) from (
        select tenant_id, coalesce(sum(bytes), 0)::text bytes from research.media_assets where status <> 'uploading' group by 1) s), '[]'::jsonb),
    -- The refusal is the media service's fixed plain message (virus, type, size, length, unreadable), never file content.
    'refusals', coalesce((select jsonb_agg(r) from (
        select refusal, count(*)::int n from research.media_assets
        where status = 'refused' and created_at >= p_from and created_at < p_to group by 1) r), '[]'::jsonb))
  end
$$;
revoke all on function research.console_media_usage(timestamptz, timestamptz) from public;
grant execute on function research.console_media_usage(timestamptz, timestamptz) to proveandlaunch_app;
