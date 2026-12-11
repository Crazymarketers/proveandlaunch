/**
 * How much data each business holds, for the super admin (Console → Businesses, "Data held").
 *
 * Separate from console.ts because the numbers come from one platform-wide database function
 * (`platform.tenant_storage()`, migration 0082) that walks every module's tenant tables. The admin module may not read
 * other modules' tables itself (rule 6), so it asks that function, which returns counts and sizes only, never content.
 */
import type { Queryable } from "@/shared/db/client";

/** One business's footprint: rows it owns across every module, their size, and the size of its stored files. */
export type BusinessStorage = { rows: number; dataBytes: number; fileBytes: number; totalBytes: number };

/**
 * Rows, data size and file size per business id, for the super admin. Must run inside `withPlatform`: in a business's
 * context the database function returns nothing, so a business can never see another's (or even its own) figures here.
 */
export async function storageByBusiness(q: Queryable): Promise<Map<string, BusinessStorage>> {
  const r = await q.query<{ tenant_id: string; row_count: string; data_bytes: string; file_bytes: string }>(
    "select tenant_id, row_count, data_bytes, file_bytes from platform.tenant_storage()",
  );
  return new Map(r.rows.map((x) => {
    const dataBytes = Number(x.data_bytes), fileBytes = Number(x.file_bytes);
    return [x.tenant_id, { rows: Number(x.row_count), dataBytes, fileBytes, totalBytes: dataBytes + fileBytes }];
  }));
}

/**
 * A size in plain units for the console ("1.5 MB"). Decimal units (1 MB = 1,000,000 bytes), the way storage is billed.
 * Never shows bytes: anything under 1 KB rounds up to "1 KB" so a small business doesn't read as empty.
 */
export function formatBytes(n: number): string {
  if (n <= 0) return "0 KB";
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1000, i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  if (i === 0) return `${Math.max(1, Math.round(v))} KB`;
  return `${v >= 100 ? Math.round(v) : Number(v.toFixed(1))} ${units[i]}`;
}
