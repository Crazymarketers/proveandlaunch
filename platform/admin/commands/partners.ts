/**
 * Console commands for partners and their keys: pause, rotate, set and check keys, the research model, the mail webhook
 * secret, syncing, revoking and spend caps. Keys are encrypted and never leave the server.
 * Split out of commands.ts (review 2026-12-20, finding F-102) so one feature's fix can't disturb the others; every
 * command still checks its permission on the server, runs in one platform transaction and audits in that transaction
 * (./common.ts).
 */
import "server-only";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { cleanPartnerKey, MAX_PARTNER_KEY, PartnerKey } from "@/shared/security/partner-key";
import { assertCan, type Actor } from "@/platform/identity";
import { withPlatform } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { publish } from "@/shared/events/outbox";
import { decryptVault, encryptVault } from "@/shared/security/crypto";
import { hasLiveAdapter, isAssistantPartner, syncProvider, takesAppSecret, takesConsoleKey } from "@/platform/integrations/live";
import { num } from "@/shared/format";
import * as Reg from "@/platform/integrations/registry";
import { RESEARCH_MODEL_DEFAULTS, RESEARCH_MODEL_KEY, ResearchModelSettings, getResearchModelSettings, saveResearchModelSettings, setWebhookSecret } from "@/platform/integrations";
import { checkProviderKey, checkResearchModelKey, checkServerSecret, isServerSecret, listResearchModels, recordKeyCheck, recordServerSecretCheck, serverSecretStatus, type KeyCheck } from "@/platform/integrations/live";
import { type Meta, Reason, type Result, fail, log, ok, refuse, run } from "./common";

// ---------- Partners and keys ----------

async function provider(q: Queryable, key: string) {
  const pr = (await Reg.getProvider(q, z.string().max(80).parse(key))) ?? refuse("That provider isn’t set up any more.");
  return { id: pr.id, key: pr.key, display_name: pr.name, paused: pr.paused, key_type: pr.keyType, spend_cap_cents: pr.spendCapCents };
}

/**
 * Pauses or resumes a provider for every business. Pausing needs a reason; while paused, calls to it are refused at
 * once (the circuit breaker treats it as open) so the routing order moves on to the next provider.
 */
export function setProviderPaused(actor: Actor, meta: Meta, input: { key: string; paused: boolean; reason?: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ key: z.string(), paused: z.boolean(), reason: z.string().max(500).optional() }).parse(input);
    if (p.paused) Reason.parse(p.reason ?? "");
    const pr = await provider(q, p.key);
    if (pr.paused === p.paused) return ok(`${pr.display_name} is already ${p.paused ? "paused" : "running"}`);
    await Reg.setProviderPaused(q, pr.id, p.paused);
    await log(q, meta, { action: p.paused ? "provider.paused" : "provider.resumed", reason: p.reason || "Back to normal", field: "Provider",
      before: p.paused ? "Running" : "Paused", after: p.paused ? "Paused" : "Running", label: `${pr.display_name} ${p.paused ? "paused" : "resumed"}` });
    await publish(q, { type: "integration.status_changed", tenantId: null, payload: { providerKey: pr.key, from: p.paused ? "running" : "paused", to: p.paused ? "paused" : "running" } });
    return ok(`${pr.display_name} ${p.paused ? "paused" : "resumed"}`);
  });
}

/**
 * Rotation: a new key is issued into the vault and the old one keeps working for 24 hours.
 * With the mock adapter the vault write is simulated; only the masked last four characters are ever stored here.
 */
