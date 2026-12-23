/**
 * Route `/api/jobs/run`. Scheduled background work: live provider key checks and credit sync, due job retries, cache retention, saved signal
 * searches that are due (new matches notify the salesperson who saved them), calendar sync, replies to emails sent from
 * people's own mailboxes, alerts for
 * deletion requests close to their 30-day deadline, SMS wallet top-up checks and resellers' monthly fees, SMS spending alerts and low-balance notices, the daily SMS money check (prices against charges), then sending new alerts and incidents to Slack/email, and handing new
 * events to the modules that consume them (sequence activity and calls onto lead timelines), writing call summaries, Autopilot's
 * approval queue (it prepares work for a person; it never sends), and moving
 * research runs along (start, check progress, store results, stop cancelled runs). Polling for email-sequence activity
 * whose webhooks aren't delivering runs inside runScheduled.
 * Partner sign-ins made on the console ("Sign in with <partner>") are renewed weekly so refresh tokens never lapse.
 * A failed step is logged and put on the problem list (platform/ops) for the automatic fixer.
 * Called every few minutes by the Worker's Cron Trigger (worker.ts) with `Authorization: Bearer $JOBS_SECRET`.
 */
import { timingSafeEqual } from "node:crypto";
import { runScheduled } from "@/platform/integrations/live";
import { myMailbox, renewPlatformSignIns } from "@/platform/integrations";
import { checkDeadlines } from "@/platform/privacy";
import { deliverAlerts } from "@/platform/admin/notify";
import { retryDueSubscriptions } from "@/platform/billing/stripe";
import { refreshSignalSearches, syncDueMeetings } from "@/products/launch/sales";
import { dispatchEvents } from "@/shared/events/consume";
import "@/products/launch/sales"; // registers the sales timeline consumer
import "@/platform/billing/receipts"; // registers the receipt email consumer
import "@/products/launch/marketing"; // registers the ad-copy approval consumer
import * as AI from "@/platform/ai"; // registers the call-summary consumer
import { runAutopilot } from "@/platform/ai/autopilot";
import { purgeAdImages, purgeDiscussions, purgeMedia, runBriefJobs, runMediaJobs, runResearchJobs } from "@/products/prove/research";
import "@/products/launch/ads"; // registers the ad-approval consumer
import "@/products/prove/learning"; // registers the learning loop consumer (sales signals, ad results, calibration, grounding)
import { purgeExpiredMemory, runAgentJobs, startDuePlanning } from "@/products/run/agents";
import { recordProblem } from "@/platform/ops";
import { expireTopups, recheckTopups, releaseReferrals } from "@/platform/billing/wallet";
import { chargeResellerFees } from "@/platform/billing/resellers";
import { purgeKycPapers } from "@/platform/identity/kyc";
import { purgeUssdSessions, runBills, runNewsletters, runVoiceCalls, sendDueReports, checkSmsSpending, checkSmsFailures, checkSmsMoney, checkSmsPartners, checkSmsTrafficSpikes, checkSmsProbes, checkNumberLookups, payResellerEarnings, processSmsReplies, purgeDeletedContactGroups, checkConsentRecords, releaseRepeats, rollNumberReach, screenCampaignOptOuts } from "@/products/messaging/messaging";

/** Logs a failed step (without personal data) and puts it on the problem list for the automatic fixer. */
async function jobFailed(step: string, e: unknown) {
  console.error(JSON.stringify({ level: "error", msg: step, error: String((e as Error)?.message ?? e).slice(0, 200) }));
  await recordProblem({ source: "job", area: `jobs/${step.replace(/ failed$/, "")}`, error: e });
}

