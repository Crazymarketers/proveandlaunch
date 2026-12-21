/**
 * The SMS address book (BetaSMS spec, Phase 1, asked 21 Dec 2026): groups of numbers a business uploads once, sees
 * with counts per network, splits by network, and sends to again; plus the warning words and the credit value the
 * composer shows. Kept apart from index.ts because it is its own set of tables (migration 0095) and its own screens.
 *
 * Rules: every action checks sms.send for the caller's own business on the server and runs inside its row-level
 * security, so a person sees and changes only the groups their department rule allows (owner all, a lead their
 * department's, anyone else their own). Numbers are personal data: saved only with the uploader's consent
 * confirmation and where it came from, never shown to staff without a support session, never used across businesses.
 * A deleted group is kept 30 days (restorable), then purged by the scheduled job.
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { asBusiness } from "./access";
import { featureRefusal } from "./features";
import { normaliseMsisdn, numberPlace } from "./numbers";
import { addNotice } from "./notices";
import type { WarnWord } from "./word-match";
import type { Meta, Result } from "./index";

const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const done = <T>(message: string, data: T): Result<T> => ({ ok: true, message, data });
const meta4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });
const uuid = z.string().uuid();

/** Most numbers in one group (the spec's "upload 2 million at once" goes to a campaign, in groups of up to a million). */
export const GROUP_MAX_NUMBERS = 1_000_000;
/** Most numbers in one save call; the browser sends bigger files in pieces so one request stays small. */
export const GROUP_UPLOAD_CHUNK = 50_000;
/** Most groups a business keeps (live ones); deleted groups don't count. */
export const GROUPS_MAX = 500;
/** How the networks are named on screens and in split group names. */
const NETWORK_NAMES: Record<string, string> = { mtn: "MTN", airtel: "Airtel", glo: "Glo", "9mobile": "9mobile", other: "Other" };

/** A group as the address book shows it. `networks` counts numbers per network; only set in lists. */
export type ContactGroup = { id: string; name: string; size: number; department: string; consentSource: string; createdAt: Date;
  updatedAt: Date; deletedAt: Date | null; networks: Record<string, number> };

type GroupRow = { id: string; name: string; size: number; department: string; consent_source: string; created_at: Date; updated_at: Date; deleted_at: Date | null };
const toGroup = (r: GroupRow, networks: Record<string, number> = {}): ContactGroup => ({ id: r.id, name: r.name, size: r.size, department: r.department,
  consentSource: r.consent_source, createdAt: r.created_at, updatedAt: r.updated_at, deletedAt: r.deleted_at, networks });
const GROUP_COLS = "id::text, name, size, department, consent_source, created_at, updated_at, deleted_at";

/** The groups the caller may see, newest first, each with its count per network (one grouped query, not one per group). */
export function listContactGroups(actor: Actor): Promise<ContactGroup[]> {
  return asBusiness(actor, "sms.send", async (q) => {
    const rows = (await q.query<GroupRow>(`select ${GROUP_COLS} from messaging.contact_groups where deleted_at is null
      order by created_at desc limit ${GROUPS_MAX}`)).rows;
    if (!rows.length) return [];
    const nets = (await q.query<{ group_id: string; network: string; n: number }>(`select group_id::text, network, count(*)::int n
      from messaging.contacts where group_id = any($1::uuid[]) group by 1, 2`, [rows.map((r) => r.id)])).rows;
    const by = new Map<string, Record<string, number>>();
    for (const r of nets) { const m = by.get(r.group_id) ?? {}; m[r.network] = r.n; by.set(r.group_id, m); }
    return rows.map((r) => toGroup(r, by.get(r.id) ?? {}));
  });
}

/** Groups deleted in the last 30 days, which can still be brought back. */
export function listDeletedContactGroups(actor: Actor): Promise<ContactGroup[]> {
  return asBusiness(actor, "sms.send", async (q) => (await q.query<GroupRow>(`select ${GROUP_COLS} from messaging.contact_groups
    where deleted_at is not null and deleted_at > now() - interval '30 days' order by deleted_at desc limit 100`)).rows.map((r) => toGroup(r)));
}

const NewGroup = z.object({
  name: z.string().trim().min(1, "Give the group a name.").max(80, "Keep the name to 80 characters."),
  consentSource: z.string().trim().min(3, "Say where these people agreed to get texts, for example \u201csigned up at our shop\u201d.").max(200),
}).strict();

