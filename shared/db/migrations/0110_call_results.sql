-- Call result codes (finding IND-008, docs/industry/sales/RULES.md, 2026-12-21).
--
-- Sales teams record what actually happened on every dial (reached, voicemail, no answer, gatekeeper, wrong person,
-- bad number, do not call) separately from what the buyer said (the four outcome tags). Without it, connect rate can't
-- be measured, voicemails look like conversations, and "do not call" relies on someone remembering to open the lead.
--
-- sales.activities.call_result holds the code for kind 'call' only (checked here as well as in the app). Null means the
-- call was logged without a result, which is how every call before this migration stays.
--
-- Numbered 0110: main ends at 0091 and open pull requests hold 0092 to 0106 (voice, SMS); renumber at merge if needed.
-- Adding a nullable column with no default is a catalog-only change in Postgres 16 (no table rewrite, no long lock).
-- Undo: alter table sales.activities drop constraint activities_call_result_valid, drop column call_result;

alter table sales.activities add column call_result text;
alter table sales.activities add constraint activities_call_result_valid check (
  call_result is null or (kind = 'call' and call_result in ('reached','voicemail','no_answer','gatekeeper','wrong_person','bad_number','do_not_call'))
);

