import { beforeAll } from "vitest";
import { Client } from "pg";

/**
 * Runs before every test file (vitest setupFiles). Every live AI model call goes through the provider runtime (AI
 * gateway, docs/ai-layer-map.md R4), so research and assistant tests that simulate a failing model count towards the
 * model providers' shared breakers. Test files run one after another against the same database, so without this a
 * file could inherit an open breaker, or four failures, from whichever files ran before it, and pass or fail
 * depending on file order. Each file starts with closed, unpaused model breakers.
 *
 * It uses its own short-lived connection and never imports the app's database pool: a file such as
 * platform/tests/identity/first-admin.test.ts points DATABASE_URL at its own database before it first imports the app.
 */
beforeAll(async () => {
  const c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
  await c.connect();
  try {
    await c.query(`update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null, window_count = 0, throttled_until = null
      where provider_id in (select id from integrations.providers where key in ('assistant_llm', 'research_llm'))`);
    await c.query("update integrations.providers set paused = false where key in ('assistant_llm', 'research_llm')");
  } finally { await c.end(); }
});