/** Makes an empty group. Where its people agreed to get texts is recorded with it (marketing rule 6). */
export function createContactGroup(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const p = NewGroup.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details and try again.", p.error.issues[0]?.path.join("."));
    const off = await featureRefusal(q, tenantId, "address_book");
    if (off) return fail(off);
    return makeGroup(q, tenantId, meta, p.data.name, p.data.consentSource);
  });
}

/**
 * Takes the business's address book lock and says how many numbers it holds in all (finding S-243): every save that
 * adds groups or numbers checks the business total under this lock, so two saves at once can't both pass the limits.
 */
async function bookLock(q: Queryable, tenantId: string): Promise<{ total: number; limit: number }> {
  await q.query("select pg_advisory_xact_lock(hashtextextended('sms-address-book:' || $1, 0))", [tenantId]);
  const r = (await q.query<{ total: string; lim: string }>(`select coalesce(sum(size), 0)::text total, messaging.address_book_limit()::text lim
    from messaging.contact_groups where tenant_id = $1 and (deleted_at is null or deleted_at > now() - interval '30 days')`, [tenantId])).rows[0];
  return { total: Number(r.total), limit: Number(r.lim) };
}
const BOOK_FULL = (limit: number) => `Your address book can hold up to ${limit.toLocaleString("en")} numbers in all. Delete groups you no longer use, then try again.`;

/** Saves a group in the caller's transaction (also used by the network split). */
async function makeGroup(q: Queryable, tenantId: string, meta: Meta, name: string, consentSource: string): Promise<Result<{ id: string }>> {
  await bookLock(q, tenantId);
  const live = (await q.query<{ n: number }>("select count(*)::int n from messaging.contact_groups where tenant_id = $1 and deleted_at is null", [tenantId])).rows[0].n;
  if (live >= GROUPS_MAX) return fail(`You can keep up to ${GROUPS_MAX} groups. Delete some you no longer use, then try again.`);
  const id = (await q.query<{ id: string }>("insert into messaging.contact_groups(tenant_id, name, consent_source) values ($1, $2, $3) returning id::text",
    [tenantId, name, consentSource])).rows[0].id;
  await audit(q, { action: "sms.contacts_group_created", targetType: "sms_contact_group", targetId: id, ...meta4(meta), metadata: { name } });
  return done("Group saved. Add numbers next.", { id });
}

/**
 * How a person can have agreed to texts (IND-024 G12; US TCPA, UK PECR and NDPA all ask a business to show it). The
 * database checks the same list (migration 0116).
 */
export const CONSENT_HOW = ["web_form", "in_store", "text_reply", "call", "in_writing", "other"] as const;
/** One of [CONSENT_HOW]. */
export type ConsentHow = (typeof CONSENT_HOW)[number];

const DAY_MS = 86_400_000;

const AddNumbers = z.object({
  groupId: uuid,
  numbers: z.array(z.string().max(40)).min(1).max(GROUP_UPLOAD_CHUNK),
  /** Optional first names by the number as uploaded, for greetings later. */
  names: z.record(z.string().max(40), z.string().max(60)).optional(),
  consent: z.boolean().optional(),
  /** How these people agreed (IND-024 G12): kept on every number, so proof of consent is per person, not per list. */
  consentHow: z.enum(CONSENT_HOW).optional(),
  /** The wording they agreed to, for example the sign-up form's tick-box text. */
  consentWords: z.string().trim().max(500).optional(),
  /** When they agreed, if not today (YYYY-MM-DD). Never in the future, and at most 10 years back. */
  consentOn: z.string().date().optional(),
}).strict();

/**
 * Adds up to [GROUP_UPLOAD_CHUNK] numbers to a group. Numbers are cleaned (0803… becomes 234803…), and invalid ones
 * and repeats (in the upload or already in the group) are counted, not added. The uploader confirms the people agreed
 * to get texts; the confirmation goes in the audit log with the counts. Opt-outs are kept in the group but always left
 * out when the group is sent (the shared list is checked at upload to a campaign and again just before sending).
 */
