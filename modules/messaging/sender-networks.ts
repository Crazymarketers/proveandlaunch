/**
 * Sender name status per network, and registry details (finding IND-024 G11, docs/industry/sms/RULES.md, migration
 * 0116). In Nigeria each network approves a sender name on its own, and the UK (MEF) and Ireland (ComReg) keep
 * registries, so one status per country can't explain why texts to one network fail. The super admin records each
 * network's answer; the business reads it on its Sender IDs page. Kept apart from index.ts because it is its own table
 * and its own console and business views.
 *
 * Rules: only the super admin writes (asPlatform, the table's policy allows nothing else); the business reads its own
 * rows (asBusiness, sms.send). Notes are read by the business word for word, so a partner's name is refused in them
 * (rule 4, S-183). Every change is audited in the same transaction. The per-network rows never let a name send: the
 * country-level approval does, and routes that carry only listed names (route_senders) hold a network back.
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { asBusiness, asPlatform } from "./access";
import type { Meta, Result } from "./index";

const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const done = <T>(message: string, data: T): Result<T> => ({ ok: true, message, data });
const meta4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });

/** A network's answer about one sender name. */
export const SENDER_NETWORK_STATUSES = ["submitted", "approved", "refused"] as const;
/** One of [SENDER_NETWORK_STATUSES]. */
export type SenderNetworkStatus = (typeof SENDER_NETWORK_STATUSES)[number];
/** Registries a sender name can be listed in: the UK's MEF SenderID registry and Ireland's ComReg register. */
export const SENDER_REGISTRIES = ["mef", "comreg"] as const;

/** One network's status for a sender name, as both the console and the business see it. */
export type SenderNetwork = { network: string; status: SenderNetworkStatus; note: string | null; updatedAt: Date };

/** UK networks ask for a letter of authorisation dated within this many days when a name is checked (IND-024 G11). */
export const LOA_FRESH_DAYS = 30;

/** Reads the per-network rows for a set of sender names, keyed by sender id. One query, whatever the count. */
async function networksFor(q: Queryable, ids: string[]): Promise<Map<string, SenderNetwork[]>> {
  const out = new Map<string, SenderNetwork[]>();
  if (!ids.length) return out;
  const rows = (await q.query<{ sender_id: string; network: string; status: SenderNetworkStatus; note: string | null; updated_at: Date }>(
    "select sender_id::text, network, status, note, updated_at from messaging.sender_networks where sender_id = any($1::uuid[]) order by network",
    [ids])).rows;
  for (const r of rows) {
    const list = out.get(r.sender_id) ?? [];
    list.push({ network: r.network, status: r.status, note: r.note, updatedAt: r.updated_at });
    out.set(r.sender_id, list);
  }
  return out;
}

/** The business's own per-network statuses for its sender names (Sender IDs page), keyed by sender id. */
export function mySenderNetworks(actor: Actor, senderIds: string[]): Promise<Record<string, SenderNetwork[]>> {
  return asBusiness(actor, "sms.send", async (q) => Object.fromEntries(await networksFor(q, senderIds.slice(0, 500))));
}

/** Registry details and per-network statuses for sender names, as the super admin reviews them. */
export type SenderRegistry = { loaSignedOn: string | null; registry: string | null; registryRef: string | null; networks: SenderNetwork[] };

/** The console's view of registry details and network statuses, keyed by sender id. */
export function senderRegistryDetails(actor: Actor, senderIds: string[]): Promise<Record<string, SenderRegistry>> {
  return asPlatform(actor, async (q) => {
    const ids = senderIds.slice(0, 500);
    if (!ids.length) return {};
    const nets = await networksFor(q, ids);
    const rows = (await q.query<{ id: string; loa: string | null; registry: string | null; registry_ref: string | null }>(
      "select id::text, loa_signed_on::text loa, registry, registry_ref from messaging.sender_ids where id = any($1::uuid[])", [ids])).rows;
    return Object.fromEntries(rows.map((r) => [r.id, { loaSignedOn: r.loa, registry: r.registry, registryRef: r.registry_ref, networks: nets.get(r.id) ?? [] }]));
  });
}

/** True when text names a partner or carries its login code, which the business must never see (rule 4, S-183, S-372). */
async function namesPartner(q: Queryable, text: string): Promise<boolean> {
  return !!(await q.query(`select 1 from messaging.partners
    where (length(name) >= 3 and strpos(lower($1), lower(name)) > 0) or (length(system_id) >= 3 and strpos(lower($1), lower(system_id)) > 0) limit 1`,
    [text])).rowCount;
}

/** Oldest letter of authorisation worth recording: networks ask for recent ones, so anything older is a typing slip. */
const LOA_OLDEST_DAYS = 5 * 366;

