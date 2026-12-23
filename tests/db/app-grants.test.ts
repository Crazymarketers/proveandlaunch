import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR } from "../helpers/fixtures";

/**
 * Every table the app's code writes to must let the app role make that write. Two didn't, for weeks, because no test ran
 * those lines: clearing the research budget (F-034) and linking refreshed personas to a learning (F-035).
 */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sources(p) : /\.tsx?$/.test(e.name) ? [p] : [];
  });
}
// Run by hand as the database owner, never by the app.
const OWNER_ONLY = /shared\/db\//;

describe("the app role holds every right the code uses", () => {
  it("each insert, update, delete and upsert in products, platform, shared and app is granted", async () => {
    const has = await withPlatform(PLATFORM_ACTOR, async (q) => {
      const r = await q.query<{ t: string; i: boolean; u: boolean; d: boolean }>(`select n.nspname || '.' || c.relname t,
          has_any_column_privilege(c.oid, 'insert') i, has_any_column_privilege(c.oid, 'update') u, has_table_privilege(c.oid, 'delete') d
        from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p') and has_schema_privilege(n.oid, 'usage')`);
      return new Map(r.rows.map((x) => [x.t, { insert: x.i, update: x.u, delete: x.d }]));
    });
    const refused: string[] = [];
    let checked = 0;
    for (const f of ["products", "platform", "shared", "app"].flatMap(sources).filter((p) => !OWNER_ONLY.test(p) && !/(^|\/)tests\//.test(p))) {
      const s = readFileSync(f, "utf8");
      const need = (t: string, right: "insert" | "update" | "delete") => { const g = has.get(t); if (!g) return; checked++; if (!g[right]) refused.push(`${f}: ${right} ${t}`); };
      for (const m of s.matchAll(/\b(insert into|update|delete from)\s+([a-z_]+\.[a-z_]+)/g)) need(m[2], m[1].split(" ")[0] as "insert");
      for (const m of s.matchAll(/insert into ([a-z_]+\.[a-z_]+)[^;`"]*?on conflict[^;`"]*?do update/g)) need(m[1], "update");
    }
    expect(checked).toBeGreaterThan(300); // the patterns still find the code's SQL
    expect(refused).toEqual([]);
  });
});
