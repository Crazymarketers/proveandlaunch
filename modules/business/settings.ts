import "server-only";
import type { Queryable } from "@/shared/db/client";

/** The business module's own table: how the business looks to its customers. */
export type Branding = { logoText: string; accent: string; keepRecordings: string };

/** Creates the business's settings row with defaults (idempotent). */
export async function createSettings(q: Queryable, tenantId: string): Promise<void> {
  await q.query("insert into business.settings(tenant_id) values ($1) on conflict do nothing", [tenantId]);
}
/** How the business looks to its customers: logo text, accent colour and how long recordings are kept. */
export async function getBranding(q: Queryable, tenantId: string): Promise<Branding> {
  const r = await q.query<{ logo_text: string; accent: string; keep_recordings: string }>("select logo_text, accent, keep_recordings from business.settings where tenant_id = $1", [tenantId]);
  const x = r.rows[0];
  return { logoText: x?.logo_text ?? "", accent: x?.accent ?? "#D5F500", keepRecordings: x?.keep_recordings ?? "1 year" };
}
/** Saves the business's branding settings. */
export async function saveBranding(q: Queryable, tenantId: string, b: Branding): Promise<void> {
  await q.query(`insert into business.settings(tenant_id, logo_text, accent, keep_recordings) values ($1,$2,$3,$4)
    on conflict (tenant_id) do update set logo_text = excluded.logo_text, accent = excluded.accent, keep_recordings = excluded.keep_recordings, updated_at = now()`,
    [tenantId, b.logoText, b.accent, b.keepRecordings]);
}

/** Largest logo accepted, in bytes (the database checks this too, migration 0078). */
export const MAX_LOGO_BYTES = 102_400;

/** The file type from the file's own first bytes: PNG, JPEG or WebP only. SVG and everything else is refused. */
export function sniffImage(b: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 && String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}

/** The business's logo as a data: URL ready for an <img>, or null when there is none. Read under RLS. */
export async function getLogo(q: Queryable, tenantId: string): Promise<string | null> {
  const r = (await q.query<{ logo_mime: string | null; logo: Buffer | null }>("select logo_mime, logo from business.settings where tenant_id = $1", [tenantId])).rows[0];
  return r?.logo_mime && r.logo ? `data:${r.logo_mime};base64,${Buffer.from(r.logo).toString("base64")}` : null;
}

/** Whether the business has uploaded a logo, without reading the image (the dashboard's "Add your logo" step). */
export async function hasLogo(q: Queryable, tenantId: string): Promise<boolean> {
  return (await q.query("select 1 from business.settings where tenant_id = $1 and logo is not null", [tenantId])).rowCount! > 0;
}

/** Saves or removes the logo (bytes already checked by `sniffImage` and the size limit). */
export async function saveLogo(q: Queryable, tenantId: string, logo: { mime: string; bytes: Buffer } | null): Promise<void> {
  await q.query(`insert into business.settings(tenant_id, logo_mime, logo) values ($1,$2,$3)
    on conflict (tenant_id) do update set logo_mime = excluded.logo_mime, logo = excluded.logo, updated_at = now()`,
    [tenantId, logo?.mime ?? null, logo?.bytes ?? null]);
}
