-- The result of checking a provider key with the provider itself (a free sign-in check, never a paid lookup).
-- Kept on the key, so a replaced key starts unchecked and the console shows green or red for the key in use.
-- check_note is our own plain sentence (a balance, or why the provider refused); it never holds the key or the
-- provider's raw answer.

alter table integrations.provider_keys
  add column checked_at timestamptz,
  add column check_ok boolean,
  add column check_note text check (check_note is null or length(check_note) <= 300),
  add constraint provider_keys_check_complete check ((checked_at is null) = (check_ok is null));