export function rotateKey(actor: Actor, meta: Meta, input: { key: string; reason: string; typed?: string; requireTyped?: boolean }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ key: z.string(), reason: Reason, typed: z.string().optional(), requireTyped: z.boolean().optional() }).parse(input);
    const pr = await provider(q, p.key);
    if (isServerSecret(pr.key)) refuse(`The ${pr.display_name} key is a server secret. Create a new key with the provider, then change ${serverSecretStatus(pr.key)?.envName ?? "it"} in Cloudflare.`);
    if (pr.key_type !== "Platform key") refuse("Each business holds this key. They rotate it in their own account.");
    if (pr.key === RESEARCH_MODEL_KEY) refuse("Create a new key with the AI provider, then paste it on this card.");
    if (takesConsoleKey(pr.key)) refuse(`Create a new key in ${pr.display_name}, then paste it under “Replace key”.`);
    if (p.requireTyped && (p.typed ?? "").trim() !== pr.display_name) refuse(`Type “${pr.display_name}” exactly to confirm.`);
    const old = await Reg.latestKey(q, pr.id, { working: true });
    const last4 = randomBytes(2).toString("hex");
    await Reg.addKey(q, { providerId: pr.id, prefix: old?.prefix ?? "", last4, vaultRef: `vault://providers/${pr.key.toLowerCase()}/production/${Date.now()}` });
    if (old) await Reg.setKeyRevokedAt(q, old.id, new Date(Date.now() + 24 * 3_600_000));
    await log(q, meta, { action: "key.rotated", reason: p.reason, field: pr.display_name, before: old ? `••••${old.last4}` : "—", after: `••••${last4}` });
    await publish(q, { type: "integration.key_rotated", tenantId: null, payload: { providerKey: pr.key, last4 } });
    return ok(`${pr.display_name} key rotated`);
  });
}

/**
 * A pasted partner key, token or app client secret, for every partner on the console. Spaces and line breaks are removed
 * and it may be up to 16,384 visible characters, so long signed tokens (TheirStack, JWT-style keys) fit. One rule in
 * shared/security/partner-key.ts, used by the console page too.
 */
const Secret = PartnerKey;

/**
 * Connects or replaces a live provider's key. The key is first checked with the provider (a free sign-in or balance read,
 * never a paid lookup); a refused key is not saved. One that couldn't be checked (daily allowance spent, provider busy or
 * down, app client ID not set yet) is saved with no check recorded, so the console shows it as not checked yet. Then it is encrypted into the vault
 * and only its last four characters are kept in the clear, with the check's result. The previous key keeps working for
 * 24 hours so in-flight calls finish. The key is never returned, logged or put in the audit entry.
 */
export async function setProviderKey(actor: Actor, meta: Meta, input: { key: string; secret: string; reason: string }): Promise<Result & { check?: KeyCheck }> {
  assertCan(actor, "integrations.manage");
  const parsed = z.object({ key: z.string().max(80), secret: Secret, reason: Reason }).safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the details and try again.");
  const p = parsed.data;
  // Checked before the transaction: a provider call must not hold a database connection open.
  const found = await withPlatform({ userId: actor.userId }, (q) => Reg.getProvider(q, p.key));
  if (!found) return fail("That provider isn’t set up any more.");
  // Server secrets never go into the vault from the console: they stay Worker secrets, changed in Cloudflare.
  if (isServerSecret(found.key)) return fail(`The ${found.name} key is a server secret and can’t be entered here. Change ${serverSecretStatus(found.key)?.envName ?? "it"} in Cloudflare.`);
  if (!takesConsoleKey(found.key)) return fail(`${found.name} runs on built-in data for now. There is no key to connect yet.`);
  const check = await checkProviderKey(found.key, p.secret);
  // A key the provider refused is never saved. One that couldn't be checked (a spent daily allowance, the provider busy
  // or down, an app client ID not set yet) is saved and shown as not checked until a check gets through.
  if (!check.ok && check.refused) return { ...fail(`${check.reason} Nothing was saved.`), check };
  const r = await run(actor, "integrations.manage", async (q) => {
    const pr = await provider(q, found.key);
    const old = await Reg.latestKey(q, pr.id, { working: true });
    const last4 = p.secret.slice(-4);
    const ref = `vault://providers/${pr.key.toLowerCase()}/production/${Date.now()}`;
    await Reg.putSecret(q, ref, encryptVault(p.secret));
    await Reg.addKey(q, { providerId: pr.id, prefix: "", last4, vaultRef: ref });
    await recordKeyCheck(q, pr.key, check);
    if (old) await Reg.setKeyRevokedAt(q, old.id, new Date(Date.now() + 24 * 3_600_000));
    await log(q, meta, { action: old ? "key.replaced" : "key.connected", reason: p.reason, field: pr.display_name, before: old ? `••••${old.last4}` : "—", after: `••••${last4}` });
    await publish(q, { type: "integration.key_rotated", tenantId: null, payload: { providerKey: pr.key, last4 } });
    if (!check.ok) return ok(`${pr.display_name} key saved, but it couldn’t be checked yet: ${check.reason.replace(/ ?You can still connect the (key|secret) now(?: and check it again later)?\./, "")} Press Check saved key later.${old ? " The old one works for 24 more hours." : ""}`);
    return ok(old ? `${pr.display_name} key works and is saved. The old one works for 24 more hours.` : `${pr.display_name} key works and is connected`);
  });
  return { ...r, check };
}

