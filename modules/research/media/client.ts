import "server-only";
import { engineUrlOk } from "../adapters/http";
import type { EngineOptions } from "../contract";

/**
 * The media service's HTTP client (engines/media), shared by file analysis (analysis.ts) and the smart brief
 * (brief/jobs.ts). Server only: RESEARCH_MEDIA_URL and ENGINE_SERVICE_TOKEN are read when used. Every /runs/{id} call
 * names the business (X-Tenant-Id); redirects are refused; 429 is Busy (try again later, not a failure) and 404 is Gone.
 */

const URL_ENV = "RESEARCH_MEDIA_URL";
const TIMEOUT_MS = 30_000;
/** The service's run ids are uuids. */
export const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let override: EngineOptions | null = null;
/** Tests only: the media service's fetch, URL, token and model (null puts the environment back). */
export function setMediaServiceForTests(o: EngineOptions | null) { override = o; }

/** The service's address, token and fetch, or null when it isn't configured. */
export function mediaConf() {
  const o = override ?? {};
  const baseUrl = (o.url ?? process.env[URL_ENV] ?? "").replace(/\/+$/, "");
  const token = o.token ?? process.env.ENGINE_SERVICE_TOKEN ?? "";
  return engineUrlOk(baseUrl) && token.length >= 32 ? { baseUrl, token, f: o.fetch ?? fetch, o } : null;
}
/** A configured media service. */
export type MediaConf = NonNullable<ReturnType<typeof mediaConf>>;

/** The service is busy: try again later. */
export class Busy extends Error {}
/** The run is gone (or belongs to another business). */
export class Gone extends Error {}

/** One call to the media service. JSON in and out, or raw bytes for a file part. */
export async function mediaCall<T>(c: MediaConf, method: "GET" | "POST" | "PUT", path: string, tenantId: string | null, body?: unknown, raw?: Uint8Array): Promise<T> {
  const headers: Record<string, string> = { authorization: `Bearer ${c.token}`, accept: "application/json" };
  if (tenantId) headers["x-tenant-id"] = tenantId;
  if (body !== undefined) headers["content-type"] = "application/json";
  if (raw) headers["content-type"] = "application/octet-stream";
  const res = await c.f(`${c.baseUrl}${path}`, { method, headers, body: raw ? (raw as BodyInit) : body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" });
  if (res.status === 429) throw new Busy();
  if (res.status === 404) throw new Gone();
  if (!res.ok) throw new Error(`Media service answered HTTP ${res.status}`);
  const text = await res.text();
  try { return (text ? JSON.parse(text) : {}) as T; } catch { throw new Error("Media service answered with something that isn't JSON"); }
}
