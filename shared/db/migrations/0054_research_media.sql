-- Research media: images, video and sound businesses upload so research can see and listen
-- (design: docs/superpowers/specs/2026-12-05-multimodal-research-design.md).
--
-- research.media_assets   one uploaded file (its real type from its bytes, size, state, 90-day delete date)
-- research.media_parts    the file's encrypted 8 MB parts (bytes here only when no R2 bucket is bound: local and tests)
-- research.creative_evidence  what the media service saw and heard (written in step 2), encrypted per business
--
-- Tenant tables: tenant_id, forced row-level security, no salespeople. Files are encrypted with the business's own key
-- before they are stored; the database never holds the plain bytes.

create table research.media_assets (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  created_by uuid not null references identity.users(id),
  kind text not null check (kind in ('image','video','audio')),
  mime text not null check (mime in (
    'image/png','image/jpeg','image/webp','image/gif','image/heic','image/heif','image/avif',
    'video/mp4','video/quicktime','video/x-m4v','video/webm',
    'audio/mpeg','audio/wav','audio/mp4','audio/aac','audio/ogg','audio/flac','audio/webm')),
  bytes bigint not null check (bytes between 1 and 209715200),                      -- 200 MB, the largest kind
  parts int not null check (parts between 1 and 25),                                -- 8 MB parts
  -- uploading → uploaded (all parts in) → checking (media service) → ready, or refused (never analysed).
  status text not null default 'uploading' check (status in ('uploading','uploaded','checking','ready','refused')),
  storage text not null check (storage in ('r2','db')),
  -- research: a file for research (analysed by the media service). voice: one spoken answer for the smart brief,
  -- read by the transcribe scenario and deleted the next day at the latest.
  purpose text not null default 'research' check (purpose in ('research','voice')),
  -- sha256 over the parts' own sha256s in order (each part's hash is checked as it arrives). Set on completion.
  sha256 text check (sha256 ~ '^[0-9a-f]{64}$'),
  refusal text check (char_length(refusal) <= 300),
  -- The media service's run while the file is being checked (status 'checking'), and the job's retry state.
  engine_run_id uuid,
  attempts int not null default 0 check (attempts between 0 and 20),
  next_check_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  delete_after timestamptz not null default now() + interval '90 days',
  check ((status = 'uploading') = (sha256 is null)),
  check (kind <> 'image' or bytes <= 10485760),                                     -- 10 MB
  check (kind <> 'audio' or bytes <= 52428800),                                     -- 50 MB
  check (purpose <> 'voice' or (kind = 'audio' and bytes <= 10485760)),            -- a spoken answer: 10 MB
  unique (tenant_id, id)
);
create index on research.media_assets(tenant_id, created_at desc);
create index on research.media_assets(delete_after);
create index on research.media_assets(status, created_at) where status = 'uploading';
create index on research.media_assets(next_check_at) where status in ('uploaded','checking');

create table research.media_parts (
  tenant_id uuid not null references identity.tenants(id),
  asset_id uuid not null,
  n int not null check (n between 0 and 24),
  bytes int not null check (bytes between 1 and 8388608),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  ciphertext bytea check (octet_length(ciphertext) <= 8388608 + 64),
  created_at timestamptz not null default now(),
  primary key (asset_id, n),
  foreign key (tenant_id, asset_id) references research.media_assets(tenant_id, id) on delete cascade
);

create table research.creative_evidence (
  asset_id uuid primary key,
  tenant_id uuid not null references identity.tenants(id),
  -- The record (observations, transcript, on-screen text, timeline), encrypted with the business's key.
  record_ciphertext text not null check (char_length(record_ciphertext) <= 2000000),
  -- Not secret: for lists, estimates and the console.
  duration_ms int check (duration_ms between 0 and 600000),
  width int check (width between 1 and 20000),
  height int check (height between 1 and 20000),
  frames int not null default 0 check (frames between 0 and 200),
  coverage text not null check (coverage in ('complete','partial')),
  analysed_by jsonb not null default '{}'::jsonb check (octet_length(analysed_by::text) <= 4000),
  flags int not null default 0 check (flags between 0 and 100),
  tokens int not null default 0 check (tokens >= 0),
  created_at timestamptz not null default now(),
  foreign key (tenant_id, asset_id) references research.media_assets(tenant_id, id) on delete cascade
);
create index on research.creative_evidence(tenant_id);

do $$
declare t text;
begin
  foreach t in array array['research.media_assets','research.media_parts','research.creative_evidence'] loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format('create policy tenant_isolation on %s using (app.is_platform() or tenant_id = app.current_tenant()) with check (app.is_platform() or tenant_id = app.current_tenant())', t);
    execute format('create policy no_sales on %s as restrictive for all using (not app.is_sales()) with check (not app.is_sales())', t);
  end loop;
end $$;

-- Files are added, completed, kept 90 days after use, then removed (by their uploader, a lead, or the cleanup job).
grant select, insert, delete on research.media_assets to proveandlaunch_app;
grant update (status, sha256, refusal, completed_at, delete_after, engine_run_id, attempts, next_check_at) on research.media_assets to proveandlaunch_app;
grant select, insert, delete on research.media_parts to proveandlaunch_app;
grant update (bytes, sha256, ciphertext, created_at) on research.media_parts to proveandlaunch_app;   -- a part sent again replaces itself
grant select, insert, delete on research.creative_evidence to proveandlaunch_app;
grant update (record_ciphertext, duration_ms, width, height, frames, coverage, analysed_by, flags, tokens) on research.creative_evidence to proveandlaunch_app;  -- a file analysed again