/**
 * Checks a key with the provider without saving it (the console's live check as the key is pasted), or, with no secret,
 * re-checks the key in use and records the answer. Free: the adapter's sign-in or balance read. Nothing is sent to any
 * business. Re-checking the saved key is audited; checking a pasted key changes nothing, so it isn't.
 */
export async function checkKey(actor: Actor, meta: Meta, input: { key: string; secret?: string }): Promise<Result & { check?: KeyCheck }> {
  assertCan(actor, "integrations.manage");
  const parsed = z.object({ key: z.string().max(80), secret: Secret.optional() }).safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the details and try again.");
  const { key, secret } = parsed.data;
  const found = await withPlatform({ userId: actor.userId }, (q) => Reg.getProvider(q, key));
  if (!found) return fail("That provider isn’t set up any more.");
  if (found.key === RESEARCH_MODEL_KEY) return checkResearchModelSaved(actor, meta, found.name, secret);
  if (isServerSecret(found.key)) return checkServerSecretKey(actor, meta, found.key, found.name, !!secret);
  if (!takesConsoleKey(found.key)) return fail(`${found.name} runs on built-in data for now. There is no key to check.`);
  if (secret) {
    const check = await checkProviderKey(found.key, secret);
    return check.ok ? { ...ok(`${found.name} accepted the key. ${check.note}`), check } : { ...fail(check.reason), check };
  }
  const ct = await withPlatform({ userId: actor.userId }, (q) => Reg.workingCiphertext(q, found.key));
  if (!ct) return fail(`There is no ${found.name} key to check. Paste one first.`);
  const check = await checkProviderKey(found.key, decryptVault(ct));
  await withPlatform({ userId: actor.userId }, async (q) => {
    await recordKeyCheck(q, found.key, check);
    await log(q, meta, { action: "key.checked", reason: check.ok ? "Checked with the provider" : check.reason, field: found.name, before: "—", after: check.ok ? "Works" : check.refused ? "Refused" : "Couldn’t check" });
  });
  return check.ok ? { ...ok(`${found.name} key works. ${check.note}`), check } : { ...fail(check.reason), check };
}

/**
 * A server secret (platform Stripe, the assistant's AI model), checked with its provider. Only the key set in Cloudflare
 * is ever checked: a pasted key is refused, so nobody can use the console to test keys that aren't ours. Audited.
 */
