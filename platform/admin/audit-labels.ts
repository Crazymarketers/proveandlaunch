/**
 * Readable names for audit action keys. Its own file so the business owner's activity feed (platform/business) can name
 * actions without importing the console's read models, which would close an import loop between admin and business
 * (review 2026-12-20, finding F-100). Pure data: no imports at all.
 */

/** Readable labels for audit action keys, shared by the console audit log and the owner activity feed. */
export const ACTION_LABEL: Record<string, string> = {
  "routing.changed": "Routing changed", "campaign.approved": "Campaign approved", "routing.failover_started": "Failover started",
  "credits.promo_added": "Promotional credits added", "support_access.requested": "Support access requested", "billing.payment_failed": "Payment failed", "billing.subscription_changed": "Subscription changed", "billing.portal_opened": "Billing portal opened", "billing.payment_recovered": "Overdue payment collected",
  "business.suspended": "Business suspended", "business.reactivated": "Business reactivated", "pricing.published": "Pricing version published", "pricing.losses_accepted": "Prices published below cost",
  "business.created": "Business created", "business.deletion_started": "Business deletion started", "business.restored": "Business restored",
  "plan.changed": "Plan changed", "seats.changed": "Seat limit changed", "credits.added": "Credits added", "credits.corrected": "Credits corrected",
  "credits.refunded": "Credits refunded", "owner.changed": "Owner changed", "product.turned_on": "Product turned on", "product.turned_off": "Product turned off",
  "price.changed": "Price changed", "provider.paused": "Provider paused", "provider.resumed": "Provider resumed", "key.rotated": "Key rotated",
  "key.revoked": "Key revoked", "key.restored": "Key restored", "cap.set": "Spending cap set", "delivery.resent": "Delivery sent again",
  "deliveries.resent": "Deliveries sent again", "job.retried": "Job retried", "jobs.retried": "Jobs retried", "queue.paused": "Queue paused", "queue.resumed": "Queue resumed",
  "routing.default_applied": "Default routing applied", "routing.default_changed": "Platform default routing changed", "routing.rule_changed": "Routing rule changed", "support_access.cancelled": "Access request cancelled",
  "support_access.approved": "Access approved by owner", "support_access.refused": "Access refused by owner", "support_access.opened": "Support session opened", "support_access.ended": "Support session ended",
  "security.alert_taken": "Security alert taken", "security.alert_closed": "Security alert closed", "security.alert_reopened": "Security alert reopened",
  "security.signed_out": "Person signed out", "incident.update": "Incident update", "incident.status": "Incident status changed", "incident.notify": "Incident notices changed",
  "audit.exported": "Audit log exported", "security.permission_denied": "Permission refused", "auth.signed_in": "Signed in", "auth.signed_out": "Signed out",
  "auth.mfa_enabled": "Sign-in codes set up", "action.undone": "Undone",
};
/** A readable label for an audit action key. */
export const actionLabel = (a: string) => ACTION_LABEL[a] ?? a.replace(/[._]/g, " ").replace(/^\w/, (c) => c.toUpperCase());