export function addGroupNumbers(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ added: number; invalid: number; repeated: number; total: number }>> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const p = AddNumbers.safeParse(input);
    if (!p.success) return fail(`Send 1 to ${GROUP_UPLOAD_CHUNK.toLocaleString("en")} numbers at a time.`, "numbers");
    if (p.data.consent !== true) return fail("Confirm that everyone on this list agreed to get texts from you.", "consent");
    if (!p.data.consentHow) return fail("Say how these people agreed to get texts from you.", "consentHow");
    let consentAt: Date | null = null;
    if (p.data.consentOn) {
      consentAt = new Date(`${p.data.consentOn}T12:00:00Z`);
      const age = Date.now() - consentAt.getTime();
      // Noon UTC, so "today" is never in the future anywhere; 10 years is longer than any rule asks for.
      if (Number.isNaN(age) || age < -DAY_MS || age > 3653 * DAY_MS) return fail("Give the date they agreed: today or earlier, within the last 10 years.", "consentOn");
    }
    const off = await featureRefusal(q, tenantId, "address_book");
    if (off) return fail(off);
    // The row lock keeps two uploads to the same group from both passing the size check.
    const g = (await q.query<{ size: number }>("select size from messaging.contact_groups where id = $1 and deleted_at is null for update", [p.data.groupId])).rows[0];
    if (!g) return fail("That group wasn't found. It may have been deleted, or it belongs to another department.");
    const msisdns: string[] = [], networks: string[] = [], names: (string | null)[] = [];
    const seen = new Set<string>();
    let invalid = 0, repeated = 0;
    for (const raw of p.data.numbers) {
      const n = normaliseMsisdn(raw);
      if (!n) { invalid++; continue; }
      if (seen.has(n)) { repeated++; continue; }
      seen.add(n);
      msisdns.push(n); networks.push(numberPlace(n).network);
      names.push(p.data.names?.[raw]?.trim() || null);
    }
    const book = await bookLock(q, tenantId);
    if (book.total + msisdns.length > book.limit) return fail(BOOK_FULL(book.limit), "numbers");
    if (g.size + msisdns.length > GROUP_MAX_NUMBERS) {
      // Only counts what could be new; repeats already in the group are refused below anyway.
      const fresh = (await q.query<{ n: number }>("select count(*)::int n from unnest($2::text[]) m where not exists (select 1 from messaging.contacts c where c.group_id = $1 and c.msisdn = m::bigint)",
        [p.data.groupId, msisdns])).rows[0].n;
      if (g.size + fresh > GROUP_MAX_NUMBERS) return fail(`A group can hold up to ${GROUP_MAX_NUMBERS.toLocaleString("en")} numbers. Make another group for the rest.`, "numbers");
    }
    // One statement for the whole piece; numbers already in the group are left as they were.
    // Every number keeps its own consent record (when, how, wording), so proof survives the number moving between
    // groups or the group's description being changed.
    const added = (await q.query(`insert into messaging.contacts(group_id, tenant_id, msisdn, network, name, consent_at, consent_how, consent_words)
      select $1, $2, m::bigint, n, nm, coalesce($6::timestamptz, now()), $7, $8 from unnest($3::text[], $4::text[], $5::text[]) u(m, n, nm)
      on conflict (group_id, msisdn) do nothing`,
      [p.data.groupId, tenantId, msisdns, networks, names, consentAt, p.data.consentHow, p.data.consentWords || null])).rowCount ?? 0;
    repeated += msisdns.length - added;
    const total = g.size + added;
    await q.query("update messaging.contact_groups set size = $2, updated_at = now() where id = $1", [p.data.groupId, total]);
    await audit(q, { action: "sms.contacts_added", targetType: "sms_contact_group", targetId: p.data.groupId, ...meta4(meta),
      metadata: { added, invalid, repeated, total, consentConfirmed: true, consentHow: p.data.consentHow, consentOn: p.data.consentOn ?? null,
        consentWordsLength: p.data.consentWords?.length ?? 0 } });
    return done(`${added.toLocaleString("en")} numbers saved.`, { added, invalid, repeated, total });
  });
}

