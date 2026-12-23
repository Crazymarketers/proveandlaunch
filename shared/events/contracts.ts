/**
 * Every event ProveAndLaunch emits. Modules talk to each other only through these and through
 * exported functions, never by reading each other's tables. Add new events here first.
 */
type Role = "owner" | "co_admin_sales" | "co_admin_research" | "marketing_lead" | "marketing_member" | "research" | "sales_manager" | "sales" | "front_desk";

/**
 * Every event type in the platform and its payload. Payloads carry ids and small facts, never personal data or
 * secrets.
 */
export type EventPayloads = {
  "business.created": { businessId: string; name: string; planId: string | null };
  "business.updated": { businessId: string; fields: string[] };
  "business.suspended": { businessId: string; reason: string };
  "business.reactivated": { businessId: string };
  "business.deleted": { businessId: string; restoreUntil: string };
  "business.restored": { businessId: string };
  "business.signed_up": { businessId: string; name: string; plan: string };
  "business.closing_requested": { businessId: string };
  /** An owner asked for another product from Billing (Run Stage 1); the platform decides in the console. */
  "product.requested": { requestId: string; product: "prove" | "launch" | "run" | "sms" };
  // Hiring pack (products/run/hiring). Ids and small facts only: never a name, contact detail, answer or self-identification.
  "hiring.template_approved": { templateId: string; version: number };
  /** The rules engine's answer for an application. It never rejects: recommend_reject still waits for a person. */
  "hiring.application_evaluated": { applicationId: string; outcome: "review" | "borderline" | "recommend_reject" | "incomplete" };
  "hiring.credential_checked": { candidateId: string; kind: string; status: string };
  /** A person advanced or rejected a candidate. Later: the Scheduler books advanced candidates, the learning loop reads both. */
  "hiring.review_decided": { applicationId: string; decision: "advanced" | "rejected" };
  "hiring.candidate_erased": { candidateId: string };
  "settings.changed": { fields: string[] };
  "user.invited": { email: string; role: Role };
  "user.joined": { userId: string; role: Role };
  "user.role_changed": { userId: string; from: string; to: string };
  /** The owner changed which services someone may use (null: no limit). Later: the learning loop and seat reports read it. */
  "user.services_changed": { userId: string; services: string[] | null };
  /** The owner changed which jobs someone does, main role first (platform/identity/jobs.ts). */
  "user.jobs_changed": { userId: string; roles: string[] };
  /** The owner switched parts off or on for someone (empty: nothing off). */
  "user.parts_changed": { userId: string; off: string[] };
  /** The super admin released a part to everyone, marked it Soon or hid it (platform/identity/parts.ts). Later: tell owners what's new. */
  "parts.release_changed": { key: string; from: string; to: string };
  /** The super admin changed what one business sees. */
  "parts.business_changed": { businessId: string; off: string[] };
  /** A reseller changed what its customers see (customerId null: all of them). */
  "parts.customers_changed": { customerId: string | null; off: string[] };
  "user.removed": { userId: string; accountsTo: string | null };
  "user.restored": { userId: string };
  "user.invite_withdrawn": { email: string };
  "user.access_reset": { userId: string };
  "session.revoked_all": { userId: string };
  "mfa.enabled": { userId: string };
  "plan.published": { planId: string; version: number };
  "plan.changed": { businessId: string; fromPlanId: string | null; toPlanId: string };
  "credits.adjusted": { businessId: string; delta: number; balance: number };
  "credits.purchased": { businessId: string; credits: number; amountCents: number; /** Wallet top-ups in local money (0096): the amount in that currency's smallest unit; amountCents is 0. */ currency?: string; amountMinor?: number };
  /** An ID check (KYC level, migration 0098) was decided in the console; the SMS area tells the owner (0099). */
  "kyc.decided": { businessId: string; level: number; approved: boolean };
  "billing.card_updated": { businessId: string; last4: string };
  "billing.payment_failed": { businessId: string; amountCents: number };
  "billing.invoice_paid": { businessId: string; invoiceId: string; number: string | null; amountCents: number; currency: string; paidAt: string; hostedUrl: string | null };
  "billing.subscription_changed": { businessId: string; status: string };
  "integration.status_changed": { providerKey: string; from: string; to: string };
  "integration.key_rotated": { providerKey: string; last4: string };
  "integration.connected": { providerKey: string };
  "integration.disconnected": { providerKey: string };
  "integration.connection_expired": { providerKey: string };
  "routing.changed": { capability: string; providers: string[] };
  "security.alert_raised": { alertId: string; kind: string; severity: string };
  "security.alert_resolved": { alertId: string };
  "incident.opened": { incidentId: string; severity: string };
  "incident.updated": { incidentId: string; status: string };
  "incident.resolved": { incidentId: string };
  "support_access.requested": { requestId: string; scope: string };
  "support_access.granted": { requestId: string; until: string };
  "support_access.ended": { requestId: string };
  /** The business's owner said yes or no (platform/admin/support.ts). */
  "support_access.approved": { requestId: string };
  "support_access.refused": { requestId: string };
  // Phase 3
  "prospect_list.created": { listId: string; size: number };
  /** A saved signal search found companies it hadn't found before. */
  "signal_search.matched": { searchId: string; matches: number };
  "lead.created": { leadId: string; source: string };
  "call.logged": { leadId: string; outcome: string; result?: string };
  /** source "mailbox" = a reply to an email sent from the rep's own mailbox; absent or "sequence" = from an email sequence. */
  "email.replied": { leadId: string; threadId: string; source?: "sequence" | "mailbox" };
  /** Calls, whichever provider carried them. callId is our own id (integrations.calls), never the provider's; never a phone number. */
  "call.started": { callId: string; leadId: string | null; recorded: boolean };
  "call.answered": { callId: string; leadId: string | null };
  "call.completed": { leadId: string | null; callId: string; durationSec: number; outcome: string };
  "call.blocked": { leadId: string | null; reason: string };
  "call.recording_saved": { callId: string; leadId: string | null };
  "call.transcribed": { callId: string; leadId: string | null };
  /** Texts. Never the number or the message text: the integrations module holds those, encrypted. */
  "text.sent": { textId: string; leadId: string | null };
  /** peerHash: the privacy fingerprint (hashSubject) of the sender, so the sales module can find their lead. Never the number. */
  "text.received": { textId: string; leadId: string | null; keyword: "stop" | "start" | "help" | null; peerHash: string };
  "phone_number.provisioned": { numberId: string; credits: number };
  "phone_number.released": { numberId: string };
  "phone_number.suspended": { numberId: string; reason: string };
  "texting.registration_changed": { status: string };
  /** Never the person's address: the opt-out list holds that, hashed. */
  "prospect.unsubscribed": { leadId: string | null; channel: "email" | "sms" | "call"; source?: "sequence" | "mailbox" };
  // Email sequences (outreach). Never the person's address or any message text.
  "sequence.enrolled": { leadId: string; sequenceId: string };
  "sequence.paused": { leadId: string; sequenceId: string };
  "sequence.resumed": { leadId: string; sequenceId: string };
  "sequence.removed": { leadId: string; sequenceId: string };
  "sequence.finished": { leadId: string };
  "sequence.outcome_changed": { leadId: string; outcome: string };
  /** source "mailbox" = sent one-to-one from the rep's own mailbox (the sales module already put it on the timeline). */
  "email.sent": { leadId: string; step: number | null; source?: "sequence" | "mailbox" };
  "email.opened": { leadId: string };
  "email.clicked": { leadId: string };
  /** The address bounced. leadId is null when no lead of this business matches. */
  "email.bounced": { leadId: string | null };
  "meeting.booked": { leadId: string; meetingId: string; at: string };
  /** by "calendar" = the change was made in the rep's calendar app and read back by the two-way sync. */
  "meeting.rescheduled": { leadId: string; meetingId: string; at: string; by: "rep" | "calendar" };
  "meeting.cancelled": { leadId: string; meetingId: string; by: "rep" | "calendar" };
  "meeting.responded": { leadId: string; meetingId: string; response: "needs_action" | "accepted" | "declined" | "tentative" };
  "outcome.tagged": { leadId: string; tag: string };
  "deal.won": { dealId: string; value: number };
  // Business payments: the business's own Stripe account and the invoices its team sends. Never a card or bank detail.
  "payments.account_changed": { status: "onboarding" | "ready" | "restricted" | "disconnected" };
  "payments.invoice_sent": { invoiceId: string; leadId: string | null; amountCents: number; currency: string };
  "payments.invoice_paid": { invoiceId: string; leadId: string | null; amountCents: number; currency: string; number: string | null };
  "payments.invoice_failed": { invoiceId: string; leadId: string | null };
  "payments.invoice_voided": { invoiceId: string; leadId: string | null };
  "deal.lost": { dealId: string; reason: string };
  "leads.transferred": { transferId: string; from: string; to: string; count: number };
  "leads.transfer_undone": { transferId: string; count: number };
  // AI sales assistant
  "ai.suggestion_created": { suggestionId: string; leadId: string; kind: string };
  /**
   * A person approved or rejected AI work in sales. via: the rep asked the assistant, or Autopilot prepared it. edited: the
   * person changed the wording before approving. Learning counts these (docs/ai-layer-map.md R6); optional so older
   * outbox rows still parse.
   */
  "ai.draft_approved": { suggestionId: string; leadId: string; kind: string; via?: "assistant" | "autopilot"; edited?: boolean };
  "ai.draft_rejected": { suggestionId: string; leadId: string; kind: string; via?: "assistant" | "autopilot" };
  // Research (never the brief, audience or results in a payload: read them through the research module)
  "research.experiment_created": { experimentId: string; modelType: string };
  "research.experiment_queued": { experimentId: string };
  /** A result is ready. The sales module can read its buyer profile with research.buyerProfileFor(). */
  "research.experiment_completed": { experimentId: string; modelType: string; confidence: "low" | "medium" | "high" };
  "research.experiment_failed": { experimentId: string };
  "research.experiment_cancelled": { experimentId: string };
  /** A follow-up experiment was set up from a finished one ("Run a follow-up"). */
  "research.followup_created": { experimentId: string; parentId: string };
  // Desired-outcome mode: a target set on a finished experiment, tried in rounds of changes.
  "research.outcome_started": { goalId: string; experimentId: string; kind: string };
  "research.outcome_round_started": { goalId: string; round: number; variants: number; credits: number };
  "research.outcome_round_completed": { goalId: string; round: number };
  /** Finished: reached the target, flattened out, hit the round limit, or stopped by the team. */
  "research.outcome_finished": { goalId: string; status: "reached" | "flattened" | "limit" | "stopped"; rounds: number };
  // Reruns with an improvement from the results page (never the wording in a payload)
  "research.rerun_requested": { experimentId: string; reruns: number; group: "same" | "new" | "saved" };
  "research.rerun_started": { experimentId: string; reruns: number; group: "same" | "new" | "saved" };
  // Persona chat (never the question or answers in a payload)
  "research.persona_chat_asked": { experimentId: string; chatId: string; credits: number };
  "research.persona_chat_answered": { experimentId: string; chatId: string };
  /** Ad copy from an Ad model run approved by a marketing lead. */
  "research.ad_copy_approved": { experimentId: string; optionLabel: string };
  /** Evidence gathered and personas drafted: the focus group waits for approval. */
  "research.focus_group_proposed": { experimentId: string; personas: number };
  "research.focus_group_approved": { experimentId: string; personas: number };
  /** Two models disagree on an overlapping finding. */
  "research.validation_conflict": { experimentId: string; otherExperimentId: string; dimension: string };
  /**
   * The marketing lead sent an experiment's buyer profile to sales. The profile is targeting criteria (industries, size,
   * places, job titles, signals), never personal data; the playbook seeds are the experiment's own objections and advice.
   */
  "research.buyer_profile.approved": {
    experimentId: string; modelType: string;
    profile: {
      industries: string[]; companySize: { minEmployees: number; maxEmployees: number | null; label: string };
      locations: string[]; jobTitles: string[]; signals: { kind: string; detail: string }[];
    };
    playbook: { objections: { label: string; detail: string }[]; recommendations: { change: string; why: string }[] };
  };
  /** The shared research layer stored a prediction (calibration store) for a finished experiment. */
  "research.prediction_recorded": { experimentId: string; predictionId: string; modelType: string };
  /** Personas were refreshed with real customer language (learning.grounding_updated). */
  "research.personas_refreshed": { segment: string; personaIds: string[]; groundingVersion: number };
  // The loop: research → sales → learning → research
  /** Sales built a draft buyer list and playbook from a buyer profile. Nothing was revealed, so nothing was charged. */
  "prospect_list.drafted": { listId: string; experimentId: string; companies: number; people: number };
  /** The marketing lead approved a research list and its playbook: it now reaches sales. */
  "prospect_list.approved": { listId: string; experimentId: string };
  "lead.stage_changed": { leadId: string; from: string; to: string };
  /** Something happened on a lead from a research list. segment = "industry · size band". Ids and numbers only. */
  "sales.lead_signal": {
    experimentId: string; leadId: string;
    kind: "lead_added" | "call_made" | "call_connected" | "email_sent" | "email_replied" | "meeting_booked" | "meeting_held" | "outcome_tagged" | "stage_changed" | "deal_won" | "deal_lost";
    outcome: "interested" | "too_expensive" | "not_now" | "wrong_fit" | null; stage: string | null; valueCents: number | null; segment: string; at: string;
  };
  /**
   * What a customer said when the rep tagged an outcome, in their words. The only free text in any event: cleaned by sales
   * (no emails, phone numbers, links or the lead's or company's name), at most 200 characters, and read only by learning.
   */
  "sales.objection_heard": { experimentId: string; leadId: string; outcome: "interested" | "too_expensive" | "not_now" | "wrong_fit"; phrase: string; segment: string; at: string };
  "ad.copy_approved": { draftId: string; experimentId: string };
  /** An approved ad was recorded as live on one of the business's own ad accounts (ads/launches.ts). */
  "ad.launched": { launchId: string; draftId: string; experimentId: string; channel: string };
  /** Real results for a live ad, reported by the business (typed or pasted) and later synced from the ads connection. Learning counts it. */
  "ad.results_reported": { campaignId: string; experimentId: string; impressions: number; clicks: number; conversions: number; spendCents: number; periodEnd: string };
  /** A marketing lead recorded a real-world observation by hand (Reaction and Market models). */
  "learning.manual_signal_recorded": { experimentId: string; dimension: string; metric?: string; value?: number; observedAt: string };
  /**
   * Real customer language for one model and segment, for that business's personas. Never leaves the business: it
   * travels in that business's outbox and is consumed inside its row-level security.
   */
  "learning.grounding_updated": { modelType: string; segment: string; version: number; phrases: { text: string; category: string; share: number }[] };
  /** A prediction got a verdict (match, partial, miss) or a new score. */
  "learning.accuracy_updated": { experimentId: string; modelType: string; dimension: string; label: string; score: number | null };
  // Privacy (never personal data in a payload)
  "privacy.opted_out": { source: "person" | "business" | "console" | "deletion"; added: number };
  "privacy.opt_out_removed": { optOutId: string };
  "privacy.deletion_requested": { requestId: string; dueAt: string; channel: string };
  "privacy.deletion_completed": { requestId: string; businesses: number; people: number; leads: number };
  "privacy.deletion_cancelled": { requestId: string };
  // Marketing department. Never the submitted content: modules read it through the marketing module.
  "marketing.approval_submitted": { approvalId: string; kind: ApprovalKind; experimentId: string | null };
  /** A lead or the owner decided. editedPayload is set when they edited before approving; sourceRef names the draft in another module. */
  "marketing.approval_decided": { approvalId: string; kind: ApprovalKind; sourceRef: { module: string; id: string } | null;
    decision: "approved" | "rejected" | "edited_approved"; experimentId: string | null; note: string | null; editedPayload: Record<string, unknown> | null };
  "marketing.budget_set": { monthlyCredits: number | null };
  /** The ads module drafted copy and it waits for a marketing lead (marketing files the approval in submittedBy's name). */
  "ad.draft_created": { draftId: string; experimentId: string; optionLabel: string; submittedBy: string };
  // Run (agents), products/run/agents. Ids and small facts only: never a conversation, a number or a patient detail.
  "agent.hired": { agentId: string; industry: string; skills: string[] };
  "agent.autonomy_changed": { agentId: string; action: string; from: number; to: number; cause: "owner" | "suggestion" | "step_down" | "unattended_sends_off" };
  /** Enough clean approvals: the owner is asked whether to raise this action one level. */
  "agent.autonomy_suggested": { agentId: string; action: string; level: number };
  "agent.stepped_down": { agentId: string; action: string; from: number; to: number; kind: "complaint" | "error" };
  "agent.unattended_sends_changed": { on: boolean };
  "agent.paused": { agentId: string | null };
  "agent.resumed": { agentId: string | null };
  /** A task finished: done alone, done by a person after a recommendation, or undone. The Results engine (Stage 5) counts these. */
  "agent.task_finished": { agentId: string; taskId: string; skill: string; action: string; status: "done" | "done_by_person" | "undone" | "declined" };
  "agent.policy_blocked": { agentId: string; taskId: string; checks: string[] };
  /** Work handed to a person. The one approvals inbox (gap map section 4) reads these from every module. */
  "approval.requested": { module: "agents"; handoffId: string; agentId: string; queue: "approvals" | "specialist"; reason: string };
  "approval.decided": { module: "agents"; handoffId: string; agentId: string; decision: "approved" | "edited_approved" | "declined" | "resolved" };
};
/** What the Marketing department can be asked to approve. */
export type ApprovalKind = "ad_copy" | "buyer_profile" | "campaign_draft" | "extra_paid_round" | "over_budget_run";

/** The name of any event, like `lead.created`. */
export type EventType = keyof EventPayloads;

/** What a module passes to publish(). Tenant and actor come from the signed request context. */
export type ProveAndLaunchEvent = { [K in EventType]: { type: K; payload: EventPayloads[K]; tenantId?: string | null } }[EventType];

/** What a consumer receives. */
export type DeliveredEvent<K extends EventType = EventType> = {
  id: number; type: K; tenantId: string | null; actorUserId: string | null; occurredAt: Date; payload: EventPayloads[K];
};
