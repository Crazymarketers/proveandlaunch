-- How a person agreed to texts, and what they agreed to (finding IND-004, docs/industry/sales/RULES.md, 2026-12-21).
--
-- US (TCPA/FCC), UK (PECR) and Nigerian (NCC/NDPA) rules all expect a business to show how and when a person agreed to
-- marketing texts. sales.leads already keeps when (sms_consent_at) and who recorded it (sms_consent_by); this adds how
-- (on a call, a text reply, an email, a web form, in writing) and their words or the wording they agreed to.
--
-- Both are null when there is no consent; recording consent sets them and clearing it clears them (app and the check
-- below). Consent recorded before this migration keeps a null "how": it predates the rule and is shown as "not recorded".
--
-- Numbered 0112, after 0111. Main ends at 0091 and open pull requests hold 0092 to 0106; renumber at merge if needed.
-- Nullable columns with no default: catalog-only in Postgres 16, no rewrite.
-- Undo: alter table sales.leads drop constraint leads_sms_consent_how_valid, drop column sms_consent_how, drop column sms_consent_words;
alter table sales.leads add column sms_consent_how text, add column sms_consent_words text;
alter table sales.leads add constraint leads_sms_consent_how_valid check (
  (sms_consent_how is null or sms_consent_how in ('call','text_reply','email','web_form','in_writing'))
  and (sms_consent_words is null or length(sms_consent_words) <= 500)
  and (sms_consent_at is not null or (sms_consent_how is null and sms_consent_words is null))
);
