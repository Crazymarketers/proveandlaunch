-- The business's logo (asked for 2026-12-08: "Add your logo and colour" pointed at Settings, which had no logo upload).
--
-- Two columns on business.settings, the business module's own table, so the existing tenant_isolation policy (RLS) and
-- grants cover them. The server checks the file by its first bytes (PNG, JPEG or WebP only, never SVG) and its size; the
-- database checks the same again, so nothing else can be stored here.
--
-- Run in the Supabase SQL editor as the owner: `set local role proveandlaunch_owner;` then this file.
-- Numbered 0078 to stay clear of 0066–0077 on open pull requests. When the branded app (PR 69, 0068) merges, it reuses
-- this logo instead of keeping a second one.

alter table business.settings
  add column if not exists logo_mime text check (logo_mime in ('image/png', 'image/jpeg', 'image/webp')),
  add column if not exists logo bytea check (logo is null or octet_length(logo) between 1 and 102400);

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'settings_logo_pair' and conrelid = 'business.settings'::regclass) then
    alter table business.settings add constraint settings_logo_pair check ((logo is null) = (logo_mime is null));
  end if;
end $$;
