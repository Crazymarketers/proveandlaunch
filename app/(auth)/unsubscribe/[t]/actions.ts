/**
 * Server action behind `/unsubscribe/[t]`. No session exists, so no permission is checked; the token is the key and
 * an unknown one does nothing (the answer is the same either way, so the page says nothing about which tokens exist).
 */
"use server";
import { newsletterEvent } from "@/products/messaging/messaging";

/** Unsubscribes the address the token was sent to from that business's emails. */
export async function unsubscribe(token: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try { await newsletterEvent(String(token ?? "").slice(0, 100), "unsubscribe"); return { ok: true }; }
  catch { return { ok: false, error: "That didn’t go through. Try again in a minute." }; }
}
