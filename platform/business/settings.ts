/** The business module's own table: how the business looks to its customers. */
import "server-only";
import type { Queryable } from "@/shared/db/client";

/** How the business looks to its customers (logo text, accent colour, recording choice). */
export type Branding = { logoText: string; accent: string; keepRecordings: string };

/** Creates the business's settings row with defaults (idempotent). */
export async function createSettings(q: Queryable, tenantId: string): Promise<void> {
  await q.query("insert into business.settings(tenant_id) values ($1) on conflict do nothing", [tenantId]);
}
/** How the business looks to its customers: logo text, accent colour and how long recordings are kept. */
export async function getBranding(q: Queryable, tenantId: string): Promise<Branding> {
  const r = await q.query<{ logo_text: string; accent: string; keep_recordings: string }>("select * from business.settings where tenant_id = $1", [tenantId]);
  const x = r.rows[0];
  return { logoText: x?.logo_text ?? "", accent: x?.accent ?? "#D5F500", keepRecordings: x?.keep_recordings ?? "1 year" };
}
/** Saves the business's branding settings. */
export async function saveBranding(q: Queryable, tenantId: string, b: Branding): Promise<void> {
  await q.query(`insert into business.settings(tenant_id, logo_text, accent, keep_recordings) values ($1,$2,$3,$4)
    on conflict (tenant_id) do update set logo_text = excluded.logo_text, accent = excluded.accent, keep_recordings = excluded.keep_recordings, updated_at = now()`,
    [tenantId, b.logoText, b.accent, b.keepRecordings]);
}
