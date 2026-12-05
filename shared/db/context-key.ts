/**
 * Installs the key the database uses to verify signed request contexts (see ./tenant.ts `signContext`). The key lives
 * in `app.context_key`, readable only by the owner role, so SQL running as the app cannot forge a context.
 */

import { Client } from "pg";

/** Stores the context signing key where only the owner role can read it. Run after migrate. */
export async function installContextKey(ownerUrl: string, keyBase64: string) {
  const c = new Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    await c.query(
      "insert into app.context_key(id, key) values (1, decode($1, 'base64')) on conflict (id) do update set key = excluded.key",
      [keyBase64],
    );
  } finally {
    await c.end();
  }
}
