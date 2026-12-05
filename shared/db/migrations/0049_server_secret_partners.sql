-- Partners whose key is a server secret (a Cloudflare Worker secret), not a key in the vault: platform Stripe
-- (STRIPE_SECRET_KEY) and the sales assistant's AI model (ANTHROPIC_API_KEY). They now show on Console → Integrations
-- with a status, the masked key and a live check, but the key itself is never stored in the database and can't be
-- entered on the console: it stays where it is, outside the database, and is changed in Cloudflare.
-- The research AI model moves to the "AI" partner type, next to the sales assistant's model.
-- Numbered 0049: 0047 is taken twice by open branches (key checks, business payments), so 0048 is left for the renumber.

alter table integrations.providers drop constraint providers_key_type_check;
alter table integrations.providers add constraint providers_key_type_check
  check (key_type in ('Platform key','Customer sign-in','Self-hosted','Server secret'));

-- The last check of a server secret with its provider. check_last4 ties the answer to the key that was checked, so a
-- key changed in Cloudflare starts unchecked. check_note is our own plain sentence, never the key or a raw answer.
alter table integrations.providers
  add column server_checked_at timestamptz,
  add column server_check_ok boolean,
  add column server_check_note text check (server_check_note is null or length(server_check_note) <= 300),
  add column server_check_last4 text check (server_check_last4 is null or length(server_check_last4) = 4),
  add constraint providers_server_check_complete check ((server_checked_at is null) = (server_check_ok is null));

insert into integrations.providers(key, display_name, category, status, pillar, business_label, key_type, used_for, backup, sort)
values ('Stripe', 'Stripe', 'payments', 'disconnected', 'Payments', 'Their own card page', 'Server secret', 'Plans, credit packs and card payments', 'None', 70),
       ('assistant_llm', 'Sales assistant AI model', 'ai', 'disconnected', 'AI', 'Assistant', 'Server secret', 'Call summaries, openers and reply drafts for salespeople', 'None', 75)
on conflict (key) do update set key_type = 'Server secret', pillar = excluded.pillar, used_for = excluded.used_for;

update integrations.providers set pillar = 'AI' where key = 'research_llm';
