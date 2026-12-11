-- Turning off two-step sign-in from your own settings sends a security notice (template two_step_off).
-- The delivery log only accepts known templates, so add it to the list. account_exists (sign-up with an address that
-- already has an account) was missing from the list too, so recording it failed once email was live; it is added here.
-- No other schema change: turning two-step off updates the caller's own identity.users row under the existing RLS.
alter table integrations.mail_messages drop constraint if exists mail_messages_template_check;
alter table integrations.mail_messages add constraint mail_messages_template_check
  check (template in ('signup_code','invite','password_reset','account_exists','password_changed','two_step_off','security_alert','billing_receipt'));
