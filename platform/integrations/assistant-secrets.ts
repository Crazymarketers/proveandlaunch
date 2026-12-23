/**
 * The access token the super admin pasted on Console → Integrations → Personal assistant tools for one of our own
 * services (for example `assistant_presidio`, `assistant_langgraph`). Used by the agents module to call those services.
 * Decrypted in memory per call, never stored, logged or shown. Null when no token is saved. Only self-hosted assistant
 * tools can be read this way; any other provider key is refused.
 */
import "server-only";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import { decryptVault } from "@/shared/security/crypto";
import { assistantTool } from "./assistant-tools";
import { workingCiphertext } from "./registry";

/**
 * The decrypted access token for one of our own assistant services, or null when none is saved. Held in memory for
 * one call only.
 */
export async function assistantServiceToken(key: string): Promise<string | null> {
  if (assistantTool(key)?.kind !== "self_hosted") throw new Error("Only our own assistant services' tokens can be read here");
  const cipher = await withPlatform({ userId: SYSTEM_USER_ID }, (q) => workingCiphertext(q, key));
  return cipher ? decryptVault(cipher) : null;
}
