/**
 * The Postgres connection pool and the `Queryable` type every module function takes. One pool per process on Node;
 * one small pool per request on Cloudflare Workers (see worker.ts). Never import this to run queries directly: go
 * through `withTenant()`/`withPlatform()` in ./tenant.ts so row-level security applies.
 */

import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";

let pool: Pool | null = null;

/**
 * On Cloudflare Workers a connection can't be shared between requests, so worker.ts runs each
 * request inside `globalThis.__dbScope` (an AsyncLocalStorage) and every request gets its own small
 * pool. Hyperdrive does the real pooling in front of Postgres. On Node there is one pool per process.
 */
type Scope = { getStore(): { pool?: Pool } | undefined };
declare global {
  var __dbScope: Scope | undefined;
}

function newPool(max: number): Pool {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const p = new Pool({ connectionString: url, max });
  // An idle connection the server or the Workers runtime closes makes the pool emit "error". With no listener that
  // throws inside the socket's read loop and surfaces as an unhandled rejection (seen on every scheduled run). The
  // pool drops the broken client by itself, so a warning is enough. Never log connection strings or query text.
  p.on("error", (e: Error) => console.warn(JSON.stringify({ level: "warn", msg: "idle database connection closed", error: e.message.slice(0, 120) })));
  return p;
}

/** The app's pool. It connects as proveandlaunch_app, so RLS applies to every query. */
export function getPool(): Pool {
  const store = globalThis.__dbScope?.getStore();
  if (store) return (store.pool ??= newPool(Number(process.env.DB_POOL_MAX_PER_REQUEST ?? 3)));
  return (pool ??= newPool(Number(process.env.DB_POOL_MAX ?? 10)));
}

/**
 * The smallest query surface a module needs: a pool client or transaction. Module functions take one so the caller's
 * transaction (and its signed tenant context) is reused.
 */
export type Queryable = {
  query<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<R>>;
};

export type { PoolClient };
