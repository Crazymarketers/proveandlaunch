/**
 * Per-person accounts (a rep's own RingCentral): each provider that has them registers the handler for its verified
 * webhook events here. Kept in its own file with no imports so registration never depends on module load order.
 */
export type UserWebhookTarget = { connectionId: string; tenantId: string; userId: string; externalUserId: string | null };
/** Handles a verified webhook for one person's connected account. */
export type UserEventHandler = (target: UserWebhookTarget, raw: string) => Promise<"published" | "ignored" | "duplicate" | "processed" | "validated" | undefined>;
const handlers = new Map<string, UserEventHandler>();
/** Registers the handler for a provider's per-person webhooks. */
export function registerUserWebhookHandler(providerKey: string, h: UserEventHandler) { handlers.set(providerKey, h); }
/** The registered handler for a provider, if any. */
export const userWebhookHandler = (providerKey: string) => handlers.get(providerKey);
