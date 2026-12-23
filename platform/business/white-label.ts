/**
 * The branded app (white-label): a business's own app name, logo and colours, its own address (app.brightsmile.com),
 * and the optional "Powered by Prove and Launch" line. Table business.branding (migration 0068).
 *
 * Who changes what (enforced in the database too, by business.guard_branding and restrictive policies):
 * - the owner sets the app name, logo and colours (Company settings → Branding);
 * - only the platform sets the custom domain, marks it live once its DNS and certificate are verified, and decides the
 *   Powered by line for one business (null follows the platform default the person chose: shown).
 *
 * A signed-out visitor's request reads a brand only through `brandForHost()`, and only for a live domain of an active
 * business. The request guard uses the same lookup to keep a company's domain for that company's own people.
 */

import "server-only";
import type { Queryable } from "@/shared/db/client";
import { withAnonymous } from "@/shared/db/tenant";
import { appUrl } from "@/shared/config";

/** The platform's own name, used in the Powered by line. One place, so the open wordmark decision changes one line. */
export const PLATFORM_NAME = "Prove and Launch";
/** The platform's default colours (design: ink and lime). */
export const DEFAULT_COLOURS = { brand: "#111111", accent: "#D5F500" } as const;
/** Largest logo accepted, in bytes (the database checks this too). */
export const MAX_LOGO_BYTES = 102_400;
/** Longest app name (the database checks this too). */
export const MAX_APP_NAME = 40;

/** How a business's app looks. `logo` is a data: URL ready for an <img>, or null. */
export type AppBrand = {
  appName: string | null; logo: string | null; brandColour: string; accentColour: string;
  /** Whether the small Powered by line shows. Only matters when the app is branded (has an app name). */
  poweredBy: boolean;
  /** Whether the app is branded at all: an app name is set. Without one, the platform's own look stays. */
  branded: boolean;
};
/** The platform-only part, for the console and the owner's read-only view. */
export type DomainState = { customDomain: string | null; domainStatus: "none" | "pending" | "live"; poweredByOverride: boolean | null };
/** A brand as a request on a company's own address sees it. */
export type HostBrand = AppBrand & { tenantId: string };

type Row = {
  tenant_id: string; app_name: string | null; logo_mime: string | null; logo: Buffer | null; brand_colour: string; accent_colour: string;
  custom_domain: string | null; domain_status: "none" | "pending" | "live"; powered_by: boolean | null;
};

const dataUrl = (mime: string | null, bytes: Buffer | null) => (mime && bytes ? `data:${mime};base64,${Buffer.from(bytes).toString("base64")}` : null);
const toBrand = (r: Pick<Row, "app_name" | "logo_mime" | "logo" | "brand_colour" | "accent_colour"> | undefined, poweredBy: boolean): AppBrand => ({
  appName: r?.app_name ?? null, logo: dataUrl(r?.logo_mime ?? null, r?.logo ?? null),
  brandColour: r?.brand_colour ?? DEFAULT_COLOURS.brand, accentColour: r?.accent_colour ?? DEFAULT_COLOURS.accent,
  poweredBy, branded: !!r?.app_name,
});

/**
 * The look of the reseller this business buys SMS from (migration 0121), for its SMS area when it hasn't branded its
 * own app: only an active reseller's app name, logo, colours and Powered by line, never its domain. Null otherwise.
 */
export async function resellerBrand(q: Queryable): Promise<AppBrand | null> {
  const r = (await q.query<Pick<Row, "app_name" | "logo_mime" | "logo" | "brand_colour" | "accent_colour"> & { powered_by: boolean }>(
    "select * from business.my_reseller_brand()")).rows[0];
  return r ? toBrand(r, r.powered_by) : null;
}

/** The platform's own look (no business, or a business that hasn't branded its app). */
export const PLATFORM_BRAND: AppBrand = toBrand(undefined, true);

/** The business's brand, read in its own transaction (RLS). */
export async function getAppBrand(q: Queryable, tenantId: string): Promise<AppBrand & DomainState> {
  const r = (await q.query<Row>("select * from business.branding where tenant_id = $1", [tenantId])).rows[0];
  const fallback = (await q.query<{ v: boolean }>("select business.powered_by_default() v")).rows[0].v;
  return { ...toBrand(r, r?.powered_by ?? fallback), customDomain: r?.custom_domain ?? null, domainStatus: r?.domain_status ?? "none", poweredByOverride: r?.powered_by ?? null };
}

/** Whether the business has uploaded a logo, without reading the image itself (the dashboard's "Add your logo" step). */
export async function hasUploadedLogo(q: Queryable, tenantId: string): Promise<boolean> {
  return (await q.query("select 1 from business.branding where tenant_id = $1 and logo is not null", [tenantId])).rowCount! > 0;
}

/** Saves the owner's part: app name and colours (values already checked by the command). */
export async function saveLook(q: Queryable, tenantId: string, v: { appName: string | null; brandColour: string; accentColour: string }, by: string): Promise<void> {
  await q.query(`insert into business.branding(tenant_id, app_name, brand_colour, accent_colour, updated_by) values ($1,$2,$3,$4,$5)
    on conflict (tenant_id) do update set app_name = excluded.app_name, brand_colour = excluded.brand_colour, accent_colour = excluded.accent_colour,
      updated_at = now(), updated_by = excluded.updated_by`, [tenantId, v.appName, v.brandColour, v.accentColour, by]);
}