async function checkServerSecretKey(actor: Actor, meta: Meta, key: string, name: string, pasted: boolean): Promise<Result & { check?: KeyCheck }> {
  const env = serverSecretStatus(key)!;
  if (pasted) return fail(`The ${name} key is a server secret and can’t be pasted here. Change ${env.envName} in Cloudflare, then check it.`);
  if (!env.set) return fail(`There is no ${name} key yet. Add ${env.envName} in ${env.where}, then check it.`);
  const check = (await checkServerSecret(key))!;
  await withPlatform({ userId: actor.userId }, async (q) => {
    await recordServerSecretCheck(q, key, check);
    await log(q, meta, { action: "key.checked", reason: check.ok ? "Checked with the provider" : check.reason, field: name, before: "—",
      after: `${check.ok ? "Works" : check.refused ? "Refused" : "Couldn’t check"} · ${env.prefix}••••${env.last4}` });
  });
  return check.ok ? { ...ok(`${name} key works. ${check.note}`), check } : { ...fail(check.reason), check };
}

/**
 * The models the research AI provider offers, for the console card's model pickers. A pasted key is asked at the
 * address typed with it; the saved key is only ever sent to the saved address, so editing the address field can't
 * send the saved key somewhere new. Read-only and free (GET /models); nothing is saved.
 */
export async function researchModelOptions(actor: Actor, _meta: Meta, input: { baseUrl?: string; secret?: string }): Promise<Result & { models?: string[] }> {
  assertCan(actor, "integrations.manage");
  const parsed = z.object({ baseUrl: ResearchModelSettings.shape.baseUrl.optional(), secret: Secret.optional().or(z.literal("")) }).safeParse(input ?? {});
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the details and try again.");
  const pasted = parsed.data.secret || null;
  if (pasted && !parsed.data.baseUrl) return fail("Enter the provider’s address first.");
  const target = pasted ? { baseUrl: parsed.data.baseUrl!, secret: pasted } : await withPlatform({ userId: actor.userId }, async (q) => {
    const s = await getResearchModelSettings(q);
    const c = s ? await Reg.workingCiphertext(q, RESEARCH_MODEL_KEY) : null;
    return s && c ? { baseUrl: s.baseUrl, secret: decryptVault(c) } : null;
  });
  if (!target) return fail("Paste the key first. The list comes from your AI provider.");
  const r = await listResearchModels(target.baseUrl, target.secret);
  return r.ok ? { ...ok(r.models.length ? `${r.models.length} models found.` : "This provider doesn’t list its models. Type the model name."), models: r.models } : fail(r.reason);
}

/**
 * The research engines' AI model: address, model names and (the first time, or to replace it) the key. The key is
 * encrypted into the vault with only its last four characters in the clear; the previous key works for 24 more hours.
 * The audit entry records the address, model names and ••••last4, never the key.
 */
