import { beforeAll } from "vitest";
import { withPlatform } from "@/shared/db/tenant";

/**
 * Runs before every test file (vitest setupFiles). Every live AI model call goes through the provider runtime (AI
 * gateway, docs/ai-layer-map.md R4), so research and assistant tests that simulate a failing model count towards the
 * model providers' shared breakers. Test files run one after another against the same database, so without this a
 * file could inherit an open breaker, or four failures, from whichever files ran before it, and pass or fail
 * depending on file order. Each file starts with closed, unpaused model breakers.
 */
beforeAll(async () => {
  await withPlatform({ userId: "00000000-0000-0000-0000-000000000000" }, async (q) => {
    await q.query(`update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null, window_count = 0, throttled_until = null
      where provider_id in (select id from integrations.providers where key in ('assistant_llm', 'research_llm'))`);
    await q.query("update integrations.providers set paused = false where key in ('assistant_llm', 'research_llm')");
  });
});