const NetworkInput = z.object({
  senderId: z.string().uuid(),
  network: z.string().trim().toLowerCase().regex(/^[a-z0-9_]{1,20}$/, "Use the network's short name, for example mtn."),
  status: z.enum(SENDER_NETWORK_STATUSES).nullable(),
  note: z.string().trim().max(300).optional(),
}).strict();

/**
 * Records one network's answer about a sender name (super admin). `status: null` removes the row, for a network that
 * was added by mistake. A refusal needs a note, so the business knows what to change.
 */
export function setSenderNetwork(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = NetworkInput.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details.", p.error.issues[0]?.path.join("."));
    const d = p.data;
    if (d.status === "refused" && !d.note) return fail("Say why the network refused it, so the business knows what to change.", "note");
    if (d.note && await namesPartner(q, d.note)) return fail("The business reads this note, so leave out the partner's name.", "note");
    const s = (await q.query<{ tenant_id: string; sender: string; country: string }>("select tenant_id::text, sender, country from messaging.sender_ids where id = $1", [d.senderId])).rows[0];
    if (!s) return fail("That sender name wasn't found.");
    // The business sees the network as written, so it must be one we route to in that country, never free text that
    // could carry a partner's name (S-372). Removing an old row is always allowed.
    if (d.status !== null) {
      const known = (await q.query("select 1 from messaging.routes where country = $1 and network = $2 limit 1", [s.country, d.network])).rowCount;
      if (!known || await namesPartner(q, d.network)) return fail("Choose a network we route to in this country.", "network");
    }
    if (d.status === null) {
      const r = await q.query("delete from messaging.sender_networks where sender_id = $1 and network = $2", [d.senderId, d.network]);
      if (!r.rowCount) return fail("That network wasn't listed for this name.");
    } else {
      // Who and when are stamped by the database from the signed session (S-376).
      await q.query(`insert into messaging.sender_networks(sender_id, tenant_id, network, status, note)
        values ($1, $2, $3, $4, $5)
        on conflict (sender_id, network) do update set status = excluded.status, note = excluded.note`,
        [d.senderId, s.tenant_id, d.network, d.status, d.note || null]);
    }
    await audit(q, { tenantId: s.tenant_id, action: "sms.sender_network_set", targetType: "sender_id", targetId: d.senderId, ...meta4(meta),
      metadata: { sender: s.sender, network: d.network, status: d.status, note: d.note ?? null } });
    return done(d.status === null ? "Network removed." : "Network status saved.", undefined);
  });
}

const RegistryInput = z.object({
  senderId: z.string().uuid(),
  // z.string().date() refuses impossible days (31 February) that Postgres would reject with an error (S-377).
  loaSignedOn: z.string().date("Give the letter's date.").nullable(),
  registry: z.enum(SENDER_REGISTRIES).nullable(),
  registryRef: z.string().trim().regex(/^[A-Za-z0-9 ./-]{1,40}$/, "Use the registry's reference: letters, numbers, spaces, dots, slashes or dashes.").nullable(),
}).strict();

/**
 * Saves the date on a sender name's letter of authorisation and where the name is registered (super admin). The date
 * can't be in the future; a reference needs its registry. Returns whether the letter is older than [LOA_FRESH_DAYS],
 * so the console can say a new one is needed before a UK network checks it.
 */
export function setSenderRegistry(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ loaStale: boolean }>> {
  return asPlatform(actor, async (q) => {
    const p = RegistryInput.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details.", p.error.issues[0]?.path.join("."));
    const d = p.data;
    if (d.registryRef && !d.registry) return fail("Choose the registry the reference belongs to.", "registry");
    let loaStale = false;
    if (d.loaSignedOn) {
      const age = Date.now() - new Date(`${d.loaSignedOn}T00:00:00Z`).getTime();
      if (Number.isNaN(age) || age < -86_400_000) return fail("The letter's date can't be in the future.", "loaSignedOn");
      if (age > LOA_OLDEST_DAYS * 86_400_000) return fail("That letter is over five years old. Ask the business for a new one.", "loaSignedOn");
      loaStale = age > LOA_FRESH_DAYS * 86_400_000;
    }
    const s = (await q.query<{ tenant_id: string; sender: string }>(
      "update messaging.sender_ids set loa_signed_on = $2::date, registry = $3, registry_ref = $4 where id = $1 returning tenant_id::text, sender",
      [d.senderId, d.loaSignedOn, d.registry, d.registryRef])).rows[0];
    if (!s) return fail("That sender name wasn't found.");
    await audit(q, { tenantId: s.tenant_id, action: "sms.sender_registry_set", targetType: "sender_id", targetId: d.senderId, ...meta4(meta),
      metadata: { sender: s.sender, loaSignedOn: d.loaSignedOn, registry: d.registry, registryRef: d.registryRef } });
    return done(loaStale ? `Saved. The letter is over ${LOA_FRESH_DAYS} days old, so ask the business for a new one before a UK network checks it.` : "Saved.", { loaStale });
  });
}