export async function setResearchModel(actor: Actor, meta: Meta, input: { baseUrl: string; chatModel: string; embeddingModel: string; secret?: string; reason: string }): Promise<Result & { check?: KeyCheck }> {
  assertCan(actor, "integrations.manage");
  const parsed = ResearchModelSettings.extend({ secret: Secret.optional().or(z.literal("")), reason: Reason }).safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the details and try again.");
  // The saved key is only ever used at the saved address. Changing the address needs the key pasted again, so nobody can
  // point the console at another server and have the saved key sent there (security review 2026-12-06, M1).
  const saved = parsed.data.secret ? null : await withPlatform({ userId: actor.userId }, async (q) => {
    const s = await getResearchModelSettings(q);
    const c = await Reg.workingCiphertext(q, RESEARCH_MODEL_KEY);
    return { baseUrl: s?.baseUrl ?? null, secret: c ? decryptVault(c) : null };
  });
  if (saved?.secret && saved.baseUrl !== null && saved.baseUrl !== parsed.data.baseUrl)
    return fail("You changed the provider’s address, so paste the key again. The saved key is only ever sent to the saved address.");
  // The key (new, or the saved one) is checked at the address it will be used with, before anything is saved and outside
  // the transaction. A refused key isn't saved; a provider without a model list is saved with a note.
  const secret = parsed.data.secret || saved?.secret || null;
  const check = secret ? await checkResearchModelKey(parsed.data.baseUrl, parsed.data.chatModel, secret) : null;
  if (check && !check.ok && check.refused) return { ...fail(`${check.reason} Nothing was saved.`), check };
  const r = await run(actor, "integrations.manage", async (q) => {
    const p = parsed.data;
    const pr = await provider(q, RESEARCH_MODEL_KEY);
    const before = await getResearchModelSettings(q);
    const old = await Reg.latestKey(q, pr.id, { working: true });
    if (!p.secret && !old) refuse("Paste the key from your AI provider’s settings.");
    let last4 = old?.last4 ?? "";
    if (p.secret) {
      last4 = p.secret.slice(-4);
      const ref = `vault://providers/${pr.key.toLowerCase()}/production/${Date.now()}`;
      await Reg.putSecret(q, ref, encryptVault(p.secret));
      await Reg.addKey(q, { providerId: pr.id, prefix: "", last4, vaultRef: ref });
      if (old) await Reg.setKeyRevokedAt(q, old.id, new Date(Date.now() + 24 * 3_600_000));
    }
    await saveResearchModelSettings(q, { baseUrl: p.baseUrl, chatModel: p.chatModel, embeddingModel: p.embeddingModel }, actor.userId);
    await Reg.setProviderStatus(q, pr.id, "connected");
    if (check) await recordKeyCheck(q, RESEARCH_MODEL_KEY, check);
    const show = (s: { baseUrl: string; chatModel: string; embeddingModel: string } | null, k: string) =>
      s ? `${s.baseUrl} · ${s.chatModel} · ${s.embeddingModel || "no embeddings"} · ${k ? `••••${k}` : "no key"}` : "—";
    await log(q, meta, { action: "research_model.updated", reason: p.reason, field: pr.display_name, before: show(before, old?.last4 ?? ""), after: show(p, last4) });
    if (p.secret) await publish(q, { type: "integration.key_rotated", tenantId: null, payload: { providerKey: pr.key, last4 } });
    const note = check?.ok ? ` ${check.note}.` : check ? ` The key couldn’t be checked: ${check.reason}` : "";
    return ok((p.secret && old ? "Research AI model saved. The old key works for 24 more hours." : "Research AI model saved.") + note);
  });
  return { ...r, ...(check ? { check } : {}) };
}

/** The research AI model: a pasted key, or the saved one, checked at the saved address. */
async function checkResearchModelSaved(actor: Actor, meta: Meta, name: string, pasted?: string): Promise<Result & { check?: KeyCheck }> {
  const saved = await withPlatform({ userId: actor.userId }, async (q) => {
    const s = await getResearchModelSettings(q);
    const c = await Reg.workingCiphertext(q, RESEARCH_MODEL_KEY);
    return { s, secret: pasted ?? (c ? decryptVault(c) : null) };
  });
  if (!saved.secret) return fail(`There is no ${name} key to check. Paste one first.`);
  const check = await checkResearchModelKey(saved.s?.baseUrl ?? RESEARCH_MODEL_DEFAULTS.baseUrl, saved.s?.chatModel ?? RESEARCH_MODEL_DEFAULTS.chatModel, saved.secret);
  if (!pasted) await withPlatform({ userId: actor.userId }, async (q) => {
    await recordKeyCheck(q, RESEARCH_MODEL_KEY, check);
    await log(q, meta, { action: "key.checked", reason: check.ok ? "Checked with the provider" : check.reason, field: name, before: "—", after: check.ok ? "Works" : check.refused ? "Refused" : "Couldn’t check" });
  });
  return check.ok ? { ...ok(`${name} key works. ${check.note}`), check } : { ...fail(check.reason), check };
}

const MailHookSecret = z.string().max(MAX_PARTNER_KEY).transform(cleanPartnerKey).pipe(z.string().regex(/^whsec_[A-Za-z0-9+/=]{22,1000}$/, "Paste the signing secret from the email provider’s webhook page. It starts with whsec_."));