/** Saves or removes the logo (bytes already checked by `sniffImage`). */
export async function saveLogo(q: Queryable, tenantId: string, logo: { mime: string; bytes: Buffer } | null, by: string): Promise<void> {
  await q.query(`insert into business.branding(tenant_id, logo_mime, logo, updated_by) values ($1,$2,$3,$4)
    on conflict (tenant_id) do update set logo_mime = excluded.logo_mime, logo = excluded.logo, updated_at = now(), updated_by = excluded.updated_by`,
    [tenantId, logo?.mime ?? null, logo?.bytes ?? null, by]);
}

/** Platform only: sets or clears the custom domain. A new or changed domain starts pending until it is verified. */
export async function setDomain(q: Queryable, tenantId: string, domain: string | null, by: string): Promise<void> {
  await q.query(`insert into business.branding(tenant_id, custom_domain, domain_status, updated_by) values ($1, $2::text, case when $2::text is null then 'none' else 'pending' end, $3)
    on conflict (tenant_id) do update set custom_domain = excluded.custom_domain, domain_status = excluded.domain_status, updated_at = now(), updated_by = excluded.updated_by`,
    [tenantId, domain, by]);
}

/** Platform only: marks the custom domain live (DNS and certificate verified) or back to pending. */
export async function setDomainLive(q: Queryable, tenantId: string, live: boolean, by: string): Promise<boolean> {
  const r = await q.query(`update business.branding set domain_status = $2, updated_at = now(), updated_by = $3 where tenant_id = $1 and custom_domain is not null`,
    [tenantId, live ? "live" : "pending", by]);
  return (r.rowCount ?? 0) > 0;
}

/** Platform only: shows or hides the Powered by line for one business; null follows the platform default. */
export async function setPoweredBy(q: Queryable, tenantId: string, value: boolean | null, by: string): Promise<void> {
  await q.query(`insert into business.branding(tenant_id, powered_by, updated_by) values ($1,$2,$3)
    on conflict (tenant_id) do update set powered_by = excluded.powered_by, updated_at = now(), updated_by = excluded.updated_by`, [tenantId, value, by]);
}

/** Whether a domain is already used by another business (the unique index applies across businesses; RLS hides them). */
export async function domainTaken(q: Queryable, tenantId: string, domain: string): Promise<boolean> {
  return (await q.query("select 1 from business.branding where custom_domain = $1::citext and tenant_id <> $2", [domain, tenantId])).rowCount! > 0;
}

/** A host name as it arrives in the Host header, without the port, lowercased; null if it isn't a plain host name. */
export function cleanHost(host: string | null | undefined): string | null {
  const h = String(host ?? "").trim().toLowerCase().replace(/:\d{1,5}$/, "");
  if (!h || h.length > 253 || !/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(h)) return null;
  return h;
}

/** A custom domain as the console types it: a full host name like app.brightsmile.com. Null when it isn't one. */
export function cleanDomain(input: string): string | null {
  const t = input.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(t) || t.length > 253) return null;
  return t;
}

/** Whether the host is the platform's own address (APP_URL), or a local one in development and tests. */
export function isMainHost(host: string | null): boolean {
  if (!host) return true;
  if (host === "localhost" || host === "127.0.0.1") return true;
  try { return new URL(appUrl()).hostname.toLowerCase() === host; } catch { return true; }
}

/** The brand for a company's own address, or null on the platform's address or an unknown/not-live domain. */
export async function brandForHost(rawHost: string | null | undefined): Promise<HostBrand | null> {
  const host = cleanHost(rawHost);
  if (!host || isMainHost(host)) return null;
  const r = await withAnonymous((q) => q.query<Row & { powered_by: boolean }>("select * from business.brand_for_host($1)", [host]));
  const x = r.rows[0];
  return x ? { ...toBrand(x, x.powered_by), tenantId: x.tenant_id } : null;
}

/** The file type from the file's own first bytes: PNG, JPEG or WebP only. SVG and everything else is refused. */
export function sniffImage(b: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 && String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}

const lum = (hex: string) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
/** WCAG contrast ratio between two #RRGGBB colours. */
export function contrast(a: string, b: string): number {
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}
/** The text colour (ink or white) with the better contrast on a background, so any brand colour keeps AA text. */
export function textOn(bg: string): "#111111" | "#FFFFFF" {
  return contrast(bg, "#111111") >= contrast(bg, "#FFFFFF") ? "#111111" : "#FFFFFF";
}

/** A colour moved towards black (amount < 0) or white (amount > 0), for hover and divider shades of a brand colour. */
export function shade(hex: string, amount: number): string {
  const to = amount < 0 ? 0 : 255, a = Math.min(1, Math.abs(amount));
  return "#" + [1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * (1 - a) + to * a).toString(16).padStart(2, "0")).join("").toUpperCase();
}

/** The CSS variables a branded shell sets on its root (see the "branded app" block in styles/proveandlaunch.css). */
export function brandStyle(b: Pick<AppBrand, "brandColour" | "accentColour">): Record<string, string> {
  const fg = textOn(b.brandColour);
  return { "--brand": b.brandColour, "--brand-fg": fg, "--brand-soft": shade(b.brandColour, fg === "#FFFFFF" ? 0.14 : -0.12),
    "--accent": b.accentColour, "--accent-fg": textOn(b.accentColour) };
}

/** What a workspace shell needs to draw the brand: computed on the server, passed to the client shell as plain data. */
export type ShellBrand = { name: string; logo: string | null; poweredBy: string | null; style: Record<string, string> } | null;
/** The shell's brand for a business: null keeps the platform's own look (no app name set). */
export function shellBrand(b: AppBrand): ShellBrand {
  if (!b.branded || !b.appName) return null;
  return { name: b.appName, logo: b.logo, poweredBy: b.poweredBy ? `Powered by ${PLATFORM_NAME}` : null, style: brandStyle(b) };
}