/** Removes chosen numbers from a group (for example someone who asked to be taken off this list only). */
export function removeGroupNumbers(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ removed: number }>> {
  return asBusiness(actor, "sms.send", async (q) => {
    const p = z.object({ groupId: uuid, numbers: z.array(z.string().max(40)).min(1).max(1000) }).strict().safeParse(input);
    if (!p.success) return fail("Choose 1 to 1,000 numbers to remove.", "numbers");
    const g = (await q.query("select 1 from messaging.contact_groups where id = $1 and deleted_at is null for update", [p.data.groupId])).rows[0];
    if (!g) return fail("That group wasn't found.");
    const list = p.data.numbers.map((x) => normaliseMsisdn(x)).filter((x): x is string => !!x);
    const removed = (await q.query("delete from messaging.contacts where group_id = $1 and msisdn = any($2::bigint[])", [p.data.groupId, list])).rowCount ?? 0;
    await q.query("update messaging.contact_groups set size = (select count(*) from messaging.contacts where group_id = $1), updated_at = now() where id = $1", [p.data.groupId]);
    await audit(q, { action: "sms.contacts_removed", targetType: "sms_contact_group", targetId: p.data.groupId, ...meta4(meta), metadata: { removed } });
    return done(`${removed.toLocaleString("en")} ${removed === 1 ? "number" : "numbers"} removed.`, { removed });
  });
}

/**
 * The network separator (spec: "separate network for free"): makes one new group per network from a group, named
 * "<group> · MTN" and so on, with the same consent record. Done in SQL, so a million numbers never leave the database.
 * The original group stays as it was.
 */
export function splitContactGroup(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ groups: { id: string; network: string; size: number }[] }>> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const p = z.object({ groupId: uuid }).strict().safeParse(input);
    if (!p.success) return fail("That group wasn't found.");
    const off = await featureRefusal(q, tenantId, "address_book");
    if (off) return fail(off);
    const g = (await q.query<{ name: string; consent_source: string }>("select name, consent_source from messaging.contact_groups where id = $1 and deleted_at is null",
      [p.data.groupId])).rows[0];
    if (!g) return fail("That group wasn't found.");
    const nets = (await q.query<{ network: string; n: number }>("select network, count(*)::int n from messaging.contacts where group_id = $1 group by 1 order by 1", [p.data.groupId])).rows;
    if (nets.length < 2) return fail("Every number in this group is on one network already, so there is nothing to split.");
    // The split copies every number again, so it counts against the address book's total too (finding S-243).
    const book = await bookLock(q, tenantId);
    const copies = nets.reduce((a, r) => a + r.n, 0);
    if (book.total + copies > book.limit) return fail(BOOK_FULL(book.limit));
    const out: { id: string; network: string; size: number }[] = [];
    for (const r of nets) {
      const name = `${g.name.slice(0, 68)} · ${NETWORK_NAMES[r.network] ?? r.network}`;
      const made = await makeGroup(q, tenantId, meta, name, g.consent_source);
      if (!made.ok) return made;
      await q.query(`insert into messaging.contacts(group_id, tenant_id, msisdn, network, name, consent_at, consent_how, consent_words)
        select $1, tenant_id, msisdn, network, name, consent_at, consent_how, consent_words from messaging.contacts where group_id = $2 and network = $3`, [made.data.id, p.data.groupId, r.network]);
      await q.query("update messaging.contact_groups set size = $2 where id = $1", [made.data.id, r.n]);
      out.push({ id: made.data.id, network: r.network, size: r.n });
    }
    await audit(q, { action: "sms.contacts_split", targetType: "sms_contact_group", targetId: p.data.groupId, ...meta4(meta),
      metadata: { groups: out.map((x) => x.id), networks: out.map((x) => x.network) } });
    return done(`Split into ${out.length} groups, one per network.`, { groups: out });
  });
}

/** Consent lookups one person may make a minute and a day (S-377). */
export const CONSENT_LOOKUPS_PER_MINUTE = 30;
/** See [CONSENT_LOOKUPS_PER_MINUTE]. */
export const CONSENT_LOOKUPS_PER_DAY = 500;

/** One number's consent record in one group, as the business shows it when someone asks "why did you text me?". */
/** One record of consent. `deletedAt`: the number was deleted then and this is the proof kept for 4 years (0122). */
export type ConsentProof = { groupName: string; groupSource: string; at: Date | null; how: ConsentHow | null; words: string | null; deletedAt?: Date | null };

/**
 * Finds the proof of consent for one number across the groups the caller may see (IND-024 G12): when and how the person
 * agreed and the wording, per group. Numbers saved before per-number records (migration 0116) show only the group's
 * source. At most 50 groups; the lookup is audited without the number (personal data stays out of the audit log).
 */