/**
 * The signing secret for platform email delivery events (bounces, complaints). Encrypted into the vault; only events
 * signed with it are accepted. Never returned or logged; setWebhookSecret writes the audit entry with its last four.
 */
export function setMailWebhookSecret(actor: Actor, _meta: Meta, input: { secret: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const secret = MailHookSecret.parse(input?.secret ?? "");
    await setWebhookSecret(q, actor, "Resend", secret);
    return ok("Webhook secret saved. Only delivery events signed with it are accepted.");
  });
}

/** Checks the key now and refreshes the credit balance and rate-limit use. */
export async function syncProviderNow(actor: Actor, meta: Meta, input: { key: string }): Promise<Result> {
  assertCan(actor, "integrations.manage");
  const key = z.string().max(80).parse(input.key);
  const found = await withPlatform({ userId: actor.userId }, (q) => Reg.getProvider(q, key));
  if (!found) return fail("That provider isn’t set up any more.");
  if (takesAppSecret(found.key)) return fail(`Each person signs in to ${found.name} themselves. There is nothing to sync.`);
  if (isAssistantPartner(found.key)) return fail(`${found.name} has no balance to sync. Use Check saved key.`);
  if (!hasLiveAdapter(found.key)) return fail(`${found.name} runs on built-in data. There is nothing to sync.`);
  const r = await syncProvider(found.key);
  await withPlatform({ userId: actor.userId }, (q) => log(q, meta, { action: "provider.synced", reason: r.ok ? "Manual sync" : r.error, field: found.name,
    before: "—", after: r.ok ? r.balanceLabel : "Failed" }));
  return r.ok ? ok(`${found.name} synced. ${r.balanceLabel}`) : fail(r.error);
}

/**
 * Revokes the provider key in use (calls stop using it at once) or brings it back. Revoking needs a reason, for when
 * a key may have leaked.
 */
export function setKeyRevoked(actor: Actor, meta: Meta, input: { key: string; revoke: boolean; reason?: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ key: z.string(), revoke: z.boolean(), reason: z.string().max(500).optional() }).parse(input);
    if (p.revoke) Reason.parse(p.reason ?? "");
    const pr = await provider(q, p.key);
    const k = (await Reg.latestKey(q, pr.id)) ?? refuse("There is no key to change.");
    await Reg.setKeyRevokedAt(q, k.id, p.revoke ? new Date() : null);
    await Reg.setProviderPaused(q, pr.id, p.revoke);
    await log(q, meta, { action: p.revoke ? "key.revoked" : "key.restored", reason: p.reason || "Restored from the console", field: pr.display_name,
      before: p.revoke ? "Working" : "Revoked", after: p.revoke ? "Revoked" : "Working" });
    await publish(q, { type: "integration.status_changed", tenantId: null, payload: { providerKey: pr.key, from: p.revoke ? "working" : "revoked", to: p.revoke ? "revoked" : "working" } });
    return ok(`${pr.display_name} key ${p.revoke ? "revoked" : "restored"}`);
  });
}

/** Sets the most the platform may spend with a provider each month. Stops a runaway bill from a bug or abuse. */
export function setSpendCap(actor: Actor, meta: Meta, input: { key: string; dollars: number }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ key: z.string(), dollars: z.number().int("Enter a dollar amount, like 12000.").min(1, "Enter a dollar amount, like 12000.").max(100_000_000) }).parse(input);
    const pr = await provider(q, p.key);
    await Reg.setSpendCap(q, pr.id, p.dollars * 100);
    await log(q, meta, { action: "cap.set", reason: pr.display_name, field: "Cap", before: pr.spend_cap_cents ? `$${num(Number(pr.spend_cap_cents) / 100)}` : "None", after: `$${num(p.dollars)}` });
    return ok("Cap saved");
  });
}