export async function POST(req: Request) {
  const want = process.env.JOBS_SECRET ?? "";
  const got = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
  const a = Buffer.from(got), b = Buffer.from(want);
  if (want.length < 32 || a.length !== b.length || !timingSafeEqual(a, b)) return new Response("Not allowed", { status: 401 });
  try {
    const jobs = await runScheduled();
    // Two-way calendar sync: anyone whose calendar sent a notice, or is due a check, and channel renewals.
    const meetings = await syncDueMeetings().catch(async (e: Error) => { await jobFailed("meeting sync failed", e); return { people: 0, changed: 0, failed: 1 }; });
    // Replies to emails people sent from their own mailboxes (every 15 minutes per mailbox; ids older than 180 days are deleted).
    const mail = await myMailbox.syncReplies().catch(async (e: Error) => { await jobFailed("mailbox reply sync failed", e); return { people: 0, replies: 0, optOuts: 0, failed: 1 }; });
    const searches = await refreshSignalSearches();
    // Partner sign-ins not renewed for a week (refresh tokens like Resend's lapse after 60 days unused).
    const signIns = await renewPlatformSignIns().catch(async (e: Error) => { await jobFailed("partner sign-in renewal failed", e); return { renewed: 0, failed: 1 }; });
    // Subscriptions a Stripe outage left behind a plan change.
    const subs = await retryDueSubscriptions().catch(async (e: Error) => { await jobFailed("subscription retry failed", e); return { synced: 0, failed: 1 }; });
    const privacy = await checkDeadlines();
    // The daily SMS money check (once a day): message prices against text charges; a difference raises an alert.
    const smsMoney = await checkSmsMoney().catch(async (e: Error) => { await jobFailed("sms money check failed", e); return { ran: false, mismatched: 0 }; });
    // SMS partners: health per hour, and alerts for a partner down over a minute or a gateway that stopped reporting.
    const smsPartners = await checkSmsPartners().catch(async (e: Error) => { await jobFailed("sms partner check failed", e); return { rolled: 0, alerts: 0, demoted: 0 }; });
    // SMS routes failing over the bar now (one alert per route an hour), and yesterday's summary once a day.
    const smsFailures = await checkSmsFailures().catch(async (e: Error) => { await jobFailed("sms failure check failed", e); return { bursts: 0, summary: false }; });
    // Sudden traffic to one number range (SMS pumping, 0114): about hourly, one alert per business, range and day.
    const smsSpikes = await checkSmsTrafficSpikes().catch(async (e: Error) => { await jobFailed("sms traffic spike check failed", e); return { alerts: 0 }; });
    // Test texts to our own handsets (IND-024 G9): verdicts and fake-delivery alerts. Cheap, so every tick.
    const smsProbes = await checkSmsProbes().catch(async (e: Error) => { await jobFailed("sms test handset check failed", e); return { alerts: 0 }; });
    // Which network numbers waiting in campaigns are on now (HLR / MNP, IND-024 G10): a few partner calls at most.
    // Reseller earnings from customers' texts (0121): whole credits as soon as they are earned (owner chose no holding period, S-398); part credits carry over.
    const resellerEarnings = await payResellerEarnings().catch(async (e: Error) => { await jobFailed("reseller earnings failed", e); return { resellers: 0, credits: 0 }; });
    const smsLookups = await checkNumberLookups().catch(async (e: Error) => { await jobFailed("sms number lookups failed", e); return { looked: 0, moved: 0 }; });
    // Numbers that never receive texts: the latest delivery results update the list businesses can be checked against.
    const smsReach = await rollNumberReach().catch(async (e: Error) => { await jobFailed("sms number list update failed", e); return -1; });
    // Replies of STOP to SMS go on the shared opt-out list within one tick.
    const smsReplies = await processSmsReplies().catch(async (e: Error) => { await jobFailed("sms reply opt-outs failed", e); return { optedOut: 0, failed: 0 }; });
    // Repeating campaigns: each next send is made a day ahead, in its sender's session, so it is screened like any other.
    const smsRepeats = await releaseRepeats().catch(async (e: Error) => { await jobFailed("sms repeating campaigns failed", e); return { made: 0, ended: 0 }; });
    // Address book groups deleted over 30 days ago go for good, with their numbers.
    const smsGroupsPurged = await purgeDeletedContactGroups().catch(async (e: Error) => { await jobFailed("sms address book purge failed", e); return -1; });
    // Kept proof of consent for deleted numbers (0122): the six-month storage notice to owners, then the four-year purge.
    const consent = await checkConsentRecords().catch(async (e: Error) => { await jobFailed("sms consent records check failed", e); return { notified: 0, purged: 0 }; });
    // Wallet top-ups: ask the payment partner again about any still waiting (a lost webhook), then expire day-old ones.
    const topups = await recheckTopups().catch(async (e: Error) => { await jobFailed("wallet top-up recheck failed", e); return { checked: 0, paid: 0 }; });
    const topupsExpired = await expireTopups().catch(async (e: Error) => { await jobFailed("wallet top-up expiry failed", e); return -1; });
    // Held referral rewards whose hold is over are paid now, after one more check that the payment wasn't reversed (0105).
    const referrals = await releaseReferrals().catch(async (e: Error) => { await jobFailed("referral reward release failed", e); return { released: 0, cancelled: 0 }; });
    // Resellers' monthly fee by traffic (spec rule XIV): last month's, once each, from the 1st (UTC).
    const resellerFees = await chargeResellerFees().catch(async (e: Error) => { await jobFailed("reseller fees failed", e); return -1; });
    // ID check papers of refused or withdrawn requests go 30 days after the decision (migration 0098).
    const kycPurged = await purgeKycPapers().catch(async (e: Error) => { await jobFailed("ID check paper purge failed", e); return -1; });
    // SMS spending (hourly): our alert for a big day, owners' low-balance notices, notices over 90 days deleted (0099).
    const smsSpending = await checkSmsSpending().catch(async (e: Error) => { await jobFailed("SMS spending check failed", e); return { ran: false, alerts: 0, lowBalance: 0, purged: 0 }; });
    // Scheduled SMS reports that are due: an email with a link only, never the figures (0100).
    const smsReports = await sendDueReports().catch(async (e: Error) => { await jobFailed("scheduled SMS reports failed", e); return { sent: 0, skipped: 0, failed: 1 }; });
    // Voice SMS (0101): outcomes of placed calls, then the next calls in promotional hours.
    const voice = await runVoiceCalls().catch(async (e: Error) => { await jobFailed("voice SMS calls failed", e); return { placed: 0, optedOut: 0, ended: 0, retry: 0 }; });
    // Email newsletters (BetaSMS spec 5b): sends a batch through the bulk email port; never platform email.
    const newsletters = await runNewsletters().catch(async (e: Error) => { await jobFailed("email newsletters failed", e); return { sent: 0, optedOut: 0, failed: 0, retry: 0 }; });
    // Airtime and bills (BetaSMS spec 5c): buys waiting orders, asks about unclear ones, refunds refusals.
    const bills = await runBills().catch(async (e: Error) => { await jobFailed("airtime and bills failed", e); return { bought: 0, refunded: 0, checking: 0, waiting: 0 }; });
    // USSD menus (BetaSMS spec 5d): dials are paid as they start; this removes them and their answers after 90 days.
    const ussd = await purgeUssdSessions().catch(async (e: Error) => { await jobFailed("ussd purge failed", e); return { removed: 0 }; });
    // Then running campaigns' next numbers are checked against the opt-out list again before the gateway may take
    // them (S-180), so those STOPs count straight away.
    const smsScreen = await screenCampaignOptOuts().catch(async (e: Error) => { await jobFailed("sms campaign opt-out check failed", e); return { campaigns: 0, optedOut: 0, failed: 1 }; });
    const delivered = await deliverAlerts();
    const events = await dispatchEvents();
    // Call summaries queued by the events just applied, then their own events (the summary appears on the lead).
    const summaries = await AI.runCallSummaries(10);
    if (summaries.written) await dispatchEvents(50);
    // Autopilot prepares follow-ups, replies, texts, stage changes and reassignments for a person to approve. It never sends.
    const autopilot = await runAutopilot().catch(async (e: Error) => { await jobFailed("autopilot failed", e); return { businesses: 0, queued: 0 }; });
    // Research runs: engines are only ever called from here, never while a person's request waits.
    const research = await runResearchJobs(20).catch(async (e: Error) => { await jobFailed("research jobs failed", e); return { done: 0, failed: 1 }; });
    const adImagesPurged = await purgeAdImages().catch(async (e: Error) => { await jobFailed("ad image purge failed", e); return 0; });
    // Uploaded images, video and sound go to the media service; its records come back on later ticks.
    const media = await runMediaJobs(5).catch(async (e: Error) => { await jobFailed("media analysis failed", e); return { started: 0, finished: 0, refused: 0, waiting: 0 }; });
    const briefs = await runBriefJobs(5).catch(async (e: Error) => { await jobFailed("smart brief jobs failed", e); return { turns: 0, briefs: 0, failed: 0 }; });
    const mediaPurged = await purgeMedia().catch(async (e: Error) => { await jobFailed("research media purge failed", e); return 0; });
    const discussionsPurged = await purgeDiscussions().catch(async (e: Error) => { await jobFailed("discussion purge failed", e); return 0; });
    // Run (agents): planning and task steps on our own durable queue, then agent memory past its retention.
    const planned = await startDuePlanning().catch(async (e: Error) => { await jobFailed("agent planning failed", e); return 0; });
    const agents = await runAgentJobs(20).catch(async (e: Error) => { await jobFailed("agent jobs failed", e); return { done: 0, failed: 1 }; });
    const memoryPurged = await purgeExpiredMemory().catch(async (e: Error) => { await jobFailed("agent memory purge failed", e); return 0; });
    // Finished runs tell learning (and later the research layer) straight away rather than on the next tick.
    if (research.done) await dispatchEvents(50);
    return Response.json({ agentRunsStarted: planned, agentJobs: agents.done, agentJobsFailed: agents.failed, agentMemoryPurged: memoryPurged, adImagesPurged, mediaPurged, discussionsPurged, mediaStarted: media.started, mediaFinished: media.finished, mediaRefused: media.refused, briefTurns: briefs.turns, briefsSuggested: briefs.briefs, briefsFailed: briefs.failed, ...jobs, subscriptionsSynced: subs.synced, signInsRenewed: signIns.renewed, signInsFailed: signIns.failed, searchesRefreshed: searches.ran, searchMatches: searches.matches, callSummaries: summaries.written, autopilotQueued: autopilot.queued, researchJobs: research.done, researchJobsFailed: research.failed, meetingsSynced: meetings.people, meetingsChanged: meetings.changed, mailboxesChecked: mail.people, mailboxReplies: mail.replies, privacyAlerts: privacy.alerts, smsMoneyChecked: smsMoney.ran, smsMoneyMismatched: smsMoney.mismatched, smsPartnerAlerts: smsPartners.alerts, smsPartnersDemoted: smsPartners.demoted, smsRouteFailureAlerts: smsFailures.bursts, smsFailureSummary: smsFailures.summary, smsTrafficSpikeAlerts: smsSpikes.alerts, smsFakeReportAlerts: smsProbes.alerts, smsNumbersLookedUp: smsLookups.looked, smsNumbersMoved: smsLookups.moved, resellersPaid: resellerEarnings.resellers, resellerCreditsPaid: resellerEarnings.credits, smsNumbersRead: smsReach, smsRepliesOptedOut: smsReplies.optedOut, smsCampaignsScreened: smsScreen.campaigns, smsCampaignOptOuts: smsScreen.optedOut, smsRepeatsMade: smsRepeats.made, smsRepeatsEnded: smsRepeats.ended, smsGroupsPurged, consentStorageNotices: consent.notified, consentRecordsPurged: consent.purged, topupsChecked: topups.checked, topupsPaid: topups.paid, topupsExpired, referralRewardsReleased: referrals.released, referralRewardsCancelled: referrals.cancelled, resellerFees, kycPurged, smsBigDayAlerts: smsSpending.alerts, smsLowBalanceNotices: smsSpending.lowBalance, smsNoticesPurged: smsSpending.purged, smsReportsSent: smsReports.sent, smsReportsSkipped: smsReports.skipped, smsReportsFailed: smsReports.failed, voiceCallsPlaced: voice.placed, voiceCallsEnded: voice.ended, voiceCallsOptedOut: voice.optedOut, voiceCallsWaiting: voice.retry, newsletterEmailsSent: newsletters.sent, newsletterEmailsFailed: newsletters.failed, newsletterOptedOut: newsletters.optedOut, newsletterEmailsWaiting: newsletters.retry, billsBought: bills.bought, billsRefunded: bills.refunded, billsChecking: bills.checking, billsWaiting: bills.waiting, ussdSessionsPurged: ussd.removed, alertsSent: delivered.sent, alertsFailed: delivered.failed, eventsApplied: events.applied, eventsFailed: events.failed });
  } catch (e) {
    await jobFailed("scheduled jobs failed", e);
    return new Response("Try again", { status: 500 });
  }
}
