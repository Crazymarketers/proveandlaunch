# Five-product review, 23 December 2026

Working notes behind findings F-040 to F-046 and S-432 to S-434, kept so later fixes can find the evidence. Paths are from
before the products got their own folders (`modules/sales` is now `products/launch/sales`, and so on).

- D1 dashboard hard-coded $0 pipeline/deals/calls (app/app/page.tsx:72,88, NoDeals) - owner always sees "No deals yet"
- D2 team member page "Their accounts: No accounts yet" hard-coded (MemberView.tsx:160)
- D3 Export everything downloads header row only (business/commands.ts:480)
- S1 won-this-month/ledger/roi/audience use updated_at: touching an old won deal counts it again (leads.ts:232, setup-detail.ts:40,58)
- S2 moveStage publishes deal.won again whenever a won deal's value is edited (leads.ts:142)
- S3 meeting outcome no-show/follow-up emits meeting.booked (leads.ts applyActivity + meeting-board.ts logMeetingOutcome) -> Learning counts no-shows as bookings
- S4 workLeads runs one opt-out query per lead (up to 500) per page (workspace.ts:73)
- S5 leads() limit 500: dashboard counts/pipeline/forecast wrong above 500 leads
- U: 3 shells differ (logo clipped, credits/sign-out vanish, phone bar only shows avatar); Sales Floor button text overflows; setup tabs cut; empty lists CTA; model cards duplicated; Account ID level contradiction; "0 part each"; usage ids shown raw in wallet; seats 13 vs 14
- S6 inbox classifyReply("Not interested, thanks.") => interested + "Buying signal" (CONFIRMED by running). "Please stop calling"/"don't call me again" => other, not opt-out
- S7 invoices.ts applyPaymentEvent mixes currencies into valueCents (check)
- S8 calls.ts callTranscript uses isOwner, recording uses seesTeam (sales manager can play but not read)
- A1 autopilot run stops if lead EVER replied (lastReplyAt not compared with run start) (autopilot.ts runAutopilot)
- A2 draftTouch counts a touch as done even when the draft failed (credits out, model down) -> silently "finished"
- A3 autopilot daily limit counts all approvals together (emails+texts+stage) against SMS limit
- A4 autopilot tx() doesn't catch ReadOnlyAccount (check) ; A5 send window uses shop zone default Chicago though labelled prospect local
- A6 autonomy rows prep/smsReply/ooo/book/remind + limits touch/gap + rule neg may do nothing (check)
- A7 runCallSummaries: failing summary retried forever, oldest 10 first -> can block all businesses
- P1 research run/prepare/reruns/outcomes use Ledger.balance not spendableBalance (index.ts:249,798,886); same in integrations/numbers.ts:105,159, telephony.ts:99, texting.ts:87,246,316, outreach-usage.ts:38, ai/index.ts:357
- P2 over-budget run: when the lead REJECTS it, pressing run says "we've asked a lead to approve it" forever, no new request (index.ts run())
- P8 persona chat: engine answers but nothing usable -> marked failed, credits NOT refunded (chat.ts answerChat)
- P11 prepare fee not refunded when preparing fails, charged again on retry (index.ts prepare/failRun); fee default 0
- P4 cancelled while preparing => can never prepare again, message wrongly says "already been run"
- P5 cancelling a run at 99% returns every credit though we pay the engine (decision)
- A6 CONFIRMED: Autopilot rows prep, smsReply, ooo, book, remind; limits gap; rules neg/price/first; daily digest: saved but nothing reads them
- A4 CONFIRMED: ReadOnlyAccount not caught in autopilot.ts tx -> error screen when payment overdue
- R1 Run: no registerTool caller in app code, no screen calls hireAgent; hiring has no screens
- M1 nextRepeat monthly from the 31st skips a month (messaging/index.ts nextRepeat, setUTCMonth overflow)
- X1 (await salesPage())! / workspacePage()! in 18 pages: null actor for a wrong role -> TypeError -> ops.problems sort claude_fix (250 in one crawl)
- X2 app/forbidden.tsx "platform staff" shown to research / co_admin_research on /marketing/approvals|campaigns|playbooks|account
- X3 recheckTopups: 20 oldest pending; abandoned ones can starve newer lost-webhook top-ups up to 72h
- Proven by probe test: deal.won x2, won-this-month recount, no_show -> meeting.booked, exportData header only
