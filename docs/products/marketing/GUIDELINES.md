# Marketing: guidelines

Read `docs/products/shared-rules.md` first. This file adds the rules for Marketing.

## What Marketing does

Today: the Marketing department inside a business. Marketing leads and members run research within a monthly budget,
submit work (ad copy, buyer profiles, campaigns) for approval, launch approved ads on the business's own ad accounts,
record the real results, and see summarised sales insight.

Next: marketing campaigns by **SMS first, then email**, sent to a business's own opted-in audience. An SMS gateway is
being designed separately (research notes in the project files under `sms-gateway/`). Campaign sending is not built
yet; when it is, it follows the rules below.

Product switch: the Marketing workspace (`/marketing`) currently needs `prove` on `tenants.products`. SMS is its own
area at `/sms` (code in `app/sms`) that needs only the `sms` add-on, not Prove, Launch or Run (owner, 14 Dec 2026: "let
it be separate"); it follows the rules in this file. Permissions: `marketing.*`, `ads.launch`, `ads.report`, `playbooks.read`.

## Where the code lives

| Path | What |
| --- | --- |
| `modules/marketing/` | Approvals inbox, monthly research budget, notifications, summarised sales insight |
| `modules/ads/` | Winning option → campaign draft → approval → launch on the business's own account → real results |
| `app/marketing/`, `components/marketing/` | The Marketing workspace screens |
| `modules/integrations/` (shared) | Texting through the calling contract (Telnyx), until the SMS gateway exists |
| `sms/` | Our own SMS gateway: `gateway/` (Kotlin, jSMPP), `guidelines/` (rules for every SMS change), `design/` |
| `modules/messaging/` | The `messaging` schema and SMS server actions (logins, keys, sender names, prices) |

## Rules for Marketing

1. **Nobody approves their own work.** A member's submission needs a lead or the owner; a lead's own work needs
   another lead or the owner. Enforced in code and by the database trigger `marketing.guard_approval_update`.
2. **Everything that leaves marketing goes through the one approvals inbox**: ad copy, buyer profiles, campaigns.
3. **Budget.** The owner sets the monthly research budget; members run within it. The owner's own runs are never
   blocked by it.
4. **Marketing never sees individual sales data.** Leads, calls, recordings, texts and AI suggestions are blocked by a
   restrictive policy (`app.is_marketing()`). Sales insight is counts only, hidden below 5.
5. **Ads publish on the business's own account.** Direct publishing to Meta and Google waits for the ads connection
   (`PUBLISH_OFF`); a business records the launch and reports real results, which feed Learning.
6. **Campaign messages (SMS and email, when built):** only to people who opted in; the shared opt-out list checked
   before every send; STOP and unsubscribe honoured at once; quiet hours in the recipient's time zone; carrier
   registration (10DLC and each country's rules) before any SMS; sender identified; costs held as credits before a
   send. Platform email (Resend) is never used for campaigns. A marketing text does not have to say how to opt out:
   the composer suggests it, but a text without it is allowed (owner, 14 Dec 2026, finding S-159). STOP replies are
   still honoured wherever the sender can take replies.

## Checks for every Marketing change

On top of the shared checks:

- `npx vitest run tests/marketing tests/ads`.
- **Approval review:** can anyone approve their own submission, through any path (screen, action, event, database)?
- **Privacy review:** does any marketing screen or export reveal a single lead, call or text?
- **Messaging compliance** (once campaigns exist): consent, opt-out, quiet hours and registration checked on the server
  for every recipient.
- **Proofreading:** campaign and approval text in plain words; no provider names.

## Standards, accountability, optimisation, learning loop and data safety

These add to sections 7 to 11 of the shared rules.

- **Development:** campaign sending (SMS first, then email) is built behind a port like every other provider, with a
  mock, so it can be tested without sending a real message.
- **Accountability:** every submission, approval, rejection and budget change records who did it and why. Each campaign
  message keeps who approved it, who it went to, and the consent and opt-out check that let it go.
- **Optimisation (once campaigns exist):** sends are queued and batched within each carrier's rate limits, never sent from a page request.
  Costs are held as credits before a send and settled after.
- **Learning loop:** a failed or bounced send, a carrier rejection or a spike in opt-outs goes on the problem list and
  alerts. Real ad and campaign results feed Learning, next to the research prediction.
- **Data safety:** marketing and ads data are in every backup. Opt-outs are never deleted, so a person who said stop is
  never messaged again, even after a restore.

## History

What was built, when and why. Newest last. Add a line with every change that adds or changes a feature.

| Date | What | Why | PR |
| --- | --- | --- | --- |
| 2026-12-01 | Design canvas had a CMO role | Starting point from the chosen interface | - |
| 2026-12-04 | Marketing department replaces CMO: marketing lead and member roles, approvals inbox, monthly budget (0036) | A real team needs submit-and-approve, not one CMO login | 37 |
| 2026-12-04 | Decision: nobody decides their own submission; a lead's work needs another lead or the owner | Four-eyes on anything that leaves marketing | 37 |
| 2026-12-05 | Owners' ad drafts go to the approvals inbox; budget checked before each research run | One inbox for everything; spend stays within budget | 43, 46 |
| 2026-12-05 | Marketing workspace screens (research, experiments, personas, learning, consent) | Marketing runs research day to day | 40 |
| 2026-12-06 | Run the ads: campaign draft from the winning option, launch on own account, report results | Close the loop from research to real ad results | 61 |
| 2026-12-07 | `/marketing` needs the Prove switch | Marketing's work today is research and ads | 69 |
| 2026-12-08 | SMS add-on switch for texting | Texting is sold as an add-on | 78, landed via 91 |
| 2026-12-11 | Marketing named a product of its own (email and SMS, SMS first); SMS gateway designed in another thread | The person wants marketing messages as its own product | this file |
| 2026-12-13 | SMS opt-outs match on the full number with country code (pass numbers with their +); old entries still honoured | A STOP in one country was blocking the same digits in another | 100 |
| 2026-12-12 | Our own SMS gateway, step 1: SMPP server with login checks, TLS, speed limits, acceptance rules, charge at acceptance, priority lanes, promo hours and delivery reports (development mode only; decision 0002) | Businesses send through us over SMPP; the owner asked to build the SMPP server first | see PR |
| 2026-12-13 | SMS folder `sms/` with rules (`sms/guidelines`) and the full design (`sms/design`); database step: `messaging` schema (0085, first numbered 0083) with RLS, a gateway role limited to `gw_*` functions, all-or-nothing save and charge in micro-credits, SMPP logins, API keys, sender names and prices as server actions (no screens) | The owner asked for one SMS folder with guides before building, then the database, partners and HTTP API without screens | 99 |
| 2026-12-13 | SMS gateway step 4 and its review (S-031 to S-041): the gateway saves, charges and tracks every message in Postgres; a lost save answer is charged once; each message is claimed before it leaves and only one gateway sends; held messages stay held until the super admin releases them; texts use their own key (SMS_TEXT_KEY) | Messages must never be lost, sent twice or sent unreviewed, and the internet-facing gateway must not hold the recordings key | PR 99 |
| 2026-12-13 | SMS gateway step 5: sending out to partners. The super admin adds partners, routes and partner costs (server actions, no screens); partner passwords are sealed with their own key (SMS_PARTNER_KEY). The gateway keeps binds to each partner, sends in our charged parts, moves to the next partner when one is busy, stops when one refuses the number for good, waits when none is up, and matches delivery reports (also after a restart, also in hex) back to the business | The owner asked for sending to partners, with routing and failover, after the database | PR 99 |
| 2026-12-13 | SMS gateway step 6: HTTP API for businesses (send to up to 1,000 numbers, estimate, message status and list, balance) with bearer keys, test keys, Idempotency-Key, per-key limits and the same acceptance rules as SMPP; review S-052 to S-058 fixed (keys limited to the message types the super admin allows, an Idempotency-Key never sends twice, test keys read no real data) | The person asked for the HTTP API after partners, no screens | PR 99 |
| 2026-12-13 | SMS delivery reports to businesses' webhooks: a per-message report_url or the business's default webhook (set by an SMS manager), signed with a per-business secret, posted only to public https addresses, retried for 24 hours; review S-059 to S-064 fixed (no receiver can stall the others, waiting reports follow a changed address, businesses see only HTTP codes) | The design's HTTP API includes delivery reports, and the person asked for everything learned to be built | PR 99 |
| 2026-12-13 | SMS campaigns from the web app (no screens): drafts with an approved sender, numbers uploaded in pieces of 50,000 (opt-outs left out, consent confirmed), per-network count and cost before Send, start/pause/stop, and the gateway's feeder releasing them at the chosen speed in promo hours; review S-065 to S-076 fixed except S-065 (no approval step, owner's decision) and S-067 (waits for the owner) | The person asked for everything learned (queuing, batch release, the current platform's controls) to be built after the HTTP API | PR 99 |
| 2026-12-13 | Daily SMS money check: every business's message prices against what the gateway charged it, with a high alert for the super admin and audited settlements; gateway charges show on the billing page as "SMS messages" (their own operation, apart from Sales texts); review S-077 to S-080 fixed | Charges must always match messages, and a difference must reach a person before a business notices | PR 99 |
| 2026-12-13 | SMS partner health: the gateway reports each partner's connections every 30 seconds; the super admin gets one high alert when a partner is down over a minute, isn't connected at all, or the gateway goes quiet; sent, delivered and failed per partner, network and hour rolled up about hourly; review S-081 to S-086 fixed (S-084 partly) | Partner outages must reach a person before businesses notice, and the hourly figures are what automatic demotion will use | PR 99 |
| 2026-12-13 | Replies from phones stored: matched to the business that holds the number (or, on a shared number, the only one that texted that phone), text sealed for it and kept 90 days, STOP put on the shared opt-out list; review S-087 to S-093 fixed (S-090 to S-092 partly) | Replies are how people answer and opt out; nobody may read a reply meant for another business | PR 99 |
| 2026-12-13 | Monthly SMS archive: messages from months over 90 days old are copied to encrypted files in R2, checked, then removed from the database, keeping each business's totals so the money check still adds up; a stopped run resumes; anything over 2 years is deleted; review S-094 to S-101 fixed (S-098 to S-100 partly) | Keeps the database small on lean hosting without losing a message, and keeps the 2-year rule | PR 99 |
| 2026-12-13 | Automatic demotion of weak SMS partners: a partner delivering well below the others on the same networks moves after the healthy partners on its routes (one an hour at most, never the last healthy one), with an alert and audit entry; 5% of marketing still tries it so recovery shows; the super admin sets the bar and puts partners back; review S-102 to S-106 (S-102, S-104 to S-106 partly) | A failing partner must stop getting traffic before businesses notice, without one business's bad numbers moving partners around | PR 99 |
| 2026-12-13 | One re-send of a quiet OTP or transactional message through another partner (never marketing or campaigns), charged once, one final receipt, with a super admin switch and hourly cap that alerts; review S-107 to S-114 (S-109, S-112 to S-114 partly) | Alerts must arrive even when one partner goes quiet, without paying twice for everything when a partner's reports stop | PR 99 |
| 2026-12-13 | SMS error codes explained in plain words (error_meaning in the API and webhooks); network delivery-report codes now recorded as dlr:&lt;n&gt; so they are never mistaken for SMPP codes | Lesson from today's platform: raw codes helped nobody | PR 99 |
| 2026-12-13 | Retry failed SMS: chosen failed, expired or unknown messages become draft campaigns grouped by sender, class and text, so the count and cost show before Send; codes where a retry can't help, opted-out people and texts past 90 days are left out and counted; nothing is charged until Send | Lesson from today's platform: it had no bulk fix for failed messages | PR 99 |
| 2026-12-13 | SMS route failure alerts: a route (country, network, class, partner, or no partner took it) failing over the super admin's bar raises one alert an hour, naming the most common failure in plain words; yesterday's failing routes go out in one alert each morning (07:00 Lagos); super admin sees failures per route for any period up to 31 days; retry drafts sealed and each message retried once; review S-115 to S-123 (S-119 partly) | Lesson from today's platform: failing routes were found only when customers complained | PR 99 |
| 2026-12-13 | Shared SMS price plans: the super admin makes plans, prices them per country, network and class, and moves businesses between them; a business pays its own override, then its plan's price, then the platform's; retired plans take no businesses or prices; the gateway prices in the same order; review S-124 to S-128 (S-126 partly) | Lesson from today's platform: packages are how prices are sold there, but as a copy per customer; shared plans keep one set of prices for many businesses | PR 99 |
| 2026-12-14 | SMS cost-plus prices: each partner on a route has its own markup (percent of its buying price plus a fixed amount); the highest sell price of the partners that can carry is charged, so a failover never runs at a loss (review S-129 to S-134); credit value and dated exchange rates set by the super admin; sits under business and plan prices and over the list price; console shows each partner's sell price and what a failover leaves us | Owner's decision (13 Dec): buying price plus markup for 2 to 3 failover routes, with room for more | PR 99 |
| 2026-12-14 | SMS sender rules: transactional messages only for a business the super admin turned them on for, from a sender name approved for them after its documents were checked, and every route can list the sender names it carries | Owner's decisions (13 Dec): permitted sender IDs per route, transactional only with documents, super admin turns transactional on per business (S-067) | PR 99 |
| 2026-12-14 | SMS replies per country: the super admin says per country whether people can text back, to short codes, phone numbers or both, and whether STOP and HELP are answered automatically; reply numbers only where their kind is carried; the composer can tell whether "Reply STOP" will work for a sender | Owner's decision (13 Dec): networks don't carry replies to sender names, only to short codes or phone numbers, and countries differ | PR 99 |
| 2026-12-14 | SMS gateway console screens: Overview (traffic counts, delivery by network, partner connections), Partners (add, password, buying prices, pause), Routes & prices (failover order, markup per partner, sender lists, price check showing what a failover leaves us, credit value, exchange rates), Sender IDs (decide with documents, transactional per name and per business), Replies by country; design and security review S-149 to S-157 | Owner's decision (13 Dec): build the screens as discussed, from the approved mockups, at a top-agency quality bar inside the existing design | PR 99 |
| 2026-12-14 | Marketing SMS screens: Overview (credits, last day, campaigns, what needs you), Campaigns (message with live part count and whether STOP replies work), campaign builder (numbers pasted or from a file in pieces of 20,000 with consent, cost per network and balance after, speed and start time, confirmed Send), progress with pause, resume and confirmed stop, Sender IDs (request, transactional with documents), Inbox (a marketing member sees campaign replies and STOP/START/HELP only), Developers (API keys and webhook secret shown once, revoke, rotate, SMPP logins); review S-158 to S-184 (S-180 opt-out at send time open for the owner) | Owner's decision (13 Dec): build the screens as discussed at a top-agency quality bar inside the existing design | PR 99 |
| 2026-12-14 | SMS campaigns check the shared opt-out list again just before numbers go, not only at upload: the gateway takes only numbers the app checked in the last few minutes, and anyone who opted out since is left out and not charged | Owner's decision (14 Dec, finding S-180): marketing rule 6 says the list is checked before every send, and campaigns can be scheduled or paused for days | PR 99 |
| 2026-12-14 | SMS moved out of Marketing into its own area (`/sms`) that needs only the SMS add-on; the Marketing menu grouped into Research, Campaigns and Results with a link across to SMS; texts without an opt-out line stay allowed | Owner's decisions (14 Dec): "let it be separate", group the menu, "its okay for marketing text not to have opt out option" (S-159, S-170) | PR 99 |
| 2026-12-20 | SMS for every department: sales, marketing, research and front desk each send from their own SMS space (Send SMS, campaigns, inbox); the owner gives each staff member an SMS allowance (monthly, one-off, no limit or none) and a lowered allowance pauses what it no longer covers; each person sees only their own campaigns, a lead their department's, the owner everything; detailed Reports with delivery and network graphs, messages per day, and every message's sent, collected, submitted and report times, status and why, with a download (0091); review S-220 to S-227 | Owner (20 Dec): every department needs its own SMS sending, the owner allocates SMS to staff, and staff pull very detailed reports with network and delivery percentages | this PR |
| 2026-12-20 | Super admin SMS console gains Traffic (every business's delivery, networks, how messages came in, masked messages with the partner that carried each), Queues & speed (pause, resume, stop or slow any campaign, limits per business, re-send, failure alerts and demotion rules) and SMPP & HTTP (make and change SMPP logins with a password shown once, lock, every API key's speed and message types, revoke, webhooks by host) | Owner (20 Dec): routing, queuing and every option a super admin should have, for both SMPP and HTTP | this PR |
| 2026-12-20 | Spam words: the super admin keeps a list of spam words (Console → SMS gateway → Spam words). A text that contains one is accepted and charged, then marked undelivered ("matched a blocked word") and never handed to a partner; the same list can also refuse a word (not charged) or hold it for review. Businesses have no word list of their own (0093) | Owner (20 Dec): "give super admin the right to input spam words. If these users should send that SMS, we will take their credit but never submit to the provider" | this PR |
| 2026-12-20 | Numbers that never receive texts: one platform list the super admin keeps, learned from delivery results (undelivered reports that say the number is dead or barred, on 4 different days over at least a week, none delivered; one bad day counts once; one-time codes skipped only when blocked by hand; any delivery takes a number off; let through again after 90 days) plus numbers blocked by hand. For each business the super admin checks, a text to a listed number is accepted, reported as rejected and never handed to a partner, either charged as usual or free with the saving shown; console tab Unreachable numbers (0094) | Owner (20 Dec): stop paying partners for numbers that never deliver, optional per business, and offer some businesses (a bank) the saving instead of charging | this PR |
| 2026-12-21 | BetaSMS spec, phase 1: Address book (groups of numbers with consent source, one group per network, rename, delete with 30-day restore, 5,000,000 numbers per business); free number check (valid, invalid, repeats, count per network, download); campaigns take numbers from groups and from Excel files; repeat a campaign every day, week or month (up to 92 days, ends if paused, stopped or held); warn words the super admin sets are shown in red before Send; the naira value of the balance next to credits (0095); review S-241 to S-247 | Owner (21 Dec): build everything in the BetaSMS spec into what we have | this PR |
| 2026-12-21 | BetaSMS spec, phase 2: Wallet. Owners top up SMS credits through Paystack or Flutterwave hosted checkout (we never see a card); credits are fixed when the payment page opens and added once the partner confirms the exact amount (by return page, webhook or the scheduled check); late payments still credit, wrong amounts are set aside for a person. Promo codes (once per business, total cap, automatic promos), referral link with a capped reward after the first top-up, wallet history with CSV. Console: Wallet & promos tab; every console credit needs the person's authenticator code, and large or same-day repeat credits wait for a second person. | Owner (21 Dec): build everything in the BetaSMS spec; security review S-248 to S-259 | 115 (migration 0096) |
| 2026-12-21 | BetaSMS spec, phase 3: Resellers. The super admin makes a business a reseller or super reseller (Console → SMS gateway → Resellers) with a customer limit and how much customers may owe; businesses that sign up with the reseller's link buy credits from it. The reseller's Customers page moves credits from its wallet (with an authenticator code), takes back only credits it gave, gives credits on credit within limits and records payments, and chooses whether customers may top up themselves; a monthly fee by SMS traffic in bands. Customers see who they buy from and what they owe (0097, decision 0003) | Owner (21 Dec): build everything in the BetaSMS spec, resellers included; security review S-260 to S-272 | 115 (migration 0097) |
| 2026-12-21 | BetaSMS spec, phase 3b: Business controls. Sign-out time (the super admin sets idle minutes for businesses and staff and a maximum; each owner picks their own on SMS → Account); staff roles (Console → Staff & sign-out: which console areas a staff account may use, level 1 prepares and level 2 approves ID checks and console credits); ID checks (KYC levels with papers, a 30-day top-up limit and who may resell; businesses upload papers on SMS → Account, staff decide on Console → SMS gateway → ID checks); per-business switches (Console → SMS gateway → Features: web, API, SMPP, address book, repeats, scheduling, webhooks, downloads, top-ups) enforced in the app and the gateway | Owner (21 Dec): build everything in the BetaSMS spec; security review S-273 to S-281 | 115 (migration 0098) |
| 2026-12-21 | BetaSMS spec, phase 4a: Notices (SMS → Notices, unread count in the menu): sender ID decided, campaign finished or paused or stopped by us, top-up paid, ID check decided, low balance, big campaign; kept 90 days. Banners the super admin posts for everyone or chosen businesses (delivery problem, news, offer; Console → SMS gateway → Banners & alerts). Alert levels: ours for a big campaign or a big day, the owner's for a low balance and for staff starting a big campaign (SMS → Account). Sensitive campaigns: text only for the owner and the maker, who alone can fill and send it (0099) | Owner (21 Dec): build everything in the BetaSMS spec; security review S-282 to S-289 | 115 (migration 0099) |
