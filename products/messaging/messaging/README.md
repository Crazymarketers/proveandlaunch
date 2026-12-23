# products/messaging/messaging

The SMS gateway's data and server actions. Design: `sms/design/` (start with `data-model.md` and `admin-controls.md`).
Rules: `sms/guidelines/`.

## Boundaries

- Owns the `messaging` schema (migration `0085_messaging.sql`). Never reads another module's tables; it asks identity
  (`identity.can_text`) and billing (`billing.sms_balance_ucr`, `billing.sms_charge`) through their own functions.
- The gateway (`sms/gateway`) never calls this module. It connects as `proveandlaunch_smsgw` and may only execute the
  `messaging.gw_*` functions, which save and charge messages and record reports.
- Screens (owner, 13 Dec 2026, built 14 Dec): the console's SMS gateway pages (`app/console/sms`) read through
  `console.ts` and act through the actions in `index.ts`. The queue figures come from `messaging.platform_overview()`,
  which returns counts only, so the support gate on business messages stays shut. The Marketing department's SMS pages
  (`app/sms`) read through `business.ts` and the business views in `index.ts`, always inside the business's own
  row-level security.

## Files

| File | What |
| --- | --- |
| `index.ts` | Server actions: SMPP logins (super admin), API keys and sender name requests (business), prices |
| `access.ts` | `asPlatform` / `asBusiness`: the permission check and transaction every read and write goes through |
| `business.ts` | Read views for the Marketing SMS pages (sms.send): the business's overview figures and its sender names |
| `parts.ts` | SMS part counting with no imports, so the browser's message box counts parts exactly as the gateway charges them |
| `http-partners.ts` | Partners with only an HTTP API (0107): the profile schema (the gateway's `HttpProfile` rules) and each partner's secret report address |
| `country-rules.ts` | Promotion hours per country, blocked countries, generic and look-alike sender names (0108, industry rules) |
| `console.ts` | Read views for the console's SMS gateway pages (platform only): overview counts, partners, routes, sender names, exchange rates |
| `allowances.ts` | Staff SMS allowances (owner sets them, sms.allocate): what each person has spent and holds, the check at Send and at resume |
| `reports.ts` | Delivery reports for every department (who sees what is row-level security, migration 0091), the CSV download (10 an hour), and the super admin's traffic view (masked numbers, no text) |
| `platform.ts` | The super admin's queue and connection controls: campaigns sending or paused, speed ceilings, limits per business, every API key and webhook |
| `words.ts` | The super admin's spam and blocked words: spam (charged, never sent; migration 0093), refuse, or hold for review. Businesses have no list and never see this one |
| `reach.ts` | Numbers that never receive texts (owner, 20 Dec 2026; migration 0094): the super admin's list (learned from delivery results, or blocked by hand), the rules, which businesses are checked and whether their skipped texts are charged, the saving per business, and `rollNumberReach` for the scheduled check |
| `contacts.ts` | Address book (BetaSMS spec, 0095): groups of numbers with where consent came from, one group per network, rename, delete with a 30-day restore, 5,000,000 numbers per business under a lock; warn words and the credit value for the business screens |
| `wallet.ts` | The business Wallet page (BetaSMS spec phase 2): balance for everyone with sms.send; top-up, history, CSV and the referral link for the owner (billing.manage). Credits per payment come from the SMS credit value; wrong promo codes are rate-limited |
| `resellers.ts` | A reseller's Customers page (BetaSMS spec phase 3, owner only): sign-up link, customers' credits and SMS use, moving and taking back credits (authenticator code), credit given on credit, payments, limits, customers' own top-ups |
| `features.ts` | Per-business SMS switches (BetaSMS spec phase 3b, migration 0098): the super admin turns off web sending, API, SMPP, address book, repeats, scheduling, webhooks, downloads or top-ups for one business, with a note. The gateway refuses switched-off doors (`gw_accept` answers `not_allowed`, SMPP logins and API keys read as disabled) and the app checks `assertFeature` before each action |
| `support.ts` | Support conversations and scheduled reports (BetaSMS spec phase 4b, migration 0100): open, reply, close (business, `sms.send`), list, read (audited) and answer (console, `platform.sms.manage`); each person's scheduled report emails and the job that sends them (`sendDueReports`) |
| `report-mail.ts` | The one platform email SMS sends: "your scheduled report is ready", a link only (the outreach guard allows only this file) |
| `voice.ts` | Voice SMS (BetaSMS spec phase 5a, migration 0101): saved voice messages (read-out text or an uploaded MP3/WAV, encrypted, timed from its bytes), sends with numbers and consent, the cost by calling code, Start (charged once in `start_voice_campaign`), Stop, send again to those who didn't answer; the console's prices and traffic; `runVoiceCalls`, the scheduled job step (08:00-20:00 Lagos, opt-outs checked again, outcomes) |
| `newsletters.ts`, `newsletter-render.ts` | Email newsletters (BetaSMS spec phase 5b, migration 0102): From addresses (business asks, super admin approves), newsletters with consent and opt-outs (one address per mailbox), cost, Start (charged once in `start_newsletter`), Stop, "use again"; `runNewsletters` (job step, bulk email port, never platform email); `newsletterEvent` (public open/click/unsubscribe links, token = HMAC of the row); the renderer escapes everything a business wrote and tracks only links it wrote. Industry rules (0118, IND-017): `decideEmailSender` approves only when the From domain has SPF and DMARC (`shared/net/domain-check.ts`); `recordEmailComplaint` (for the email partner's feedback webhook) unsubscribes the person, warns at 0.1% and pauses the business at 0.3% over 30 days (`complaintLevel`); `liftEmailPause` (super admin, with a reason) |
| `bills.ts` | Airtime and bills (BetaSMS spec phase 5c, migration 0103): the owner buys airtime, data bundles, electricity tokens and TV plans with paid, settled credits (`buy_bill` charges under the spend lock, daily limit and code threshold on the day's total); `runBills` (job: each order pinned to one provider, bought in one call, refused ones refunded, unclear ones checked, never bought elsewhere); console products, limits, the per-business switch and decisions on unclear orders (with a code) |
| `ussd.ts`, `ussd-menu.ts` | USSD menus (BetaSMS spec phase 5d, migration 0104): `ussd-menu.ts` (no imports, also used by the editor's Try it box) reads a menu written as `[screen]` blocks with numbered choices or one typed question and walks it along what a caller pressed; `ussd.ts` has the business's menus (sms.manage: save, ask for a code, switch on and off, read answers), `ussdRequest` for each step of a dial from the public route, `purgeUssdSessions` (job), and the console's price and codes |
| `notices.ts` | Notices, banners and spending alerts (BetaSMS spec phase 4a, migration 0099): the business's notices (audience by row-level security, read marks, the consumer for `credits.purchased` and `kyc.decided`), banners the super admin posts, the platform's and the owner's alert levels, and the hourly spending check |
| `sensitive.ts` | The one rule for who may not read or fill a sensitive campaign (only the owner and its maker may), shared by the download, retries and the campaign actions |
| `numbers.ts` | Number tools with no imports (browser and server): normalise, network, check a list (valid, invalid, repeats, per network), split by network |
| `word-match.ts` | Matches a text against the super admin's warn words the same way the gateway matches spam words, so the red warning before Send agrees with the gateway |
| `secrets.ts` | SMPP password, system id and API key formats (shown once; only hashes stored) |
| `cidr.ts` | Allowed address ranges, with the gateway's limits (no wider than /8 or /16) |

## Test handsets (migration 0119)

`handsets.ts`: our own SIMs that receive test texts through each partner, to catch partners that report "delivered"
for texts that never arrive (IND-024 G9). Tables `test_handsets`, `probe_settings`, `probes`, `handset_key_misses`, all
platform-only. The gateway calls `gw_probes_due`, `gw_probe_sent`, `gw_probe_report`; the public endpoint
`/api/sms/handsets` calls `probe_received` (by key hash); the jobs route calls `checkSmsProbes` (`judge_probes`, system
only), which alerts on fakes and on many wrong keys. Audit: `sms.test_handset_added`, `sms.test_handset_changed`,
`sms.probe_settings_set`. Tests: `products/messaging/tests/messaging/test-handsets.test.ts`, gateway `partners/ProberTest.kt`.

## Number lookups (migration 0120)

`lookups.ts`: which network numbers waiting in campaigns are on today (HLR / MNP, IND-024 G10), through the
`number_lookup` port in `platform/integrations`. Tables `lookup_settings`, `number_networks`, platform-only.
`checkNumberLookups` (jobs route) uses `lookup_candidates` (system only); the gateway reads `gw_ported_numbers`.
Audit: `sms.lookup_settings_set`. Tests: `products/messaging/tests/messaging/number-lookups.test.ts`, gateway `RoutingTest` (moved number).

## Reseller prices (migration 0121)

`reseller-prices.ts`: a reseller's markup per country and network on what it pays, for all its customers or one
(IND-024 G13). Table `reseller_prices` (reseller's owner writes, only its own customers, at most 200 lines;
`guard_reseller_price` binds `updated_by` and writes the customer's audit entry); `reseller_earnings` (one insert-only
row per saved batch, from the `messages_reseller_earnings` trigger; all levels together never exceed what customers
paid, S-396) and `reseller_paid`. `price_for` now goes through `price_at` (own price, then reseller + markup, then
plan, cost-plus, list; at most three hops). `payResellerEarnings` (jobs route) pays whole credits as soon as they are earned (no holding period, owner 21 Dec) as
ledger kind `earning`. Gateway: `gw_reseller_prices` feeds `PriceTable`. Billing side: `billing.reseller_of`,
`my_customer`, `reseller_pairs`, `reseller_set_contact`, `guard_reseller_tree` (no loops, three hops at most).

0122 kept consent: `messaging.consent_records` (owner-only read, written only by the `contacts_keep_consent` trigger when
a number is deleted; kept 4 years). `contactConsent` also searches it. `checkConsentRecords` (jobs route) sends the
six-month `consent_storage` notice through `consent_storage_due` and purges past four years (`purge_consent_records`).
Branding: `business.my_reseller_brand()` (platform/business/white-label.ts `resellerBrand`). Audit: `reseller.price_set`,
`reseller.price_removed`, `reseller.contact_set`. Tests: `products/messaging/tests/messaging/reseller-prices.test.ts`, gateway `PriceTableTest`.

## Switches (migration 0125)

`feature_on()` also asks whether the part is on for the business (`messaging.feature_part` maps features to parts), so
the gateway, voice, email, bills and USSD stop with the switch. A reseller's owner switches parts for their customers on
Credits → Customers (`setCustomerParts`). Repeat sends and scheduled reports check the person's own switches too.
Support and the wallet belong to no part.

## Tables

Business (tenant_id, forced RLS): `smpp_logins` (since 0106 each row is one person's SMS sign-in: `user_id`, the owner's on/off `status` and addresses, the super admin's `platform_locked`, `http_any`; written only through `set_sms_signin` / `set_sms_signin_state`, see `signins.ts` and decision 0004), `api_keys`, `sender_ids`, `messages`, `message_texts` (encrypted,
90 days), `charge_carry`, `webhook_settings` (the business's webhook address and secret version; the secret itself is
derived from `SMS_WEBHOOK_KEY`, never stored), `webhook_deliveries` (read-only for the business; written by the gateway;
`http_idempotency` is platform-only), `campaigns` (encrypted text, speed, counts) and `campaign_recipients` (one row per
number, with its fixed random message id), both with the support gate; `campaign_limits` (the platform's per-business
limits, read-only for the business). Messages and texts also have the support gate. Platform only: `money_checks`
(days the SMS money check ran), `money_settlements` (differences the super admin settled), `partner_status` (each partner's binds as
the gateway last reported them) and `partner_health` (sent, delivered, failed and report delay per partner, network and UTC hour), and `reply_numbers` (numbers
phones reply to: one business's or shared, and the partners that carry them; a business reads its own). `inbound_messages`
(replies from phones) is business content with the support gate, like messages. The monthly archive
(`scripts/sms-archive/archive.ts`, `.github/workflows/sms-archive.yml`) uses `archive_exports` and `archive_export_ids`
(platform only: each export's month, count, checksum and R2 name, and exactly which messages it holds) and
`archived_totals` (what each business was priced for messages that have left, per month; a business reads its own,
and the daily money check adds it in). Its functions are owner-only: no app, gateway or business role can run them.
`demotion_settings` (platform only, one row) holds the quality bar for automatic demotion; `demote_weak_partners()`
runs after the hourly roll-up from the scheduled check (system context only), and `partners.demoted_at` /
`restored_at` record when a partner was demoted and put back. `message_resends` (platform only) records the first
partner of each message re-sent once through another partner, and `resend_settings` (platform only, one row) holds
the re-send switch and hourly cap (`resendSettings` / `setResendSettings`). `message_retries` (business, support gate)
records each failed message retried once (`retryFailedMessages`, into a sealed retry draft: `campaigns.retry` /
`sealed`). `failure_alert_settings` (platform only, one row) holds when route failures alert and the last daily
summary day; `route_failures(from, to)` and `failure_bursts()` (scheduled check only) feed `checkSmsFailures` and the
super admin's `routeFailures`. `price_plans` and `tenant_price_plans` (platform only) are shared price plans and who is on
which; plan lines are `rate_cards` rows with `plan_id`, and `price_for` prices a business's override, then its plan,
then the cost-plus price of its route, then the platform's list price. Cost-plus (owner, 13 Dec 2026): `routes.markup_pct[]`
and `markup_ucr[]` hold one markup per route partner; `credit_value` (one platform row) and `fx_rates` turn a partner's
buying price into µcr; `markup_price` charges the first partner that can carry plus its markup, and `routePrices` shows the
super admin each partner's sell price and what a failover leaves us. Platform only: `partners`, `routes`,
`partner_prices`, `rate_cards`, `fx_rates`, `content_rules`, `protected_senders`, `dnd_fingerprints`,
`message_routes`, plus each business's price overrides in `rate_cards` and route overrides in `routes`.

Unreachable numbers (migration 0094, platform only): `number_reach` (one row per number that failed or was blocked;
the app can't read the number column, only masked lists and a typed lookup), `reach_settings` (one row: failure days,
span, recheck window, whether expired counts, and the roll-up cursor) and `reach_businesses` (which businesses are
checked; `charge_skipped` false makes their skipped texts free). `gw_accept` saves a checked business's text to a
listed number as `rejected` with `error_code` `skipped:unreachable`, never queued, priced as usual
or at 0 with the waived price in `messages.waived_ucr`. A business is only told `skipped:unreachable`, blocked
numbers too; test keys never check; one-time codes are skipped only for numbers blocked by hand. A spam text (0093) is never skipped. `roll_number_reach` (system
context only, from the jobs route) learns the list from finished messages a partner took, counting only undelivered codes about the number
(`reach_settings.counted_codes`) and expired texts only when switched on.

Since 0126 `number_reach` is the book of every number a partner was given, delivered or not: `delivered_count` and
`failed_count` (all time), `failures` (counted failed texts since the last delivery), `failure_days`, `first_seen_at`.
Rows are never deleted by the roll-up; "Forget" zeroes the failures and keeps the counts. A number is unreachable when
`failures >= reach_settings.min_failures` (default 5, the owner's "stop after the fifth"), on at least
`min_failure_days` (default 2) UTC days, at least `min_span_days` (default 1) apart, within `recheck_days`. A switched-off
phone's texts expire and aren't counted unless `count_expired` is on. While the book is being rebuilt from the start
(`reach_settings.rebuilt` false) only numbers blocked by hand are skipped. The console lists all, delivering,
unreachable, watching and blocked numbers, four digits hidden.

Sender status per network (0116, `sender-networks.ts`): `sender_networks` (sender_id, network, status submitted/approved/refused, a note the business reads; platform writes, the business reads its own; a trigger keeps the business equal to the sender name's) and `sender_ids.loa_signed_on`, `registry` (mef, comreg), `registry_ref`. Information only: the country approval still lets a name send. Consent per number (0116): `contacts.consent_at`, `consent_how`, `consent_words`, set on every upload and copied by splits; `contactConsent` looks one number up (audited without it). Events: audit `sms.sender_network_set`, `sms.sender_registry_set`, `sms.consent_looked_up`.

Address book (0095): `contact_groups` and `contacts` (tenant_id, forced RLS, support gate, department scope like campaigns; the group's department and maker come from the session). Campaigns gained `repeat_every`, `repeat_total`, `repeat_made`, `repeat_next_at`, `repeat_of`, `repeat_no`: `releaseRepeats` (jobs route) makes each copy a day ahead as the person who started the series, and ends it if the first send was paused, stopped or held, or the person lost `sms.send`. `my_warn_words()` returns only the super admin's warn words; `my_credit_value()` the value of a credit.

Support and scheduled reports (0100): `support_tickets` and `support_messages` (no support gate: businesses write them to us; the opener and the SMS managers see a conversation; each side writes only as itself; the trigger `guard_support_update` lets a business only reopen or close; a reply from us writes a `support_reply` notice), `support_open_count()` (10 open per business), `report_schedules` (each person's own; `claim_report_schedules()` for the scheduled job only). Report downloads (`smsReportFile`) come as CSV, Excel (shared/files/xlsx.ts) or a PDF summary with masked numbers (shared/files/pdf.ts), in pieces of 50,000.

Voice SMS (0101): `voice_clips` (saved voice messages; recordings encrypted with aad `tenant:clip:voice`; never hard-deleted by the app), `voice_prices` (platform-only, per 30 seconds by calling code, longest code wins; businesses read `my_voice_prices()`), `voice_campaigns` (seen by the maker and the SMS managers; the trigger `guard_voice_campaign` lets the app only stop a send, so running is set only by `start_voice_campaign`, which checks the business may send, takes the spend lock and charges), `voice_calls` (numbers go only into a draft: `guard_voice_call_insert`; `via` and `provider_ref` are console-only). The job's `claim_voice_calls`, `voice_calls_to_check` and `set_voice_call` run only as the scheduled job. A `voice` feature switch joins the others in `business_features`.

Email newsletters (0102): `email_senders` (no support gate: asked of the platform; only the platform decides, `guard_email_sender`), `email_settings` (price per email, platform-only; `my_email_price()`), `newsletters` and `newsletter_recipients` (support gate; seen by the maker and the SMS managers; the app may only stop one, `guard_newsletter`; addresses only into a draft, `guard_newsletter_recipient`; `token_hash`, `via`, `provider_ref` are not readable by the app). Job-only `claim_newsletter_emails`, `set_newsletter_email`; `newsletter_event` for the public link routes (`/api/nl/o|c|u/<token>`, `/unsubscribe/<token>`). An `email` feature switch joins the others. Spam complaints (0118): `newsletter_recipients.complained_at`, `email_pauses` (no support gate: counts and the staff's note; only the platform lifts one), job-only `email_complaint(via, ref)`; `claim_newsletter_emails` skips paused businesses.

Airtime and bills (0103): `bill_products` and `bill_settings` (platform-only; `my_bill_products()`, `my_bill_limits()`), `bill_businesses` (platform-only switch, off unless on), `bill_orders` (support gate; the owner sees them; only `buy_bill` makes them and the job and console definers move them; `via` and `provider_ref` not readable by the app). Job-only `claim_bill_orders`, `bill_orders_to_check`, `set_bill_order` (expected state); console `resolve_bill_order` (review only), `bill_orders_for_review()` (last four digits only), `bill_traffic()`. A `bills` feature switch joins the others; ledger op `sms_bills` (refunds are kind `refund`).

USSD menus (0104): `ussd_menus` (support gate; owner and marketing lead; goes live only with a code, `guard_ussd_menu`), `ussd_codes` and `ussd_settings` (platform-only; `my_ussd_codes()`, `my_ussd_price()`), `ussd_sessions` and `ussd_answers` (support gate; written only by the dial-only definers `ussd_open` and `ussd_record`; the partner's session id isn't readable by the app), `ussd_carry` (platform-only part of a credit carried to the next session). Each session is charged as it starts, under the spend lock, ledger op `sms_ussd`; a later step continues it only for the same caller, menu and business within 5 minutes. Job-only `purge_ussd_sessions` (90 days); console `ussd_code_requests()`, `ussd_traffic()` (counts only). A `ussd` feature switch joins the others.

Notices (0099): `notices` (audience owner, managers, everyone or one person; staff only in a support session; a business writes only its own big-campaign notice), `notice_reads`, `owner_alerts` (owner writes); platform-only `banners` and `notice_settings`. Definer functions `my_banners()`, `my_alert_rules()`, `big_spenders()` and `purge_notices()` (scheduled job only); triggers `notice_sender` and `notice_campaign`. `campaigns.sensitive` is set at creation and can't be changed; `may_fill()` backs the restrictive `sensitive_fill` policy on `campaign_recipients`.

Business switches (0098): `business_features` (platform only); `feature_on(tenant, feature)` and `my_features_off()` are definer functions so the gateway and the business screens can read them. `queue_webhook` skips businesses with webhooks off.

## Permissions

`platform.sms.manage` (super admin), `sms.manage` (owner, marketing lead), `sms.send` (every business role, each
within the allowance the owner gives them; migration 0091), `sms.allocate` (owner: sets staff allowances). The business
ones need the `sms` add-on switched on.

Who sees which campaigns, messages and replies (restrictive policies `department_scope`, migration 0091): the owner sees
all; a department lead (marketing lead, sales co-admin, sales manager, research co-admin) sees their department's;
everyone else the campaigns they made or started. API and SMPP messages, and replies nobody could match, only the owner
and the marketing lead.

## Audit actions

`sms.smpp_login_created`, `sms.smpp_password_reset`, `sms.smpp_login_changed`, `sms.api_key_created`,
`sms.api_key_revoked`, `sms.sender_requested`, `sms.sender_approved`, `sms.sender_refused`, `sms.rate_published`,
`sms.webhook_set` (host only), `sms.webhook_secret_rotated`, `sms.campaign_created`, `sms.campaign_numbers_added`
(with opted-out count and the consent confirmation), `sms.campaign_started`, `sms.campaign_paused`, `sms.campaign_resumed`,
`sms.campaign_stopped`, `sms.campaign_platform_pause|resume|stop` (super admin, with a reason), `sms.campaign_limits_set`, `sms.money_settled`, `sms.retry_prepared` (one per retry draft, with the retried message ids and skip counts), `sms.failure_alerts_changed` (super admin). Price plans: `sms.price_plan_created`, `sms.price_plan_changed`, `sms.price_plan_retired`, `sms.price_plan_restored`, `sms.price_plan_assigned` (target the business). Cost-plus prices: `sms.credit_value_set`, `sms.fx_rate_published`; markups and sender lists are in `sms.route_saved`. Sender rules: `sms.transactional_enabled|disabled` (target the business), `sms.sender_transactional_allowed|stopped`; `sms.sender_approved` records transactional and the documents checked. Departments: `sms.allowance_set` (old and new, and how many campaigns it paused), `sms.report_exported`, `sms.campaign_cap_set`, `sms.api_key_limits_set`, `sms.api_key_revoked_platform` (super admin, with a reason). Spam and blocked words: `sms.word_rule_added`, `sms.word_rule_removed` (the word, its action and where it is checked). Replies per country: `sms.country_replies_set` (`country_replies`, platform only; `my_reply_option` tells a business whether a reply can come back). Answers to HELP and STOP (0109, `auto-replies.ts`): `sms.auto_replies_set` (lengths only); table `auto_replies` (the business's wording, owner and marketing lead); the gateway reads it through `gw_auto_reply`, which marks `inbound_messages.answered_at`. Where each business may send (0114, `traffic-guard.ts`): `sms.traffic_guard_set` (before and after), `sms.business_country_opened|closed` (target the business, with the country and reason); tables `traffic_guard` (platform only) and `business_countries` (business reads its own); `country_open()` used by `gw_accept`; `traffic_spikes()` for the scheduled job `checkSmsTrafficSpikes`.

Address book and repeats: `sms.contacts_group_created`, `sms.contacts_added`, `sms.contacts_removed`, `sms.contacts_split`, `sms.contacts_group_renamed`, `sms.contacts_group_deleted`, `sms.contacts_group_restored`, `sms.contacts_purged` (by: scheduled_job), `sms.campaign_groups_added`, `sms.campaign_repeat_made` and `sms.campaign_repeat_ended` (by: scheduled_job, with the reason), `sms.campaign_repeat_stopped`. Word rules can now be `warn` (shown in red before Send, still sent).

Notices and alerts: `sms.banner_posted`, `sms.banner_ended`, `sms.alert_levels_set` (platform), `sms.owner_alerts_set` (owner); `sms.campaign_created` records `sensitive`.

Business switches: `sms.features_changed` (in the platform log and the business's, with what was off before and after and the note).

Unreachable numbers: `sms.numbers_blocked` (count and masked numbers), `sms.number_unblocked`,
`sms.number_forgotten`, `sms.number_looked_up` (masked), `sms.reach_rules_set` (was and now), `sms.reach_business_set` (against the business: off,
charged or free).

## Events

Consumes `credits.purchased` and `kyc.decided` (consumer `messaging.notices`) to tell the owner. Otherwise none yet. Delivery results and opt-outs will be published for Learning and the shared opt-out list in a later step.

## Tests

`products/messaging/tests/messaging/messaging.test.ts`: permissions, isolation, secrets never readable back, prices, and the gateway
role (no table rights, all-or-nothing accept and charge with the µcr carry, forward-only status, reports matched by
the partner's id). `console-views.test.ts`: the console reads are platform only, never return a password, and the
overview function gives a business, a system job and the gateway nothing. `unreachable.test.ts` and `unreachable-actions.test.ts`: skips
(charged, free, blocked, recheck, spam never skipped), learning by days, isolation (no business sees the list; the app
never reads a number) and the super admin's audited actions. The RLS and backup tests also cover the schema.

Open sender names (0124, decision 0005): `sender_ok` takes any well-formed name with no approval; it still refuses generic and authority names (`sender_generic`, same lists as `genericSenderProblem`), another business's protected name or look-alike (`sender_protected`, key `sender_key` = `senderKey`, not granted to the app), and a phone number that isn't the business's own reply number or approved number (`sender_number_mine`). `sender_allowed` still needs a documented name for transactional and OTP texts (owner, 22 Dec 2026). `my_sender_problem(sender)` tells the screens what to change (`SENDER_PROBLEMS`). Voice uploads (`uploadVoiceFile`): the browser converts any format to 8 kHz mono mu-law WAV (`phone-audio.ts`, `app/sms/voice/convert.ts`); the server rebuilds every file from its audio alone (PCM WAV converted, phone WAV re-headed, MP3 cut to whole frames) before encrypting it. Tests: `products/messaging/tests/messaging/open-senders.test.ts`, `products/messaging/tests/messaging/phone-audio.test.ts`.

Send SMS prices (`mySendPrices`, `SEND_NETWORKS`): the business's own price per part on each Nigerian network, by class, via `my_price`, for the page's live estimate before the check. Test: `products/messaging/tests/messaging/send-prices.test.ts`.