export function contactConsent(actor: Actor, meta: Meta, input: unknown): Promise<Result<ConsentProof[]>> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    // Each lookup says whether a number is on the business's lists, so a person gets a few a minute and a day's worth,
    // counted in the audit log and taken one at a time (S-377, the report download pattern).
    await q.query("select pg_advisory_xact_lock(hashtextextended('sms.consent_lookup:' || app.current_user_id()::text, 0))");
    const { countMine } = await import("@/shared/security/audit");
    if (await countMine(q, "sms.consent_looked_up", 1) >= CONSENT_LOOKUPS_PER_MINUTE || await countMine(q, "sms.consent_looked_up", 1440) >= CONSENT_LOOKUPS_PER_DAY)
      return fail("You've looked up a lot of numbers. Try again in a minute; the daily limit is 500.");
    const p = z.object({ number: z.string().max(40) }).strict().safeParse(input);
    const n = p.success ? normaliseMsisdn(p.data.number) : null;
    if (!n) return fail("Enter a full phone number, for example 0803 123 4567.", "number");
    const rows = (await q.query<{ name: string; consent_source: string; consent_at: Date | null; consent_how: ConsentHow | null; consent_words: string | null }>(`
      select g.name, g.consent_source, c.consent_at, c.consent_how, c.consent_words
      from messaging.contacts c join messaging.contact_groups g on g.id = c.group_id
      where c.tenant_id = $2 and c.msisdn = $1::bigint and g.deleted_at is null order by c.consent_at desc nulls last, g.name limit 50`, [n, tenantId])).rows;
    // Proof kept after the number was deleted (0122, owner 21 Dec 2026: kept 4 years). Row-level security shows it to
    // the owner only, since the group it belonged to is gone.
    const kept = (await q.query<{ group_name: string; consent_source: string | null; consent_at: Date | null; consent_how: ConsentHow | null; consent_words: string | null; deleted_at: Date }>(`
      select group_name, consent_source, consent_at, consent_how, consent_words, deleted_at from messaging.consent_records
      where tenant_id = $2 and msisdn = $1::bigint order by deleted_at desc limit 50`, [n, tenantId])).rows;
    const found = rows.length + kept.length;
    await audit(q, { action: "sms.consent_looked_up", targetType: "sms_contact", targetId: null, ...meta4(meta), metadata: { found } });
    return done(found ? "Here is what you recorded." : "That number isn't in any of your groups.",
      [...rows.map((r) => ({ groupName: r.name, groupSource: r.consent_source, at: r.consent_at, how: r.consent_how, words: r.consent_words, deletedAt: null })),
       ...kept.map((r) => ({ groupName: r.group_name, groupSource: r.consent_source ?? "", at: r.consent_at, how: r.consent_how, words: r.consent_words, deletedAt: r.deleted_at }))]);
  });
}

/** Renames a group. */
export function renameContactGroup(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asBusiness(actor, "sms.send", async (q) => {
    const p = z.object({ groupId: uuid, name: NewGroup.shape.name }).strict().safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Give the group a name.", "name");
    const r = await q.query("update messaging.contact_groups set name = $2, updated_at = now() where id = $1 and deleted_at is null", [p.data.groupId, p.data.name]);
    if (!r.rowCount) return fail("That group wasn't found.");
    await audit(q, { action: "sms.contacts_group_renamed", targetType: "sms_contact_group", targetId: p.data.groupId, ...meta4(meta), metadata: { name: p.data.name } });
    return done("Group renamed.", undefined);
  });
}

/** Deletes a group softly: hidden at once, restorable for 30 days, then purged with its numbers (data safety rule). */
export function deleteContactGroup(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asBusiness(actor, "sms.send", async (q) => {
    const p = z.object({ groupId: uuid }).strict().safeParse(input);
    if (!p.success) return fail("That group wasn't found.");
    const r = await q.query("update messaging.contact_groups set deleted_at = now(), updated_at = now() where id = $1 and deleted_at is null", [p.data.groupId]);
    if (!r.rowCount) return fail("That group wasn't found.");
    await audit(q, { action: "sms.contacts_group_deleted", targetType: "sms_contact_group", targetId: p.data.groupId, ...meta4(meta) });
    return done("Group deleted. You can bring it back for 30 days.", undefined);
  });
}

