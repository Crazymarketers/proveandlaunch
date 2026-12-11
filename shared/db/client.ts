/**
 * Database connections and the `Queryable` type every module function takes. One pool per process on Node; one
 * connection per transaction on Cloudflare Workers (see worker.ts). Never import this to run queries directly: go
 * through `withTenant()`/`withPlatform()` in ./tenant.ts so row-level security applies.
 */

import { Client, Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";

let pool: Pool | null = null;

/**
 * On Cloudflare Workers a connection belongs to the request that opened it: using it from another request fails on
 * its first query, and its socket is closed under it when that request ends. Keeping connections in a pool, even one
 * per request, let a later request pick up such a connection and showed up live as random 500s. So worker.ts sets
 * `__dbOneConnectionPerTransaction` and every transaction opens its own connection and closes it at the end.
 * Hyperdrive does the real pooling in front of Postgres, so opening one is cheap.
 */
declare global {
  var __dbOneConnectionPerTransaction: boolean | undefined;
}

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return url;
}

// A connection the server or the Workers runtime closes emits "error". With no listener that throws inside the
// socket's read loop and surfaces as an unhandled rejection. The pool drops the broken client by itself, so a warning
// is enough. Never log connection strings or query text.
const warnClosed = (e: Error) =>
  console.warn(JSON.stringify({ level: "warn", msg: "idle database connection closed", error: e.message.slice(0, 120) }));

function newPool(max: number): Pool {
  const p = new Pool({ connectionString: databaseUrl(), max });
  p.on("error", warnClosed);
  return p;
}

/** The app's pool on Node. It connects as proveandlaunch_app, so RLS applies to every query. */
export function getPool(): Pool {
  return (pool ??= newPool(Number(process.env.DB_POOL_MAX ?? 10)));
}

/** A connection for one transaction, and how to give it back. Only ./tenant.ts calls this. */
export type Lease = { client: Queryable; done(): void };

/** Workers: a new connection that closes when done. Node: a client from the shared pool. */
export async function acquire(): Promise<Lease> {
  if (!globalThis.__dbOneConnectionPerTransaction) {
    const client = await getPool().connect();
    return { client, done: () => client.release() };
  }
  const client = new Client({ connectionString: databaseUrl() });
  client.on("error", warnClosed);
  try {
    await client.connect();
  } catch (e) {
    client.end().catch(() => {});
    throw e;
  }
  return { client, done: () => void client.end().catch(() => {}) };
}

/**
 * The smallest query surface a module needs: a pool client or transaction. Module functions take one so the caller's
 * transaction (and its signed tenant context) is reused.
 */
export type Queryable = {
  query<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<R>>;
};

/** The pooled connection type, re-exported for code that holds one connection for a transaction. */
export type { PoolClient };
