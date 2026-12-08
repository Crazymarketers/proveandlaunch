/**
 * Every event ProveAndLaunch emits. Modules talk to each other only through these and through
 * exported functions, never by reading each other's tables. Add new events here first.
 */
import type { TenantRole as Role } from "@/modules/identity/permissions";

export type EventPayloads = {
  "business.created": { businessId: string; name: string; planId: string | null };
  "business.updated": { businessId: string; fields: string[] };
  "business.suspended": { businessId: string; reason: string };
  "business.reactivated": { businessId: string };
  "business.deleted": { businessId: string; restoreUntil: string };
  "business.restored": { businessId: string };
  "business.signed_up": { businessId: string; name: string; plan: string };
  "business.closing_requested": { businessId: string };
  "settings.changed": { fields: string[] };
  "user.invited": { email: string; role: Role };
  "user.joined": { userId: string; role: Role };
  "user.role_changed": { userId: string; from: string; to: string };
  "user.removed": { userId: string; accountsTo: string | null };
  "user.restored": { userId: string };
  "user.invite_withdrawn": { email: string };
  "user.access_reset": { userId: string };
  "session.revoked_all": { userId: string };
  "mfa.enabled": { userId: string };
  "plan.published": { planId: string; version: number };
  "plan.changed": { businessId: string; fromPlanId: string | null; toPlanId: string };
  "credits.adjusted": { businessId: string; delta: number; balance: number };
  "credits.purchased": { businessId: string; credits: number; amountCents: number };
  "billing.card_updated": { businessId: string; last4: string };
  "billing.payment_failed": { businessId: string; amountCents: number };
  "integration.status_changed": { providerKey: string; from: string; to: string };
  "integration.key_rotated": { providerKey: string; last4: string };
  "routing.changed": { capability: string; providers: string[] };
  "security.alert_raised": { alertId: string; kind: string; severity: string };
  "security.alert_resolved": { alertId: string };
  "incident.opened": { incidentId: string; severity: string };
  "incident.updated": { incidentId: string; status: string };
  "incident.resolved": { incidentId: string };
  "support_access.requested": { requestId: string; scope: string };
  "support_access.granted": { requestId: string; until: string };
  "support_access.ended": { requestId: string };
  // Phase 3
  "prospect_list.created": { listId: string; size: number };
  "lead.created": { leadId: string; source: string };
  "call.logged": { leadId: string; outcome: string };
  "email.replied": { leadId: string; threadId: string };
  "meeting.booked": { leadId: string; meetingId: string; at: string };
  "outcome.tagged": { leadId: string; tag: string };
  "deal.won": { dealId: string; value: number };
  "deal.lost": { dealId: string; reason: string };
  "leads.transferred": { transferId: string; from: string; to: string; count: number };
  "leads.transfer_undone": { transferId: string; count: number };
};

export type EventType = keyof EventPayloads;

/** What a module passes to publish(). Tenant and actor come from the signed request context. */
export type ProveAndLaunchEvent = { [K in EventType]: { type: K; payload: EventPayloads[K]; tenantId?: string | null } }[EventType];

/** What a consumer receives. */
export type DeliveredEvent<K extends EventType = EventType> = {
  id: number; type: K; tenantId: string | null; actorUserId: string | null; occurredAt: Date; payload: EventPayloads[K];
};