/** Brings back a group deleted in the last 30 days. */
export function restoreContactGroup(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const p = z.object({ groupId: uuid }).strict().safeParse(input);
    if (!p.success) return fail("That group wasn't found.");
    const live = (await q.query<{ n: number }>("select count(*)::int n from messaging.contact_groups where tenant_id = $1 and deleted_at is null", [tenantId])).rows[0].n;
    if (live >= GROUPS_MAX) return fail(`You can keep up to ${GROUPS_MAX} groups. Delete one first.`);
    const r = await q.query("update messaging.contact_groups set deleted_at = null, updated_at = now() where id = $1 and deleted_at > now() - interval '30 days'", [p.data.groupId]);
    if (!r.rowCount) return fail("That group can't be brought back. Groups are kept for 30 days after they are deleted.");
    await audit(q, { action: "sms.contacts_group_restored", targetType: "sms_contact_group", targetId: p.data.groupId, ...meta4(meta) });
    return done("Group brought back.", undefined);
  });
}

/** How long after a deletion the business is told that storing kept proof is charged (owner, 21 Dec 2026). */
export const CONSENT_FREE_MONTHS = 6;

/**
 * Tells each business whose deleted numbers' consent proof has been kept six months that storing it is charged from
 * now on (owner, 21 Dec 2026), once per batch of records, and removes proof past its four years. Scheduled work.
 * No price exists yet, so nothing is charged here: the notice says the price is shown before any charge.
 */
export async function checkConsentRecords(): Promise<{ notified: number; purged: number }> {
  return withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    const due = (await q.query<{ tenant_id: string; records: string }>("select * from messaging.consent_storage_due(100)")).rows;
    const month = new Date().toISOString().slice(0, 7);
    for (const d of due) {
      const n = Number(d.records);
      await addNotice(q, { tenantId: d.tenant_id, audience: "owner", kind: "consent_storage", link: "/sms/contacts", dedupe: `consent_storage:${month}`,
        text: `We have kept proof of consent for ${n.toLocaleString("en-GB")} deleted number${n === 1 ? "" : "s"} for ${CONSENT_FREE_MONTHS} months. `
          + "From now on, storing it will be charged. We'll show you the price before anything is charged." });
    }
    const purged = (await q.query<{ n: number }>("select messaging.purge_consent_records() n")).rows[0].n;
    if (due.length || purged) await audit(q, { action: "sms.consent_records_checked", targetType: "sms_contact", metadata: { by: "scheduled_job", notified: due.length, purged } });
    return { notified: due.length, purged };
  });
}

/** Scheduled job: removes groups deleted over 30 days ago, with their numbers, 50 at a time, audited. Returns how many. */
export async function purgeDeletedContactGroups(): Promise<number> {
  return withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    const n = (await q.query<{ n: number }>("select messaging.purge_deleted_groups() n")).rows[0].n;
    // The purge itself leaves a trace in the same transaction (finding S-245): how many groups went for good.
    if (n > 0) await audit(q, { action: "sms.contacts_purged", targetType: "sms_contact_group", metadata: { by: "scheduled_job", groups: n } });
    return n;
  });
}

/** The super admin's warning words (warn rules only), for the red highlight in the message box. */
export function myWarnWords(actor: Actor): Promise<WarnWord[]> {
  return asBusiness(actor, "sms.send", async (q) => (await q.query<{ pattern: string; reason: string; applies_to: "text" | "sender"; country: string | null; network: string | null }>(
    "select pattern, reason, applies_to, country, network from messaging.my_warn_words()")).rows
    .map((r) => ({ pattern: r.pattern, reason: r.reason, appliesTo: r.applies_to, country: r.country, network: r.network })));
}

/** What one credit is worth in money (spec: "units presented in naira and units"), or null before it is published. */
export function myCreditValue(actor: Actor): Promise<{ currency: string; minorPerCredit: number } | null> {
  return asBusiness(actor, "sms.send", async (q) => {
    const r = (await q.query<{ currency: string; minor_per_credit: string }>("select currency, minor_per_credit::text from messaging.my_credit_value()")).rows[0];
    return r ? { currency: r.currency, minorPerCredit: Number(r.minor_per_credit) } : null;
  });
}
